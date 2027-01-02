import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import { arch, platform } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AGENT_BROWSER_VERSION } from '../../start/command.js';
import { AgentBrowserTimeoutError, defaultExec, type ExecFn, type ExecOptions, type ExecResult } from './cli.js';
import { socketDirOf } from './session-kill.js';

// The quick way to an agent-browser that is already running. Its command line starts a process for every command and that process waits about 150 ms before it says anything,
// so a command costs 165 to 230 ms of which the browser's daemon uses about 2 (measured on 0.27.0; 20 to 30 ms on 0.45.1). The command line only turns its arguments into one line of JSON for the
// daemon's socket, so for the commands a step is made of this does the same by itself.
//
// It is an `ExecFn`, below everything that decides what may run: the verb and flag rules, the watchdog, the forced close and the command log are the same either way. What it does
// not know EXACTLY goes to the command line, as does a session whose daemon is not there yet (the first command starts the browser, with its proxy and init script), a daemon of
// another version, and everything on Windows. It never starts a daemon. HOIKE_AGENT_BROWSER_DIRECT=0 turns it off.

/** The only version whose socket messages this was checked against (`direct.integration.test.ts` compares the two ways on the real one). */
const VERSION = AGENT_BROWSER_VERSION;

/**
 * How long a page is left alone after something was done to it, and between two reads that are compared. The command line's own wait used to see to it, and the steps count on it: a
 * page that is the same twice has settled, a request sent after a click belongs to that click, a key lands in the field the click opened.
 */
export const PACE_MS = 170;
/** And before its picture is taken: the picture always came after two or three reads, by when a short animation is over. */
export const PICTURE_PACE_MS = 500;

/** What can change the page. A script can too; Hoʻike's own, before a step, changes nothing, and costs one pace at most. */
const CHANGES: ReadonlySet<unknown> = new Set(['navigate', 'back', 'forward', 'click', 'hover', 'focus', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'scroll', 'evaluate']);

type Message = Record<string, unknown>;

const GET: Readonly<Record<string, string>> = { text: 'gettext', value: 'inputvalue', html: 'innerhtml', count: 'count', box: 'boundingbox', styles: 'styles' };
const IS: Readonly<Record<string, string>> = { visible: 'isvisible', enabled: 'isenabled', checked: 'ischecked' };
const ON_TARGET: ReadonlySet<string> = new Set(['click', 'hover', 'check', 'uncheck', 'focus']);
const BARE: ReadonlySet<string> = new Set(['snapshot', 'back', 'forward']);

