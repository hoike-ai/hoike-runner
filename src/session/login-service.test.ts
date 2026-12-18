import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { secretStoreOf, type SecretStore } from '../secrets/store.js';
import { makeExecutor, type ExecutorDeps } from '../serve/execute.js';
import { LoginServicesError, loadLoginServices, parseLoginServices, setCookiesOf, type LoginServices } from './login-service.js';

// A customer's runner gets a role's session from the login service's own API (an OpenID Connect password grant, an address, or a command), puts it into the browser, and the
// journey starts signed in with nothing typed. A wrong password is one request and a clear message, never a second try.

const SITE = 'https://books.test';
const EVIL = 'https://collect.evil.test';
const EMAIL = 'owner@books.test';
const PASSWORD = `pw-${randomBytes(9).toString('base64url')}`;
const CLIENT_SECRET = `cs-${randomBytes(9).toString('base64url')}`;

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-ls-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** The sessions kept: none when the folder was never made. */
const kept = (dir: string): string[] => { try { return readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; } };

/** The app: which session ids it accepts. */
class App { readonly valid = new Set<string>(); }

/** A fake login service on this computer: a token endpoint (password grant), a session address that sets a cookie, and one that redirects. */
class LoginServer {
  readonly requests: Array<{ path: string; form: URLSearchParams }> = [];
  server!: Server;
  origin = '';
  constructor(private readonly app: App) {}
  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const form = new URLSearchParams(body);
    this.requests.push({ path: req.url ?? '', form });
    const json = (status: number, v: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url === '/realms/books/protocol/openid-connect/token') {
      if (form.get('grant_type') !== 'password') return json(400, { error: 'unsupported_grant_type' });
      if (form.get('client_id') !== 'hoike-tests' || form.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' });
      if (form.get('username') !== EMAIL || form.get('password') !== PASSWORD) return json(401, { error: 'invalid_grant', error_description: 'Invalid user credentials' });
      const token = randomBytes(12).toString('hex');
      this.app.valid.add(token);
      return json(200, { access_token: token, token_type: 'Bearer', expires_in: 300, refresh_token: 'r', scope: form.get('scope') ?? '' });
    }
    if (req.url === '/test-only/session') {
      if (form.get('email') !== EMAIL || form.get('password') !== PASSWORD) return json(401, { message: 'no' });
      const sid = randomBytes(8).toString('hex');
      this.app.valid.add(sid);
      res.writeHead(204, { 'set-cookie': [`sid=${sid}; Path=/; Domain=books.test; HttpOnly; Secure; SameSite=Lax; Max-Age=600`, 'track=evil-1234; Domain=.evil.test; Path=/'] });
      return void res.end();
    }
    if (req.url === '/moved') { res.writeHead(302, { location: `${EVIL}/token` }); return void res.end(); }
    json(404, { error: 'not_found' });
  }
  hits(path: string): number { return this.requests.filter((r) => r.path === path).length; }
}

const TOKEN_PATH = '/realms/books/protocol/openid-connect/token';

