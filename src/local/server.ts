import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { originOf, type SchemaOf } from '../contract/parts.js';
import { directUseVerdict, isSafeMethod, liveOnSameHost, readOnlyRules, secretsFoundIn, writeModeVerdict, type RunnerSettings, type SiteMarking } from '../contract/safety.js';
import type { SessionAnswer, SessionCommandKind, SessionDone, SessionScreen } from '../contract/session.js';
import { MAX_JOB_SECRETS } from '../contract/job.js';
import { recipeStepSchema, secretsNamed, signInSchema, type SignIn } from '../contract/sign-in.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { DeviceSpec, JourneyStep, Story } from '../control/types.js';
import { JOURNEY_MAX_STEPS } from '../control/limits.js';
import { conditionSchema, deviceSchema, journeyStepSchema, secretNameIn, storySchema } from '../control/step-schema.js';
import { measurementInitParts } from '../review/measure/init-parts.js';
import { scrubUrl } from '../replay/scrub.js';
import { NO_SECRETS, SecretsError, loadSecrets, nameOfEntry, secretsAt, type SecretStore } from '../secrets/store.js';
import { INSPECT_VERBS } from '../session/inspect-target.js';
import { redactSecrets } from '../session/redact.js';
import { SessionService, type SessionServiceDeps } from '../session/service.js';
import { pathOfUrl } from '../steps/util.js';
import { LocalStore, slugOf, type LocalJourney, type SignInRecipe } from './files.js';
import { reportHtml, type RunResult, type RunStep, type RunWrite } from './report.js';
import { loadSettings, markSite, settingsPathOf, type LoadedSettings } from './settings.js';

// Claude's tools on this computer: `hoike-runner mcp`. No account, no port and no token: the tools run in this process, over stdio, on the session
// service of the local runner, so every rule of the runner holds. Journeys and results are files in `.hoike/`.

export interface LocalDeps {
  /** The `.hoike` folder. */
  dir: string;
  version: string;
  env?: NodeJS.ProcessEnv;
  settingsFile?: string;
  /** Seams for tests: the browser, the address lookup and the step engine. */
  session?: Pick<SessionServiceDeps, 'createDriver' | 'lookup' | 'engine' | 'hostAccess'>;
  now?: () => Date;
}

const GUARDS = [
  'Where it goes: only localhost opens by itself. Any other address is asked about once ("test site" or "live site") and remembered in this runner\'s settings; until it is answered the site is not opened. The runner reads its settings once, when it starts: after marking a site live or changing a permission, restart it.',
  'A live site is for looking: click and type only to look around. Scripts and raw commands are refused on it, and nothing is saved.',
  'Nothing that saves data goes through by itself: a POST, PUT, PATCH or DELETE from the page is refused and reported. Looking, clicking links, typing and filling in forms all work. Only when the person allowed it in this runner\'s settings, the site is marked a test site and you pass writes "open" do writes go through; they are listed, and never cleaned up.',
  'Passwords and other secrets are typed by name only, as {{secret.name}}: the person keeps the values in this runner, and you never see them. Never ask the person for a password, and never type one yourself.',
  'The browser stays on the one site you opened. A refused host is never opened. A secret is never read back or written to a file. Scripts and raw commands cannot get around any of this.',
].join('\n');

/** How the agent records a sign-in without ever touching a value. */
const SIGN_IN = 'Signing in: open with role and signIn records how, with steps that type {{secret.<name>}} and never a value; name values by role (admin_email, admin_password). The recipe is saved, names only, in .hoike/sign-in/<role>.json. Never ask for, type, print or pass on a value, and never run hoike-runner secrets set with a value on the command line or piped in: the person runs `hoike-runner secrets set <name>` and types at its prompt. Only a user name and password form on the app\'s own site: no one-time codes, MFA, email links or another company\'s sign-in.';

const INSTRUCTIONS = `Hoʻike tests a web app in a real browser from this computer, with no account. Start with open, look at the page, then act to do things; each step that works is recorded. save_journey keeps the recording in .hoike/journeys, and replay runs it again and writes a report.\n\n${SIGN_IN}\n\nGuards, always on:\n${GUARDS}`;

const DETAIL = z.enum(['summary', 'normal', 'full']).optional().describe('How much of the page to bring back. summary: just counts. normal (default): the elements and text, bounded. full: more of each.');
const EXTRAS = z.array(z.enum(['text', 'elements', 'snapshot', 'network', 'console', 'storage', 'checks'])).max(7).optional()
  .describe('More to read from the page: text, elements, snapshot (the whole accessibility tree), network (requests, addresses scrubbed), console, storage (names only; cookie values are never shown), checks (accessibility and layout measurements).');
const PICTURE = z.enum(['auto', 'always', 'never']).optional().describe('auto (default): a picture when the page moved or a step failed.');
const TARGET = z.object({
  name: z.string().max(500).optional(), role: z.string().max(100).optional(), text: z.string().max(500).optional(), label: z.string().max(500).optional(), placeholder: z.string().max(500).optional(),
  alt: z.string().max(500).optional(), title: z.string().max(500).optional(), testid: z.string().max(500).optional(), selector: z.string().max(1000).optional(), ref: z.string().max(40).optional(),
  ordinal: z.number().int().min(0).optional(), exact: z.boolean().optional(),
}).strict().describe('The element, by what it is called (name, with role if two share a name), its label or text, a CSS selector, or the ref a look gave.');

const WRITES = z.enum(['none', 'open']).optional().describe('"open" lets the page save and delete data in the app for real. Nothing is cleaned up. First tell the person exactly what will change and let them agree. It works only on a site marked a test site, and only if the person allowed it in this runner\'s settings. Default none: every write is refused.');

/** A picture always comes after a line that says what it is. */
const ok = (text: string, picture?: { label: string; data: string; mimeType: string }): ToolResult =>
  ({ content: [{ type: 'text', text }, ...(picture !== undefined ? [{ type: 'text' as const, text: picture.label }, { type: 'image' as const, data: picture.data, mimeType: picture.mimeType }] : [])] });
const no = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
interface ToolResult { [k: string]: unknown; content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean }

