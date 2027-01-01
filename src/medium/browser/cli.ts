import { NoElementError, RunnerSaid } from '../../core/runner-said.js';
import { execFile } from 'node:child_process';
import type { ClosedReason, ReviewBatchOptions } from '../../core/driver.js';
import { crowdedAt, type Load } from '../../core/load.js';
import { isPasswordProbe } from './focused-field.js';
import { tmpdir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

export class AgentBrowserError extends Error {
  constructor(public readonly cliError: string) {
    super(`agent-browser error: ${cliError}`);
    this.name = 'AgentBrowserError';
  }
}

/** Thrown, before anything is spawned, for a verb or flag outside the allowlist. */
export class AgentBrowserRefusedError extends Error {
  constructor(public readonly what: string) {
    super(`agent-browser refused: ${what}`);
    this.name = 'AgentBrowserRefusedError';
  }
}

/** Thrown when a command ran past its timeout; the process was killed. */
export class AgentBrowserTimeoutError extends Error {
  constructor(public readonly verb: string, public readonly timeoutMs: number) {
    super(`agent-browser '${verb}' timed out after ${String(timeoutMs)} ms`);
    this.name = 'AgentBrowserTimeoutError';
  }
}

/** Thrown when agent-browser answered with something that is no answer. It can be the page's own text, so none of it is quoted. */
export class UnparseableOutputError extends Error {
  constructor(length: number) {
    super(`agent-browser produced unparseable output (${String(length)} characters)`);
    this.name = 'UnparseableOutputError';
  }
}

/** Thrown when agent-browser itself could not be run: it is not there, or may not be run. */
export class AgentBrowserNotStartedError extends Error {
  constructor(public readonly code: string) {
    super(`agent-browser could not be run (${code})`);
    this.name = 'AgentBrowserNotStartedError';
  }
}

/**
 * Thrown for a command that was cut short, or never run, because the browser was closed on purpose: by `close_session` pre-empting a call that was
 * stuck, or by the watchdog. The message starts with the reason code so a failed step names it.
 */
export class BrowserClosedError extends Error {
  constructor(public readonly reason: ClosedReason, detail?: string) {
    super(`${reason}: ${detail ?? (reason === 'cancelled_by_close' ? 'the browser was closed while this call was running' : reason === 'guard_lost' ? 'the browser went away, or Hoʻike could no longer see what it sends, so it was closed' : 'the browser was closed')}`);
    this.name = 'BrowserClosedError';
  }
}

/**
 * A command did not answer within the watchdog's time and the browser had to be closed. `load`: how busy this computer was when the command stalled, where that may
 * be told.
 */
export abstract class BrowserStuckError extends BrowserClosedError {
  constructor(reason: ClosedReason, public readonly verb: string, public readonly waitedMs: number, what: string, public readonly load?: Load) {
    const busy = load !== undefined ? crowdedAt(load) : undefined;
    super(reason, `'${verb}' did not answer in ${String(Math.round(waitedMs / 1000))} s: ${what}, so the browser was closed${busy !== undefined ? `. ${busy}` : ''}`);
  }
}

/** The runner saw a native dialog of that page: the shim reported one, or the browser had one to dismiss. */
export class NativeDialogUnhandledError extends BrowserStuckError {
  constructor(verb: string, waitedMs: number, load?: Load) {
    super('native_dialog_unhandled', verb, waitedMs, 'the page had raised a native dialog', load);
    this.name = 'NativeDialogUnhandledError';
  }
}

/** Nothing says why: a page that hangs, a computer too busy for it, or a dialog nobody can see from outside (the daemon answers nothing while one holds it). */
export class PageNotAnsweringError extends BrowserStuckError {
  constructor(verb: string, waitedMs: number, load?: Load) {
    super('page_not_answering', verb, waitedMs, 'the page stopped answering', load);
    this.name = 'PageNotAnsweringError';
  }
}

/**
 * agent-browser opens a stream port for every session: any program on the computer can read the page's unscrubbed frames from it, and send input. Thrown when it could not
 * be shown closed, and then the browser is not used.
 */
export class StreamNotClosedError extends RunnerSaid {
  constructor(cause?: unknown) {
    super('The browser was not used, because Hoʻike could not close the port that agent-browser opens to stream the page. Other programs on that computer could watch the page through it.');
    this.name = 'StreamNotClosedError';
    this.cause = cause;
  }
}

/** What `stream disable` answers when there is no stream: the port is closed already. */
const NO_STREAM = 'Streaming is not enabled for this session';

export type { ReviewBatchOptions };

export interface ExecResult {
  stdout: string;
  exitCode: number;
  /** True when the process was killed for running past its timeout. */
  timedOut?: boolean;
  /** The process never started: the system's code for why (`ENOENT`: there is no such program). */
  notStarted?: string;
  /** True when the process was killed because the caller's `signal` fired (a browser that was closed on purpose). */
  aborted?: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
  /** The child's whole environment (already scrubbed). */
  env: NodeJS.ProcessEnv;
  /** Text written to the child's standard input (a batch lists its commands there). */
  input?: string;
  /** Kills the child when it fires; the result says `aborted`. */
  signal?: AbortSignal;
}

export type ExecFn = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** One command of a batch: its data, or why it failed. */
export type BatchItem = { ok: true; data: unknown } | { ok: false; error: string };

export interface CliRunner {
  run<T = unknown>(args: string[]): Promise<T>;
  /**
   * Optional: several commands in ONE agent-browser process, in order, each answering on its own (`batch`). Starting the process
   * costs about 220 ms and a command inside a batch a few ms, so a step that needs four reads asks for them together.
   * A command that fails does not stop the ones after it (unless `bail`); the answer says which failed.
   */
  batch?(commands: string[][], opts?: { bail?: boolean }): Promise<BatchItem[]>;
  /**
   * Optional: Hoʻike's own review batch: a page program, a pause and a screenshot to a file in the batch's own temp directory, in one
   * process. It is checked against that one short list (`assertReviewBatchCommand`), not against the raw list, which refuses a screenshot to a path because an
   * agent must not write files on the pod. Only code that holds the CLI can call it; an agent's `raw` and `script` steps cannot.
   */
  reviewBatch?(commands: string[][], opts?: ReviewBatchOptions): Promise<BatchItem[]>;
  /** Optional (a fake has no stream): closes the session's stream port, or throws `StreamNotClosedError`. The driver calls it once its Chrome has started. */
  closeStream?(): Promise<void>;
}

/**
 * What a batch of Hoʻike's own commands needs on top of the watchdog's stall time: each pause as long as it is, a screenshot (a viewport at the device's pixel ratio, on a 2-CPU
 * pod) 4 s, a page program 6 s (the measurement bundle's time box and the checks around it). Any other command 1 s.
 */
export function batchAllowanceMs(commands: readonly string[][]): number {
  let ms = 0;
  for (const c of commands) {
    if (c[0] === 'wait') ms += Math.max(0, Number(c[1]) || 0);
    else if (c[0] === 'screenshot') ms += 4_000;
    else if (c[0] === 'eval') ms += 6_000;
    else ms += 1_000;
  }
  return ms;
}

function exitCodeFromError(err: NodeJS.ErrnoException | null): number {
  if (!err) return 0;
  return typeof err.code === 'number' ? err.code : 1;
}

export const defaultExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { maxBuffer: 64 * 1024 * 1024, ...(opts ? { timeout: opts.timeoutMs, killSignal: 'SIGKILL' as const, env: opts.env, ...(opts.signal !== undefined ? { signal: opts.signal } : {}) } : {}) },
      (err, stdout) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; name?: string }) | null;
        const notStarted = e?.syscall?.startsWith('spawn') === true && typeof e.code === 'string' ? e.code : undefined;
        const aborted = e !== null && (e.code === 'ABORT_ERR' || e.name === 'AbortError');
        resolve({ stdout: stdout ?? '', exitCode: exitCodeFromError(e), ...(notStarted !== undefined ? { notStarted } : {}), ...(aborted ? { aborted: true as const } : e?.killed === true && opts ? { timedOut: true } : {}) });
      },
    );
    // A child that exits before it reads its input must not take this process down with an EPIPE.
    child.stdin?.on('error', () => undefined);
    if (opts?.input !== undefined) child.stdin?.end(opts.input);
  });

