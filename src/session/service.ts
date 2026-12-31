import { createHash } from 'node:crypto';
import { harmless } from '../core/printable.js';
import { acceptJob, acceptSessionCommand, type Accepted } from '../contract/accept.js';
import { idSchema } from '../contract/parts.js';
import { DEFAULT_RUNNER_SETTINGS, addressVerdict, writeModeVerdict, type RunnerKeyType, type RunnerSettings } from '../contract/safety.js';
import {
  SESSION_LIMITS, sessionAnswerSchema,
  type BrowserEnding, type SessionAnswer, type SessionCommand, type SessionCommandKind, type SessionCommandOf, type SessionDone, type SessionErrorCode, type SessionPicture, type SessionStepOutcome,
} from '../contract/session.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { Story } from '../control/types.js';
import type { A11ySnapshot, BrowserDriver, EmulationSettings } from '../core/driver.js';
import { takePicture } from '../job/picture.js';
import { lookAt } from '../look/report.js';
import { pageOf, reported, visitTo } from '../job/journey.js';
import { wordsOf } from '../map/index.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import { resolveNavigateTarget } from '../net/origin.js';
import type { MapWords } from '../replay/scrub.js';
import { createStepEngine, evaluateStory } from '../steps/engine.js';
import { stepBudgetMs, validateStep } from '../steps/execute-step.js';
import { ranKeysOf } from '../steps/ran.js';
import type { InboxWant } from '../control/step-schema.js';
import { openSavePoint, tagFor } from '../steps/resume.js';
import { secretFieldReason } from '../steps/secret-field.js';
import type { ExtraName, StepContext, StepEngine, StepOutcome } from '../steps/types.js';
import { openSessionBrowser, type OpenBrowserDeps, type SessionBrowser, type SessionJob } from './browser.js';
import { readExtras } from './extras.js';
import { resolveInspectTarget } from './inspect-target.js';
import { sessionKeyOf } from '../secrets/saved-sessions.js';
import { jobSecretsOf, secretStoreOf, secretsAt, type JobSecrets, type SecretStore } from '../secrets/store.js';
import { OwnSessionExpired } from './own-session.js';
import { redactSecrets } from './redact.js';
import { SignInFailed, cannotSignIn } from './sign-in.js';
import { browserStopped, ranOutOfTime, type Doing } from './stopped.js';
import { proposeLayoutChecks, type TouchedTarget } from './suggest-checks.js';

// Live sessions inside the runner: one browser for each session, driven by commands (`contract/session.ts`). It knows nothing of drafts, people or
// rows; it keeps a browser, does what it is told inside the job's rules, and says what it saw. `handle` never throws: every command has an answer.

export interface SessionServiceDeps extends Partial<Omit<OpenBrowserDeps, 'settings' | 'signal' | 'mail'>> {
  /** From how this runner is configured, never from a job. */
  keyType: RunnerKeyType;
  settings?: RunnerSettings;
  /** A product's id as a person's command line names it: its key, where this computer was set up for it. */
  productNamed?: (id: string) => string;
  maxSessions?: number;
  /** An ordinary close that takes longer than this is made a forced one. Default 8 s. */
  closeMs?: number;
  /** A session is over, for whatever reason (the job's `finished` event is the caller's to send). */
  onEnd?: (end: SessionEnd) => void;
  /** Told a browser's error in full, for this computer's log, with the values to take out of it; answers `message` with how busy this computer is and where that log is. */
  stopped?: (jobId: string, err: unknown, secrets: Readonly<Record<string, string>>, message: string) => string;
}

export interface SessionEnd { jobId: string; leaseId: string; reason: 'closed' | 'idle' | 'time_up' | 'lost'; browserSeconds: number }