/** A thing that went wrong, said so Claude can pass it on. */
class Said extends Error {}
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

type Writes = 'none' | 'open';
interface Start { device?: DeviceSpec | undefined; writes?: Writes | undefined; recipe?: SignInRecipe | undefined }

interface Live {
  service: SessionService;
  jobId: string;
  leaseId: string;
  baseUrl: string;
  marking: SiteMarking | undefined;
  device: DeviceSpec | undefined;
  /** `open`: what the page saves goes through. */
  writes: Writes;
  /** How it signed in; absent for a visitor. */
  recipe: SignInRecipe | undefined;
  /** The draft: the steps that worked, in order, and beside each whether it wrote to the app. */
  steps: JourneyStep[];
  wrote: boolean[];
  story?: Story;
}

export class LocalTools {
  readonly store: LocalStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly settingsFile: string;
  private loaded: LoadedSettings;
  private live: Live | undefined;
  private n = 0;
  private server!: McpServer;
  private secrets: SecretStore = NO_SECRETS;
  /** Every secret value this process has held, so that one changed since is still kept out of what is said and written. */
  private readonly held: Record<string, string> = {};

  constructor(private readonly deps: LocalDeps) {
    this.env = deps.env ?? process.env;
    this.store = new LocalStore(deps.dir);
    this.settingsFile = deps.settingsFile ?? settingsPathOf(this.env);
    this.loaded = loadSettings(this.settingsFile);
    try { this.readSecrets(); } catch { /* said when a page is opened */ }
  }

  private readSecrets(): void {
    try { this.secrets = loadSecrets(this.env); } catch (err) { throw err instanceof SecretsError ? new Said(err.message) : err; }
    for (const [name, value] of Object.entries(this.secrets.values())) this.held[`${name}:${value}`] = value;
  }

  /** What is about to be said or written, with no secret's value in it. */
  clean<T>(v: T): T { return redactSecrets(v, this.held); }

  /** A value the runner keeps by name is never taken from the caller: it would be written into a step, a file or this conversation. */
  refuseValues(args: unknown): void {
    const found = secretsFoundIn(args, this.secrets.values());
    if (found.length > 0) throw new Said(`Nothing was done: this has the value of a secret in it. Use its name instead: ${[...new Set(found.map((n) => `{{secret.${nameOfEntry(n).name}}}`))].join(', ')}, as the whole text of a fill or type step.`);
  }

  attach(server: McpServer): void { this.server = server; }

  async shutdown(): Promise<void> {
    const l = this.live;
    this.live = undefined;
    await l?.service.shutdown();
  }

  // ---------------------------------------------------------------- the gate: which sites may be opened

  /** May this address be opened? Asks the person (once) about one the runner does not know. */
  private async gate(url: string, answer: SiteMarking | undefined): Promise<SiteMarking | undefined> {
    const origin = originOf(url);
    if (origin === undefined || !/^https?:/.test(origin)) throw new Said('Only http and https addresses are opened.');
    this.loaded = loadSettings(this.settingsFile);
    const isLocal = directUseVerdict(url, { sites: [], allowOpenWrites: false, refusedHosts: [] }).verdict === 'open';
    if (this.loaded.problem !== undefined && !isLocal) throw new Said(`${this.loaded.problem} Nothing but localhost is opened until it is fixed.`);
    const v = directUseVerdict(url, this.loaded.settings);
    if (v.verdict === 'refused') throw new Said(`${url} was not opened: ${v.why}. This is a rule nobody can turn off.`);
    // A site the person has already marked keeps its marking: no argument replaces it, because Claude could then turn a live site into a test site and write to it.
    if (v.verdict === 'open' && v.marking !== undefined) {
      if (answer !== undefined && answer !== v.marking) {
        throw new Said(`${origin} is marked as a ${v.marking} site in this runner's settings, and a call cannot change that. Nothing was opened. Only the person can change it, by editing the "sites" entry for ${origin} in ${this.settingsFile}. Ask them; do not edit that file yourself.`);
      }
      return v.marking;
    }
    // A site not yet marked. The person answers through the client's own question when the client can ask; Claude's argument is taken only when it cannot.
    const question = v.verdict === 'ask' ? v.question : `Is ${origin} a test site or a live site? On a live site the runner blocks changes sent by unsafe methods (POST, PUT, PATCH, DELETE).`;
    const canAsk = this.canAsk();
    const sibling = liveOnSameHost(url, this.loaded.settings);
    if (answer !== undefined && !canAsk && sibling !== undefined) {
      throw new Said(`${origin} is on the same host as ${sibling}, which is marked as a live site in this runner's settings, so a call cannot mark it. Nothing was opened. Only the person can, by adding a "sites" entry for ${origin} in ${this.settingsFile}. Ask them; do not edit that file yourself.`);
    }
    if (answer !== undefined && !canAsk && this.loaded.problem === undefined) {
      this.loaded = { settings: markSite(this.settingsFile, this.loaded.settings, url, answer) };
      return answer;
    }
    if (v.verdict === 'open' && answer === undefined) return undefined;
    if (this.loaded.problem !== undefined) return undefined;
    const asked = await this.askPerson(question);
    if (asked === undefined) {
      throw new Said(`${question}\nNot opened yet. ${canAsk
        ? `The question could not be answered here. Ask the person to add ${origin} to the "sites" entries in ${this.settingsFile}, as "test" or "live", then call open again. Do not answer it yourself.`
        : `Ask the person this question in your own words, and when they answer call open again with site set to "test" or "live". Do not answer it yourself.`}`);
    }
    this.loaded = { settings: markSite(this.settingsFile, this.loaded.settings, url, asked) };
    return asked;
  }

  private canAsk(): boolean {
    return this.server.server.getClientCapabilities()?.elicitation !== undefined;
  }

