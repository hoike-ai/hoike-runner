import { existsSync, fstatSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { FinishedEvent } from '../contract/index.js';
import { redactSecrets } from '../session/redact.js';
import { crowdedAt, type Load } from '../session/stopped.js';
import { HOIKE_KEY } from './describe-error.js';

// What a customer's runner keeps of a job that did not pass, on its own computer: the errors in full in its log, and the job's temporary folder for a day. Hoʻike gets only what
// the reason says (`steps/plain-error.ts`), and where to look.

/** An error with its message, its stack and what caused it, for this computer's log alone. `secrets`: values that must not be printed. Every line but the first is indented, so no page can write a line of the log. */
export function errorInFull(err: unknown, secrets: Readonly<Record<string, string>>): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let e = err; e !== undefined && e !== null && !seen.has(e) && seen.size < 10; e = e instanceof Error ? e.cause : undefined) {
    seen.add(e);
    const head = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    const stack = e instanceof Error ? e.stack ?? '' : '';
    parts.push(stack.includes(e instanceof Error ? e.message : head) && stack !== '' ? stack : `${head}\n${stack}`.trim());
  }
  return redactSecrets(parts.join('\ncaused by '), secrets).replace(HOIKE_KEY, '[redacted]').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[^\P{C}\n\t]+/gu, ' ').replace(/\n/g, '\n    ');
}

/** `file` when what this process says on standard error goes there, as under the service: one started in a terminal has no log to point to. */
export function logBehind(file: string, fd = 2): string | undefined {
  try {
    const [a, b] = [fstatSync(fd), statSync(file)];
    return a.dev === b.dev && a.ino === b.ino ? file : undefined;
  } catch { return undefined; }
}

/** Of the whole, where to look included: a longer reason loses its own end, never that. */
const MAX_REASON = 500;
/** What the end of a stop's reason says of this computer: how busy it was at that moment, and the log that says more. */
export interface Here { load: Load; logFile?: string | undefined }

/** `reason` with that at its end. The home folder is `~`: its name is often a person's. */
export function saidHere(reason: string, { load, logFile }: Here): string {
  const home = homedir();
  const shown = logFile !== undefined && home !== '' && home !== '/' && logFile.startsWith(`${home}/`) ? `~${logFile.slice(home.length)}` : logFile;
  // A reason of the browser's (`browserStopped`) has the numbers already.
  const busy = reason.includes('That computer was very busy') ? undefined : crowdedAt(load);
  const end = [busy, shown !== undefined ? `Details in ${shown} on that computer.` : undefined].filter((p) => p !== undefined).map((p) => ` ${p}`).join('');
  if (end === '') return reason;
  return `${reason.trim().replace(/\.+$/, '').slice(0, Math.max(0, MAX_REASON - end.length - 1))}.${end}`;
}

/** A result with that at the end of what it says stopped the job. One that says nothing of it (a pass, a step that failed) stays as it is. */
export function resultHere(e: FinishedEvent, here: Here): FinishedEvent {
  const { reason, ended } = e.summary;
  if (e.status === 'passed' || e.summary.cancelled === true) return e;
  return {
    ...e,
    summary: { ...e.summary, ...(reason !== undefined ? { reason: saidHere(reason, here) } : ended !== undefined ? { ended: saidHere(ended, here) } : {}) },
    ...(e.reach?.reason !== undefined ? { reach: { ...e.reach, reason: saidHere(e.reach.reason, here) } } : {}),
  };
}

export const KEEP_MS = 24 * 60 * 60 * 1000;
export const KEEP_LAST = 5;
/** A kept folder's name says when it was kept. One of a job that runs has no such name, whichever runner's it is, so it is never taken away here. */
const KEPT = /^hoike-job-kept-(\d+)-\w+$/;

/** Takes away the folders kept for longer than a day, and all but the last five. Answers when the next one is due, in ms, if there is one. */
export function tidyKept(root = tmpdir(), now = Date.now()): number | undefined {
  let names: string[];
  try { names = readdirSync(root); } catch { return undefined; }
  const mine = process.getuid?.();
  const kept = names.flatMap((name) => {
    const at = KEPT.exec(name)?.[1];
    if (at === undefined) return [];
    const path = join(root, name);
    try { return mine === undefined || statSync(path).uid === mine ? [{ path, at: Number(at) }] : []; } catch { return []; }
  }).sort((a, b) => b.at - a.at);
  const stay = kept.filter((k, i) => i < KEEP_LAST && now - k.at < KEEP_MS);
  for (const k of kept) if (!stay.includes(k)) try { rmSync(k.path, { recursive: true, force: true }); } catch { /* tried again next time */ }
  const oldest = stay.at(-1);
  return oldest === undefined ? undefined : Math.max(1000, oldest.at + KEEP_MS - now);
}

/** Tidies now, and again whenever a kept folder is due, for as long as the runner runs. */
export function keepTidy(): () => void {
  let timer: NodeJS.Timeout | undefined;
  const tidy = (): void => {
    clearTimeout(timer);
    const next = tidyKept();
    if (next !== undefined) { timer = setTimeout(tidy, next); timer.unref(); }
  };
  tidy();
  return tidy;
}

/** The folder agent-browser makes for Chrome's profile (`agent-browser-chrome-<id>`), or any other Chrome keeps one in: it holds the cookies and the storage of a signed-in session. */
const isProfile = (path: string, name: string): boolean => name.startsWith('agent-browser-chrome-') || existsSync(join(path, 'Local State')) || existsSync(join(path, 'DevToolsActivePort'));

/** Takes away every Chrome profile in `dir`. A browser closed the ordinary way has removed its own; one that was killed may have left it. Throws when one stays. */
function dropProfiles(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (isProfile(path, entry.name)) rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    else dropProfiles(path);
  }
}

/** Keeps a job's folder (`hoike-job-…`) without Chrome's profile, and answers its new path, or undefined when it could not be kept: then it is gone. */
export function keepFolder(dir: string, now = Date.now()): string | undefined {
  const to = join(dir, '..', `hoike-job-kept-${String(now)}-${basename(dir).replace(/^hoike-job-/, '')}`);
  try { dropProfiles(dir); renameSync(dir, to); return to; } catch { /* below */ }
  // A profile that could not be taken away takes the folder with it.
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* something still writes there */ }
  return undefined;
}