interface Held {
  job: SessionJob;
  browser?: SessionBrowser;
  /** Ends the browser while it is still opening. */
  opening?: Pick<SessionBrowser, 'kill'>;
  openedAt?: number;
  end?: { code: 'session_lost' | 'session_ended'; message: string };
  /** Commands run one at a time, in the order they came. */
  tail: Promise<unknown>;
  waiting: number;
  answers: Map<string, Promise<SessionAnswer>>;
  abort: AbortController;
  /** One for each command that is running or waiting, for `stop`. */
  stops: Map<string, AbortController>;
  /** The signal of the command in hand: the session's end, or its own `stop`. */
  signal: AbortSignal;
  /** Set by the first end: every `close` after it is told the same. */
  ending?: Promise<BrowserEnding | undefined>;
  ran: Set<string>;
  /** Writes go through (`holdDirect`). Never for a job that came from Hoʻike. */
  openWrites: boolean;
  /** The values it may type. */
  secrets: SecretStore | undefined;
  /** The values it met on the way (a session's tokens, a mail's code), taken out of every answer with the saved ones. */
  met?: JobSecrets;
  /** Only of a session that a person made themselves: what gives it back to the role's other jobs. */
  own?: { release?: () => void };
  /** Asks for what the mail to its test account holds. */
  mail?: SessionMail;
  /** Steps the command in hand has done: they may have changed something in the app, so an answer that loses them says how many. */
  did: number;
  templates: StepContext['templates'];
  /** The words of the job's map, which an address keeps. */
  words: MapWords | undefined;
  lastUrl?: string;
  idle?: NodeJS.Timeout;
  life: NodeJS.Timeout;
}
/** What gives a mail's code or link to the session's sign-in and steps. */
export type SessionMail = (want: InboxWant, signal?: AbortSignal) => Promise<string>;
type Open = Held & { browser: SessionBrowser };
/** The commands that wait their turn. */
type Queued = Exclude<SessionCommand, { kind: 'close' | 'stop' }>;

/** A command that cannot be done, with the code its answer carries. */
class Failure extends Error {
  constructor(readonly code: SessionErrorCode, message: string, cause?: unknown) { super(message, { cause }); }
}

const MAX_WAITING = 8;
const ANSWERS_KEPT = 8;
const ENDED_KEPT = 200;
const READ_MS = 30_000;
/** The page the last step ended on was read a moment ago: it is shown, not read again. */
const REUSE_MS = 5_000;
const MEDIA_KEYS = ['colorScheme', 'reducedMotion', 'geolocation', 'offline'] as const;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Why an address did not open in a session. The guards' refusals are words for a person already; the browser's own errors never are, and one that stalled says what it waited for. */
const openingFailed = (err: unknown, doing: Omit<Doing, 'phase'>): string =>
  (ranOutOfTime(err) || err instanceof PageUnsettledError || /net::ERR_|^agent-browser /.test(messageOf(err)) ? browserStopped(err, { ...doing, phase: 'open' }).message : messageOf(err));
const isBlank = (url: string): boolean => url === '' || url === 'about:blank';

type Body<K extends SessionCommandKind> = Omit<SessionDone<K>, 'contract' | 'jobId' | 'commandId' | 'at' | 'ok' | 'kind'>;
type Seen = Body<'observe'>;
interface Look { ran?: string[] | undefined; detail?: 'summary' | 'normal' | 'full' | undefined; extras?: ExtraName[] | undefined; story?: Story | undefined }