/** Per-command timeout when none is given. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * The first verbs Hoʻike uses. Everything else is refused, including agent-browser's `chat` (an LLM client: Hoʻike
 * calls no model), `dashboard`, `inspect`, `stream`, `connect`, `auth`, `record`, `upload`, `download`, `clipboard`,
 * `install` and `batch`.
 */
export const ALLOWED_VERBS: ReadonlySet<string> = new Set([
  'open', 'close', 'snapshot', 'get', 'click', 'hover', 'type', 'fill', 'press', 'select', 'scroll', 'back', 'forward',
  'check', 'uncheck', 'focus', 'screenshot', 'console', 'errors', 'network', 'set', 'cookies', 'storage', 'find', 'is',
  // run page script: only when the CLI allows it (adapters), apart from the fixed viewport probe below
  'eval', 'wait',
  // the driver's own tab list and close, for the origin guard (no event kind maps to it)
  'tab',
]);

/** Verbs that run page JavaScript. Refused unless the CLI was built with `allowEval`. */
const SCRIPT_VERBS: ReadonlySet<string> = new Set(['eval', 'wait']);

/** The one script the driver itself evaluates (viewport size); allowed even without `allowEval`. */
export const VIEWPORT_PROBE = '[innerWidth, innerHeight]';

const PROBE_HEAD = '((allowed, inFrame) => { const ok = (w) => { let o; try { o = w.location.origin; } catch (e) { o = undefined; } for (let i = 0; i < allowed.length; i++) if (o === allowed[i]) return; throw new Error("hoike: not an allowed origin"); }; let w = window; ok(w); while (w.parent !== w) { w = w.parent; ok(w); } if (inFrame) { const walk = (f) => { ok(f); for (let i = 0; i < f.frames.length; i++) walk(f.frames[i]); }; walk(w); } return true; })(';

/**
 * The script the driver runs just before it types a secret, in the same batch (`typePrivately`): it throws unless the document it runs in and every one above it are on one of
 * `origins`, and with `inFrame` every frame on the page too. A frame of another origin cannot be read, so it throws. Allowed without `allowEval`: it is made here, and
 * `isOriginProbe` lets through only this script with a list of plain origins in it.
 */
export function originProbe(origins: readonly string[], inFrame: boolean): string {
  return `${PROBE_HEAD}${JSON.stringify(origins)}, ${inFrame ? 'true' : 'false'})`;
}

const PLAIN_ORIGIN = /^https?:\/\/[A-Za-z0-9.:[\]-]+$/;
export function isOriginProbe(script: string): boolean {
  if (!script.startsWith(PROBE_HEAD)) return false;
  const m = /^(\[.*\]), (true|false)\)$/.exec(script.slice(PROBE_HEAD.length));
  if (m === null) return false;
  try {
    const list = JSON.parse(m[1]!) as unknown;
    return Array.isArray(list) && list.every((o) => typeof o === 'string' && PLAIN_ORIGIN.test(o)) && originProbe(list as string[], m[2] === 'true') === script;
  } catch {
    return false;
  }
}