  /** Puts the question to the person through the client, when it can ask. */
  private async askPerson(question: string): Promise<SiteMarking | undefined> {
    try {
      if (!this.canAsk()) return undefined;
      const r = await this.server.server.elicitInput({
        message: question,
        requestedSchema: { type: 'object', properties: { site: { type: 'string', title: 'This site is', enum: ['test', 'live'], enumNames: ['A test site', 'A live site (look only)'] } }, required: ['site'] },
      });
      const site = r.action === 'accept' ? r.content?.['site'] : undefined;
      return site === 'test' || site === 'live' ? site : undefined;
    } catch {
      return undefined;
    }
  }

  // ---------------------------------------------------------------- one browser

  private jobOf(baseUrl: string, marking: SiteMarking | undefined, { device, recipe }: Start, jobId: string, maxSeconds: number): Record<string, unknown> {
    const origin = originOf(baseUrl)!;
    return {
      contract: CONTRACT_VERSION, jobId, leaseId: 'lease', kind: 'session', capture: 'full', maxSeconds,
      target: {
        product: { id: 'local' }, environment: { id: 'local', name: marking === 'live' ? 'Live site' : 'Test site' },
        baseUrl, baseUrls: { web: baseUrl }, allowedOrigins: [origin], refusedHosts: this.loaded.settings.refusedHosts,
      },
      // The calls a recipe's file asks for let nothing through here: nobody said yes to them. On a test site with writes on, none is needed.
      signIn: (recipe !== undefined ? { ...recipe, calls: undefined } : { how: 'visitor', role: 'anonymous' }) satisfies SignIn,
      // Used directly, the person's own secrets are all for this session (their names are listed to Claude when it opens), the sign-in's first.
      secrets: [...new Set([...(recipe !== undefined ? secretsNamed(recipe) : []), ...secretsAt(this.secrets).names()])].slice(0, MAX_JOB_SECRETS),
      safety: { writes: 'none', rules: readOnlyRules([origin]) },
      browser: { device: device ?? 'Desktop' },
      work: { role: recipe?.role ?? 'anonymous', idleSeconds: 900 },
    };
  }

  private serviceFor(settings: RunnerSettings): SessionService {
    return new SessionService({ keyType: 'customer', settings, env: this.env, secrets: this.secrets, initParts: measurementInitParts(), ...this.deps.session, maxSessions: 1 });
  }

  private async start(baseUrl: string, marking: SiteMarking | undefined, o: Start, kind: 'live' | 'replay'): Promise<Live> {
    this.readSecrets();
    const writes = o.writes ?? 'none';
    if (marking === 'live' && o.recipe !== undefined) throw new Said('This is marked as a live site, so the runner only looks at it and does not sign in there.');
    if (writes === 'open') this.mayWrite(baseUrl);
    const jobId = `${kind}_${randomBytes(5).toString('hex')}`;
    const service = this.serviceFor(this.loaded.settings);
    const held = await service.holdDirect(this.jobOf(baseUrl, marking, o, jobId, kind === 'live' ? 3600 : 900), { writes });
    if (!held.ok) throw new Said(`The runner would not start a browser: ${held.message}`);
    return { service, jobId, leaseId: 'lease', baseUrl, marking, device: o.device, writes, recipe: o.recipe, steps: [], wrote: [] };
  }

  /** Says what the person has to do before writes go through. The rule itself is `writeModeVerdict`, which the session service asks again. */
  private mayWrite(url: string): void {
    const origin = originOf(url)!;
    const v = writeModeVerdict('open', { from: 'direct', keyType: 'customer', origins: [origin], settings: this.loaded.settings });
    if (v.ok) return;
    throw new Said(`Writes were not turned on: ${v.why} ${this.loaded.settings.allowOpenWrites
      ? `Ask the person whether ${origin} is a test site, and pass their answer as site.`
      : `Only the person can allow them, by setting "allowOpenWrites": true in ${this.settingsFile} (a file with "sites", "allowOpenWrites" and "refusedHosts"). Ask them; do not edit that file yourself.`}`);
  }

  /** In a session that may write: the requests that may have changed the app since the last look, besides those its steps already listed. */
  private async moreWrites(l: Live, listed: ReadonlyArray<{ method: string; path: string; blocked?: boolean | undefined }>): Promise<Array<Omit<RunWrite, 'step'>>> {
    if (l.writes !== 'open') return [];
    const a = await this.send(l, 'observe', { detail: 'summary', extras: ['network'] });
    const seen = a.ok && a.kind === 'observe' ? a.screen?.network ?? [] : [];
    const left = listed.filter((w) => w.blocked !== true).map((w) => `${w.method} ${w.path}`);
    return seen.filter((r) => !isSafeMethod(r.method) && originOf(r.url) === originOf(l.baseUrl)).flatMap((r) => {
      const w = { method: r.method.toUpperCase(), path: scrubUrl(pathOfUrl(r.url)), ...(r.status !== undefined ? { status: r.status } : {}) };
      const at = left.indexOf(`${w.method} ${w.path}`);
      if (at >= 0) { left.splice(at, 1); return []; }
      return [w];
    });
  }

  private async send(l: Live, kind: SessionCommandKind, body: Record<string, unknown> = {}): Promise<SessionAnswer> {
    const templates = kind === 'execute' ? { templates: { tag: `hk${l.jobId.slice(-6)}` } } : {};
    const a = await l.service.handle({ contract: CONTRACT_VERSION, jobId: l.jobId, leaseId: l.leaseId, commandId: `c${String(++this.n)}`, kind, ...templates, ...body });
    if (!a.ok && (a.code === 'session_lost' || a.code === 'session_ended') && this.live === l) this.live = undefined;
    return a;
  }

  private async sent<K extends SessionCommandKind>(l: Live, kind: K, body: Record<string, unknown> = {}): Promise<SessionDone<K>> {
    const a = await this.send(l, kind, body);
    if (!a.ok) throw new Said(a.code === 'session_lost' || a.code === 'session_ended' ? `${a.message}. Call open to start again.` : a.message);
    return a as SessionDone<K>;
  }

  private need(): Live {
    if (this.live === undefined) throw new Said('No page is open. Call open with an address first.');
    return this.live;
  }

  // ---------------------------------------------------------------- the tools