export class SessionService {
  private readonly held = new Map<string, Held>();
  private readonly engine: StepEngine;
  private readonly settings: RunnerSettings;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly deps: SessionServiceDeps) {
    this.engine = deps.engine ?? createStepEngine();
    this.settings = deps.settings ?? DEFAULT_RUNNER_SETTINGS;
    this.env = deps.env ?? process.env;
  }

  /** Takes on a claimed job of kind `session`. Its browser opens with the first `open` command. */
  hold(raw: unknown, mail?: SessionMail): Promise<Accepted<'job', SessionJob>> {
    return this.take(raw, { direct: false, openWrites: false, mail });
  }

  /**
   * Takes on a session that Claude, using this runner directly, asked for in this process. It is the only way to `open` writes: the job itself still says `none`, because no job may say
   * more, and the permission is the person's: the site marked a test site and `allowOpenWrites`, both in the runner's own settings. What serves jobs from Hoʻike never calls this.
   */
  holdDirect(raw: unknown, opts: { writes: 'none' | 'open' }): Promise<Accepted<'job', SessionJob>> {
    return this.take(raw, { direct: true, openWrites: opts.writes === 'open' });
  }

  private async take(raw: unknown, { direct, openWrites, mail }: { direct: boolean; openWrites: boolean; mail?: SessionMail | undefined }): Promise<Accepted<'job', SessionJob>> {
    const accepted = await acceptJob(raw, {
      keyType: this.deps.keyType, settings: this.settings, ...(this.deps.lookup !== undefined ? { lookup: this.deps.lookup } : {}),
      deferWithoutDns: this.deps.keyType === 'hosted' && (this.env['HOIKE_EGRESS_PROXY'] ?? '').trim() !== '',
    });
    if (!accepted.ok) return accepted;
    const { job } = accepted;
    const no = (message: string): Accepted<'job', SessionJob> => ({ ok: false, code: 'invalid', message });
    if (job.kind !== 'session') return no(`a ${job.kind} job is not a live session`);
    if (this.deps.keyType === 'hosted' && (this.env['HOIKE_EGRESS_PROXY'] ?? '').trim() === '') return no('Hoʻike\'s own runner opens no browser without its egress proxy (HOIKE_EGRESS_PROXY)');
    // A live session on Hoʻike's own runner does not sign in: only a journey, a sweep and a sign-in check are given a test sign-in.
    // A job from Hoʻike has the values of its own product and environment. Used directly, the person's own are all for it.
    const forJob = this.deps.secrets === undefined || this.deps.keyType === 'hosted' ? undefined
      : secretsAt(this.deps.secrets, direct ? undefined : { product: job.target.product.id, environment: job.target.environment.id, accepted: job.target.accepted });
    const unable = cannotSignIn(job, this.deps.keyType, forJob, direct ? {} : { product: this.deps.productNamed?.(job.target.product.id) ?? job.target.product.id, readsMail: mail !== undefined });
    if (unable !== undefined) return no(unable);
    if (openWrites) {
      if (job.safety.writes !== 'none') return no('open writes are asked for beside the job, not in it');
      const may = writeModeVerdict('open', { from: 'direct', keyType: this.deps.keyType, origins: job.target.allowedOrigins, settings: this.settings });
      if (!may.ok) return { ok: false, code: 'writes_not_allowed', message: may.why };
    }
    if (this.held.has(job.jobId)) return no('this session is already here');
    if (this.active().length >= (this.deps.maxSessions ?? 4)) return no('this runner has no room for another session');
    const abort = new AbortController();
    const held: Held = {
      job, tail: Promise.resolve(), waiting: 0, answers: new Map(), abort, stops: new Map(), signal: abort.signal, ran: new Set(), openWrites, secrets: forJob, did: 0,
      templates: { gen: { tag: tagFor(job.jobId), now: () => new Date() } }, words: job.map !== undefined ? wordsOf(job.map.entries) : undefined,
      life: setTimeout(() => void this.finish(held, 'time_up'), Math.min(job.maxSeconds * 1000, 2 ** 31 - 1)),
    };
    if (job.signIn.how === 'own_session') held.own = {};
    if (mail !== undefined) held.mail = mail;
    if (held.own !== undefined || mail !== undefined) held.secrets = held.met = jobSecretsOf(forJob ?? secretStoreOf({}));
    held.life.unref();
    this.held.set(job.jobId, held);
    this.rest(held);
    return { ok: true, job };
  }

  /** The sessions that are here and not over. */
  active(): Array<{ jobId: string; leaseId: string }> {
    return [...this.held.values()].filter((h) => h.end === undefined).map((h) => ({ jobId: h.job.jobId, leaseId: h.job.leaseId }));
  }

  /** One command, one answer. */
  async handle(raw: unknown): Promise<SessionAnswer> {
    const parsed = acceptSessionCommand(raw);
    if (!parsed.ok) {
      const id = (k: string): string => idSchema.safeParse((raw as Record<string, unknown> | null | undefined)?.[k]).data ?? 'unknown';
      return failed({ jobId: id('jobId'), commandId: id('commandId') }, parsed.code, parsed.message);
    }
    const { command } = parsed;
    const h = this.held.get(command.jobId);
    if (h === undefined) return failed(command, 'not_found', 'this runner has no such session');
    if (h.job.leaseId !== command.leaseId) return failed(command, 'lease_lost', 'this command names another lease of the session');
    const before = h.answers.get(command.commandId);
    if (before !== undefined) return before;
    if (command.kind === 'close') {
      const closing = this.finish(h, 'closed').then((browser): SessionAnswer => ({ ...answered(command), ok: true, kind: 'close', ...(browser !== undefined ? { browser } : {}) }));
      h.answers.set(command.commandId, closing);
      return closing;
    }
    if (h.end !== undefined) return failed(command, h.end.code, h.end.message);
    if (command.kind === 'stop') {
      const running = h.stops.get(command.stops);
      running?.abort();
      return { ...answered(command), ok: true, kind: 'stop', stopped: running !== undefined };
    }
    if (h.waiting >= MAX_WAITING) return failed(command, 'busy', `${String(MAX_WAITING)} commands are waiting for this session already`);

    h.waiting++;
    clearTimeout(h.idle);
    const stop = new AbortController();
    h.stops.set(command.commandId, stop);
    const answer = h.tail.then(() => {
      h.signal = AbortSignal.any([h.abort.signal, stop.signal]);
      return this.run(h, command);
    }).finally(() => {
      h.stops.delete(command.commandId);
      h.waiting--;
      if (h.waiting === 0) this.rest(h);
    });
    h.tail = answer;
    h.answers.set(command.commandId, answer);
    // A command still waiting is never among the oldest: there are fewer of them than are kept.
    while (h.answers.size > ANSWERS_KEPT + MAX_WAITING) h.answers.delete(h.answers.keys().next().value!);
    return answer;
  }

  /** Ends one session that Hoʻike no longer holds: there is nobody to send a command for it. Resolves when its browser is gone. */
  async drop(jobId: string): Promise<void> {
    const h = this.held.get(jobId);
    if (h !== undefined) await this.finish(h, 'closed');
  }

  /** Closes everything (the runner is stopping). */
  async shutdown(): Promise<void> {
    await Promise.all([...this.held.values()].map((h) => this.finish(h, 'closed')));
  }

  // ---------------------------------------------------------------- one session's life

  private rest(h: Held): void {
    if (h.end !== undefined) return;
    clearTimeout(h.idle);
    h.idle = setTimeout(() => void this.finish(h, 'idle'), Math.min(h.job.work.idleSeconds * 1000, 2 ** 31 - 1));
    h.idle.unref();
  }

  /** Ends a session once. A command in flight is cut off: nobody waits for a page that is being closed. */
  private finish(h: Held, reason: SessionEnd['reason']): Promise<BrowserEnding | undefined> {
    return h.ending ??= this.end(h, reason);
  }

  private async end(h: Held, reason: SessionEnd['reason']): Promise<BrowserEnding | undefined> {
    h.end = reason === 'lost' ? { code: 'session_lost', message: 'the browser of this session is gone, and nothing in it can be recovered: open a new session' }
      : { code: 'session_ended', message: { closed: 'this session was closed', idle: `this session was closed after ${String(h.job.work.idleSeconds)} seconds without a command`, time_up: `this session was closed after its ${String(h.job.maxSeconds)} seconds` }[reason] };
    clearTimeout(h.idle);
    clearTimeout(h.life);
    const force = h.waiting > 0 || reason === 'lost' || h.browser?.lost() === true;
    h.abort.abort();
    let browser: BrowserEnding | undefined;
    try {
      if (!force && h.own !== undefined) await h.browser?.keepSession();
      browser = h.browser === undefined ? await h.opening?.kill() : force ? await h.browser.kill() : await this.closeOrKill(h.browser);
    } catch (err) {
      if (h.browser !== undefined || h.opening !== undefined) browser = 'not_killed';
      console.error('session: the browser did not close cleanly:', harmless(messageOf(err)));
    }
    h.own?.release?.();
    h.answers.clear(); // pictures are in them
    const ended = [...this.held.values()].filter((x) => x.end !== undefined);
    for (const x of ended.slice(0, Math.max(0, ended.length - ENDED_KEPT))) this.held.delete(x.job.jobId);
    this.deps.onEnd?.({ jobId: h.job.jobId, leaseId: h.job.leaseId, reason, browserSeconds: h.openedAt === undefined ? 0 : (Date.now() - h.openedAt) / 1000 });
    return browser;
  }

  /** A browser that does not answer its close is ended from outside: nobody else is going to. */
  private async closeOrKill(b: SessionBrowser): Promise<BrowserEnding> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.deps.closeMs ?? 8_000); });
    const closing = b.close().then(() => true, () => false);
    try {
      return (await Promise.race([closing, late])) ? 'closed' : await b.kill();
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(h: Held, command: Queued): Promise<SessionAnswer> {
    let answer: SessionAnswer;
    h.did = 0;
    try {
      if (h.end !== undefined) throw new Failure(h.end.code, h.end.message);
      if (command.kind !== 'open' && h.browser === undefined) throw new Failure('not_open', 'this session has no browser yet: send open first');
      if ('templates' in command && command.templates !== undefined) h.templates = { gen: { tag: command.templates.tag, now: () => new Date() } };
      const body = await this.act(h, command);
      answer = { ...answered(command), ok: true, kind: command.kind, ...body } as SessionAnswer;
    } catch (err) {
      const code = err instanceof Failure ? err.code : 'browser_error';
      const stopped = (code === 'browser_error' || code === 'open_failed') && h.end === undefined;
      answer = failed(command, code, stopped ? this.deps.stopped?.(h.job.jobId, err, this.deps.secrets?.values() ?? {}, messageOf(err)) ?? messageOf(err) : messageOf(err));
    }
    // A browser that went away under the command: what it answered is of a page that no longer exists.
    if (h.browser?.lost() === true) await this.finish(h, 'lost');
    if (h.end !== undefined && !(answer.ok && h.end.code === 'session_ended')) answer = failed(command, h.end.code, h.did === 0 ? h.end.message : `${h.end.message} (${String(h.did)} ${h.did === 1 ? 'step' : 'steps'} of this command ran first)`);
    return this.clean(h, answer);
  }

  private act(h: Held, c: Queued): Promise<Body<SessionCommandKind>> {
    switch (c.kind) {
      case 'open': return this.open(h, c);
      case 'execute': return this.execute(h as Open, c);
      case 'observe': return this.look(h as Open, c, { picture: c.picture === true, reuse: c.reuse === true, ...(c.touched !== undefined ? { touched: c.touched.map(({ stepIndex, targetName, locator }) => ({ stepIndex, target: { targetName, ...(locator !== undefined ? { locator } : {}) } })) } : {}) });
      case 'inspect': return this.inspect(h as Open, c);
      case 'emulate': return this.emulate(h as Open, c);
    }
  }

  /** No secret in an answer. One whose shape a secret's removal broke is not sent at all. The picture is as it was taken: the browser's wall has kept values out of it (`secrets/pictures.ts`). */
  private clean(h: Held, answer: SessionAnswer): SessionAnswer {
    const secrets = { ...this.deps.secrets?.values(), ...h.met?.values() };
    if (Object.keys(secrets).length === 0) return answer;
    const { picture, ...rest } = answer as SessionAnswer & { picture?: SessionPicture };
    const out = { ...redactSecrets(rest, secrets), ...(picture !== undefined ? { picture: { ...redactSecrets({ ...picture, data: '' }, secrets), data: picture.data } } : {}) };
    const checked = sessionAnswerSchema.safeParse(out);
    return checked.success ? checked.data : failed(answer, 'browser_error', 'the answer held a secret in a place it could not be taken out of, so it was not sent');
  }

  // ---------------------------------------------------------------- the commands

  private async open(h: Held, c: SessionCommandOf<'open'>): Promise<Body<'open'>> {
    const { target, safety } = h.job;
    const url = c.at !== undefined && 'url' in c.at ? resolveNavigateTarget(c.at.url, target.baseUrl) : target.baseUrl;
    const verdict = addressVerdict(url, { allowedOrigins: [...target.allowedOrigins, ...safety.rules.identityOrigins], refusedHosts: [...target.refusedHosts, ...this.settings.refusedHosts] }, safety.rules);
    if (!verdict.ok) throw new Failure(verdict.rule === 'never_open_refused_hosts' ? 'env_refused' : 'invalid', `${url.slice(0, 200)} was not opened: ${verdict.why}`);

    const first = h.browser === undefined;
    if (first) {
      try {
        h.openedAt = Date.now();
        await this.takeOwn(h);
        // A recipe signs in every time here; only a person's own session is loaded, and kept.
        const own = {
          ...(h.own === undefined ? { savedSessions: undefined } : {}), redactToo: (values: readonly string[]) => { h.met?.redactToo(values); },
          ...(h.mail !== undefined ? { mail: (want: InboxWant) => h.mail!(want, h.signal) } : {}),
        };
        h.browser = await openSessionBrowser(h.job, { ...this.deps, ...own, secrets: h.secrets, env: this.env, settings: this.settings, engine: this.engine, signal: h.signal }, (b) => { h.opening = b; }, h.openWrites ? 'open' : h.job.safety.writes);
      } catch (err) {
        throw new Failure(err instanceof OwnSessionExpired ? 'own_session_expired' : 'open_failed', messageOf(err), err);
      } finally {
        delete h.opening;
      }
      if (h.end !== undefined) { // closed while it opened
        await h.browser.kill().catch(() => undefined);
        throw new Failure(h.end.code, h.end.message);
      }
    }
    const open = h as Open;
    if (c.at !== undefined && 'savePoint' in c.at) {
      const r = await openSavePoint(open.browser.driver, c.at.savePoint, { baseUrl: target.baseUrl, allowedOrigins: open.browser.allowedOrigins, templates: h.templates });
      if (!r.ok) throw new Failure(r.error, r.message);
    } else {
      const since = Date.now();
      try {
        await open.browser.driver.open(url);
      } catch (err) {
        throw new Failure('open_failed', openingFailed(err, { address: url, since, waiting: open.browser.fence.waiting(), keyType: this.deps.keyType }), err);
      }
    }
    return this.look(open, {}, { picture: false, moved: true, opened: true });
  }

  /** Waits until no job uses the role's own session, and holds it until this session is over: a token that works once must not be used by two browsers. */
  private async takeOwn(h: Held): Promise<void> {
    const { savedSessions } = this.deps;
    if (h.own === undefined || h.own.release !== undefined || savedSessions === undefined) return;
    const release = await savedSessions.hold(sessionKeyOf(h.job)!, h.signal);
    if (release === undefined) throw new Error('The wait for the role’s sign-in, which another job was using, was given up.');
    if (h.end !== undefined) release(); else h.own.release = release;
  }

  private async execute(h: Open, c: SessionCommandOf<'execute'>): Promise<Body<'execute'>> {
    // What a schema cannot say is said before anything runs.
    c.steps.forEach((s, i) => {
      const v = validateStep(s);
      if (!v.ok) throw new Failure(v.code, `steps[${String(i)}]: ${v.message}`);
    });
    if (c.ran !== undefined) h.ran = new Set(c.ran);
    const guards = c.guards ?? h.job.work.guards;
    const dialogPolicy = c.dialogPolicy ?? h.job.work.dialogPolicy;
    const outcomes: StepOutcome[] = [];
    const endedAt: number[] = [];
    let stoppedAt: number | undefined;
    let error: string | undefined;
    for (const [i, step] of c.steps.entries()) {
      if (h.signal.aborted) { stoppedAt = i; break; }
      let o: StepOutcome;
      try {
        o = await this.engine.execute(step, { ...this.context(h, stepBudgetMs(step, guards), h.signal), ...(guards !== undefined ? { guards } : {}), ...(dialogPolicy !== undefined ? { dialogPolicy } : {}) });
      } catch (err) { // no usable page
        stoppedAt = i;
        error = messageOf(err);
        break;
      }
      await this.sameBrowser(h, o.before.url);
      outcomes.push(o);
      endedAt.push(Date.now());
      h.did++;
      h.lastUrl = o.after.url;
      if (o.status !== 'skipped') for (const k of ranKeysOf(step.id, o)) h.ran.add(k);
      if (o.status === 'fail' && c.continueOnFailure !== true) { stoppedAt = i + 1 < c.steps.length ? i : undefined; break; }
    }
    const last = outcomes.at(-1);
    const moved = last !== undefined && outcomes[0]!.before.route !== last.after.route;
    const when = c.picture ?? 'auto';
    const picture = when === 'always' || (when === 'auto' && (moved || error !== undefined || outcomes.some((o) => o.status === 'fail')));
    const seen = await this.look(h, c, { picture, reuse: true, last, ...(c.suggestChecks === true && last !== undefined ? { touched: touchedOn(last.after.route, outcomes) } : {}) });
    return { outcomes: outcomes.map((o, i) => sent(o, [visitTo(o.after.snapshot, endedAt[i]!, h.words)])), ...(stoppedAt !== undefined ? { stoppedAt } : {}), ...(error !== undefined ? { error } : {}), ...seen };
  }

  private async inspect(h: Open, c: SessionCommandOf<'inspect'>): Promise<Body<'inspect'>> {
    const { driver } = h.browser;
    if (driver.inspect === undefined) throw new Failure('unsupported_action', 'this browser cannot inspect an element');
    if (c.verb === 'attr' && c.attr === undefined) throw new Failure('invalid_step', 'verb attr needs attr, the attribute name');
    const t = resolveInspectTarget(c.verb, c.target, await driver.snapshot());
    if (!t.ok) throw new Failure('invalid_step', t.message);
    // A page may keep what was typed in the `value` attribute too, which the driver reads like any other.
    if (c.verb === 'value' || c.verb === 'text' || c.verb === 'attr') {
      const secret = await secretFieldReason(driver, t.ref);
      if (secret !== undefined && (c.verb !== 'attr' || !/^(type|autocomplete|name|id|placeholder|class|aria-[a-z]+)$/i.test(c.attr ?? ''))) throw new Failure('sensitive_field', `this is ${secret}, so what is in it is not read`);
    }
    try {
      const name = c.verb === 'attr' ? c.attr : c.verb === 'styles' && c.props !== undefined && c.props.length > 0 ? c.props.join(',') : undefined;
      const r = await driver.inspect({ what: c.verb, target: t.ref, ...(name !== undefined ? { name } : {}) });
      return { verb: c.verb, value: r.value, truncated: r.truncated };
    } catch (err) {
      throw new Failure('invalid_step', messageOf(err));
    }
  }

  private async emulate(h: Open, c: SessionCommandOf<'emulate'>): Promise<Body<'emulate'>> {
    const { driver } = h.browser;
    const applied: string[] = [];
    let size: { width: number; height: number } | undefined;
    const notApplied: Body<'emulate'>['notApplied'] = [];
    const failedAs = (setting: string, err: unknown): void => { notApplied.push({ setting, reason: messageOf(err) }); };
    const settingOf = (text: string): string => MEDIA_KEYS.find((k) => text.startsWith(k)) ?? 'emulation';
    if (c.device !== undefined) {
      try {
        if (driver.setDevice === undefined) throw new Error('this browser cannot change its device');
        const v = await driver.setDevice(c.device);
        size = { width: v.width, height: v.height };
        applied.push('device');
        for (const n of v.notes ?? []) failedAs('device', n);
      } catch (err) { failedAs('device', err); }
    }
    const settings: EmulationSettings = c.settings ?? {};
    const asked = Object.keys(settings);
    if (asked.length > 0) {
      try {
        if (driver.setEmulation === undefined) throw new Error('this browser cannot change that during a session');
        const r = await driver.setEmulation(settings);
        applied.push(...r.applied.map(settingOf));
        for (const u of r.unsupported) failedAs(settingOf(u), u);
      } catch (err) { for (const k of asked) failedAs(k, err); }
    }
    const reload = applied.includes('device') && c.reload !== false;
    if (reload) {
      try { await driver.open((await driver.snapshot()).url); } catch (err) { failedAs('reload', err); }
    }
    return { applied, notApplied, ...(size !== undefined ? { viewport: size } : {}), ...(await this.look(h, {}, { picture: false, moved: reload, device: c.device !== undefined })) };
  }

  // ---------------------------------------------------------------- what the page looks like now

  private context(h: Open, budgetMs: number, signal: AbortSignal): StepContext {
    const b = h.browser;
    // To the step engine, open writes are scoped ones whose list is everything on the target (`writePolicyOf` in mode `open`): each is allowed, and each is in the outcome.
    return {
      driver: b.driver, baseUrl: h.job.target.baseUrl, allowedOrigins: b.allowedOrigins, templates: h.templates, writes: h.openWrites || h.job.safety.writes !== 'none' ? 'scoped' : 'none', writePolicy: b.writePolicy,
      capture: h.job.capture === 'light' ? 'light' : 'full', ranSteps: new Set(h.ran), deadline: Date.now() + budgetMs, signal, browserWords: true,
    };
  }

  /** A browser that died is started again by the next command, empty and not signed in. That is not this session: a blank page where there was one says so. */
  private async sameBrowser(h: Open, url: string): Promise<void> {
    if (isBlank(url) && h.lastUrl !== undefined && !isBlank(h.lastUrl)) await this.finish(h, 'lost');
    if (h.end !== undefined) throw new Failure(h.end.code, h.end.message);
  }

  /** The page, the story, the extras and the picture that end an answer. A page that cannot be read is said so, beside whatever else the command did. */
  private async look(h: Open, c: Look, o: { picture: boolean; reuse?: boolean; moved?: boolean; opened?: boolean; device?: boolean; last?: StepOutcome | undefined; touched?: TouchedTarget[] }): Promise<Pick<Body<'open'>, 'visits'> & Seen> {
    const { driver, fence } = h.browser;
    if (c.ran !== undefined) h.ran = new Set(c.ran);
    let seen: Pick<Body<'open'>, 'visits'> & Seen;
    try {
      const viewport = o.device === true ? await driver.viewport?.().catch(() => undefined) : undefined;
      const { state, screen } = await this.engine.observe(this.context(h, READ_MS, h.abort.signal), {
        ...(c.detail !== undefined ? { detail: c.detail } : {}), ...(c.extras?.includes('text') ? { text: true } : {}), ...(c.extras?.includes('elements') ? { elements: true } : {}),
        ...(o.reuse === true ? { reuseMs: REUSE_MS } : {}), ...(viewport !== undefined ? { viewport: { width: viewport.width, height: viewport.height } } : {}),
      });
      if (o.moved !== true) await this.sameBrowser(h, state.url);
      h.lastUrl = state.url;
      const { screenshotId: _none, ...shown } = screen;
      const extras = await readExtras(driver, state.snapshot, c.extras, messageOf);
      const proposed = o.touched !== undefined ? await proposeLayoutChecks(driver, state.snapshot, o.touched).catch(() => []) : []; // a courtesy: a page that cannot be measured proposes nothing
      seen = {
        ...(o.opened === true ? { visits: [visitTo(state.snapshot, Date.now(), h.words)] } : {}),
        screen: { ...shown, ...extras, ...(proposed.length > 0 ? { proposedChecks: proposed } : {}) },
        ...(c.story !== undefined ? { story: evaluateStory(c.story, state, { ranSteps: h.ran, templates: h.templates, ...(o.last?.observation !== undefined ? { observation: o.last.observation } : {}) }) } : {}),
        ...(o.picture || c.extras?.includes('screenshot') ? await pictureOf(driver, state.snapshot) : {}),
      };
    } catch (err) {
      if (err instanceof Failure) throw err;
      seen = { screenError: messageOf(err) };
    }
    const refused = fence.takeRefused();
    return { ...seen, ...(refused.length > 0 ? { refused } : {}) };
  }
}

