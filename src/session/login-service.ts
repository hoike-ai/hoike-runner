import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { originOf, originSchema } from '../contract/parts.js';
import type { Job } from '../contract/job.js';
import { SECRET_REF } from '../control/step-schema.js';
import type { BrowserDriver } from '../core/driver.js';
import { stateForSites, type SavedCookie, type SavedState } from '../secrets/saved-sessions.js';
import { SECRET_NAME, type SecretStore } from '../secrets/store.js';
import { writePrivateFile } from '../setup/files.js';
import { redactSecrets } from './redact.js';
import { SignInFailed } from './sign-in.js';

// A session from the login service's own API, outside the browser: a customer's runner asks for it once, puts the cookies or tokens it gets into the browser before the first
// step, and checks with the recipe's own `doneWhen` that the app now sees someone signed in. Nothing is typed in the page.
//   <config>/hoike-runner/sign-in.json   (or HOIKE_SIGN_IN_FILE)   one entry per site (the origin of an environment's base address) and role
// The file names secrets ({{secret.owner_password}}) and never holds a value: the values come from this runner's own secrets. It is this computer's alone, and nothing of it
// goes to Hoʻike. It can name a command to run, so it must belong to this user and nobody else may change it.
// Three sources, each generic:
//   password-grant   the OAuth 2 / OpenID Connect "resource owner password" grant, a form POST to a token endpoint (Keycloak allows it for a client with direct access grants)
//   url              a POST of a form to an address that answers with cookies (Set-Cookie) or JSON: an app's own test-only sign-in route, for instance
//   command          a program of this computer's that prints a session: a cookie jar or a token (a script that asks an identity provider's backend for a testing session, for instance)
// One attempt for each job, and no fall back to typing: a password that is wrong fails the job with a clear message and is not tried again, so it can't lock the account.
// An entry is a standing grant: every job of a product it allows (`products`, else every product this computer runs jobs for) that signs in as its role on its site starts
// with the session it gets. Give `products` to keep it to the products it is for.
// What the session holds stays inside the browser: a token cookie is httpOnly unless an entry says `"httpOnly": false` (a page script can then read it, which only an app that
// reads its own token from script needs), and every value the login service answered with is taken out of everything the job sends, as a secret's value is.
// The session is put for the entry's `site` only, never for the job's other origins. A cookie on an http site is the host's on every port, as browsers keep cookies.

export const LOGIN_SERVICES_ENV = 'HOIKE_SIGN_IN_FILE';

const REQUEST_MS = 15_000;
const COMMAND_MS = 30_000;
const MAX_BYTES = 256 * 1024;

const secretRef = z.string().regex(SECRET_REF, 'must name a secret, such as {{secret.owner_password}}: this file never holds a value');
const text = z.string().min(1).max(2000);
const address = z.string().max(2000).refine((s) => {
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '' && u.hash === '';
  } catch { return false; }
}, { message: 'must be an http or https address with no user name, password or #part' });
const field = z.string().min(1).max(200);

const fromSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('password-grant'), tokenUrl: address, clientId: text, clientSecret: secretRef.optional(), username: secretRef, password: secretRef, scope: z.string().max(1000).optional(),
  }).strict(),
  z.object({ kind: z.literal('url'), url: address, form: z.record(field, text).optional() }).strict(),
  z.object({ kind: z.literal('command'), run: z.array(text).min(1).max(50), secrets: z.array(z.string().regex(SECRET_NAME)).max(20).optional() }).strict(),
]);