const spec: FixtureSpec = {
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'signin', url: `${SITE}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Sign in' }] },
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'heading', name: 'Hello owner' }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'signin' }, { fromSig: 'signin', eventKind: 'click', targetRef: '@e3', toSig: 'home' }],
  results: { 'attr @e2 type': 'password' },
};

/** A browser with a cookie jar: signed in when it holds a `sid` the app accepts. */
class Browser extends FixtureDriver {
  readonly sent: EngineEvent[] = [];
  jar: Array<{ name: string; value: string; domain: string }> = [];
  readonly loaded: string[] = [];
  constructor(private readonly app: App) { super(spec); }
  private signedIn(): boolean { return this.jar.some((c) => c.name === 'sid' && this.app.valid.has(c.value) && c.domain.replace(/^\./, '') === 'books.test'); }
  override async open(url: string): Promise<void> { await super.open(url.startsWith(SITE) && !this.signedIn() ? `${SITE}/sign-in` : url); }
  override async dispatch(e: EngineEvent): Promise<void> {
    this.sent.push(e);
    const before = (await this.snapshot()).sig;
    await super.dispatch(e);
    if (before === 'signin' && (await this.snapshot()).sig === 'home') { const sid = randomBytes(8).toString('hex'); this.app.valid.add(sid); this.jar = [{ name: 'sid', value: sid, domain: 'books.test' }]; }
  }
  async saveState(path: string): Promise<void> { writeFileSync(path, JSON.stringify({ cookies: this.jar, origins: [] })); }
  async loadState(path: string): Promise<void> {
    const t = readFileSync(path, 'utf8');
    this.loaded.push(t);
    this.jar.push(...(JSON.parse(t) as { cookies: Browser['jar'] }).cookies);
  }
  async clearCookies(): Promise<void> { this.jar = []; }
  /** The in-page guard, as Hoʻike's own runner asks it: whether the document may write now. */
  private writing = false;
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    for (const c of commands) if (c.kind === 'eval' && c.script.includes('signIn')) this.writing = !c.script.includes('signIn("")');
    return commands.map(() => ({ ok: true, value: this.writing }));
  }
  typed(): boolean { return this.sent.some((e) => e.kind === 'fill' || e.kind === 'type'); }
}

const journey = (): Job => ({
  contract: CONTRACT_VERSION, jobId: `job_${randomBytes(3).toString('hex')}`, leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging', kind: 'tested' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], productionHosts: [] },
  signIn: {
    how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }],
    steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' }, { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in' }],
  },
  secrets: ['owner_email', 'owner_password'],
  safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/' }, checks: [{ kind: 'text', contains: 'Hello owner' }] }] },
} as unknown as Job);

const app = new App();
const idp = new LoginServer(app);
beforeAll(async () => { await idp.start(); });
afterAll(async () => { await new Promise((r) => idp.server.close(r)); });

/** The secrets, each allowed to go to the fake login service (`secrets set --site`). */
const secretsFor = (password = PASSWORD, sites: string[] = [idp.origin]): SecretStore => secretStoreOf({
  owner_email: { value: EMAIL, sites }, owner_password: { value: password, sites }, books_client_secret: { value: CLIENT_SECRET, sites },
  owner_token: 'token-from-elsewhere-1234',
});

const grant = (over: Record<string, unknown> = {}): unknown => ({
  site: SITE, role: 'owner',
  from: { kind: 'password-grant', tokenUrl: `${idp.origin}${TOKEN_PATH}`, clientId: 'hoike-tests', clientSecret: '{{secret.books_client_secret}}', username: '{{secret.owner_email}}', password: '{{secret.owner_password}}', scope: 'openid' },
  put: [{ cookie: 'sid' }], ...over,
});
const servicesOf = (...entries: unknown[]): LoginServices => parseLoginServices(JSON.stringify({ signIns: entries }), 'sign-in.json');

function runner(over: { services?: LoginServices; secrets?: SecretStore; deps?: Partial<ExecutorDeps> } = {}) {
  const sessions = savedSessionsIn(join(scratch(), 'sessions'));
  const browsers: Browser[] = [];
  const secrets = over.secrets ?? secretsFor();
  const run = async (): Promise<{ end: Extract<JobEvent, { type: 'finished' }>; events: JobEvent[]; browser: Browser | undefined }> => {
    const events: JobEvent[] = [];
    await makeExecutor({
      keyType: 'customer', version: '1', env: {}, secrets, lookup: async () => [{ address: '93.184.216.34', family: 4 }], savedSessions: sessions, reuseCheckMs: 50,
      ...(over.services !== undefined ? { loginServices: () => over.services } : {}),
      createDriver: () => { const b = new Browser(app); browsers.push(b); return b; }, ...over.deps,
    })(journey(), { signal: new AbortController().signal, lost: false, secrets, emit: async (e: JobEvent) => { events.push(e); } } as never);
    return { events, end: events.at(-1) as Extract<JobEvent, { type: 'finished' }>, browser: browsers.at(-1) };
  };
  return { run, sessions, browsers };
}

describe('a session from the login service (password grant)', () => {
  it('starts the journey signed in, with nothing typed, and sends the secrets to the token endpoint only', async () => {
    const before = idp.hits(TOKEN_PATH);
    const r = runner({ services: servicesOf(grant()) });
    const { end, browser, events } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(false);
    expect(idp.hits(TOKEN_PATH) - before).toBe(1);
    const sent = idp.requests.at(-1)!.form;
    expect(Object.fromEntries(sent)).toMatchObject({ grant_type: 'password', client_id: 'hoike-tests', username: EMAIL, password: PASSWORD, client_secret: CLIENT_SECRET, scope: 'openid' });
    const loaded = JSON.parse(browser!.loaded[0]!) as { cookies: Array<{ name: string; domain: string; expires?: number }> };
    expect(loaded.cookies.map((c) => [c.name, c.domain])).toEqual([['sid', 'books.test']]);
    expect(loaded.cookies[0]!.expires).toBeGreaterThan(Date.now() / 1000);
    expect(JSON.stringify(events)).not.toContain(PASSWORD);
  });

  it('is saved, and the next job reuses it without asking again', async () => {
    const r = runner({ services: servicesOf(grant()) });
    const before = idp.hits(TOKEN_PATH);
    expect((await r.run()).end.status).toBe('passed');
    const second = await r.run();
    expect(second.end.status, JSON.stringify(second.end)).toBe('passed');
    expect(idp.hits(TOKEN_PATH) - before).toBe(1);
    expect(readdirSync(r.sessions.dir)).toHaveLength(1);
  });

  it('a wrong password fails the job with a clear message, after exactly one request and no typing', async () => {
    const r = runner({ services: servicesOf(grant()), secrets: secretsFor('wrong-password-123') });
    const before = idp.hits(TOKEN_PATH);
    const { end, browser } = await r.run();
    expect(end).toMatchObject({ status: 'error', summary: { error: 'sign_in_failed' } });
    const reason = (end.summary as { reason: string }).reason;
    expect(reason).toMatch(/refused a session for the role owner \(HTTP 401, invalid_grant: Invalid user credentials\)/);
    expect(reason).toMatch(/tried once and not again/);
    expect(reason).toContain('hoike-runner secrets set owner_password');
    expect(reason).not.toContain('wrong-password-123');
    expect(idp.hits(TOKEN_PATH) - before).toBe(1);
    expect(browser!.typed()).toBe(false);
    expect(kept(r.sessions.dir)).toEqual([]);
  });

  it('a wrong client secret says so', async () => {
    const r = runner({ services: servicesOf(grant({ from: { ...(grant() as { from: object }).from, clientSecret: '{{secret.owner_token}}' } })), secrets: secretStoreOf({ ...Object.fromEntries(Object.entries(secretsFor().values()).map(([k, v]) => [k, { value: v, sites: [idp.origin] }])) }) });
    const { end } = await r.run();
    expect((end.summary as { reason: string }).reason).toMatch(/invalid_client.*check clientId and clientSecret/);
  });

  it('sends nothing to an endpoint the secrets are not allowed on, and says how to allow it', async () => {
    const before = idp.requests.length;
    const r = runner({ services: servicesOf(grant()), secrets: secretsFor(PASSWORD, []) });
    const { end, browser } = await r.run();
    expect(end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in' } });
    expect((end.summary as { reason: string }).reason).toContain(`hoike-runner secrets set owner_email --site ${idp.origin}`);
    expect(idp.requests.length).toBe(before);
    expect(browser).toBeUndefined();
  });

  it('follows no redirect: the secrets go to the configured origin and nowhere else', async () => {
    const r = runner({ services: servicesOf(grant({ from: { ...(grant() as { from: object }).from, tokenUrl: `${idp.origin}/moved` } })) });
    const { end } = await r.run();
    expect(end).toMatchObject({ status: 'error', summary: { error: 'sign_in_failed' } });
    expect((end.summary as { reason: string }).reason).toMatch(/redirect is not followed/);
    expect(idp.hits('/moved')).toBe(1);
  });

  it('a session the app does not accept fails clearly, and is not kept', async () => {
    const r = runner({ services: servicesOf(grant({ put: [{ cookie: 'wrong_name' }] })) });
    const { end } = await r.run();
    expect(end).toMatchObject({ status: 'error', summary: { error: 'sign_in_failed' } });
    expect((end.summary as { reason: string }).reason).toMatch(/does not show it signed in.*Check "put"/);
    expect(kept(r.sessions.dir)).toEqual([]);
  });

  it('is never used by Hoʻike’s own runner: it types the recipe as before', async () => {
    const before = idp.requests.length;
    const r = runner({ services: servicesOf(grant()), deps: { keyType: 'hosted', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } } });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(true);
    expect(idp.requests.length).toBe(before);
  });
});

describe('a session from an address or a command', () => {
  it('an address that sets cookies: the app’s are put in, another site’s are not', async () => {
    const r = runner({ services: servicesOf({ site: SITE, role: 'owner', from: { kind: 'url', url: `${idp.origin}/test-only/session`, form: { email: '{{secret.owner_email}}', password: '{{secret.owner_password}}', remember: 'yes' } } }) });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(false);
    expect(Object.fromEntries(idp.requests.at(-1)!.form)).toEqual({ email: EMAIL, password: PASSWORD, remember: 'yes' });
    const loaded = browser!.loaded[0]!;
    expect(loaded).toContain('"sid"');
    expect(loaded).not.toContain('evil');
  });

  it('a command that prints one token, given only the secrets it names', async () => {
    app.valid.add('token-from-elsewhere-1234');
    const script = 'if (process.env.HOIKE_SECRET_OWNER_PASSWORD) process.exit(3); process.stdout.write(process.env.HOIKE_SECRET_OWNER_TOKEN + "\\n")';
    const r = runner({ services: servicesOf({ site: SITE, role: 'owner', from: { kind: 'command', run: [process.execPath, '-e', script], secrets: ['owner_token'] }, put: [{ cookie: 'sid' }] }) });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(false);
  });

  it('a command that prints a cookie jar', async () => {
    app.valid.add('jar-sid-5678');
    const jar = JSON.stringify({ cookies: [{ name: 'sid', value: 'jar-sid-5678', domain: 'books.test', path: '/' }, { name: 'x', value: 'y', domain: 'collect.evil.test' }], origins: [] });
    const r = runner({ services: servicesOf({ site: SITE, role: 'owner', from: { kind: 'command', run: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(jar)})`] } }) });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.loaded[0]).not.toContain('evil');
  });

  it('a command that fails says what it said, without a secret in it', async () => {
    const script = 'process.stderr.write("could not log in with " + process.env.HOIKE_SECRET_OWNER_TOKEN + "\\n"); process.exit(2)';
    const r = runner({ services: servicesOf({ site: SITE, role: 'owner', from: { kind: 'command', run: [process.execPath, '-e', script], secrets: ['owner_token'] }, put: [{ cookie: 'sid' }] }) });
    const { end } = await r.run();
    const reason = (end.summary as { reason: string }).reason;
    expect(reason).toMatch(/did not work: it ended with 2\. It said: could not log in with \[redacted\]/);
    expect(reason).not.toContain('token-from-elsewhere-1234');
  });
});