/** What the steps that ended on this page touched: a same-named element of another page is not it. */
const touchedOn = (route: string, outcomes: StepOutcome[]): TouchedTarget[] => outcomes.flatMap((x, stepIndex) => (x.status === 'pass' && x.recordable.targetName !== undefined && x.after.route === route
  ? [{ stepIndex, target: { targetName: x.recordable.targetName, ...(x.recordable.locator !== undefined ? { locator: x.recordable.locator } : {}) } }] : []));

const answered = (c: { jobId: string; commandId: string }): { contract: typeof CONTRACT_VERSION; jobId: string; commandId: string; at: number } =>
  ({ contract: CONTRACT_VERSION, jobId: c.jobId, commandId: c.commandId, at: Date.now() });
const failed = (c: { jobId: string; commandId: string }, code: SessionErrorCode, message: string): SessionAnswer => ({ ...answered(c), ok: false, code, message });

const sent = (o: StepOutcome, visits: SessionStepOutcome['visits']): SessionStepOutcome => {
  const { before, after, observation, ...rest } = o;
  return { ...rest, before: pageOf(before.snapshot), after: pageOf(after.snapshot), visits, ...(observation !== undefined ? { observation: reported(observation) } : {}) };
};

async function pictureOf(driver: BrowserDriver, snapshot: A11ySnapshot): Promise<Pick<Seen, 'picture' | 'pictureError' | 'look'>> {
  const taken = await takePicture(driver, snapshot, { boxes: true });
  if ('error' in taken) return { pictureError: taken.error };
  const { bytes, contentType, width, height } = taken.image;
  if (bytes.byteLength > SESSION_LIMITS.pictureBytes) return { pictureError: `the picture is larger than ${String(SESSION_LIMITS.pictureBytes)} bytes` };
  return {
    picture: {
      contentType, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength, data: Buffer.from(bytes).toString('base64'),
      ...(width !== undefined && height !== undefined ? { image: { width, height } } : {}),
      ...(taken.boxes ? { boxes: taken.boxes.byIdentity, viewport: taken.boxes.viewport, hidden: taken.boxes.hidden } : {}),
    },
    ...(await lookAt(driver)),
  };
}