/**
 * Flags refused anywhere in an argument list, in `--flag` and `--flag=value` forms. agent-browser reads global flags
 * from any position, so a typed payload such as `--session-name x` would otherwise change how the CLI runs.
 */
export const DENIED_FLAGS: readonly string[] = [
  '--model', '--provider', '-p', '--cdp', '--auto-connect', '--profile', '--state', '--session-name',
  '--session', '--executable-path', '--extension', '--args', '--init-script', '--proxy', '--proxy-bypass', '--engine',
  '--config', '--action-policy', '--allow-file-access', '--download-path', '--screenshot-dir', '--device',
  // New since 0.27.0. Each names another set of sessions, saves or restores a signed-in one, starts the browser again another way, changes what it trusts, or changes how it answers.
  '--namespace', '--restore', '--restore-save', '--restore-check-url', '--restore-check-text', '--restore-check-fn', '--relaunch', '--cdp-headers', '--ca-cert', '--no-ca-cert', '--use-system-ca',
  '--capabilities', '--capture', '--observe', '--enable', '--webgpu', '--no-webmcp', '--no-auto-dialog', '--confirm-actions', '--confirm-interactive', '--idle-timeout', '--max-sessions', '--max-output',
  '--pin-tab', '--no-pin-tab', '--content-boundaries', '--input-mode', '--screenshot-format', '--screenshot-quality',
];

/**
 * The only settings of agent-browser's own that its commands inherit: where Chrome is, what it may open and trust, where the daemon keeps its files and when it ends, and how to look into a problem. Any
 * other `AGENT_BROWSER_*` variable is taken out, one a later version brings included: they turn on state files, profiles, other browsers, plugins, extensions, init scripts or a proxy, open file access,
 * or change what an answer looks like. The pod does not set them; if it ever does, a session must not inherit them.
 */
const KEPT_SETTINGS: ReadonlySet<string> = new Set([
  'AGENT_BROWSER_EXECUTABLE_PATH', 'AGENT_BROWSER_ALLOWED_DOMAINS', 'AGENT_BROWSER_CA_CERT', 'AGENT_BROWSER_USE_SYSTEM_CA', 'AGENT_BROWSER_IGNORE_HTTPS_ERRORS',
  'AGENT_BROWSER_SOCKET_DIR', 'AGENT_BROWSER_IDLE_TIMEOUT_MS', 'AGENT_BROWSER_USER_AGENT', 'AGENT_BROWSER_HEADED', 'AGENT_BROWSER_NO_XVFB', 'AGENT_BROWSER_DEBUG',
]);

/**
 * On every command: no lookup of Chrome's known faults on an outside site, and none of the browser's own tools offered to pages (WebMCP), which people's Chrome does not have.
 */
const FIXED_SETTINGS = { AGENT_BROWSER_NO_VERSION_CHECK: '1', AGENT_BROWSER_NO_WEBMCP: '1' } as const;

/** The environment passed to agent-browser: `base` with only the settings above of its own, and without `AI_GATEWAY_*`. */
export function scrubbedEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = {} as NodeJS.ProcessEnv; // the dashboard's Next types ask for NODE_ENV
  for (const [k, v] of Object.entries(base)) {
    if ((k.startsWith('AGENT_BROWSER_') && !KEPT_SETTINGS.has(k)) || k.startsWith('AI_GATEWAY_')) continue;
    if (k === 'AGENT_BROWSER_ALLOWED_DOMAINS' && v?.trim() === '') continue; // an empty list is an error since 0.44.0, and meant no list before
    out[k] = v;
  }
  return out;
}

/**
 * Chrome gives a sandboxed frame a process of its own, and starts one whose page is written in its `srcdoc` without asking anybody who watches (159): its first script runs before the network guard is
 * told of it. Kept in the process of the page around it, it gets the init script as every other frame of that page does. The page can't tell. `Translate` is what agent-browser turns off itself,
 * and of two such lists Chrome takes the last.
 */
const CHROME_ARGS = '--disable-features=Translate,IsolateSandboxedIframes';

/**
 * The browser launch settings that send all of Chrome's traffic through the egress proxy, from `HOIKE_EGRESS_PROXY` in
 * `base`. Empty when it is not set. Added after the scrub, so nothing the pod or a caller sets can replace them, and on every command of a
 * session: agent-browser reads them when the browser starts, which is whichever command comes first (an adapter's included).
 * - `<-loopback>` takes away Chrome's built-in bypass for localhost and 127.0.0.1, so those go through the proxy too, which refuses them;
 * - WebRTC may use only proxied UDP, which is none, so a page cannot reach an address over WebRTC behind the proxy's back.
 * A value that is not a proxy URL throws, so a misconfigured deployment opens no browser at all rather than one that goes direct.
 */
export function egressLaunchEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const proxy = base['HOIKE_EGRESS_PROXY']?.trim();
  if (proxy === undefined || proxy === '') return {};
  let u: URL | undefined;
  try {
    u = new URL(proxy);
  } catch {
    u = undefined;
  }
  if (u === undefined || !['http:', 'https:', 'socks5:'].includes(u.protocol) || u.hostname === '') {
    throw new Error('HOIKE_EGRESS_PROXY is not a proxy URL (http://host:port), so no browser is started');
  }
  return {
    AGENT_BROWSER_PROXY: proxy,
    AGENT_BROWSER_PROXY_BYPASS: '<-loopback>',
    AGENT_BROWSER_ARGS: `${CHROME_ARGS}\n--force-webrtc-ip-handling-policy=disable_non_proxied_udp`,
  };
}

