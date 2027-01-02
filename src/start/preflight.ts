import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { posix, win32 } from 'node:path';
import { ConfigError, readServeConfig, type ServeConfig } from '../serve/config.js';
import { AGENT_BROWSER_VERSION } from './command.js';

// What `hoike-runner start` finds out before it asks Hoʻike for work. Every problem is a sentence for the person at the terminal, and none of them repeats what was typed where
// a key might have been typed instead.

export interface StartOptions {
  config: ServeConfig;
  app: URL;
}

const USAGE = 'Usage: hoike-runner start --hoike <Hoʻike address> --app <your app’s address> [--watch]. The key goes in HOIKE_RUNNER_KEY, or in a file named by HOIKE_RUNNER_KEY_FILE.';
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/;

function flags(argv: readonly string[]): { hoike?: string; app?: string } {
  const out: { hoike?: string; app?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    // Read by `startRunner` itself: it says nothing of the product.
    if (argv[i] === '--watch') continue;
    const m = /^--(hoike|app)(?:=([\s\S]*))?$/.exec(argv[i]!);
    // The argument is not repeated: it may be the key.
    if (m === null) throw new ConfigError(`start takes only --hoike, --app and --watch, and argument ${String(i + 1)} is none of them. ${USAGE}`);
    const value = m[2] ?? argv[++i];
    if (value === undefined) throw new ConfigError(`--${m[1]!} needs an address after it. ${USAGE}`);
    out[m[1] as 'hoike' | 'app'] = value;
  }
  return out;
}