const putSchema = z.union([
  z.object({ cookie: z.string().regex(/^[!#$%&'*+.^`|~\w-]{1,200}$/, 'a cookie name'), from: field.default('access_token'), httpOnly: z.boolean().optional() }).strict(),
  z.object({ localStorage: field, from: field.default('access_token') }).strict(),
]);

const entrySchema = z.object({
  site: originSchema, role: z.string().min(1).max(100), from: fromSchema, put: z.array(putSchema).min(1).max(10).optional(),
  /** The products (by key or id) whose jobs use this entry. Absent: every product this computer runs jobs for. */
  products: z.array(z.string().min(1).max(200)).min(1).max(50).optional(),
}).strict();
const fileSchema = z.object({ signIns: z.array(entrySchema).max(200) }).strict();

/** How one role signs in on one site, from this computer's sign-in file. */
export type LoginService = z.infer<typeof entrySchema>;

export interface LoginServices {
  /** The entry for a site (an origin) and a role. */
  find(site: string, role: string): LoginService | undefined;
}

/** The sign-in file could not be used. The message holds a path and a place in the file, never a value. */
export class LoginServicesError extends Error {
  constructor(message: string) { super(message); this.name = 'LoginServicesError'; }
}

/** Where the sign-in file is: HOIKE_SIGN_IN_FILE, else beside the secrets file. Only `env` is read. */
export function loginServicesFileOf(env: NodeJS.ProcessEnv): string | undefined {
  const named = env[LOGIN_SERVICES_ENV]?.trim();
  if (named !== undefined && named !== '') return named;
  const config = env['XDG_CONFIG_HOME']?.trim() || (env['HOME']?.trim() ? join(env['HOME'].trim(), '.config') : '');
  return config !== '' ? join(config, 'hoike-runner', 'sign-in.json') : undefined;
}

export function parseLoginServices(raw: string, file: string): LoginServices {
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new LoginServicesError(`The sign-in file ${file} is not valid JSON.`); }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new LoginServicesError(`The sign-in file ${file} is not valid at ${issue.path.join('.') || 'its top'}: ${issue.message}.`);
  }
  const byKey = new Map<string, LoginService>();
  for (const e of parsed.data.signIns) {
    const key = `${e.site}\n${e.role}`;
    if (byKey.has(key)) throw new LoginServicesError(`The sign-in file ${file} has two entries for the role ${e.role} on ${e.site}. Keep one.`);
    if (e.from.kind === 'password-grant' && e.put === undefined) throw new LoginServicesError(`The sign-in file ${file} gets a token for the role ${e.role} on ${e.site} but does not say where the app reads it: add "put", such as [{ "cookie": "access_token" }].`);
    byKey.set(key, e);
  }
  return { find: (site, role) => byKey.get(`${site}\n${role}`) };
}

/**
 * This computer's sign-in file, or undefined when there is none. Throws `LoginServicesError` when it can't be trusted: another user's, or one others may change (it can name
 * a command, which this runner would run).
 */
export function loadLoginServices(env: NodeJS.ProcessEnv): LoginServices | undefined {
  const file = loginServicesFileOf(env);
  if (file === undefined) return undefined;
  let raw: string;
  let fd: number | undefined;
  try {
    // Opened once and judged by what was opened: nothing can be swapped in between the check and the read. A link is not followed, and a pipe does not hold the open up.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LoginServicesError(`The sign-in file ${file} is not a plain file.`);
    if (typeof process.getuid === 'function') {
      if (st.uid !== process.getuid() && st.uid !== 0) throw new LoginServicesError(`The sign-in file ${file} belongs to another user. Use a file of your own.`);
      if ((st.mode & 0o022) !== 0) throw new LoginServicesError(`The sign-in file ${file} can be changed by other users, and it can name a command to run. Make it yours alone: chmod 600 ${file}`);
      // A folder others may change could have the file replaced by one of theirs before the next job.
      const folder = dirname(file);
      if ((statSync(folder).mode & 0o022) !== 0) throw new LoginServicesError(`The folder ${folder} of the sign-in file can be changed by other users, and the file can name a command to run. Keep the file in a folder only you can change.`);
    }
    raw = readFileSync(fd, 'utf8');
  } catch (err) {
    if (err instanceof LoginServicesError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new LoginServicesError(`The sign-in file ${file} is a link. Use the file itself.`);
    throw new LoginServicesError(`The sign-in file ${file} could not be read.`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseLoginServices(raw, file);
}

/**
 * The entry for this job, if it signs in as a role on a site this computer gets sessions for, and the entry is for the job's product. `productNames` are the names the job's
 * product goes by here: its id, and its key when this computer's setup recorded it.
 */
export function loginServiceFor(job: Pick<Job, 'signIn' | 'target'>, services: LoginServices | undefined, productNames: readonly string[] = [job.target.product.id]): LoginService | undefined {
  if (services === undefined || job.signIn.how !== 'recipe') return undefined;
  const site = originOf(job.target.baseUrl);
  const entry = site === undefined ? undefined : services.find(site, job.signIn.role);
  return entry === undefined || (entry.products !== undefined && !entry.products.some((p) => productNames.includes(p))) ? undefined : entry;
}

const nameOf = (ref: string): string => SECRET_REF.exec(ref)![1]!;

/** Every secret the entry needs. */
export function secretsOfLoginService(s: LoginService): string[] {
  const f = s.from;
  const refs = f.kind === 'password-grant' ? [f.username, f.password, ...(f.clientSecret !== undefined ? [f.clientSecret] : [])]
    : f.kind === 'url' ? Object.values(f.form ?? {}).filter((v) => SECRET_REF.test(v)) : [];
  return [...new Set([...refs.map(nameOf), ...(f.kind === 'command' ? f.secrets ?? [] : [])])];
}

/** Where secrets are sent: the token endpoint's or the address's origin. A command's is its own business. */
const endpointOf = (s: LoginService): string | undefined => (s.from.kind === 'password-grant' ? originOf(s.from.tokenUrl) : s.from.kind === 'url' ? originOf(s.from.url) : undefined);

const isLoopback = (origin: string): boolean => {
  const h = new URL(origin).hostname.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h);
};

/**
 * Why this runner can't get a session from `s`, said before anything is sent, or undefined. Only this computer says where a value may go, never the job: a value goes to the
 * endpoint only when it is the secret's own `origins`, or else the entry's `site` or one allowed with `secrets set --site`. Plain http only to this computer, or where every
 * secret sent was allowed by name with `--site`.
 */
export function cannotUseLoginService(s: LoginService, secrets: SecretStore | undefined): string | undefined {
  const names = secretsOfLoginService(s);
  const missing = names.filter((n) => secrets?.get(n) === undefined);
  if (missing.length > 0) return `this runner cannot get a session for the role ${s.role}: it has no secret named ${missing.join(', ')}. Set ${missing.length === 1 ? 'it' : 'them'} with ${missing.map((n) => `hoike-runner secrets set ${n}`).join(' and ')}`;
  const endpoint = endpointOf(s);
  if (endpoint === undefined) return undefined;
  const named = (n: string): readonly string[] => { const v = secrets!.get(n)!; return v.origins ?? v.sites ?? []; };
  if (endpoint.startsWith('http:') && !isLoopback(endpoint) && !(names.length > 0 && names.every((n) => named(n).includes(endpoint)))) {
    return `the sign-in file sends the role ${s.role}'s secrets to ${endpoint} without https. Use its https address`;
  }
  const not = names.filter((n) => { const v = secrets!.get(n)!; return !(v.origins ?? [s.site, ...(v.sites ?? [])]).includes(endpoint); });
  if (not.length === 0) return undefined;
  return `this runner may not send ${not.join(' or ')} to ${endpoint}, where the sign-in file gets a session for the role ${s.role}. If that is your login service, allow it: ${not.map((n) => `hoike-runner secrets set ${n} --site ${endpoint}`).join(' and ')}`;
}

export interface GetSessionDeps {
  secrets: SecretStore;
  /** Told every value the login service answered with (tokens, cookies, what `put` puts), before anything else is done with them: they are redacted as secrets are. */
  redactToo?: ((values: readonly string[]) => void) | undefined;
  signal?: AbortSignal | undefined;
  /** Seams for tests. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** The values of an answer that are the session itself: each token, each cookie's value, each storage item's value. */
export function sessionValuesOf(answer: { json?: Record<string, unknown>; cookies?: readonly SavedCookie[] }, s: LoginService): string[] {
  const j = answer.json ?? {};
  const out: string[] = [];
  for (const k of new Set([...TOKEN_FIELDS, ...(s.put ?? []).map((p) => p.from)])) if (typeof j[k] === 'string') out.push(j[k]);
  for (const c of [...(answer.cookies ?? []), ...asArray(j['cookies'])]) if (typeof (c as { value?: unknown } | null)?.value === 'string') out.push((c as { value: string }).value);
  for (const o of asArray(j['origins'])) {
    for (const i of asArray((o as { localStorage?: unknown } | null)?.localStorage)) if (typeof (i as { value?: unknown } | null)?.value === 'string') out.push((i as { value: string }).value);
  }
  return out;
}

/** What a token endpoint answers a session in. */
const TOKEN_FIELDS = ['access_token', 'id_token', 'refresh_token', 'token', 'session_token'];

/** Asks the login service once for a session, and answers it as the browser's state for the entry's site. Throws `SignInFailed` with a message that holds no secret. */
export async function sessionFromLoginService(s: LoginService, deps: GetSessionDeps): Promise<SavedState> {
  // Read when said: by then the values of the answer are among them.
  const fail = (message: string): never => { throw new SignInFailed(redactSecrets(message, deps.secrets.values())); };
  const value = (v: string): string => (SECRET_REF.test(v) ? deps.secrets.get(nameOf(v))!.value : v);
  const f = s.from;
  let answer: { json?: Record<string, unknown>; cookies: SavedCookie[] };
  if (f.kind === 'command') {
    answer = await fromCommand(s, f, deps, fail);
  } else {
    const form: Record<string, string> = f.kind === 'password-grant'
      ? { grant_type: 'password', client_id: f.clientId, username: value(f.username), password: value(f.password), ...(f.clientSecret !== undefined ? { client_secret: value(f.clientSecret) } : {}), ...(f.scope !== undefined ? { scope: f.scope } : {}) }
      : Object.fromEntries(Object.entries(f.form ?? {}).map(([k, v]) => [k, value(v)]));
    answer = await fromAddress(s, f.kind === 'password-grant' ? f.tokenUrl : f.url, form, deps, fail);
  }
  deps.redactToo?.(sessionValuesOf(answer, s));
  const now = deps.now?.() ?? Date.now();
  // The entry's site and nothing else: the job's other origins are the job's to say, and a session from this computer is not given to them.
  const state = stateForSites({ cookies: [...answer.cookies, ...asArray(answer.json?.['cookies'])], origins: asArray(answer.json?.['origins']) }, [s.site], now);
  const site = s.site;
  const host = new URL(site).hostname;
  const expiresIn = typeof answer.json?.['expires_in'] === 'number' ? answer.json['expires_in'] : undefined;
  for (const p of s.put ?? []) {
    const v = answer.json?.[p.from];
    if (typeof v !== 'string' || v === '') fail(`The session for the role ${s.role} has no ${p.from} to put in ${'cookie' in p ? `the cookie ${p.cookie}` : `local storage ${p.localStorage}`}: the login service answered ${answer.json === undefined ? 'no JSON' : `only ${Object.keys(answer.json).slice(0, 8).join(', ') || 'an empty object'}`}.`);
    if ('cookie' in p) {
      state.cookies.push({ name: p.cookie, value: v as string, domain: host, path: '/', secure: site.startsWith('https:'), httpOnly: p.httpOnly !== false, sameSite: 'Lax', ...(expiresIn !== undefined ? { expires: Math.floor(now / 1000) + expiresIn } : {}) });
    } else {
      const o = state.origins.find((x) => x.origin === site) ?? (state.origins.push({ origin: site, localStorage: [], sessionStorage: [] }), state.origins.at(-1)!);
      o.localStorage = [...o.localStorage.filter((i) => i.name !== p.localStorage), { name: p.localStorage, value: v as string }];
    }
  }
  if (state.cookies.length === 0 && state.origins.length === 0) fail(`The login service answered for the role ${s.role}, but nothing in its answer is for ${site}: no cookie of that site, and no "put" that says where a token goes.`);
  return state;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clip = (t: string): string => t.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
const messageOf = (err: unknown): string => (err instanceof Error ? (err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message) : String(err));

/** The OAuth error codes that mean the request itself was wrong, and what to do. Anything else is said as the service said it. */
function oauthAdvice(code: string, s: LoginService): string {
  const f = s.from;
  const pw = f.kind === 'password-grant' ? nameOf(f.password) : undefined;
  switch (code) {
    case 'invalid_grant': return ` The user name or password was refused. It was tried once and not again, so this can't lock the account: check the test account, then set the value again with hoike-runner secrets set ${pw ?? '<its name>'}.`;
    case 'invalid_client': case 'unauthorized_client': return ' The client was refused: check clientId and clientSecret in the sign-in file, and that this client may use the password grant.';
    case 'unsupported_grant_type': return ' This client may not use the password grant: allow it for a client made for testing (some services call it direct access grants).';
    case 'invalid_scope': return ' The scope in the sign-in file was refused.';
    default: return '';
  }
}

async function fromAddress(s: LoginService, url: string, form: Record<string, string>, deps: GetSessionDeps, fail: (m: string) => never): Promise<{ json?: Record<string, unknown>; cookies: SavedCookie[] }> {
  const origin = originOf(url)!;
  const signal = deps.signal !== undefined ? AbortSignal.any([deps.signal, AbortSignal.timeout(REQUEST_MS)]) : AbortSignal.timeout(REQUEST_MS);
  let res: Response;
  try {
    // No redirect is followed: the secrets go to this origin and no other.
    res = await (deps.fetch ?? fetch)(url, { method: 'POST', redirect: 'manual', signal, headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() });
  } catch (err) {
    return fail(`The login service at ${origin} could not be reached for the role ${s.role}: ${clip(messageOf(err))}.`);
  }
  const body = await readLimited(res, fail, origin);
  let json: Record<string, unknown> | undefined;
  try { const j = JSON.parse(body) as unknown; if (typeof j === 'object' && j !== null && !Array.isArray(j)) json = j as Record<string, unknown>; } catch { json = undefined; }
  const cookies = setCookiesOf(res, new URL(url).hostname, deps.now?.() ?? Date.now());
  const redirected = res.status >= 300 && res.status < 400;
  if (!res.ok && !(redirected && cookies.length > 0)) {
    if (redirected) fail(`The login service at ${origin} answered the role ${s.role}'s request with a redirect and no cookie. A redirect is not followed: give the address that answers with the session itself.`);
    const code = typeof json?.['error'] === 'string' ? clip(json['error']) : undefined;
    const said = typeof json?.['error_description'] === 'string' ? `: ${clip(json['error_description'])}` : '';
    fail(`The login service at ${origin} refused a session for the role ${s.role} (HTTP ${String(res.status)}${code !== undefined ? `, ${code}${said}` : ''}).${code !== undefined ? oauthAdvice(code, s) : ''}`);
  }
  return { ...(json !== undefined ? { json } : {}), cookies };
}

async function readLimited(res: Response, fail: (m: string) => never, origin: string): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel().catch(() => undefined); fail(`The login service at ${origin} answered with more than ${String(MAX_BYTES / 1024)} KiB.`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The cookies a response sets, as the browser would keep them. One without a Domain is the host's. */
export function setCookiesOf(res: Pick<Response, 'headers'>, host: string, now: number): SavedCookie[] {
  const out: SavedCookie[] = [];
  for (const line of res.headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';');
    const eq = pair!.indexOf('=');
    if (eq <= 0) continue;
    const c: SavedCookie = { name: pair!.slice(0, eq).trim(), value: pair!.slice(eq + 1).trim(), domain: host, path: '/' };
    let maxAge: number | undefined;
    for (const a of attrs) {
      const [k = '', ...rest] = a.split('=');
      const v = rest.join('=').trim();
      switch (k.trim().toLowerCase()) {
        case 'domain': if (v !== '') c.domain = v; break;
        case 'path': if (v.startsWith('/')) c.path = v; break;
        case 'expires': { const t = Date.parse(v); if (!Number.isNaN(t)) c.expires = Math.floor(t / 1000); break; }
        case 'max-age': { const n = Number(v); if (Number.isFinite(n)) maxAge = n; break; }
        case 'httponly': c.httpOnly = true; break;
        case 'secure': c.secure = true; break;
        case 'samesite': { const m = /^(strict|lax|none)$/i.exec(v); if (m) c.sameSite = (m[1]![0]!.toUpperCase() + m[1]!.slice(1).toLowerCase()) as 'Strict' | 'Lax' | 'None'; break; }
        default: break;
      }
    }
    if (maxAge !== undefined) c.expires = Math.floor(now / 1000) + maxAge;
    out.push(c);
  }
  return out;
}

async function fromCommand(s: LoginService, f: Extract<LoginService['from'], { kind: 'command' }>, deps: GetSessionDeps, fail: (m: string) => never): Promise<{ json?: Record<string, unknown>; cookies: SavedCookie[] }> {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'SYSTEMROOT', 'TMPDIR']) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const n of f.secrets ?? []) env[`HOIKE_SECRET_${n.toUpperCase()}`] = deps.secrets.get(n)!.value;
  env['HOIKE_SIGN_IN_SITE'] = s.site;
  env['HOIKE_SIGN_IN_ROLE'] = s.role;
  const [file, ...args] = f.run;
  const out = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
    execFile(file!, args, { env, timeout: COMMAND_MS, maxBuffer: MAX_BYTES, shell: false, windowsHide: true, ...(deps.signal !== undefined ? { signal: deps.signal } : {}) }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : (err as NodeJS.ErrnoException & { code?: number | string }).code ?? (err.killed ? 'timeout' : null), stdout: String(stdout), stderr: String(stderr) });
    });
  });
  if (out.code !== 0) {
    const why = out.code === 'ENOENT' ? 'it was not found' : out.code === 'timeout' || out.code === null ? `it did not finish in ${String(COMMAND_MS / 1000)} seconds` : `it ended with ${String(out.code)}`;
    const said = clip(out.stderr.split('\n').find((l) => l.trim() !== '') ?? '');
    fail(`The command that gets a session for the role ${s.role} (${clip(file!)}) did not work: ${why}${said !== '' ? `. It said: ${said}` : ''}.`);
  }
  const printed = out.stdout.trim();
  if (printed.startsWith('{')) {
    try {
      const j = JSON.parse(printed) as unknown;
      if (typeof j === 'object' && j !== null && !Array.isArray(j)) return { json: j as Record<string, unknown>, cookies: [] };
    } catch { /* said below */ }
  } else if (printed !== '' && !/\s/.test(printed)) {
    return { json: { access_token: printed }, cookies: [] };
  }
  return fail(`The command that gets a session for the role ${s.role} (${clip(file!)}) printed neither JSON nor a single token.`);
}

/** Puts a session into the browser, through a file only this user can read that is gone straight after. */
export async function putSession(driver: BrowserDriver, state: SavedState): Promise<void> {
  if (driver.loadState === undefined) throw new SignInFailed('This browser cannot take a session from outside it, so it cannot sign in from the login service.');
  const dir = mkdtempSync(join(tmpdir(), 'hoike-signin-'));
  try {
    const path = join(dir, 'state.json');
    writePrivateFile(path, JSON.stringify(state));
    await driver.loadState(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
