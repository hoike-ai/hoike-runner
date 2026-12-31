import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_REASON, type RunnerUpdate } from '../contract/index.js';
import { appDirOf, type Installed } from '../setup/app.js';
import { ownFolder } from '../setup/files.js';
import type { Exec } from '../setup/service.js';
import type { Lock } from './lock.js';
import { commitOf, isCommit, isPublished, numberOf, releaseOfManifest, type Release } from './release.js';

// Installing the release Hoʻike offers: checked (`release.ts`), downloaded into a folder of its own, checked again for what it says it is, then installed the way setup installs
// the runner, into the same folder. Nothing here restarts anything: whoever asked does that.

export type UpdateOutcome =
  /** The installed copy is that release now; `staged`: it waits in `app.next` to be put in place, between jobs. `again`: a release this computer had stopped using, installed anew. */
  | { kind: 'installed'; source: string; staged?: boolean; again?: boolean }
  /** GitHub couldn't say whether the commit is a published release: nothing was installed, and trying later may work. */
  | { kind: 'unreachable'; why: string }
  /** The offer, or what it downloaded, is not something this runner installs. */
  | { kind: 'refused'; why: string }
  /** The download or the install failed. What was installed before is kept. */
  | { kind: 'failed'; why: string }
  /** Another update of this computer's runner is under way (`lock.ts`): nothing was tried. Trying again soon will do. */
  | { kind: 'busy'; why: string }
  /** GitHub is limiting how often this computer may ask it. `until`: when it said to try again. */
  | { kind: 'limited'; why: string; until?: number };

export type Staged = { ok: true; root: string; cleanup: () => void } | { ok: false; why: string };

export interface UpdateDeps {
  fetch: typeof fetch;
  /** Downloads the package into a fresh folder of its own, running none of its scripts. Answers the package's folder. */
  stage: (url: string) => Promise<Staged>;
  /** Installs the package whose program is `script`, with that agent-browser, as setup installs the runner. `again`: even when the same build is installed already. */
  install: (script: string, agentBrowser: string, how?: { again?: boolean }) => Installed;
  /** The source of the copy installed now, when there is one. */
  installedSource?: () => string | undefined;
  /** The lowest release number to install: the one running (or installed, when that is newer). A release numbered lower is older, and refused. Default 0. */
  floor?: () => number;
  /** Takes this computer's update lock (`lock.ts`). Absent: none is taken. */
  lock?: () => Lock;
  /** Why a release is not installed here, when it isn't (`installs.ts`). */
  skipped?: (source: string) => string | undefined;
  /** Takes a release off that list: a person asked for it. */
  unskip?: (source: string) => void;
  now?: () => number;
}

const textOf = (file: string): string | undefined => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };

/**
 * Why this computer won't install an offer, said before anything waits for it (no job is drained for it): a release it skips, one with no number, or one numbered lower than the
 * one that runs here. What it downloads must then carry that number.
 */
export function refusedOffer(offer: RunnerUpdate, deps: Pick<UpdateDeps, 'skipped' | 'floor'>): string | undefined {
  const skipped = deps.skipped?.(offer.source);
  if (skipped !== undefined) return skipped;
  if (offer.release === undefined) return 'the offer doesn’t say its release number';
  const floor = deps.floor?.() ?? 0;
  return offer.release < floor ? `it is release ${String(offer.release)}, older than release ${String(floor)} that runs here` : undefined;
}

/**
 * What Hoʻike is told of a try that didn't install the update. Of a download or an install that failed, only its error code: the tools' own words can name this computer's folders
 * or a proxy's password, and stay in its log.
 */
export function toldOf(out: Extract<UpdateOutcome, { kind: 'unreachable' | 'refused' | 'failed' }>): string {
  if (out.kind !== 'failed') return out.why.slice(0, MAX_REASON);
  const code = /\bE[A-Z0-9]{3,15}\b/.exec(out.why)?.[0];
  return `the download or the install failed${code !== undefined ? ` (${code})` : ''}; the runner’s log on that computer says why`;
}

/**
 * `manual`: a person asked for it (`hoike-runner update`): a release this computer skipped is tried again, with every other check made. One it skipped because it stopped twice
 * here before it asked for work is installed again even when it is the copy in place: that copy may be what is broken.
 */