function webAddress(value: string): URL | undefined {
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '' ? u : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the arguments and the environment. Throws a `ConfigError` that says what to change. */
export function readStartOptions(argv: readonly string[], env: NodeJS.ProcessEnv, readFile?: (path: string) => string): StartOptions {
  const given = flags(argv);
  const appText = given.app?.trim() ?? '';
  if (appText === '') throw new ConfigError(`Say where your app is, for example --app http://localhost:3000. ${USAGE}`);
  const app = webAddress(appText);
  if (app === undefined) throw new ConfigError('--app is not an address like http://localhost:3000 (it starts with http:// or https://, and has no user name or password in it).');
  const hoikeText = (given.hoike ?? env['HOIKE_URL'])?.trim() ?? '';
  if (hoikeText === '') throw new ConfigError(`Say where Hoʻike is, with --hoike. The command Hoʻike gives you already has it. ${USAGE}`);
  const hoike = webAddress(hoikeText);
  if (hoike === undefined) throw new ConfigError('--hoike is not an address that starts with http:// or https://. Copy the command from Hoʻike again.');
  if (hoike.protocol === 'http:' && !LOOPBACK.test(hoike.hostname)) throw new ConfigError('--hoike must start with https://: over http your key could be read on the way.');

  const file = env['HOIKE_RUNNER_KEY_FILE']?.trim() ?? '';
  if (file === '' && (env['HOIKE_RUNNER_KEY']?.trim() ?? '') === '') throw new ConfigError('No runner key. Put it in HOIKE_RUNNER_KEY, or in a file and name the file in HOIKE_RUNNER_KEY_FILE. The command Hoʻike gives you already has it.');
  if (file.includes('hoike_rnk_')) throw new ConfigError('HOIKE_RUNNER_KEY_FILE holds what looks like the key itself. It takes the path of a file; the key itself goes in HOIKE_RUNNER_KEY.');
  return { app, config: readServeConfig({ ...env, HOIKE_URL: hoikeText, HOIKE_RUNNER_TYPE: 'customer' }, readFile) };
}

/** The computer, as far as preflight looks at it. A seam for tests. */
export interface Machine {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  isProgram(path: string): boolean;
  /** What `agent-browser --version` prints, or undefined when it can't be run. */
  versionOf(env: NodeJS.ProcessEnv): Promise<string | undefined>;
}

export const thisMachine = (env: NodeJS.ProcessEnv): Machine => ({
  platform: platform(), env, home: homedir(),
  isProgram: (path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  versionOf: (e) => new Promise((resolve) => {
    execFile('agent-browser', ['--version'], { env: e, timeout: 15_000 }, (err, stdout) => resolve(err === null ? stdout.trim() : undefined));
  }),
});

function chromePlaces(m: Machine): string[] {
  if (m.platform === 'darwin') {
    return ['Google Chrome', 'Chromium'].flatMap((name) => ['/Applications', posix.join(m.home, 'Applications')].map((dir) => `${dir}/${name}.app/Contents/MacOS/${name}`));
  }
  if (m.platform === 'win32') {
    return ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap((k) => { const dir = m.env[k]; return dir ? [win32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []; });
  }
  const dirs = (m.env['PATH'] ?? '').split(':').filter((d) => d !== '');
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap((name) => dirs.map((d) => posix.join(d, name)));
}

/** The installed Chrome or Chromium, or how to get one. One named in the environment is used or refused, never swapped for another. */
export function findChrome(m: Machine): { ok: true; path: string } | { ok: false; problem: string } {
  for (const name of ['CHROME_PATH', 'AGENT_BROWSER_EXECUTABLE_PATH']) {
    const set = m.env[name]?.trim();
    if (set === undefined || set === '') continue;
    return m.isProgram(set) ? { ok: true, path: set } : { ok: false, problem: `${name} is set to ${set}, and there is no program there. Point it at Chrome, or unset it, and run this again.` };
  }
  const found = chromePlaces(m).find((p) => m.isProgram(p));
  if (found !== undefined) return { ok: true, path: found };
  const how = m.platform === 'linux'
    ? 'Get it from https://www.google.com/chrome/, or install chromium with your package manager (on Debian or Ubuntu: sudo apt install chromium).'
    : m.platform === 'darwin'
      ? 'Get it from https://www.google.com/chrome/ (or run: brew install --cask google-chrome).'
      : 'Get it from https://www.google.com/chrome/.';
  return { ok: false, problem: `Chrome isn’t installed on this computer, and the runner tests your app in it. ${how} Then run this again. If it is installed somewhere unusual, set CHROME_PATH to it.` };
}

export async function findAgentBrowser(m: Machine): Promise<{ ok: true } | { ok: false; problem: string }> {
  const says = await m.versionOf(m.env);
  if (says === undefined) return { ok: false, problem: `agent-browser isn’t available, and the runner drives Chrome with it. The command Hoʻike gives you brings it along; or install it yourself: npm install -g agent-browser@${AGENT_BROWSER_VERSION}` };
  const version = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/.exec(says)?.[1];
  if (version !== AGENT_BROWSER_VERSION) return { ok: false, problem: `The runner needs agent-browser ${AGENT_BROWSER_VERSION}, and found ${version ?? 'a version it can’t read'}. Use the command Hoʻike gives you, or install it: npm install -g agent-browser@${AGENT_BROWSER_VERSION}` };
  return { ok: true };
}

export type AppCheck = { ok: true } | { ok: false; problem: string };

/** Does anything answer at the app's address? Any HTTP answer counts, a 404 or a 500 too: what the app says is for the tests to judge. Redirects are not followed. */
export async function appAnswers(app: URL, opts: { timeoutMs?: number; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<AppCheck> {
  // A dev server compiles the first page it is asked for, which can take a while.
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await (opts.fetch ?? fetch)(app, { redirect: 'manual', signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout });
    await res.body?.cancel().catch(() => undefined);
    return { ok: true };
  } catch (err) {
    if (timeout.aborted) return { ok: false, problem: `Something is listening at ${app.origin}, but it did not answer within ${String(Math.max(1, Math.round(timeoutMs / 1000)))} seconds. Is your app stuck or still starting?` };
    const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    const code = typeof cause === 'string' ? cause : '';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { ok: false, problem: `This computer can’t find ${app.hostname}. Check that this is your app’s address.` };
    if (/CERT|SSL|TLS/.test(code)) return { ok: false, problem: `${app.origin} answered with a certificate this computer doesn’t trust (${code}). If your app also serves http, use that address; or trust the certificate (for example with mkcert, and NODE_EXTRA_CA_CERTS).` };
    return { ok: false, problem: `Nothing is answering at ${app.origin}. Is your app running, on that port?` };
  }
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done(): void { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

/** Resolves true once the app answers, false if `signal` aborts first. Says what is wrong when it changes, and nothing while all is well. `onProblem` is told the same, and undefined once it answers. */
export async function waitForApp(app: URL, opts: { signal: AbortSignal; log: (line: string) => void; onProblem?: (problem: string | undefined) => void; check?: (app: URL) => Promise<AppCheck>; sleep?: (ms: number, signal: AbortSignal) => Promise<void> }): Promise<boolean> {
  const check = opts.check ?? ((a: URL): Promise<AppCheck> => appAnswers(a, { signal: opts.signal }));
  let said: string | undefined;
  while (!opts.signal.aborted) {
    const answer = await check(app);
    if (opts.signal.aborted) break;
    if (answer.ok) {
      if (said !== undefined) {
        opts.log(`Your app is answering at ${app.origin}.`);
        opts.onProblem?.(undefined);
      }
      return true;
    }
    if (answer.problem !== said) {
      opts.log(`${answer.problem} No work will start until it answers; I’ll keep checking. Press Ctrl+C to stop.`);
      opts.onProblem?.(answer.problem);
    }
    said = answer.problem;
    await (opts.sleep ?? pause)(3_000, opts.signal);
  }
  return false;
}
