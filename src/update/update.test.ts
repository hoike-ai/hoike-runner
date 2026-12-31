import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Installed } from '../setup/app.js';
import { PACKAGE_PREFIX, commitOf, isPublished, releaseOfManifest } from './release.js';
import { installUpdate, refusedOffer, toldOf, type UpdateDeps } from './update.js';

// The security boundary of an update: what this runner will install, whatever a server says. No network: GitHub and npm are fakes.

const SHA = 'a'.repeat(40);
const SOURCE = 'b'.repeat(40);
const RELEASE = 20261220093000;
const OFFER = { package: `${PACKAGE_PREFIX}${SHA}`, source: SOURCE, release: RELEASE };

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'update-test-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** GitHub's answer, or a network failure. */
function github(answer: { status: number; body?: unknown } | 'down') {
  const asked: string[] = [];
  const fetch = (async (url: string | URL) => {
    asked.push(String(url));
    if (answer === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}
/** GitHub, where the release branch asked for is at `sha`. */
const releasedAt = (sha = SHA) => github({ status: 200, body: { ref: `refs/heads/release/${String(RELEASE)}`, object: { type: 'commit', sha } } });

/** A package as npm would unpack it, with what its package.json says about its release. */
function staged(release: Record<string, unknown> | undefined) {
  const root = join(dir, 'staged', 'node_modules', '@hoike', 'runner');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@hoike/runner', bin: { 'hoike-runner': './bin/hoike-runner.mjs' }, ...(release !== undefined ? { hoikeRunner: release } : {}) }));
  writeFileSync(join(root, 'bin', 'hoike-runner.mjs'), '');
  return root;
}

function deps(over: Partial<UpdateDeps> & { release?: Record<string, unknown> | undefined } = {}) {
  const calls = { stage: [] as string[], install: [] as Array<{ script: string; agentBrowser: string }>, cleaned: 0 };
  const release = 'release' in over ? over.release : { source: SOURCE, agentBrowser: '0.28.1', release: RELEASE };
  const d: UpdateDeps = {
    fetch: releasedAt().fetch,
    stage: async (url) => { calls.stage.push(url); return { ok: true, root: staged(release), cleanup: () => { calls.cleaned++; } }; },
    install: (script, agentBrowser): Installed => { calls.install.push({ script, agentBrowser }); return { kind: 'installed', changed: true, command: '/x/hoike-runner' }; },
    ...over,
  };
  return { d, calls };
}

describe('what a runner will install', () => {
  it('takes only the public repository’s tarball of one full commit', () => {
    expect(commitOf(`${PACKAGE_PREFIX}${SHA}`)).toBe(SHA);
    for (const url of [
      `https://example.com/hoike-ai/hoike-runner/tar.gz/${SHA}`,
      `https://codeload.github.com/someone/hoike-runner/tar.gz/${SHA}`,
      `http://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${SHA}`,
      `${PACKAGE_PREFIX}${SHA.slice(0, 39)}`,
      `${PACKAGE_PREFIX}${'A'.repeat(40)}`,
      `${PACKAGE_PREFIX}${'g'.repeat(40)}`,
      `${PACKAGE_PREFIX}${SHA}/`,
      `${PACKAGE_PREFIX}${SHA}?x=1`,
      `${PACKAGE_PREFIX}${SHA}a`,
      `${PACKAGE_PREFIX}main`,
      ` ${PACKAGE_PREFIX}${SHA}`,
    ]) expect(commitOf(url), url).toBeUndefined();
  });

  it('refuses a package that is not a codeload address, and asks nothing of GitHub or npm', async () => {
    const gh = releasedAt();
    const { d, calls } = deps({ fetch: gh.fetch });
    const out = await installUpdate({ ...OFFER, package: `https://evil.example/tar.gz/${SHA}` }, d);
    expect(out.kind).toBe('refused');
    expect(gh.asked).toEqual([]);
    expect(calls.stage).toEqual([]);
  });

  it.each([['short', SHA.slice(0, 12)], ['upper-case', 'A'.repeat(40)], ['not hex', 'z'.repeat(40)]])('refuses a %s commit', async (_what, sha) => {
    const { d, calls } = deps();
    expect((await installUpdate({ ...OFFER, package: `${PACKAGE_PREFIX}${sha}` }, d)).kind).toBe('refused');
    expect(calls.stage).toEqual([]);
  });

  it('refuses a source that is not a full commit', async () => {
    const { d, calls } = deps();
    expect((await installUpdate({ ...OFFER, source: 'b'.repeat(12) }, d)).kind).toBe('refused');
    expect(calls.stage).toEqual([]);
  });

  it('installs the commit offered when its release branch is at it, on main or not: it asks GitHub only that, without a key', async () => {
    const gh = releasedAt();
    const { d, calls } = deps({ fetch: gh.fetch });
    expect((await installUpdate(OFFER, d)).kind).toBe('installed');
    expect(gh.asked).toEqual([`https://api.github.com/repos/hoike-ai/hoike-runner/git/ref/heads/release/${String(RELEASE)}`]);
    expect(calls.stage).toEqual([OFFER.package]);
  });

  it('refuses a commit no release branch is at, such as a fork’s, which GitHub serves under the same address', async () => {
    const { d, calls } = deps({ fetch: releasedAt('c'.repeat(40)).fetch });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'refused', why: `commit ${SHA} is not hoike-ai/hoike-runner’s release ${String(RELEASE)}` });
    expect(calls.stage).toEqual([]);
  });

  it('refuses a release the public repository doesn’t have', async () => {
    const { d, calls } = deps({ fetch: github({ status: 404 }).fetch });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'refused', why: `hoike-ai/hoike-runner has no release ${String(RELEASE)}` });
    expect(calls.stage).toEqual([]);
  });

  it('refuses an offer that doesn’t say its number, and asks nothing', async () => {
    const gh = releasedAt();
    const { d, calls } = deps({ fetch: gh.fetch });
    expect((await installUpdate({ package: OFFER.package, source: SOURCE }, d)).kind).toBe('refused');
    expect([gh.asked, calls.stage]).toEqual([[], []]);
  });

  it('refuses what it downloaded when its stamped number is not the one offered', async () => {
    for (const release of [RELEASE - 1, undefined]) {
      const { d, calls } = deps({ release: { source: SOURCE, agentBrowser: '0.28.1', ...(release !== undefined ? { release } : {}) } });
      expect((await installUpdate(OFFER, d)).kind).toBe('refused');
      expect([calls.install, calls.cleaned]).toEqual([[], 1]);
    }
  });

  it('tells Hoʻike why, but of a failed install only the error’s code: npm’s words can hold a folder or a proxy’s password', () => {
    expect(toldOf({ kind: 'refused', why: 'no release 1' })).toBe('no release 1');
    const told = toldOf({ kind: 'failed', why: 'npm error code ENOSPC /Users/ana/.npm via http://ana:hunter2@proxy.test' });
    expect(told).toBe('the download or the install failed (ENOSPC); the runner’s log on that computer says why');
    expect(toldOf({ kind: 'failed', why: 'it broke in /Users/ana' })).not.toContain('ana');
    expect(toldOf({ kind: 'refused', why: 'x'.repeat(900) })).toHaveLength(500);
  });

  it.each([['down', 'down' as const], ['rate-limited', { status: 403 }], ['failing', { status: 502 }]])('does not update when GitHub is %s, and says it will try again', async (_what, answer) => {
    const { d, calls } = deps({ fetch: github(answer).fetch });
    const out = await installUpdate(OFFER, d);
    expect(out.kind).toBe('unreachable');
    expect(calls.stage).toEqual([]);
  });

  it('refuses what it downloaded when its stamped source is not the one offered, and installs nothing', async () => {
    const { d, calls } = deps({ release: { source: 'c'.repeat(40), agentBrowser: '0.28.1' } });
    const out = await installUpdate(OFFER, d);
    expect(out.kind).toBe('refused');
    expect(calls.stage).toEqual([OFFER.package]);
    expect(calls.install).toEqual([]);
    expect(calls.cleaned).toBe(1);
  });

  it('refuses a package with no stamped source', async () => {
    const { d, calls } = deps({ release: undefined });
    expect((await installUpdate(OFFER, d)).kind).toBe('refused');
    expect(calls.install).toEqual([]);
  });

  it('installs as setup does, with the agent-browser the new package pins, never one from the server', async () => {
    const { d, calls } = deps();
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'installed', source: SOURCE });
    expect(calls.install).toEqual([{ script: join(dir, 'staged', 'node_modules', '@hoike', 'runner', 'bin', 'hoike-runner.mjs'), agentBrowser: '0.28.1' }]);
    expect(calls.cleaned).toBe(1);
  });

  it('refuses an agent-browser pin that is not a plain version', async () => {
    const { d, calls } = deps({ release: { source: SOURCE, agentBrowser: 'latest; rm -rf ~' } });
    expect((await installUpdate(OFFER, d)).kind).toBe('refused');
    expect(calls.install).toEqual([]);
  });

  it('says why when npm or the install fails', async () => {
    const a = deps({ stage: async () => ({ ok: false, why: 'npm error ENOSPC' }) });
    expect(await installUpdate(OFFER, a.d)).toEqual({ kind: 'failed', why: 'npm error ENOSPC' });
    const b = deps({ install: () => ({ kind: 'failed', why: 'disk full', kept: true }) });
    expect(await installUpdate(OFFER, b.d)).toMatchObject({ kind: 'failed' });
    expect(b.calls.cleaned).toBe(1);
  });

  it('downloads nothing when the installed copy is that release already', async () => {
    const gh = releasedAt();
    const { d, calls } = deps({ fetch: gh.fetch, installedSource: () => SOURCE });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'installed', source: SOURCE });
    expect(gh.asked).toEqual([]);
    expect(calls.stage).toEqual([]);
  });

  it('reads a release from a package.json, and nothing that isn’t one', () => {
    expect(releaseOfManifest(JSON.stringify({ hoikeRunner: { source: SOURCE, agentBrowser: '0.27.0' } }))).toEqual({ source: SOURCE, agentBrowser: '0.27.0' });
    expect(releaseOfManifest(JSON.stringify({ hoikeRunner: { source: SOURCE, release: 20261220093000 } }))).toEqual({ source: SOURCE, release: 20261220093000 });
    for (const release of ['20261220093000', -1, 0, 1.5, 2 ** 60]) expect(releaseOfManifest(JSON.stringify({ hoikeRunner: { release } })), String(release)).toEqual({});
    expect(releaseOfManifest(JSON.stringify({ hoikeRunner: { source: 'B'.repeat(40) } }))).toEqual({});
    expect(releaseOfManifest('{')).toEqual({});
  });
});