/** The message the command line sends for these arguments, or undefined when that is not known for certain. `inBatch`: a batch reads a screenshot's flags differently, so none is passed. */
export function messageFor(args: readonly string[], inBatch = false): Message | undefined {
  const [verb, a, b, c] = args;
  const n = args.length;
  if (verb === undefined) return undefined;
  const line = args.join(' ');
  // The flags Hoʻike's own code uses. Any other argument that starts with a dash may be a flag of the command line's, so the command line reads it.
  switch (line) {
    case 'console': return { action: 'console', clear: false };
    case 'console --clear': return { action: 'console', clear: true };
    case 'errors': return { action: 'errors', clear: false };
    case 'errors --clear': return { action: 'errors', clear: true };
    case 'network requests': return { action: 'requests', clear: false };
    case 'network requests --clear': return { action: 'requests', clear: true };
    case 'network har start': return { action: 'har_start' };
    case 'storage local': case 'storage session': return n === 2 ? { action: 'storage_get', type: a } : undefined;
    case 'cookies get': return { action: 'cookies_get' };
    case 'tab': return { action: 'tab_list' };
    case 'get url': return { action: 'url' };
    case 'get title': return { action: 'title' };
    default: break;
  }
  if (verb === 'screenshot' && a === '--annotate' && n === 3 && !inBatch && b!.startsWith('/')) return { action: 'screenshot', annotate: true, fullPage: false, path: b, selector: null };
  if (args.some((x) => x.startsWith('-'))) return undefined;
  if (BARE.has(verb) && n === 1) return { action: verb };
  if (ON_TARGET.has(verb) && n === 2 && a !== '') return { action: verb, selector: a };
  if (n === 3 && a !== '' && verb === 'fill') return { action: 'fill', selector: a, value: b };
  if (n === 3 && a !== '' && verb === 'type') return { action: 'type', selector: a, text: b };
  if (n === 3 && a !== '' && verb === 'select') return { action: 'select', selector: a, values: b };
  if (n === 2 && a !== '' && verb === 'press') return { action: 'press', key: a };
  if (n === 2 && verb === 'eval') return { action: 'evaluate', script: a };
  if (n === 2 && verb === 'wait' && /^\d+$/.test(a!)) return { action: 'wait', timeout: Number(a) };
  // The command line completes an address that has no scheme.
  if (n === 2 && verb === 'open' && /^https?:\/\//.test(a!)) return { action: 'navigate', url: a };
  if (n === 2 && verb === 'screenshot' && a!.startsWith('/') && a!.endsWith('.png')) return { action: 'screenshot', annotate: false, fullPage: false, path: a, selector: null };
  if (n === 4 && verb === 'get' && a === 'attr' && b !== '') return { action: 'getattribute', selector: b, attribute: c };
  if (n === 3 && verb === 'get' && b !== '' && Object.hasOwn(GET, a!)) return { action: GET[a!]!, selector: b };
  if (n === 3 && verb === 'is' && b !== '' && Object.hasOwn(IS, a!)) return { action: IS[a!]!, selector: b };
  if (n === 4 && verb === 'network' && a === 'har' && b === 'stop' && c!.startsWith('/')) return { action: 'har_stop', path: c };
  if (n === 3 && verb === 'network' && a === 'request') return { action: 'request_detail', requestId: b };
  if (n === 2 && verb === 'tab' && /^t\d+$/.test(a!)) return { action: 'tab_switch', tabId: a };
  if (n === 3 && verb === 'tab' && a === 'close' && /^t\d+$/.test(b!)) return { action: 'tab_close', tabId: b };
  return undefined;
}

/** The daemon was not there to be asked: nothing was sent, so the command line may still do it. */
class NotThere extends Error {}
class Stopped extends Error {
  constructor(readonly how: 'aborted' | 'timedOut') { super(how); }
}
type Answer = { success: boolean; data: unknown; error: string | null; [more: string]: unknown };

let nextId = 0;

/** One message and its answer. Once it has been sent it is never sent again: a click whose answer was lost may have been a click. */
function ask(socket: string, message: Message, deadline: number, signal: AbortSignal | undefined): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const id = `h${String(++nextId)}`;
    const parts: Buffer[] = [];
    let sent = false;
    const conn = net.connect(socket);
    const end = (then: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      conn.destroy();
      then();
    };
    const onAbort = (): void => end(() => reject(new Stopped('aborted')));
    const timer = setTimeout(() => end(() => reject(new Stopped('timedOut'))), Math.max(1, deadline - Date.now()));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) { onAbort(); return; }
    conn.on('connect', () => { sent = true; conn.write(`${JSON.stringify({ id, ...message })}\n`); });
    conn.on('data', (d: Buffer) => {
      parts.push(d);
      if (!d.includes(10)) return;
      const text = Buffer.concat(parts).toString('utf8');
      end(() => {
        try {
          const { id: _id, success, data, error, ...more } = JSON.parse(text.slice(0, text.indexOf('\n'))) as Partial<Answer> & { id?: unknown };
          resolve({ ...more, success: success === true, data: data ?? null, error: typeof error === 'string' ? error : null });
        } catch {
          reject(new Error('the browser’s answer could not be read'));
        }
      });
    });
    const gone = (): void => end(() => reject(sent ? new Error('the browser went away before it answered') : new NotThere()));
    conn.on('error', gone);
    conn.on('close', gone);
  });
}