export async function installUpdate(offer: RunnerUpdate, deps: UpdateDeps, how: { manual?: boolean } = {}): Promise<UpdateOutcome> {
  const sha = commitOf(offer.package);
  if (sha === undefined) return { kind: 'refused', why: 'the offered package is not a commit of the public runner repository' };
  if (!isCommit(offer.source)) return { kind: 'refused', why: 'the offered release names no full source commit' };
  const again = how.manual === true && deps.skipped?.(offer.source) !== undefined;
  if (how.manual === true) deps.unskip?.(offer.source);
  const lock = deps.lock?.();
  if (lock !== undefined && !lock.ok) return { kind: 'busy', why: `another update of this runner is under way (process ${String(lock.holder)})` };
  try {
    // With the lock held: what is installed here, which an offer may not be older than, stays as it is meanwhile.
    const refused = refusedOffer(offer, deps);
    if (refused !== undefined) return { kind: 'refused', why: `this computer doesn’t install ${offer.source}: ${refused}` };
    // `refusedOffer` lets none through without its number.
    return await checkAndInstall({ ...offer, release: offer.release! }, sha, deps, again);
  } finally {
    if (lock?.ok === true) lock.release();
  }
}

async function checkAndInstall(offer: RunnerUpdate & { release: number }, sha: string, deps: UpdateDeps, again: boolean): Promise<UpdateOutcome> {
  if (!again && deps.installedSource?.() === offer.source) return { kind: 'installed', source: offer.source };

  const published = await isPublished(sha, offer.release, deps.fetch, deps.now);
  if (!published.ok) {
    const { why, limited } = published;
    if (limited !== undefined) return { kind: 'limited', why, ...(limited.until !== undefined ? { until: limited.until } : {}) };
    return { kind: published.unreachable ? 'unreachable' : 'refused', why };
  }

  const staged = await deps.stage(offer.package);
  if (!staged.ok) return { kind: 'failed', why: staged.why };
  try {
    const manifest = textOf(join(staged.root, 'package.json')) ?? '';
    const release = releaseOfManifest(manifest);
    if (release.source !== offer.source) return { kind: 'refused', why: `what was downloaded says it is ${release.source ?? 'no release'}, not ${offer.source}` };
    // The number is what says an offer is no step back (`refusedOffer`), so the package must carry the one offered.
    if (numberOf(release) !== offer.release) return { kind: 'refused', why: `what was downloaded says it is release ${String(numberOf(release))}, not ${String(offer.release)}` };
    if (release.agentBrowser === undefined) return { kind: 'refused', why: 'what was downloaded names no agent-browser version' };
    let bin: unknown;
    try { bin = (JSON.parse(manifest) as { bin?: Record<string, unknown> }).bin?.['hoike-runner']; } catch { bin = undefined; }
    if (typeof bin !== 'string' || bin.includes('..') || !existsSync(join(staged.root, bin))) return { kind: 'refused', why: 'what was downloaded has no hoike-runner program' };
    const done = deps.install(join(staged.root, bin), release.agentBrowser, again ? { again: true } : {});
    if (done.kind === 'failed') return { kind: 'failed', why: done.why };
    if (done.kind !== 'installed') return { kind: 'failed', why: 'there is no installed copy of the runner on this computer to replace' };
    return { kind: 'installed', source: offer.source, ...(done.staged === true ? { staged: true } : {}), ...(again ? { again: true } : {}) };
  } finally {
    staged.cleanup();
  }
}

/** The npm download: `<config>/hoike-runner/app.update`, emptied first and removed after. `--ignore-scripts`: nothing in it runs before it is checked. */
export function npmStage(deps: { env: NodeJS.ProcessEnv; home: string; exec: Exec }): UpdateDeps['stage'] {
  return async (url) => {
    const dir = `${appDirOf(deps.env, deps.home)}.update`;
    const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
    cleanup();
    ownFolder(dir);
    const done = deps.exec('npm', ['install', '--prefix', dir, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', url]);
    let name: string | undefined;
    try {
      const deps = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {};
      name = Object.keys(deps).find((n) => /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(n));
    } catch { name = undefined; }
    const root = name === undefined ? undefined : join(dir, 'node_modules', name);
    if (done.code !== 0 || root === undefined || !existsSync(join(root, 'package.json'))) {
      cleanup();
      return { ok: false, why: done.out.replace(/\p{C}+/gu, ' ').slice(-300).trim() || 'npm installed nothing' };
    }
    return { ok: true, root, cleanup };
  };
}

/** The release of the runner copy setup installed, when it says one. */
export const installedReleaseOf = (env: NodeJS.ProcessEnv, home: string) => (): Release =>
  releaseOfManifest(textOf(join(appDirOf(env, home), 'node_modules', '@hoike', 'runner', 'package.json')) ?? '');

/** The source of the runner copy setup installed, when it says one. */
export const installedSourceOf = (env: NodeJS.ProcessEnv, home: string) => (): string | undefined => installedReleaseOf(env, home)().source;