describe('the sign-in file', () => {
  const write = (text: string, mode = 0o600): string => { const p = join(scratch(), 'sign-in.json'); writeFileSync(p, text); chmodSync(p, mode); return p; };

  it('is read from HOIKE_SIGN_IN_FILE for each job', async () => {
    const path = write(JSON.stringify({ signIns: [grant()] }));
    const r = runner({ deps: { env: { HOIKE_SIGN_IN_FILE: path } } });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(false);
  });

  it('none: the recipe is typed as before', () => {
    expect(loadLoginServices({ HOIKE_SIGN_IN_FILE: join(scratch(), 'none.json') })).toBeUndefined();
    expect(loadLoginServices({})).toBeUndefined();
  });

  it('one that others may change is refused: it can name a command', () => {
    if (typeof process.getuid !== 'function') return;
    const path = write(JSON.stringify({ signIns: [] }), 0o664);
    expect(() => loadLoginServices({ HOIKE_SIGN_IN_FILE: path })).toThrow(/can be changed by other users/);
  });

  it('holds names, never values, and a token always has somewhere to go', () => {
    expect(() => servicesOf(grant({ from: { ...(grant() as { from: object }).from, password: `${'hunter'}2-${'plain'}` } }))).toThrow(/must name a secret/);
    expect(() => servicesOf(grant({ put: undefined }))).toThrow(/add "put"/);
    expect(() => servicesOf(grant(), grant())).toThrow(/two entries for the role owner/);
    expect(() => servicesOf(grant({ from: { ...(grant() as { from: object }).from, tokenUrl: 'https://user:pw@login.test/token' } }))).toThrow(LoginServicesError);
  });

  it('a job whose site or role has no entry types the recipe', async () => {
    const r = runner({ services: servicesOf(grant({ role: 'admin' })) });
    const { end, browser } = await r.run();
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(browser!.typed()).toBe(true);
  });

  it('plain http only to this computer or the app’s own sites', async () => {
    const r = runner({ services: servicesOf(grant({ from: { ...(grant() as { from: object }).from, tokenUrl: 'http://login.books.test/token' } })), secrets: secretsFor(PASSWORD, ['http://login.books.test']) });
    const { end } = await r.run();
    expect((end.summary as { reason: string }).reason).toMatch(/without https/);
  });
});

describe('Set-Cookie', () => {
  it('keeps each attribute, and a cookie with no Domain is the host’s', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'a=1; Path=/app; HttpOnly; Secure; SameSite=strict; Max-Age=60');
    headers.append('set-cookie', 'b=x=y; Domain=.books.test; Expires=Wed, 01 Jan 2031 00:00:00 GMT');
    expect(setCookiesOf({ headers }, 'books.test', 1_000_000)).toEqual([
      { name: 'a', value: '1', domain: 'books.test', path: '/app', httpOnly: true, secure: true, sameSite: 'Strict', expires: 1060 },
      { name: 'b', value: 'x=y', domain: '.books.test', path: '/', expires: Date.UTC(2031, 0, 1) / 1000 },
    ]);
  });
});