const POINTER_FLAGS = ['--human', '--button', '--modifiers'] as const;
const HEADERS = ['--headers'] as const;
/**
 * The flags a command may have, by its verb: those of the command itself in agent-browser 0.45.1. Every other flag is refused by its name, one a later version brings included: agent-browser
 * takes its own flags anywhere on a line, and one that says how the browser starts (`--smooth-scrolling`, `--ignore-https-errors`) starts another, which has no network guard.
 */
const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  open: HEADERS, goto: HEADERS, navigate: HEADERS,
  click: [...POINTER_FLAGS, '--new-tab'], dblclick: POINTER_FLAGS, drag: ['--human'], mouse: ['--human', '--duration', '--steps', '--seed'],
  type: ['--clear', '--delay'], select: ['--by'], scroll: ['--selector', '-s'], find: ['--exact', '--name'],
  wait: ['--timeout', '--state', '--url', '-u', '--load', '-l', '--fn', '-f', '--text', '-t'],
  screenshot: ['--full', '-f', '--if-changed', '--threshold', '--annotate'],
  snapshot: ['--interactive', '-i', '--compact', '-c', '--cursor', '-C', '--urls', '-u', '--depth', '-d', '--selector', '-s', '--delta', '--full'],
  eval: ['--base64', '-b'],
  network: ['--abort', '--body', '--allow-origin', '--resource-type', '--resource-types', '--clear', '--filter', '--type', '--method', '--status'],
  cookies: ['--url', '--domain', '--path', '--http-only', '--httpOnly', '--secure', '--same-site', '--sameSite', '--expires'],
  tab: ['--label'], console: ['--clear'], errors: ['--clear'],
  a11y: ['--tags', '--selector', '-s'], react: ['--raw-json', '--only-dynamic'],
  diff: ['--selector', '-s', '--compact', '-c', '--interactive', '-i', '--urls', '-u', '--depth', '-d', '--threshold', '-t', '--full', '-f', '--screenshot', '--wait-until'],
};
/** Commands whose last words are text a person may start with a dash. After `--`, which agent-browser takes for the end of the flags, they are only that. `keyboard` has its subcommand first. */
const TEXT_AFTER_DASHES: ReadonlySet<string> = new Set(['fill', 'type', 'select', 'keyboard']);
/** The states `wait <selector> --state` knows. The same flag anywhere else names a file with a saved sign-in. */
const WAIT_STATES: ReadonlySet<string> = new Set(['visible', 'hidden', 'attached', 'detached']);
/** The one flag of a page command that agent-browser reads as `--flag=value` too. */
const joined = (verb: string, a: string): boolean => verb === 'select' && a.startsWith('--by=');

const flagsOf = (verb: string): readonly string[] => (Object.hasOwn(COMMAND_FLAGS, verb) ? COMMAND_FLAGS[verb]! : []);

/** The first flag of a raw command that is not on its list. A negative number and words that only begin with a dash (`- item`) are no flags. */
function unknownRawFlag(args: readonly string[]): string | undefined {
  const verb = args[0]!;
  const known = flagsOf(verb);
  for (const [i, a] of args.entries()) {
    if (a === '--' && i >= 2 && TEXT_AFTER_DASHES.has(verb)) return undefined;
    if ((a === '--' || /^--?[a-z]/i.test(a)) && a !== '--json' && !known.includes(a) && !joined(verb, a)) return a.split('=')[0]!.slice(0, 60);
  }
  return undefined;
}

/** Throws AgentBrowserRefusedError unless `args` is a verb Hoʻike uses with no denied flag. */
export function assertAllowedArgs(args: readonly string[], opts: { allowEval: boolean }): void {
  const verb = args[0];
  if (verb === undefined || verb.startsWith('-')) throw new AgentBrowserRefusedError(`'${verb ?? ''}' is not a command`);
  if (!ALLOWED_VERBS.has(verb)) throw new AgentBrowserRefusedError(`the '${verb}' command is not allowed`);
  for (const [i, a] of args.entries()) {
    if (a === '--' && i >= 2 && TEXT_AFTER_DASHES.has(verb)) break;
    const flag = a.split('=')[0]!;
    // A cookie's value may start with a dash: only what reads as a whole flag is one.
    if (a.startsWith('-') && (DENIED_FLAGS.includes(flag) || (/^--[a-z][a-z-]*$/i.test(flag) && flag !== '--json' && !flagsOf(verb).includes(flag)))) throw new AgentBrowserRefusedError(`the '${flag}' flag is not allowed`);
  }
  if (SCRIPT_VERBS.has(verb) && !opts.allowEval && !(verb === 'eval' && args.length === 2 && (args[1] === VIEWPORT_PROBE || isOriginProbe(args[1]!) || isPasswordProbe(args[1]!)))) {
    throw new AgentBrowserRefusedError(`'${verb}' runs page script and is only allowed from adapter code`);
  }
}

/**
 * Verbs the `raw` escape hatch still refuses: the LLM client, anything that connects to another
 * browser or starts a server, commands that read or write files on the pod, commands about other sessions, `batch`
 * (its inner commands cannot be checked), and `close` (end a session with close_session).
 */