/** The session's socket when its daemon is the version this knows, else undefined. */
function socketOf(session: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(session)) return undefined;
  const dir = socketDirOf(env);
  try {
    return readFileSync(join(dir, `${session}.version`), 'utf8').trim() === VERSION ? join(dir, `${session}.sock`) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Opens `url` with headers that the browser from then on adds to every request to that address's own origin, and to no other: a redirect that leaves the origin goes without them.
 * It asks the daemon and nothing else. The command line would show the values in the computer's list of processes, and drops the headers of a batch without a word, so with no
 * daemon of the known version this throws and nothing was sent. No message of its own holds a value.
 */
export async function openWithHeaders(o: { session: string; env: NodeJS.ProcessEnv; url: string; headers: Readonly<Record<string, string>>; timeoutMs: number; signal?: AbortSignal | undefined }): Promise<void> {
  const socket = platform() === 'win32' ? undefined : socketOf(o.session, o.env);
  if (socket === undefined) throw new HeadersUnsupportedError();
  let answer: Answer;
  const began = Date.now();
  try {
    answer = await ask(socket, { action: 'navigate', url: o.url, headers: o.headers }, Date.now() + o.timeoutMs, o.signal);
  } catch (err) {
    if (err instanceof NotThere) throw new HeadersUnsupportedError();
    if (err instanceof Stopped && err.how === 'timedOut') throw new AgentBrowserTimeoutError('open', o.timeoutMs);
    throw new Error('the browser did not answer');
  }
  if (answer.success) return;
  // The browser's own words are not passed on: what they hold is not known. Only the code of a network error is, and that it gave up waiting (its words for that are fixed).
  if (/Operation timed out/i.test(answer.error ?? '')) throw new AgentBrowserTimeoutError('open', Date.now() - began);
  const net = /net::ERR_[A-Z_]+/.exec(answer.error ?? '')?.[0];
  throw new DidNotOpenError(net);
}

/** The browser answered that an address did not open. `code`: the network error, when there was one. */
export class DidNotOpenError extends Error {
  constructor(readonly code: string | undefined) { super(`the address did not open${code !== undefined ? `: ${code}` : ''}`); this.name = 'DidNotOpenError'; }
}

/** This browser can't be given a header without showing it to other programs. */
export class HeadersUnsupportedError extends Error {
  constructor() { super(`this browser can't send a header safely here: it needs agent-browser ${VERSION} on macOS or Linux`); this.name = 'HeadersUnsupportedError'; }
}

const failure = (error: string): Answer =>({ success: false, data: null, error });

/**
 * An `ExecFn` that talks to the session's daemon when it can, and is `fallback` when it can't. The answers are the command line's own, to the letter that `AgentBrowserCli` reads.
 * `mayStart`: false while the session's browser has a wall. The command line would start another browser, without one, for a daemon that has died, so the command fails instead.
 */
export function directExec(fallback: ExecFn = defaultExec, mayStart: () => boolean = () => true): ExecFn {
  // One browser's commands come one after another, so these two times are all there is to know.
  let changedAt = 0;
  let readAt = 0;
  const did = (messages: readonly (Message | undefined)[]): void => {
    // A command this file does not know may have done anything.
    if (messages.some((m) => m === undefined || CHANGES.has(m['action']))) changedAt = Date.now();
    if (messages.some((m) => m?.['action'] === 'snapshot')) readAt = Date.now();
  };
  const pauseFor = (messages: readonly Message[]): number => {
    const picture = messages[0]?.['action'] === 'screenshot' && messages[0]['annotate'] === false;
    const compared = messages.some((m) => m['action'] === 'snapshot') ? readAt + PACE_MS : 0;
    return Math.max(changedAt + (picture ? PICTURE_PACE_MS : PACE_MS), compared) - Date.now();
  };
  return async (cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => {
    const [json, flag, session, ...command] = args;
    if (opts === undefined || platform() === 'win32' || json !== '--json' || flag !== '--session' || session === undefined || opts.env['HOIKE_AGENT_BROWSER_DIRECT'] === '0') return fallback(cmd, args, opts);
    const deadline = Date.now() + opts.timeoutMs;

    const batch = command[0] === 'batch';
    const bail = batch && command[1] === '--bail';
    let commands: string[][];
    if (batch) {
      if (command.length !== (bail ? 2 : 1) || opts.input === undefined) return fallback(cmd, args, opts);
      commands = JSON.parse(opts.input) as string[][];
    } else commands = [command];
    const messages = commands.map((c) => messageFor(c, batch));
    const socket = messages.includes(undefined) ? undefined : socketOf(session, opts.env);
    if (socket === undefined) {
      try { return await fallback(cmd, args, opts); } finally { did(messages); }
    }
    const pause = pauseFor(messages as Message[]);
    if (pause > 0 && command[0] !== 'close') await sleep(pause, undefined, { signal: opts.signal }).catch(() => undefined);
    if (opts.signal?.aborted === true) return { stdout: '', exitCode: 1, aborted: true };

    const answers: Answer[] = [];
    for (const message of messages) {
      try {
        answers.push(await ask(socket, message!, deadline, opts.signal));
        did([message]);
      } catch (err) {
        did([message]);
        if (err instanceof Stopped) return { stdout: '', exitCode: 1, [err.how]: true };
        // Only the first may go to the command line: what a batch has done is not done twice.
        if (err instanceof NotThere && answers.length === 0 && mayStart()) return fallback(cmd, args, { ...opts, timeoutMs: Math.max(1, deadline - Date.now()) });
        answers.push(failure(err instanceof NotThere ? 'the browser went away' : (err as Error).message));
      }
      if (bail && !answers.at(-1)!.success) break;
    }
    const exitCode = answers.every((a) => a.success) ? 0 : 1;
    if (!batch) return { stdout: JSON.stringify(answers[0]), exitCode };
    return { stdout: JSON.stringify(answers.map((a, i) => ({ command: commands[i], error: a.error, result: a.success ? a.data : null, success: a.success }))), exitCode };
  };
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * agent-browser's own program, for the commands that do start a process: the `agent-browser` an npm install puts on the PATH is a Node script that starts the real one, which costs
 * another 60 ms each time. Undefined when it isn't where that script would look: the script is then used as it is.
 */
export function nativeAgentBrowser(env: NodeJS.ProcessEnv): string | undefined {
  if (platform() !== 'darwin' && platform() !== 'linux') return undefined;
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir === '') continue;
    try {
      accessSync(join(dir, 'agent-browser'), constants.X_OK);
      const real = realpathSync(join(dir, 'agent-browser'));
      if (basename(real) !== 'agent-browser.js') return undefined;
      // The script picks another program where the C library is musl (Alpine): it is left to it.
      if (platform() === 'linux' && ['/lib/ld-musl-x86_64.so.1', '/lib/ld-musl-aarch64.so.1'].some((f) => existsSync(f))) return undefined;
      // An npm install leaves the program beside the script, or in a package of its own for this type of computer where npm ran no install script.
      const name = `agent-browser-${platform()}-${arch()}`;
      const own = join('@agent-browser', `cli-${platform()}-${arch()}${platform() === 'linux' ? '-gnu' : ''}`, 'bin', 'agent-browser');
      const pkg = dirname(dirname(real));
      return [join(dirname(real), name), join(pkg, '..', own), join(pkg, 'node_modules', own)].find(isProgram);
    } catch { /* not this folder, or not a program yet: the script makes it one */ }
  }
  return undefined;
}
