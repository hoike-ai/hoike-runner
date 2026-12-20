import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from '../setup/files.js';

// What this computer knows about the runner releases it installed: the one installed by an update and not yet known to work (`pending`), and the ones it won't install
// (`skip`: one that was older than what ran, or one that was tried here and crashed twice before it ever asked for work). Kept in <config>/hoike-runner/installs.json.
//
// The copy an update replaced is kept beside the installed one (`app.previous`). A release that is pending and crashes twice before its first successful claim is switched back
// to that copy. Only crashes count: a run that ends as it was asked to (stopped, restarted for an update or a change of its config, a reboot) is no sign the release is bad,
// however many there are while the app is down. A crash is a run that ended with any code but 0, 75 (restart) or 77 (a refused key: Hoʻike answered it), or that never said
// how it ended (killed, or the computer lost power).

export interface Installs {
  /** `crashes`: how many of its runs crashed. `running`: a run of it started and hasn't said how it ended. */
  pending?: { source: string; crashes: number; running?: boolean };
  skip: Record<string, string>;
}

export const installsFileOf = (dir: string): string => join(dir, 'installs.json');

export function readInstalls(dir: string): Installs {
  try {
    const j = JSON.parse(readFileSync(installsFileOf(dir), 'utf8')) as { pending?: { source?: unknown; crashes?: unknown; running?: unknown }; skip?: unknown };
    const p = j.pending;
    const pending = p !== undefined && typeof p.source === 'string'
      ? { source: p.source, crashes: typeof p.crashes === 'number' ? p.crashes : 0, ...(p.running === true ? { running: true } : {}) }
      : undefined;
    const skip = typeof j.skip === 'object' && j.skip !== null ? Object.fromEntries(Object.entries(j.skip).filter(([, v]) => typeof v === 'string')) : {};
    return { ...(pending !== undefined ? { pending } : {}), skip };
  } catch {
    return { skip: {} };
  }
}

export function writeInstalls(dir: string, installs: Installs): void {
  writePrivateFile(installsFileOf(dir), `${JSON.stringify(installs, null, 2)}\n`);
}

/** Why a release is not installed here, when it isn't. */
export const skippedWhy = (dir: string, source: string): string | undefined => readInstalls(dir).skip[source];

export function skip(dir: string, source: string, why: string): void {
  const now = readInstalls(dir);
  writeInstalls(dir, { ...now, skip: { ...now.skip, [source]: why } });
}

/** A person asked for this release (`hoike-runner update`): it is installed again, whatever happened to it here before. */
export function unskip(dir: string, source: string): void {
  const now = readInstalls(dir);
  if (now.skip[source] === undefined) return;
  const { [source]: _gone, ...rest } = now.skip;
  writeInstalls(dir, { ...now, skip: rest });
}

/** An update installed `source`: it is pending until it has asked for work once. */
export function markPending(dir: string, source: string): void {
  writeInstalls(dir, { ...readInstalls(dir), pending: { source, crashes: 0 } });
}

/** Whether a run that ended with `code` crashed. */
export const crashed = (code: number): boolean => code !== 0 && code !== 75 && code !== 77;

/** A run of `source` ended with `code`: a crash of a pending release is counted. */
export function endOf(dir: string, source: string | undefined, code: number): void {
  const now = readInstalls(dir);
  if (source === undefined || now.pending?.source !== source) return;
  writeInstalls(dir, { ...now, pending: { source, crashes: now.pending.crashes + (crashed(code) ? 1 : 0) } });
}

/**
 * The run of `source` was asked to stop (SIGTERM: a stop, a restart, a log-out): it is winding down as asked, and a service manager that kills it before its jobs are over
 * doesn't make that a crash.
 */
export function stopAsked(dir: string, source: string | undefined): void {
  const now = readInstalls(dir);
  if (source === undefined || now.pending?.source !== source || now.pending.running !== true) return;
  writeInstalls(dir, { ...now, pending: { source, crashes: now.pending.crashes } });
}

/** The pending release asked for work: it works. */
export function markWorking(dir: string, source: string | undefined): void {
  const now = readInstalls(dir);
  if (now.pending === undefined || now.pending.source !== source) return;
  const { pending: _done, ...rest } = now;
  writeInstalls(dir, rest);
}

export type Rollback =
  /** Nothing to do: this release is not pending, or has not crashed twice yet. */
  | { kind: 'none' }
  /** The copy before it is back in place: whoever started this starts that one. */
  | { kind: 'rolledBack'; source: string }
  /** It crashed twice, and there is no copy before it to go back to. */
  | { kind: 'stuck'; source: string };

/**
 * Called as a release starts. A pending release that has crashed twice without asking for work: the copy before it goes back in place and it is skipped from now on (until a
 * person asks for it with `hoike-runner update`). A run before this one that never said how it ended counts as a crash.
 */
export function startOf(dir: string, app: string, source: string | undefined): Rollback {
  const now = readInstalls(dir);
  if (source === undefined || now.pending?.source !== source) return { kind: 'none' };
  const crashes = now.pending.crashes + (now.pending.running === true ? 1 : 0);
  if (crashes < 2) {
    writeInstalls(dir, { ...now, pending: { source, crashes, running: true } });
    return { kind: 'none' };
  }
  const { pending: _gone, ...rest } = now;
  writeInstalls(dir, { ...rest, skip: { ...rest.skip, [source]: 'it was installed here and stopped twice before it asked for work' } });
  const previous = `${app}.previous`;
  if (!existsSync(previous)) return { kind: 'stuck', source };
  const bad = `${app}.bad`;
  rmSync(bad, { recursive: true, force: true });
  if (existsSync(app)) renameSync(app, bad);
  renameSync(previous, app);
  rmSync(bad, { recursive: true, force: true });
  return { kind: 'rolledBack', source };
}