export const RAW_REFUSED_VERBS: ReadonlySet<string> = new Set([
  'chat', 'connect', 'dashboard', 'stream', 'auth', 'install', 'upgrade', 'doctor', 'skills', 'profiles', 'batch',
  'upload', 'download', 'pdf', 'record', 'trace', 'profiler', 'session', 'confirm', 'deny', 'close', 'state', 'clipboard',
  // `quit` and `exit` are aliases of `close`; `inspect` opens DevTools, which exposes the browser to a debugging port.
  'quit', 'exit', 'inspect',
  // An init script outlives its step and would run inside Hoʻike's own close-time teardown page, where the fixture calls hold the an identity provider
  // token in page memory. A script that runs once (`eval`) stays under the escape hatch's rules.
  'addinitscript',
  // New since 0.27.0: `read` fetches an address outside the browser, past its rules; `flow` sends saved requests again the same way; `poppy` joins a call; `plugin` installs and runs other people's
  // programs; `mcp` starts a server; `webmcp` reads a file from this computer into a page's own tool.
  'read', 'flow', 'poppy', 'plugin', 'plugins', 'mcp', 'webmcp',
  // The same for the other end: `removeinitscript <id>` takes a registered init script out again, which would silently remove the request guard.
  'removeinitscript',
]);

/**
 * Why a raw command is refused, or undefined when it is allowed. The one list of what `raw` may not do: the driver
 * enforces it (`assertRawAllowed`) and the step executor asks it first (src/steps/raw.ts), so the two cannot drift.
 */
export function rawRefusal(args: readonly string[]): string | undefined {
  const verb = args[0];
  if (verb === undefined || verb.startsWith('-')) return `'${verb ?? ''}' is not a command`;
  if (RAW_REFUSED_VERBS.has(verb)) return `the '${verb}' command is not available through raw`;
  const flag = unknownRawFlag(args);
  if (flag !== undefined) return `the '${flag}' flag is not available through raw${TEXT_AFTER_DASHES.has(verb) ? ' (for text that starts with a dash, put -- before the text)' : ''}`;
  if (verb === 'wait' && args.some((a, i) => a === '--state' && !WAIT_STATES.has(args[i + 1] ?? ''))) return `raw wait --state takes ${[...WAIT_STATES].join(', ')}`;
  // `screenshot <path>` and `cookies set --curl <file>` touch files on the pod; the typed screenshot capability covers images.
  if (verb === 'screenshot' && args.some((a, i) => i > 0 && !a.startsWith('-') && args[i - 1] !== '--threshold')) return 'raw screenshot cannot write to a path; use the screenshot capability';
  if (verb === 'network') {
    // A HAR holds every header and cookie, including the sign-in session's: it is never written to the pod's disk.
    // Read the traffic with `network requests` or the network capability, which keep headers and cookies out.
    if (args[1] === 'har') return 'raw network har would write every request header and cookie to a file on the pod; use network requests or the network capability';
    // The blocked routes (billing, invitation and broadcast email) protect people outside the test, so they cannot be lifted.
    if (args[1] === 'unroute') return 'raw network unroute would lift the routes that block billing and outbound email, which protect people outside the test';
  }
  return undefined;
}

/** Throws AgentBrowserRefusedError for a raw command that is refused. Anything else is allowed. */
export function assertRawAllowed(args: readonly string[]): void {
  const why = rawRefusal(args);
  if (why !== undefined) throw new AgentBrowserRefusedError(why);
}

/** The prefix of the temp directory a review batch's screenshots go to (`review-batch.ts` makes it with `mkdtemp`). */
export const REVIEW_BATCH_DIR_PREFIX = 'hoike-review-';

/**
 * What Hoʻike's own review batch may run, and nothing else: `eval <script>`, `wait <ms>` and `screenshot <path>` where the path is a
 * `.png` inside a `hoike-review-` directory under the pod's temp directory. No flag, no other verb, no other path, so this is not a way round the raw list for an
 * agent: `raw` and `batch` through `raw` stay refused, and the one thing this allows that raw does not (a screenshot written to disk) can only land in the batch's own directory.
 */
export function assertReviewBatchCommand(args: readonly string[]): void {
  const verb = args[0];
  const refuse = (why: string): never => { throw new AgentBrowserRefusedError(`the review batch does not allow ${why}`); };
  if (verb === 'eval') {
    if (args.length !== 2 || typeof args[1] !== 'string' || args[1].trim() === '' || args[1].startsWith('-')) refuse("'eval' with anything but one script");
    return;
  }
  if (verb === 'wait') {
    if (args.length !== 2 || !/^\d{1,5}$/.test(args[1] ?? '')) refuse("'wait' with anything but a number of milliseconds");
    return;
  }
  if (verb === 'screenshot') {
    const path = args[1] ?? '';
    const root = join(tmpdir(), REVIEW_BATCH_DIR_PREFIX);
    // `<tmpdir>/hoike-review-<6 random characters>/shot-<n>.png`: the directory `mkdtemp` makes and the name `review-batch.ts` gives, exactly.
    const ok = args.length === 2 && isAbsolute(path) && normalize(path) === path && path.startsWith(root) && /^[A-Za-z0-9]{6}\/shot-\d{1,3}\.png$/.test(path.slice(root.length));
    if (!ok) refuse("a screenshot anywhere but into the review batch's own directory");
    return;
  }
  refuse(`'${verb ?? ''}'`);
}

/**
 * What the command lines of ONE browser session share: whether the browser was closed on purpose (after which no command runs, because a command for a
 * session that has no browser would start a new one: a command line that has the init script would still start a browser, with none of what the session had, the
 * sign-in, the device and the routes, and a command line that has no init script, such as an adapter's, would start one with no request guard and no dialog shim
 * either), and the commands in flight, which a forced close kills so the calls waiting on them settle at once.
 */
export class SessionControl {
  private shut: { reason: BrowserClosedError['reason'] } | undefined;
  private readonly inflight = new Set<AbortController>();

  get closed(): { reason: BrowserClosedError['reason'] } | undefined {
    return this.shut;
  }