  async open(a: OpenArgs): Promise<ToolResult> {
    if (this.live !== undefined) {
      const l = this.live;
      if ((a.writes ?? l.writes) !== l.writes || a.signIn !== undefined || (a.role ?? l.recipe?.role) !== l.recipe?.role) throw new Said('A page is already open, and how it signed in and whether it may write are set when it opens. Call close first.');
      if (originOf(a.url) !== originOf(l.baseUrl)) throw new Said(`A page is already open on ${originOf(l.baseUrl)!}, and a session stays on one site. Call close first to open ${originOf(a.url) ?? a.url}.`);
      return this.shown(await this.sent(l, 'open', { at: { url: a.url }, picture: false }), l);
    }
    const marking = await this.gate(a.url, a.site);
    if (a.writes === 'open' && marking === undefined) throw new Said(`Writes go through only on a site the person called a test site, localhost too. Ask the person: is ${originOf(a.url)!} a test site or a live site? When they answer, call open again with site set to "test" or "live". Do not answer it yourself.`);
    const recipe = this.recipeOf(a);
    const l = await this.start(a.url, marking, { device: a.device, writes: a.writes, recipe }, 'live');
    try {
      const done = await this.sent(l, 'open');
      this.live = l;
      const also: string[] = [];
      if (recipe !== undefined) also.push(a.signIn !== undefined ? `Signed in as ${recipe.role}; how is saved, with no secret in it, as ${this.store.saveSignIn(recipe)}.` : `Signed in as ${recipe.role}.`);
      if (l.writes === 'open') {
        also.push('Writes go through in this session, and nothing is cleaned up.');
        for (const w of await this.moreWrites(l, [])) also.push(`Sent before your first step: a ${w.method} to ${clip(w.path, 120)}.`);
      }
      const names = secretsAt(this.secrets).names();
      if (names.length > 0 && recipe === undefined) also.push(`Secrets you can type by name: ${names.map((n) => `{{secret.${n}}}`).join(', ')}.`);
      const site = marking === 'live' ? ' This is a live site: look only.' : '';
      this.store.setBaseUrl(a.url);
      return this.shown(done, l, `Opened ${a.url}.${site}${also.length > 0 ? `\n${also.join('\n')}` : ''}`);
    } catch (err) {
      await l.service.shutdown();
      throw err;
    }
  }