describe('never back to an older release', () => {
  it('refuses a release numbered lower than the one that runs, without a download', async () => {
    const { d, calls } = deps({ floor: () => RELEASE + 1 });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'refused', why: `this computer doesn’t install ${SOURCE}: it is release ${String(RELEASE)}, older than release ${String(RELEASE + 1)} that runs here` });
    expect([calls.stage, calls.install]).toEqual([[], []]);
  });

  it('installs one numbered the same or higher, and any for a runner with no number', async () => {
    for (const floor of [RELEASE, RELEASE - 1, 0]) expect((await installUpdate(OFFER, deps({ floor: () => floor }).d)).kind, String(floor)).toBe('installed');
  });

  it('two Hoʻikes offering two releases: the newer installs, and the older is then refused without a download', async () => {
    let floor = 100;
    const NEW = { package: `${PACKAGE_PREFIX}${'d'.repeat(40)}`, source: 'e'.repeat(40), release: 300 };
    const newer = deps({ release: { source: NEW.source, agentBrowser: '0.28.1', release: 300 }, fetch: releasedAt('d'.repeat(40)).fetch, floor: () => floor });
    expect((await installUpdate(NEW, newer.d)).kind).toBe('installed');
    floor = 300; // it runs now
    const older = deps({ release: { source: SOURCE, agentBrowser: '0.28.1', release: 200 }, floor: () => floor });
    expect((await installUpdate({ ...OFFER, release: 200 }, older.d)).kind).toBe('refused');
    expect(older.calls.stage).toEqual([]);
  });
});