  /** Marks the session closed on purpose and kills every command in flight. Returns how many it killed. */
  shutDown(reason: BrowserClosedError['reason']): number {
    this.shut = this.shut ?? { reason };
    const n = this.inflight.size;
    for (const c of [...this.inflight]) c.abort();
    return n;
  }

  /** Registers one command. Throws when the session is closed; `done` releases it. */
  track(): { signal: AbortSignal; done(): void } {
    if (this.shut) throw new BrowserClosedError(this.shut.reason);
    const c = new AbortController();
    this.inflight.add(c);
    return { signal: c.signal, done: () => { this.inflight.delete(c); } };
  }
}

// The controls of the browsers this process made, by session name. An adapter's command line (a fixture's page API, a teardown) is built with a session name and nothing
// else; it finds the session's control here, when it runs, so after a forced close it refuses to run instead of starting a daemon and a Chrome that nothing guards or closes
//. Only a driver made by `createAgentBrowserDriver` registers; a name nobody registered has no control, and its commands run as they always did.
const controls = new Map<string, SessionControl>();
const MAX_REGISTERED = 500;

/** Registers the control of the browser made for `session`. A later browser of the same name replaces it. */
export function registerSessionControl(session: string, control: SessionControl): void {
  controls.delete(session);
  controls.set(session, control);
  // A control that is not shut has nothing to remember once its browser is closed normally; one that is shut must be kept while its session's teardown still runs. Bound it.
  while (controls.size > MAX_REGISTERED) controls.delete(controls.keys().next().value as string);
}

/** Forgets a control whose browser was closed in the ordinary way. A shut one stays: commands for that session must keep being refused. */
export function releaseSessionControl(session: string, control: SessionControl): void {
  if (controls.get(session) === control && control.closed === undefined) controls.delete(session);
}

/** The control a session name was registered with, if any. */
export function sessionControlFor(session: string): SessionControl | undefined {
  return controls.get(session);
}

/**
 * The watchdog for a command that outlives its usual time. After `stallMs` it tries `dialog dismiss` out of band; after `stallMs + graceMs`
 * it asks `onStuck` to close the browser, and the command fails with a BrowserStuckError. On a computer busier than it has processors for, the grace is longer (`graceFor`). Only the verbs listed are watched: a page load, a wait or a
 * script may legitimately take long.
 */
export interface Watchdog {
  stallMs: number;
  graceMs: number;
  verbs: ReadonlySet<string>;
  /** Closes the browser for good (close, then kill). Resolves when it is done; the stuck command's process has been killed by then. */
  onStuck(info: { verb: string; waitedMs: number; reason: ClosedReason }): Promise<void>;
  /** How busy this computer is, asked when a command stalls. Absent: the grace is always `graceMs`. */
  load?(): Load;
  /** False where the numbers may not be told (Hoʻike's own runner): the grace still grows with them. */
  tellLoad?: boolean;
  /** Whether the shim reported a native dialog of the page as it is now. */
  sawDialog?(): boolean;
}

/** The longest grace a busy computer gives a page. */
export const MAX_GRACE_MS = 45_000;

/** The grace at this load: `graceMs` for each piece of work that waits per processor, up to the longest. */
export const graceFor = (graceMs: number, { load, processors }: Load): number =>
  (load > processors ? Math.max(graceMs, Math.min(MAX_GRACE_MS, Math.round(graceMs * (load / processors)))) : graceMs);

/** What `dialog dismiss` answered: true when there was a dialog to dismiss ("No dialog is showing" is a failure). */
function dismissed(res: ExecResult): boolean {
  try { return res.exitCode === 0 && (JSON.parse(res.stdout) as { success?: unknown } | null)?.success === true; } catch { return false; }
}

/** Verbs that normally answer in well under a second, so a command that is still silent after the watchdog's time is held by something the daemon cannot see past. */
export const WATCHED_VERBS: ReadonlySet<string> = new Set([
  'click', 'dblclick', 'hover', 'type', 'fill', 'press', 'select', 'scroll', 'focus', 'check', 'uncheck', 'snapshot', 'get', 'is', 'find', 'screenshot',
  'console', 'errors', 'network', 'set', 'cookies', 'storage', 'tab', 'eval', 'batch',
]);

interface Envelope<T> {
  success: boolean;
  data: T | null;
  error: string | null;
}