  private recipeOf(a: Pick<OpenArgs, 'signIn' | 'role'>): SignInRecipe | undefined {
    if (a.signIn !== undefined) {
      const parsed = signInSchema.safeParse({ how: 'recipe', role: a.role, origins: [], ...a.signIn });
      if (a.role === undefined || a.role === 'anonymous') throw new Said('Give the sign-in a role, such as "member": journeys are saved and replayed as that role.');
      if (!parsed.success || parsed.data.how !== 'recipe') throw new Said(`That sign-in cannot be used: ${parsed.success ? 'it has no steps' : parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      return parsed.data;
    }
    if (a.role === undefined || a.role === 'anonymous') return undefined;
    const r = this.store.readSignIn(a.role);
    if (!r.ok) throw new Said(r.message);
    return r.recipe;
  }

  async look(a: { detail?: 'summary' | 'normal' | 'full' | undefined; extras?: Array<'text' | 'elements' | 'snapshot' | 'network' | 'console' | 'storage' | 'checks'> | undefined; picture?: boolean | undefined }): Promise<ToolResult> {
    const l = this.need();
    return this.shown(await this.sent(l, 'observe', { ...(a.detail !== undefined ? { detail: a.detail } : {}), ...(a.extras !== undefined ? { extras: a.extras } : {}), picture: a.picture === true }), l);
  }

  async act(a: { steps: JourneyStep[]; record?: boolean | undefined; picture?: 'auto' | 'always' | 'never' | undefined; continueOnFailure?: boolean | undefined }): Promise<ToolResult> {
    const l = this.need();
    const done = await this.sent(l, 'execute', { steps: a.steps, ...(a.picture !== undefined ? { picture: a.picture } : {}), ...(a.continueOnFailure === true ? { continueOnFailure: true } : {}), ...(l.story !== undefined ? { story: l.story } : {}) });
    const lines: string[] = [];
    let kept = 0;
    done.outcomes.forEach((s, i) => {
      const words = s.status === 'pass' ? 'worked' : s.status === 'skipped' ? 'skipped' : 'FAILED';
      lines.push(`${String(i + 1)}. ${s.action}: ${words}${s.reason !== undefined ? `, ${s.reason}` : ''}`);
      for (const c of s.checks.filter((x) => x.status === 'fail')) lines.push(`   check failed: ${c.label}${c.actual !== undefined ? ` (saw ${clip(c.actual, 200)})` : ''}`);
      for (const w of s.warnings ?? []) lines.push(`   note: ${w}`);
      for (const w of s.writes) lines.push(`   a ${w.method} to ${clip(w.path, 120)}${w.blocked === true ? ' was refused' : l.writes === 'open' ? ` went through${w.status !== undefined ? ` (${String(w.status)})` : ''}` : ' was seen'}`);
      if (s.result !== undefined) lines.push(`   answered: ${clip(JSON.stringify(s.result), 3000)}`);
      if (s.status === 'pass' && a.record !== false && s.readOnly !== true) { l.steps.push(s.recordable); l.wrote.push(s.writes.some((w) => w.blocked !== true)); kept++; }
    });
    const more = await this.moreWrites(l, done.outcomes.flatMap((s) => s.writes));
    if (more.length > 0 && kept > 0) l.wrote[l.wrote.length - 1] = true;
    for (const w of more) lines.push(`Also sent: a ${w.method} to ${clip(w.path, 120)} went through${w.status !== undefined ? ` (${String(w.status)})` : ''}`);
    if (done.stoppedAt !== undefined) lines.push(`Stopped before step ${String(done.stoppedAt + 1)}; ${String(a.steps.length - done.stoppedAt)} not run.`);
    if (done.error !== undefined) lines.push(`The browser said: ${done.error}`);
    lines.push(a.record === false ? 'Not recorded.' : `Recorded ${String(kept)} ${kept === 1 ? 'step' : 'steps'}; the draft has ${String(l.steps.length)}.`);
    return this.shown(done, l, lines.join('\n'));
  }

  async check(a: { story: Story; measure?: boolean | undefined }): Promise<ToolResult> {
    const l = this.need();
    l.story = a.story;
    const done = await this.sent(l, 'observe', { story: a.story, ...(a.measure === true ? { extras: ['checks'] } : {}) });
    const head = done.story === undefined ? 'The conditions could not be judged.' : done.story.done ? 'Done: everything holds.' : `Not done. Not met: ${done.story.unmet.join('; ')}`;
    const measured = done.screen?.checks !== undefined ? `\nMeasurements:\n${clip(JSON.stringify(done.screen.checks, null, 1), 6000)}` : '';
    return ok(`${head}\nThese conditions are kept as the draft's story, and save_journey saves them.${measured}${done.refused?.length ? `\n${refusedText(done.refused)}` : ''}`);
  }

  async inspect(a: { verb: (typeof INSPECT_VERBS)[number]; target: z.infer<typeof TARGET>; attr?: string | undefined; props?: string[] | undefined }): Promise<ToolResult> {
    const l = this.need();
    const d = await this.sent(l, 'inspect', { verb: a.verb, target: a.target, ...(a.attr !== undefined ? { attr: a.attr } : {}), ...(a.props !== undefined ? { props: a.props } : {}) });
    return ok(`${a.verb}: ${clip(JSON.stringify(d.value), 6000)}${d.truncated ? ' (cut short)' : ''}`);
  }

  async script(a: { script: string; record?: boolean | undefined }): Promise<ToolResult> {
    this.notOnLive('run_script');
    return this.act({ steps: [{ event: { kind: 'script', payload: a.script } } as JourneyStep], record: a.record === true });
  }

  async raw(a: { argv: string[]; record?: boolean | undefined }): Promise<ToolResult> {
    this.notOnLive('raw_command');
    return this.act({ steps: [{ event: { kind: 'raw', payload: a.argv } } as unknown as JourneyStep], record: a.record === true });
  }

  private notOnLive(tool: string): void {
    if (this.need().marking === 'live') throw new Said(`${tool} is not available on a live site: the runner only looks there, and a script could do more than look. Use look, inspect and act.`);
  }

  async undo(a: { count?: number | undefined }): Promise<ToolResult> {
    const l = this.need();
    const n = Math.min(a.count ?? 1, l.steps.length);
    if (n === 0) return ok('Nothing to undo: the draft has no steps.');
    l.steps.splice(l.steps.length - n, n);
    const undone = l.wrote.splice(l.wrote.length - n, n);
    const stays = l.writes === 'open' ? ' What the steps saved in the app stays there.' : ' Nothing else is undone: the runner saves no data, so there is nothing else to undo.';
    if (l.wrote.includes(true)) { // doing them again would save the same things again
      const seen = await this.sent(l, 'observe', { picture: true });
      return this.shown(seen, l, `Removed the last ${String(n)} ${n === 1 ? 'step' : 'steps'}. The draft has ${String(l.steps.length)}. The page was left as it is, because the remaining steps saved something in the app and doing them again would save it twice.${stays}`);
    }
    if (l.steps.some((s) => secretNameIn(s.event) !== undefined)) await this.again(l); // signed in already, or a script ran: only a new browser starts where the draft does
    await this.sent(l, 'open', { at: { url: l.baseUrl } });
    let note = '';
    if (l.steps.length > 0) {
      const d = await this.sent(l, 'execute', { steps: l.steps, ran: [], picture: 'never' });
      const bad = d.outcomes.findIndex((o) => o.status === 'fail');
      if (bad >= 0 || d.error !== undefined) note = `\nThe page could not be put back: step ${String(bad + 1)} of the draft failed this time (${d.outcomes[bad]?.reason ?? d.error ?? 'no reason given'}).`;
    }
    const seen = await this.sent(l, 'observe', { picture: true });
    return this.shown(seen, l, `Removed the last ${String(n)} ${n === 1 ? 'step' : 'steps'}, then opened ${l.baseUrl} and did the ${String(l.steps.length)} remaining again. The draft has ${String(l.steps.length)}.${undone.includes(true) || l.writes === 'open' ? ' What the steps saved in the app stays there.' : stays}${note}`);
  }

  /** The same session in a new browser. */
  private async again(l: Live): Promise<void> {
    await l.service.shutdown();
    const next = await this.start(l.baseUrl, l.marking, { device: l.device, writes: l.writes, recipe: l.recipe }, 'live');
    Object.assign(l, { service: next.service, jobId: next.jobId, leaseId: next.leaseId });
  }

  async saveJourney(a: { name: string; description?: string | undefined; story?: Story | undefined }): Promise<ToolResult> {
    const l = this.need();
    if (l.steps.length === 0) throw new Said('Nothing is recorded yet. Use act on the page first; each step that works is recorded.');
    if (l.steps.length > JOURNEY_MAX_STEPS) throw new Said(`The draft has ${String(l.steps.length)} steps; a journey can have at most ${String(JOURNEY_MAX_STEPS)}. Undo the last ones and save it, then record the rest as a second journey.`);
    const story = a.story ?? l.story;
    const journey: LocalJourney = {
      id: slugOf(a.name), name: a.name, ...(a.description !== undefined ? { description: a.description } : {}), role: l.recipe?.role ?? 'anonymous', steps: l.steps, ...(l.writes === 'open' ? { writes: 'open' } : {}),
      ...(l.device !== undefined && l.device !== 'Desktop' ? { device: l.device } : {}), ...(story !== undefined ? { story } : {}),
    };
    const { file, replaced } = this.store.saveJourney(journey);
    this.store.setBaseUrl(l.baseUrl);
    return ok(`${replaced ? 'Replaced' : 'Saved'} ${String(journey.steps.length)} steps as ${file}.${story === undefined ? ' It has no done conditions yet: call check to add some, then save again.' : ''}\nThe journey files are meant to be committed. Pictures from replays go in .hoike/runs, which is ignored.`);
  }

  listJourneys(): ToolResult {
    const all = this.store.listJourneys();
    if (all.length === 0) return ok(`No journeys yet in ${join(this.store.dir, 'journeys')}. open a page, act on it, then save_journey.`);
    return ok(all.map((j) => `${j.name}: ${j.problem ?? `${String(j.steps)} steps${j.description !== undefined ? `, ${j.description}` : ''}`} (${j.file})`).join('\n'));
  }

  async close(): Promise<ToolResult> {
    const l = this.live;
    if (l === undefined) return ok('Nothing was open.');
    this.live = undefined;
    const unsaved = l.steps.length;
    await this.send(l, 'close').catch(() => undefined);
    await l.service.shutdown();
    return ok(`Closed the browser.${unsaved > 0 ? ` The ${String(unsaved)} recorded ${unsaved === 1 ? 'step is' : 'steps are'} gone unless save_journey was called.` : ''}`);
  }

  async replay(a: { name: string; url?: string | undefined; writes?: Writes | undefined }): Promise<ToolResult> {
    const r = this.store.readJourney(a.name);
    if (!r.ok) throw new Said(r.message);
    const baseUrl = a.url ?? this.store.baseUrl();
    if (baseUrl === undefined) throw new Said('No address to replay against. Pass url, or open the site once and save a journey.');
    const marking = await this.gate(baseUrl, undefined);
    const { journey } = r;
    if (marking === 'live' && journey.steps.some((s) => s.event.kind === 'script' || s.event.kind === 'raw')) throw new Said(`${journey.name} has script or raw steps, which are not run on a live site.`);
    if (journey.writes !== undefined && journey.writes !== 'none' && a.writes !== 'open') throw new Said(`${journey.name} was recorded with writes going through, so a replay changes the app again. Tell the person what it will change, then call replay with writes set to "open".`);
    const recipe = this.recipeOf({ role: journey.role });
    if (a.writes === 'open') this.mayWrite(baseUrl);
    const startedAt = (this.deps.now ?? (() => new Date()))();
    const run = this.store.newRun(startedAt);
    const l = await this.start(baseUrl, marking, { device: journey.device as DeviceSpec | undefined, writes: a.writes, recipe }, 'replay');
    const writes: RunWrite[] = [];
    const steps: RunStep[] = [];
    const refused = new Set<string>();
    let story: RunResult['story'];
    try {
      const first = await this.sent(l, 'open');
      first.refused?.forEach((x) => refused.add(`${x.address}: ${x.why}`));
      writes.push(...await this.moreWrites(l, []));
      for (const [i, step] of journey.steps.entries()) {
        const rs: RunStep = { index: i, action: 'a step', status: 'not_run' };
        steps.push(rs);
        const answer = await this.send(l, 'execute', { steps: [step], picture: 'always', ...(journey.guards !== undefined ? { guards: journey.guards } : {}) });
        if (!answer.ok || answer.kind !== 'execute') { rs.reason = answer.ok ? 'unexpected answer' : answer.message; rs.status = 'fail'; break; }
        const o = answer.outcomes[0];
        if (o === undefined) { rs.status = 'fail'; rs.reason = answer.error ?? 'the step did not run'; break; }
        Object.assign(rs, { action: o.action, status: o.status, ...(o.reason !== undefined ? { reason: o.reason } : {}), url: answer.screen?.url ?? o.after.url, ms: o.timing.totalMs });
        const failedChecks = o.checks.filter((c) => c.status === 'fail').map((c) => `${c.label}${c.actual !== undefined ? ` (saw ${clip(c.actual, 200)})` : ''}`);
        if (failedChecks.length > 0) rs.checks = failedChecks;
        if (l.writes === 'open') {
          const sent = o.writes.filter((w) => w.blocked !== true);
          for (const w of [...sent, ...await this.moreWrites(l, sent)]) writes.push({ step: i + 1, method: w.method, path: w.path, ...(w.status !== undefined ? { status: w.status } : {}) });
        }
        const mine = (answer.refused ?? []).map((x) => `${x.address}: ${x.why}`);
        if (mine.length > 0) { rs.refused = mine; mine.forEach((x) => refused.add(x)); }
        if (answer.picture !== undefined) {
          const file = `step-${String(i + 1).padStart(2, '0')}.${answer.picture.contentType === 'image/png' ? 'png' : 'jpg'}`;
          writeFileSync(join(run.dir, file), Buffer.from(answer.picture.data, 'base64'));
          rs.picture = file;
        }
        if (o.status === 'fail' || answer.error !== undefined) { if (o.status !== 'fail') { rs.status = 'fail'; if (answer.error !== undefined) rs.reason = answer.error; } break; }
      }
      for (let i = steps.length; i < journey.steps.length; i++) steps.push({ index: i, action: 'a step', status: 'not_run' });
      if (journey.story !== undefined && steps.every((s) => s.status !== 'fail')) {
        const end = await this.sent(l, 'observe', { story: journey.story });
        story = { narrative: journey.story.narrative, done: end.story?.done === true, unmet: end.story?.unmet ?? ['the conditions could not be judged'] };
        end.refused?.forEach((x) => refused.add(`${x.address}: ${x.why}`));
      }
    } finally {
      await l.service.shutdown();
    }
    const failedStep = steps.find((s) => s.status === 'fail');
    const status = failedStep === undefined && (story === undefined || story.done) ? 'passed' : 'failed';
    const summary = failedStep !== undefined ? `Step ${String(failedStep.index + 1)} failed: ${failedStep.reason ?? failedStep.action}`
      : story !== undefined && !story.done ? `Every step ran, but this did not hold: ${story.unmet.join('; ')}`
        : `All ${String(journey.steps.length)} steps ran${story !== undefined ? ' and the done conditions hold' : ''}.`;
    const result: RunResult = this.clean({ format: 'hoike-local-run/1', journey: journey.name, baseUrl, startedAt: startedAt.toISOString(), finishedAt: (this.deps.now ?? (() => new Date()))().toISOString(), status, summary, steps, ...(story !== undefined ? { story } : {}), refused: [...refused], ...(l.writes === 'open' ? { writes } : {}) });
    writeFileSync(join(run.dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(run.dir, 'report.html'), reportHtml(result));
    return ok(`${status === 'passed' ? 'Passed' : 'Failed'}: ${summary}\nReport: ${join(run.dir, 'report.html')}\nResult: ${join(run.dir, 'result.json')}${l.writes === 'open' ? `\nIt changed the app (nothing is cleaned up): ${writes.map((w) => `${w.method} ${clip(w.path, 120)}`).join('; ') || 'no writes were sent'}` : ''}${refused.size > 0 ? `\nRefused by the runner: ${[...refused].join('; ')}` : ''}`);
  }

  // ---------------------------------------------------------------- showing a page

  private shown(d: Pick<SessionDone<'observe'>, 'screen' | 'screenError' | 'story' | 'picture' | 'pictureError' | 'refused'>, _l: Live, head?: string): ToolResult {
    const parts: string[] = [];
    if (head !== undefined) parts.push(head);
    if (d.screen !== undefined) parts.push(screenText(d.screen));
    if (d.screenError !== undefined) parts.push(`The page could not be read: ${d.screenError}`);
    if (d.story !== undefined) parts.push(d.story.done ? 'Done conditions: all hold.' : `Done conditions not met: ${d.story.unmet.join('; ')}`);
    if (d.pictureError !== undefined) parts.push(`No picture: ${d.pictureError}`);
    if (d.refused?.length) parts.push(refusedText(d.refused));
    return ok(parts.join('\n\n'), d.picture !== undefined ? { label: 'The page now', data: d.picture.data, mimeType: d.picture.contentType } : undefined);
  }
}

interface OpenArgs {
  url: string;
  site?: SiteMarking | undefined;
  device?: DeviceSpec | undefined;
  writes?: Writes | undefined;
  role?: string | undefined;
  signIn?: { steps: unknown[]; doneWhen: unknown[]; origins?: string[] | undefined } | undefined;
}

const refusedText = (r: ReadonlyArray<{ address: string; why: string }>): string => `The runner refused these addresses: ${r.map((x) => `${x.address} (${x.why})`).join('; ')}`;

function screenText(s: SessionScreen): string {
  const out = [`Page: ${s.url}\nRoute ${s.route}, viewport ${String(s.viewport.width)}x${String(s.viewport.height)}`];
  if (s.dialogs.length > 0) out.push(`Open dialogs: ${s.dialogs.map((d) => JSON.stringify(d)).join(', ')}`);
  if (s.alerts.length > 0) out.push(`Alerts: ${s.alerts.join(' | ')}`);
  if (s.counts !== undefined && s.elements.length === 0 && s.text.length === 0) out.push(`${String(s.counts.elements)} elements and ${String(s.counts.textLines)} lines of text (look with detail normal to list them).`);
  if (s.elements.length > 0) {
    out.push(`Elements:\n${s.elements.map((e) => `  ${e.identity} ${e.role}${e.name !== undefined ? ` "${e.name}"` : ''}${e.value !== undefined ? ` = ${JSON.stringify(e.value)}` : ''}${e.states?.length ? ` [${e.states.join(', ')}]` : ''}`).join('\n')}`);
  }
  if (s.text.length > 0) out.push(`Text:\n${s.text.map((t) => `  ${t}`).join('\n')}`);
  if (s.console !== undefined) out.push(`Console:\n${s.console.map((c) => `  ${c.level}: ${c.text}`).join('\n') || '  (empty)'}`);
  if (s.network !== undefined) out.push(`Requests:\n${s.network.map((n) => `  ${n.method} ${n.url} ${n.status ?? ''}`).join('\n') || '  (none)'}`);
  if (s.storage !== undefined) out.push(`Storage names: local ${Object.keys(s.storage.local).join(', ') || 'none'}; session ${Object.keys(s.storage.session).join(', ') || 'none'}; cookies ${s.storage.cookies.map((c) => c.name).join(', ') || 'none'} (values are never shown)`);
  if (s.snapshot !== undefined) out.push(`Accessibility tree:\n${s.snapshot}`);
  if (s.unavailable?.length) out.push(`Could not read: ${s.unavailable.map((u) => `${u.extra} (${u.reason})`).join('; ')}`);
  return out.join('\n');
}

// ---------------------------------------------------------------- the MCP server

const step = journeyStepSchema as unknown as SchemaOf<JourneyStep>;
const story = storySchema as unknown as SchemaOf<Story>;

export function createLocalServer(deps: LocalDeps): { server: McpServer; tools: LocalTools; shutdown: () => Promise<void> } {
  const tools = new LocalTools(deps);
  const server = new McpServer({ name: 'hoike-runner', version: deps.version }, { instructions: INSTRUCTIONS });
  tools.attach(server);
  const wrap = <A>(f: (a: A) => Promise<ToolResult> | ToolResult) => async (a: A): Promise<ToolResult> => {
    try {
      tools.refuseValues(a);
      return tools.clean(await f(a));
    } catch (err) {
      return tools.clean(no(err instanceof Said ? err.message : `Something went wrong: ${messageOf(err)}`));
    }
  };

  server.registerTool('open', {
    description: `Opens a web page in a real browser on this computer (the first call), or moves the open browser to another page of the same site. Returns what is on the page.\n\nGuards, so you know what happens: ${GUARDS}\nIf the address is not localhost and has not been answered before, the person is asked "test site or live site"; if you get that question back, ask the person in your own words and call open again with site set to their answer. Never answer it yourself.`,
    inputSchema: { url: z.string().min(1).max(2000).describe('The address, such as http://localhost:3000/'), site: z.enum(['test', 'live']).optional().describe('Only the person\'s own answer to "test site or live site", for an address not yet marked; ignored when the client can ask the person itself. It never changes a marking already in the settings file: only the person can, by editing that file.'), device: (deviceSchema as unknown as SchemaOf<DeviceSpec>).optional().describe('A device name such as "iPhone 15", or { width, height }. Default: desktop.'),
      role: z.string().min(1).max(100).optional().describe('Sign in as this role first, such as "member", the way a saved sign-in says (.hoike/sign-in/<role>.json). With signIn: the name to save it under. Leave it out to open the page as a visitor.'),
      signIn: z.object({ steps: z.array(recipeStepSchema).min(1).max(50), doneWhen: z.array(conditionSchema).min(1).max(10), origins: z.array(z.string().max(300)).max(20).optional() }).strict().optional()
        .describe('How to sign in, the first time: steps (navigate, fill, type, press, click, check, uncheck, wait) whose fill and type payloads are secret names such as "{{secret.owner_password}}", doneWhen conditions that show it worked, and origins of an outside sign-in page if it uses one. The sign-in itself may send its form even when nothing else may be saved.'),
      writes: WRITES,
    },
  }, wrap((a: OpenArgs) => tools.open(a)));

  server.registerTool('look', {
    description: 'Reads the open page: its address, the elements you can act on (each with an identity to name it by), the text, alerts and open dialogs. Changes nothing. Refused addresses are listed. Use picture to see it.',
    inputSchema: { detail: DETAIL, extras: EXTRAS, picture: z.boolean().optional().describe('Also bring back a picture of the page.') },
    annotations: { readOnlyHint: true },
  }, wrap((a: Parameters<LocalTools['look']>[0]) => tools.look(a)));

  server.registerTool('act', {
    description: 'Does one or more steps on the open page, in order, and records each step that works as part of the journey. A step is { event: { kind, payload? }, targetName?, selector?, locator?, checks?, wait?, when?, note? }; kinds: click, type, fill, press, scroll, hover, navigate, back, forward, select, check, uncheck, setDate, wait, key. Name the element as it is named on the page (targetName: "Search"). It stops at the first step that fails, unless continueOnFailure. A request that would save data (POST, PUT, PATCH, DELETE) is refused and reported, unless the page was opened with writes "open". Into a password field only a named secret is typed: payload "{{secret.name}}" and nothing else; any other text there is refused. Returns what each step did and the page after.',
    inputSchema: { steps: z.array(step).min(1).max(50), record: z.boolean().optional().describe('Record the steps that work (default yes). Say false to try something out.'), picture: PICTURE, continueOnFailure: z.boolean().optional() },
  }, wrap((a: Parameters<LocalTools['act']>[0]) => tools.act(a)));

  server.registerTool('check', {
    description: 'Says whether the page shows what it should: a story: { narrative: a sentence about what the journey is for, doneWhen: [conditions that must hold, for example { kind: "text", contains: "Account locked" }] }. Returns what holds and what does not. The conditions are kept as the draft\'s story, and save_journey saves them. measure: true also brings back accessibility and layout measurements. Changes nothing on the page.',
    inputSchema: { story, measure: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, wrap((a: Parameters<LocalTools['check']>[0]) => tools.check(a)));

  server.registerTool('inspect', {
    description: `Asks one question about one element: ${INSPECT_VERBS.join(', ')}. attr needs attr (the attribute); styles can take props. What is typed in a password or code field is never read.`,
    inputSchema: { verb: z.enum(INSPECT_VERBS), target: TARGET, attr: z.string().max(200).optional(), props: z.array(z.string().max(100)).max(50).optional() },
    annotations: { readOnlyHint: true },
  }, wrap((a: Parameters<LocalTools['inspect']>[0]) => tools.inspect(a)));

  server.registerTool('run_script', {
    description: 'Runs JavaScript in the open page and returns what it answers (scrubbed and cut to a limit). The guards hold for scripts too: the page cannot reach any other site, and a filled password or code field stops the script from running or its answer from being shown. Not available on a live site. Not recorded unless record is true.',
    inputSchema: { script: z.string().min(1).max(20000), record: z.boolean().optional() },
  }, wrap((a: Parameters<LocalTools['script']>[0]) => tools.script(a)));

  server.registerTool('raw_command', {
    description: 'Sends one command straight to the browser tool (agent-browser), for what act does not cover, such as ["get","text","h1"] or ["snapshot"]. The same guards hold: it cannot leave the site, open a refused host or read a password. Not available on a live site. Only commands that change the page are recorded, and only if record is true.',
    inputSchema: { argv: z.array(z.string().max(5000)).min(1).max(30), record: z.boolean().optional() },
  }, wrap((a: Parameters<LocalTools['raw']>[0]) => tools.raw(a)));

  server.registerTool('undo', {
    description: 'Removes the last recorded step (or count steps) from the draft, opens the page again from the start and does the remaining steps again, so the browser matches the draft. Nothing outside the browser is undone: what steps saved in the app stays, and steps that saved something are not done again.',
    inputSchema: { count: z.number().int().min(1).max(100).optional() },
  }, wrap((a: Parameters<LocalTools['undo']>[0]) => tools.undo(a)));

  server.registerTool('save_journey', {
    description: 'Saves the recorded steps as .hoike/journeys/<name>.json, in the same format Hoʻike stores, so it can be committed and imported into an account later. Also saves the done conditions from check. Saving again under the same name replaces it. Then replay runs it.',
    inputSchema: { name: z.string().min(1).max(200).describe('What it tests, such as "Lock the account after 3 wrong passwords".'), description: z.string().max(2000).optional(), story: story.optional() },
  }, wrap((a: Parameters<LocalTools['saveJourney']>[0]) => tools.saveJourney(a)));

  server.registerTool('replay', {
    description: 'Runs a saved journey again in a new browser and writes .hoike/runs/<time>/ with result.json, a picture for each step and a report.html the person can open. The same guards hold, and a site that is not localhost must already be marked test or live (open it once). Stops at the first failed step. Returns pass or fail and where the report is.',
    inputSchema: { name: z.string().min(1).max(200), url: z.string().max(2000).optional().describe('Where to run it. Default: where it was recorded.'), writes: WRITES },
  }, wrap((a: Parameters<LocalTools['replay']>[0]) => tools.replay(a)));

  server.registerTool('list_journeys', {
    description: 'Lists the journeys saved in .hoike/journeys, with how many steps each has.',
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, wrap(() => tools.listJourneys()));

  server.registerTool('close', {
    description: 'Closes the browser. Steps recorded but not saved with save_journey are lost.',
    inputSchema: {},
  }, wrap(() => tools.close()));

  return { server, tools, shutdown: () => tools.shutdown() };
}
