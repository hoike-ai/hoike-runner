import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Installed } from '../setup/app.js';
import { PACKAGE_PREFIX, commitOf, onMain, releaseOfManifest } from './release.js';
import { installUpdate, refusedOffer, type UpdateDeps } from './update.js';

// The security boundary of an update: what this runner will install, whatever a server says. No network: GitHub and npm are fakes.

const SHA = 'a'.repeat(40);
const SOURCE = 'b'.repeat(40);
const OFFER = { package: `${PACKAGE_PREFIX}${SHA}`, source: SOURCE };

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'update-test-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** GitHub's compare answer, or a network failure. */
function github(answer: { status: number; body?: unknown } | 'down') {
  const asked: string[] = [];
  const fetch = (async (url: string | URL) => {
    asked.push(String(url));
    if (answer === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}
const compare = (status: string, mergeBase = SHA) => github({ status: 200, body: { status, merge_base_commit: { sha: mergeBase } } });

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
  const release = 'release' in over ? over.release : { source: SOURCE, agentBrowser: '0.28.1' };
  const d: UpdateDeps = {
    fetch: compare('behind').fetch,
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
    const gh = compare('behind');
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

  it('asks GitHub whether the commit is on the public repository’s main, without a key', async () => {
    const gh = compare('behind');
    const { d } = deps({ fetch: gh.fetch });
    expect((await installUpdate(OFFER, d)).kind).toBe('installed');
    expect(gh.asked).toEqual([`https://api.github.com/repos/hoike-ai/hoike-runner/compare/main...${SHA}`]);
  });

  it.each(['diverged', 'ahead'])('refuses a commit that is not on main (%s)', async (status) => {
    const { d, calls } = deps({ fetch: compare(status).fetch });
    const out = await installUpdate(OFFER, d);
    expect(out).toMatchObject({ kind: 'refused' });
    expect(calls.stage).toEqual([]);
  });

  it('refuses when GitHub says main and the commit meet somewhere else', async () => {
    expect((await onMain(SHA, compare('behind', 'c'.repeat(40)).fetch)).ok).toBe(false);
    expect((await onMain(SHA, compare('identical').fetch)).ok).toBe(true);
  });

  it('refuses a commit GitHub doesn’t know', async () => {
    const { d, calls } = deps({ fetch: github({ status: 404 }).fetch });
    expect((await installUpdate(OFFER, d)).kind).toBe('refused');
    expect(calls.stage).toEqual([]);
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
    const gh = compare('behind');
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
  it('refuses a release numbered lower than the one that runs, after reading it, installs nothing, and remembers it', async () => {
    const skipped = new Map<string, string>();
    const { d, calls } = deps({ release: { source: SOURCE, agentBrowser: '0.28.1', release: 20261201000000 }, floor: () => 20261210000000, skip: (s, why) => { skipped.set(s, why); } });
    const out = await installUpdate(OFFER, d);
    expect(out).toEqual({ kind: 'refused', why: `${SOURCE} is release 20261201000000, older than release 20261210000000 that runs here` });
    expect(calls.stage).toEqual([OFFER.package]);
    expect(calls.install).toEqual([]);
    expect(calls.cleaned).toBe(1);
    expect(skipped.get(SOURCE)).toMatch(/older than release 20261210000000/);
  });

  it('counts a release with no number as 0: older than any numbered one, and fine for a runner with none', async () => {
    expect((await installUpdate(OFFER, deps({ floor: () => 1 }).d)).kind).toBe('refused');
    expect((await installUpdate(OFFER, deps({ floor: () => 0 }).d)).kind).toBe('installed');
  });

  it('installs one numbered the same or higher', async () => {
    const r = { source: SOURCE, agentBrowser: '0.28.1', release: 20261210000000 };
    expect((await installUpdate(OFFER, deps({ release: r, floor: () => 20261210000000 }).d)).kind).toBe('installed');
    expect((await installUpdate(OFFER, deps({ release: r, floor: () => 20261209000000 }).d)).kind).toBe('installed');
  });

  it('two Hoʻikes offering two releases: the newer installs, and the older is then refused without a download', async () => {
    const skipped = new Map<string, string>();
    let floor = 100;
    const NEW = { package: `${PACKAGE_PREFIX}${'d'.repeat(40)}`, source: 'e'.repeat(40) };
    const newer = deps({ release: { source: NEW.source, agentBrowser: '0.28.1', release: 300 }, fetch: compare('behind', 'd'.repeat(40)).fetch, floor: () => floor });
    expect((await installUpdate(NEW, newer.d)).kind).toBe('installed');
    floor = 300; // it runs now
    const older = deps({ release: { source: SOURCE, agentBrowser: '0.28.1', release: 200 }, floor: () => floor, skip: (s, why) => { skipped.set(s, why); }, skipped: (s) => skipped.get(s) });
    expect((await installUpdate(OFFER, older.d)).kind).toBe('refused');
    expect((await installUpdate(OFFER, older.d)).kind).toBe('refused');
    expect(older.calls.stage).toHaveLength(1);
  });
});

describe('GitHub’s rate limit', () => {
  const limited = (status: number, headers: Record<string, string>) => (async () => new Response('{}', { status, headers })) as typeof fetch;

  it('is told apart from GitHub being down: 429, or 403 with no requests left or a time to come back', async () => {
    const now = 1_000_000_000_000;
    expect(await onMain(SHA, limited(429, {}), () => now)).toMatchObject({ ok: false, limited: {} });
    expect(await onMain(SHA, limited(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 600) }), () => now)).toMatchObject({ limited: { until: now + 600_000 } });
    expect(await onMain(SHA, limited(403, { 'retry-after': '120' }), () => now)).toMatchObject({ limited: { until: now + 120_000 } });
    const plain = await onMain(SHA, limited(403, {}), () => now);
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
    const gh = compare('behind');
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
    const gh = compare('behind');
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
    const older = deps({ release: { source: SOURCE, agentBrowser: '0.28.1', release: 20261101000000 }, floor: () => 20261201000000, unskip: () => undefined });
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
    // An offer with no number is checked once downloaded, as before.
    expect(refusedOffer(OFFER, { floor: () => 20261201000000 })).toBeUndefined();
    const gh = compare('behind');
    const { d, calls } = deps({ fetch: gh.fetch, floor: () => 20261201000000 });
    expect((await installUpdate({ ...OFFER, release: 20261101000000 }, d)).kind).toBe('refused');
    expect(gh.asked).toEqual([]);
    expect(calls.stage).toEqual([]);
  });
});