/** What stands before agent-browser's own words. */
const HEAD = /^agent-browser (?:error: |exited with exit code \d+: \{(?:"success":false,|"data":null,)*"error":")/;

/** agent-browser's own words in an error's message. From an exit they stand inside the JSON that was printed, perhaps cut short, and are read out of it. */
export function browserWords(message: string): string {
  const head = HEAD.exec(message)?.[0];
  if (head === undefined) return message;
  const rest = message.slice(head.length);
  if (!head.endsWith('"')) return rest;
  try { return JSON.parse(`"${/^(?:[^"\\]|\\.)*/.exec(rest)![0]}"`) as string; } catch { return rest; }
}

/** agent-browser's answer when a target matches nothing. Only at the start of what it said: further on, the words can be the page's. */
const NOT_FOUND = /^(?:Element not found|Unknown ref|no element)\b/i;

/** Whether an error says that the target matches no element. */
export const matchedNothing = (err: unknown): boolean => err instanceof NoElementError || (err instanceof Error && NOT_FOUND.test(browserWords(err.message)));

export class AgentBrowserCli implements CliRunner {
  private readonly session: string;
  private readonly exec: ExecFn;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly allowEval: boolean;
  private readonly policy: 'strict' | 'raw';
  private readonly ownControl: SessionControl | undefined;
  private readonly watchdog: Watchdog | undefined;

  /**
   * `allowEval` (default true) lets `eval` and `wait` through: adapters (sign-in) need them. The browser driver
   * builds its CLI with `allowEval: false`, so nothing a step can do reaches page script (it keeps one fixed probe).
   */
  /** A page script the browser registers for every document of the session (`AGENT_BROWSER_INIT_SCRIPTS`), set by Hoʻike itself and never by a caller. */
  private readonly initScript: string | undefined;

  constructor(opts: {
    session: string; exec?: ExecFn; binary?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; allowEval?: boolean; policy?: 'strict' | 'raw'; initScript?: string;
    /** Shared by every command line of one browser session. */
    control?: SessionControl;
    /** Absent: a command runs until its own timeout. */
    watchdog?: Watchdog;
  }) {
    this.ownControl = opts.control;
    this.watchdog = opts.watchdog;
    this.initScript = opts.initScript;
    this.session = opts.session;
    this.exec = opts.exec ?? defaultExec;
    this.binary = opts.binary ?? 'agent-browser';
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.baseEnv = opts.env ?? process.env;
    this.allowEval = opts.allowEval ?? true;
    // `raw` is the escape hatch: any verb except the refused ones. The default stays the allowlist.
    this.policy = opts.policy ?? 'strict';
  }

  /**
   * The environment of every command of this session. agent-browser reads the init script when the browser STARTS (the first command of a
   * session starts it): a later command cannot add one. So the path is on every command, and
   * only the first has any effect. It is added after the scrub, which removes the same variable from whatever the pod set.
   */
  /** The session's control: the one this command line was given, else the one its session name was registered with (an adapter's command line is given none). */
  private get control(): SessionControl | undefined {
    return this.ownControl ?? controls.get(this.session);
  }

  private get longestGrace(): number {
    const wd = this.watchdog;
    return wd === undefined ? 0 : wd.load !== undefined ? Math.max(MAX_GRACE_MS, wd.graceMs) : wd.graceMs;
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env = { ...scrubbedEnv(this.baseEnv), ...FIXED_SETTINGS, AGENT_BROWSER_ARGS: CHROME_ARGS, ...egressLaunchEnv(this.baseEnv) };
    return this.initScript !== undefined ? { ...env, AGENT_BROWSER_INIT_SCRIPTS: this.initScript } : env;
  }

  private assertAllowed(args: string[]): void {
    if (this.policy === 'raw') assertRawAllowed(args);
    else assertAllowedArgs(args, { allowEval: this.allowEval });
  }

  /**
   * One agent-browser process, tracked so a forced close can kill it, and watched when the watchdog covers its verb. A process killed by the forced close
   * answers `BrowserClosedError`; one the watchdog gave up on answers a `BrowserStuckError`. `watch.stallMs` and `timeoutMs` are for the one command
   * (a review batch is allowed what its commands need); `stallMs: 0` leaves the command unwatched. A watched command's own limit is past the longest grace, so the watchdog ends it.
   */
  private async execWatched(verb: string, full: string[], input?: string, watch: { stallMs?: number; timeoutMs?: number } = {}): Promise<ExecResult> {
    const control = this.control;
    const tracked = control?.track();
    const base = this.watchdog !== undefined && this.watchdog.verbs.has(verb) ? this.watchdog : undefined;
    const stallMs = watch.stallMs ?? base?.stallMs ?? 0;
    const wd = base !== undefined && stallMs > 0 ? base : undefined;
    const timeoutMs = watch.timeoutMs ?? (wd?.load !== undefined ? Math.max(this.timeoutMs, stallMs + this.longestGrace + 5_000) : this.timeoutMs);
    let stuck: BrowserStuckError | undefined;
    let dialog = false;
    let stallTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Immediate | undefined;
    // Set the moment the command has answered. The timers below never act on a command that has: a browser is not closed because a command that already answered had been slow.
    let finished = false;
    const started = Date.now();
    if (wd !== undefined) {
      stallTimer = setTimeout(() => {
        if (finished) return;
        // Layer 2: ask the daemon to dismiss, out of band. It answers nothing while it is inside the stuck command (measured), so this is a chance, not the plan;
        // its own limit keeps it from outliving the grace. It is a command like any other: never after the session was closed (it would start a daemon), and killed with the
        // rest when the session is (a `close_session` inside its window must not find a new daemon behind it).
        const load = wd.load?.();
        const graceMs = load !== undefined ? graceFor(wd.graceMs, load) : wd.graceMs;
        const dismiss = control?.closed === undefined ? control?.track() : undefined;
        if (control === undefined || dismiss !== undefined) {
          void this.exec(this.binary, ['--json', '--session', this.session, 'dialog', 'dismiss'], { timeoutMs: Math.max(1_000, graceMs > wd.graceMs ? graceMs - 500 : Math.min(3_000, graceMs - 500)), env: this.childEnv(), ...(dismiss !== undefined ? { signal: dismiss.signal } : {}) })
            .then((res) => { dialog = dismissed(res); })
            .catch(() => undefined)
            .finally(() => dismiss?.done());
        }
        graceTimer = setTimeout(() => {
          // A command whose process has exited but whose answer has not been read yet looks silent for one more turn of the loop: look again after it.
          settleTimer = setImmediate(() => {
            if (finished) return;
            const Stuck = dialog || wd.sawDialog?.() === true ? NativeDialogUnhandledError : PageNotAnsweringError;
            stuck = new Stuck(verb, Date.now() - started, wd.tellLoad === false ? undefined : load);
            void wd.onStuck({ verb, waitedMs: stuck.waitedMs, reason: stuck.reason }).catch(() => undefined);
          });
        }, graceMs);
      }, stallMs);
    }
    try {
      const res = await this.exec(this.binary, full, { timeoutMs, env: this.childEnv(), ...(input !== undefined ? { input } : {}), ...(tracked !== undefined ? { signal: tracked.signal } : {}) });
      finished = true;
      if (res.aborted === true) {
        if (stuck !== undefined) throw stuck;
        throw new BrowserClosedError(this.control?.closed?.reason ?? 'cancelled_by_close');
      }
      if (res.notStarted !== undefined) throw new AgentBrowserNotStartedError(res.notStarted);
      if (res.timedOut === true) throw new AgentBrowserTimeoutError(verb, timeoutMs);
      return res;
    } finally {
      finished = true;
      if (stallTimer) clearTimeout(stallTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (settleTimer) clearImmediate(settleTimer);
      tracked?.done();
    }
  }

  /**
   * `agent-browser batch`: the commands go in on standard input as a JSON array of argument lists, and one answer per command comes
   * back. Every command is checked against the same policy as `run` BEFORE anything is spawned, so a batch cannot reach a verb or
   * a flag that a single call could not. A batch whose own output cannot be read throws; a command that failed is `ok: false`.
   */
  async batch(commands: string[][], opts: { bail?: boolean } = {}): Promise<BatchItem[]> {
    if (commands.length === 0) return [];
    for (const c of commands) this.assertAllowed(c);
    return this.runBatch(commands, opts, {});
  }

  /**
   * Hoʻike's own review batch: `eval`, `wait` and `screenshot <path in its own directory>`, checked by `assertReviewBatchCommand` instead of the CLI's
   * policy. It needs a CLI that may run page script (`allowEval`), as `eval` and `wait` always do; a CLI built without it refuses the whole batch. Nothing an agent
   * sends reaches it: the typed steps, `raw` and `script` do not call it, and `batch` through `raw` is still refused.
   */
  async reviewBatch(commands: string[][], opts: ReviewBatchOptions = {}): Promise<BatchItem[]> {
    if (commands.length === 0) return [];
    for (const c of commands) {
      assertReviewBatchCommand(c);
      if (SCRIPT_VERBS.has(c[0]!) && !this.allowEval) throw new AgentBrowserRefusedError(`'${c[0]!}' runs page script and is only allowed from adapter code`);
    }
    // A review batch is not an ordinary quick command: it scrolls, waits and screenshots a heavy page. It is watched for being stuck, but for as long as its own commands may take
    //; the capture says otherwise with `opts`.
    const allowance = batchAllowanceMs(commands);
    const stallMs = opts.stallMs ?? (this.watchdog !== undefined ? this.watchdog.stallMs + allowance : 0);
    const timeoutMs = opts.timeoutMs ?? Math.max(this.timeoutMs, stallMs + this.longestGrace + 5_000);
    return this.runBatch(commands, {}, { stallMs, timeoutMs });
  }

  /**
   * `stream disable`, for Hoʻike alone: `stream` is on neither list, so no step, raw command or agent reaches it. Returns only when agent-browser says the stream is off,
   * or that there was none.
   */
  async closeStream(): Promise<void> {
    let answer: Partial<Envelope<{ disabled?: unknown }>> | null;
    try {
      const { stdout } = await this.execWatched('stream', ['--json', '--session', this.session, 'stream', 'disable']);
      answer = JSON.parse(stdout) as typeof answer;
    } catch (err) {
      if (err instanceof BrowserClosedError || err instanceof AgentBrowserNotStartedError) throw err;
      throw new StreamNotClosedError(err instanceof SyntaxError ? undefined : err); // a parse error quotes the output
    }
    if (!(answer?.success === true && answer.data?.disabled === true) && answer?.error !== NO_STREAM) throw new StreamNotClosedError();
  }

  private async runBatch(commands: string[][], opts: { bail?: boolean }, watch: { stallMs?: number; timeoutMs?: number }): Promise<BatchItem[]> {
    const full = ['--json', '--session', this.session, 'batch', ...(opts.bail === true ? ['--bail'] : [])];
    const { stdout } = await this.execWatched('batch', full, JSON.stringify(commands), watch);
    // A batch exits non-zero when one of its commands failed, but the answer is still the list: read it either way.
    let list: unknown;
    try {
      list = JSON.parse(stdout);
    } catch {
      throw new UnparseableOutputError(stdout.length);
    }
    if (!Array.isArray(list)) {
      const env = list as Partial<Envelope<unknown>> | null;
      throw new AgentBrowserError(env?.error ?? 'a batch did not answer with a list');
    }
    return list.map((x): BatchItem => {
      const item = (x ?? {}) as { success?: unknown; result?: unknown; error?: unknown };
      return item.success === true ? { ok: true, data: item.result ?? null } : { ok: false, error: typeof item.error === 'string' ? item.error : 'unknown error' };
    });
  }

  async run<T = unknown>(args: string[]): Promise<T> {
    this.assertAllowed(args);
    const full = ['--json', '--session', this.session, ...args];
    const { stdout, exitCode } = await this.execWatched(args[0]!, full);
    if (exitCode !== 0) {
      throw new Error(`agent-browser exited with exit code ${exitCode}: ${stdout.slice(0, 500)}`);
    }
    let env: Envelope<T>;
    try {
      env = JSON.parse(stdout) as Envelope<T>;
    } catch {
      throw new UnparseableOutputError(stdout.length);
    }
    if (!env.success) {
      throw new AgentBrowserError(env.error ?? 'unknown error');
    }
    return env.data as T;
  }
}