describe('GitHub’s rate limit', () => {
  const limited = (status: number, headers: Record<string, string>) => (async () => new Response('{}', { status, headers })) as typeof fetch;

  it('is told apart from GitHub being down: 429, or 403 with no requests left or a time to come back', async () => {
    const now = 1_000_000_000_000;
    const ask = (status: number, headers: Record<string, string>) => isPublished(SHA, RELEASE, limited(status, headers), () => now);
    expect(await ask(429, {})).toMatchObject({ ok: false, limited: {} });
    expect(await ask(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 600) })).toMatchObject({ limited: { until: now + 600_000 } });
    expect(await ask(403, { 'retry-after': '120' })).toMatchObject({ limited: { until: now + 120_000 } });
    const plain = await ask(403, {});
    expect(plain).toMatchObject({ ok: false, unreachable: true });
    expect('limited' in plain).toBe(false);
  });

  it('is an outcome of its own, and nothing is downloaded', async () => {
    const { d, calls } = deps({ fetch: limited(429, { 'retry-after': '60' }), now: () => 0 });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'limited', why: 'GitHub is limiting how often this computer may ask it', until: 60_000 });
    expect(calls.stage).toEqual([]);
  });
});

describe('one update at a time on a computer', () => {
  it('with the lock held by another, tries nothing and says busy; the lock is given back after an update either way', async () => {
    const gh = releasedAt();
    const busy = deps({ fetch: gh.fetch, lock: () => ({ ok: false, holder: 4321 }) });
    expect(await installUpdate(OFFER, busy.d)).toEqual({ kind: 'busy', why: 'another update of this runner is under way (process 4321)' });
    expect(gh.asked).toEqual([]);
    let released = 0;
    const ok = deps({ lock: () => ({ ok: true, release: () => { released++; } }) });
    expect((await installUpdate(OFFER, ok.d)).kind).toBe('installed');
    const failed = deps({ lock: () => ({ ok: true, release: () => { released++; } }), stage: async () => ({ ok: false, why: 'npm error' }) });
    expect((await installUpdate(OFFER, failed.d)).kind).toBe('failed');
    expect(released).toBe(2);
  });

  it('refuses one this computer skips, without asking GitHub', async () => {
    const gh = releasedAt();
    const { d } = deps({ fetch: gh.fetch, skipped: () => 'it was installed here and stopped twice before it asked for work' });
    expect(await installUpdate(OFFER, d)).toEqual({ kind: 'refused', why: `this computer doesn’t install ${SOURCE}: it was installed here and stopped twice before it asked for work` });
    expect(gh.asked).toEqual([]);
  });

  it('asked for by a person (`hoike-runner update`), a skipped release is taken off the list and installed, with every other check made', async () => {
    const skipped = new Map([[SOURCE, 'it was installed here and stopped twice before it asked for work']]);
    const { d, calls } = deps({ skipped: (s) => skipped.get(s), unskip: (s) => { skipped.delete(s); } });
    expect(await installUpdate(OFFER, d, { manual: true })).toEqual({ kind: 'installed', source: SOURCE, again: true });
    expect(skipped.size).toBe(0);
    expect(calls.install).toHaveLength(1);
    // Still never a step back, asked for or not.
    const older = deps({ floor: () => RELEASE + 1, unskip: () => undefined });
    expect((await installUpdate(OFFER, older.d, { manual: true })).kind).toBe('refused');
  });

  it('a stuck release (stopped twice, nothing to go back to) is installed anew when a person asks, though it is the copy in place', async () => {
    const skipped = new Map([[SOURCE, 'it was installed here and stopped twice before it asked for work']]);
    const agains: unknown[] = [];
    const { d, calls } = deps({
      skipped: (s) => skipped.get(s), unskip: (s) => { skipped.delete(s); }, installedSource: () => SOURCE,
      install: (script, agentBrowser, how): Installed => { calls.install.push({ script, agentBrowser }); agains.push(how?.again); return { kind: 'installed', changed: true, command: '/x/hoike-runner' }; },
    });
    expect(await installUpdate(OFFER, d, { manual: true })).toEqual({ kind: 'installed', source: SOURCE, again: true });
    expect(calls.stage).toHaveLength(1);
    expect(agains).toEqual([true]);
    // Not skipped, and in place: nothing to do.
    const plain = deps({ installedSource: () => SOURCE });
    expect(await installUpdate(OFFER, plain.d, { manual: true })).toEqual({ kind: 'installed', source: SOURCE });
    expect(plain.calls.stage).toEqual([]);
  });
});

describe('an offer that says it is older', () => {
  it('is refused before anything waits for it, and before GitHub or npm is asked', async () => {
    expect(refusedOffer({ ...OFFER, release: 20261101000000 }, { floor: () => 20261201000000 })).toBe('it is release 20261101000000, older than release 20261201000000 that runs here');
    expect(refusedOffer({ ...OFFER, release: 20261201000000 }, { floor: () => 20261201000000 })).toBeUndefined();
    // With no number, nothing says it is no step back.
    expect(refusedOffer({ package: OFFER.package, source: SOURCE }, {})).toBe('the offer doesn’t say its release number');
    const gh = releasedAt();
    const { d, calls } = deps({ fetch: gh.fetch, floor: () => 20261201000000 });
    expect((await installUpdate({ ...OFFER, release: 20261101000000 }, d)).kind).toBe('refused');
    expect(gh.asked).toEqual([]);
    expect(calls.stage).toEqual([]);
  });
});
