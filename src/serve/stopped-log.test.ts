import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type FinishedEvent, type Job, type JobEvent, type RunnerKeyType } from '../contract/index.js';
import { FixtureDriver, type ReviewCommand, type ReviewCommandResult, type FixtureSpec } from '../core/driver.js';
import { AgentBrowserError } from '../medium/browser/cli.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from './execute.js';
import { KEEP_LAST, KEEP_MS, errorInFull, keepFolder, logBehind, saidHere, tidyKept } from './stopped-log.js';

// What a job that did not pass leaves on the runner's own computer, and what of it goes to Hoʻike: only where to look.

const SITE = 'https://books.test';
const LOG = join(homedir(), '.config/hoike-runner/logs/runner.log');
const LEAK = 'Dear Leilani, hunter2-secret wss://live.books.test/s?ticket=tk_9981';
const spec: FixtureSpec = {
  start: 'home', transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: 'e2', toSig: 'home' }],
  states: [{ sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }, { ref: 'e2', role: 'link', name: 'More' }] }],
};
const jobOf = (over: object = {}): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: `${SITE}/`, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, steps: [{ event: { kind: 'navigate', payload: '/' } }, { event: { kind: 'click' }, targetName: 'More' }], checks: [] },
  ...over,
} as unknown as Job);

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stopped-log-')); vi.stubEnv('TMPDIR', root); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** A browser whose guard answers: a sign-in holds each page to reading, on every runner. */
class Guarded extends FixtureDriver {
  /** The in-page guard: whether the document may write now. */
  private writing = false;
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    for (const c of commands) if (c.kind === 'eval' && c.script.includes('signIn')) this.writing = !c.script.includes('signIn("")');
    return commands.map(() => ({ ok: true, value: this.writing }));
  }
}

async function run(change: (d: FixtureDriver) => void, o: { job?: object; keyType?: RunnerKeyType; logFile?: string | undefined; load?: number; abort?: AbortController } = {}): Promise<{ last: FinishedEvent; sent: string; lines: string[]; left: string[] }> {
  const events: JobEvent[] = [];
  const lines: string[] = [];
  const driver = new Guarded(spec);
  change(driver);
  const keyType = o.keyType ?? 'customer';
  const execute = makeExecutor({
    keyType, version: '1.0.0', env: keyType === 'hosted' ? { HOIKE_EGRESS_PROXY: 'http://egress:3128' } : {}, secrets: storeFor([SITE], { owner_password: 'hunter2-secret' }), log: (l) => lines.push(l),
    logFile: 'logFile' in o ? o.logFile : LOG, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => driver, load: () => ({ load: o.load ?? 1, processors: 10 }),
  });
  await execute(jobOf(o.job), { emit: async (e) => { events.push(e); }, signal: (o.abort ?? new AbortController()).signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
  const last = events.at(-1) as FinishedEvent;
  expect(acceptEvent(JSON.parse(JSON.stringify(last)))).toMatchObject({ ok: true });
  return { last, sent: JSON.stringify(events), lines, left: readdirSync(root).filter((f) => f.startsWith('hoike-job-')) };
}
const leaky = (): Error => new AgentBrowserError(LEAK);
const opens = (d: FixtureDriver): void => { const open = d.open.bind(d); d.open = async (url) => { if (url !== 'about:blank') throw leaky(); await open(url); }; };
const clicks = (d: FixtureDriver): void => { d.dispatch = async (e) => { if (e.kind === 'click') throw leaky(); }; };

describe('a job that stopped', () => {
  it('has its error in full in this computer’s log, without the secret, and Hoʻike gets the type, the phase and where to look', async () => {
    const r = await run(opens);
    expect(r.last.summary.reason).toMatch(/did not open: an error the runner did not expect \(AgentBrowserError\)\. .*Details in ~\/\.config\/hoike-runner\/logs\/runner\.log on that computer\.$/);
    expect(r.sent).not.toMatch(/Leilani|ticket|tk_9981|hunter2|hoike-job-/);
    expect(r.sent).not.toContain(homedir());
    expect(r.left).toEqual([expect.stringMatching(/^hoike-job-kept-\d+-/)]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain(`job job1: stopped; its temporary folder is kept until `);
    expect(r.lines[0]).toContain(join(root, r.left[0]!));
    expect(r.lines[0]).toContain('Dear Leilani, [redacted] wss://live.books.test/s?ticket=tk_9981');
    expect(r.lines[0]).toMatch(/\n {4}\s*at .*stopped-log\.test\.ts/);
    expect(r.lines[0]).not.toContain('hunter2');
  });

  it('says the same of a sign-in, a page that can’t be read, a crawl and a reach check', async () => {
    const signIn = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Never there' }], steps: [{ event: { kind: 'navigate', payload: '/' } }, { event: { kind: 'click' }, targetName: 'More' }, { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }] };
    const reads = (d: FixtureDriver): void => { let lost = false; const read = d.snapshot.bind(d); d.snapshot = async () => { if (lost) throw leaky(); return read(); }; d.dispatch = async (e) => { lost ||= e.kind === 'click'; }; };
    let n = 0;
    const later = (d: FixtureDriver): void => { const open = d.open.bind(d); d.open = async (url) => { if (url !== 'about:blank' && ++n > 1) throw leaky(); await open(url); }; };
    const got = [
      await run(clicks, { load: 63, job: { signIn, secrets: ['owner_password'], work: { ...jobOf().work, role: 'owner' } } }), await run(reads, { load: 63 }),
      await run(later, { load: 63, job: { kind: 'crawl', work: { role: 'anonymous', startUrls: [`${SITE}/`], maxStates: 5, stopWhenFull: true, checks: [] } } }),
      await run(opens, { load: 63, job: { kind: 'reach', work: { role: 'anonymous' } } }),
    ];
    for (const r of got) {
      expect(r.last.summary.reason ?? r.last.summary.ended).toMatch(/That computer was very busy: load 63 on 10 processors\. .*Details in ~\/\.config\/hoike-runner\/logs\/runner\.log on that computer\.$/);
      expect((r.last.summary.reason ?? r.last.summary.ended)!.match(/very busy/g)).toHaveLength(1);
      expect(r.lines.at(-1)).toContain('Dear Leilani, [redacted]');
      expect(r.sent).not.toMatch(/Leilani|ticket/);
    }
  });

  it('points to no log when there is no file, and a step that failed is in the log too', async () => {
    const r = await run(opens, { logFile: undefined });
    expect(r.last.summary.reason).not.toContain('Details in');
    expect(r.lines[0]).toContain('Leilani');
    const step = await run(clicks);
    expect(step.last.status).toBe('failed');
    expect(step.lines[0]).toMatch(/^job job1: failed; its temporary folder is kept/);
    expect(step.lines[0]).toContain('Leilani');
  });

  it('gives the numbers of a busy computer when a replayed step failed by itself, with no log to look in', async () => {
    const r = await run(() => undefined, { load: 63, job: { work: { ...jobOf().work, window: { from: 1 }, steps: [{ event: { kind: 'click' }, targetName: 'Nowhere' }, { event: { kind: 'click' }, targetName: 'More' }] } } });
    expect(r.last.summary).toMatchObject({ replayFailedAt: 0, reason: expect.stringMatching(/That computer was very busy: load 63 on 10 processors\.$/) });
  }, 30_000); // the missing target is waited for, as in a real run

  it('leaves nothing on Hoʻike’s own runner, whose log is Hoʻike’s', async () => {
    const r = await run(opens, { keyType: 'hosted', load: 63 });
    expect(r.last.summary.reason).not.toContain('busy');
    expect(r.last.status).toBe('error');
    expect([r.lines, r.left]).toEqual([[], []]);
    expect(r.last.summary.reason).not.toContain('Details in');
  });

  it('leaves nothing when it passed, or was cancelled', async () => {
    const passed = await run(() => undefined, { job: { work: { ...jobOf().work, steps: [{ event: { kind: 'navigate', payload: '/' } }] } } });
    expect([passed.last.status, passed.lines, passed.left]).toEqual(['passed', [], []]);
    const abort = new AbortController();
    const cancelled = await run((d) => { d.dispatch = async () => { abort.abort(); throw leaky(); }; }, { abort });
    expect([cancelled.lines, cancelled.left]).toEqual([[], []]);
  });
});

describe('the folders that are kept', () => {
  const NOW = 1_800_000_000_000;
  const make = (name: string): string => { const p = join(root, name); mkdirSync(p); writeFileSync(join(p, 'f'), 'x'); return p; };

  it('go after a day, and there are five at most; the folder of a job that runs is left alone', () => {
    const running = make('hoike-job-abc123');
    const kept = Array.from({ length: 7 }, (_, i) => keepFolder(make(`hoike-job-n${String(i)}`), NOW + i)!);
    expect(tidyKept(root, NOW + 10)).toBe(KEEP_MS + 2 - 10); // the oldest that stays was kept at NOW + 2
    expect(kept.map((p) => existsSync(p))).toEqual([false, false, true, true, true, true, true]);
    expect(kept.filter((p) => existsSync(p))).toHaveLength(KEEP_LAST);
    tidyKept(root, NOW + 4 + KEEP_MS);
    expect(kept.map((p) => existsSync(p))).toEqual([false, false, false, false, false, true, true]);
    expect(tidyKept(root, NOW + 6 + KEEP_MS)).toBeUndefined();
    expect(readdirSync(root)).toEqual(['hoike-job-abc123']);
    expect(existsSync(running)).toBe(true);
  });

  it('are kept without Chrome’s profile, wherever it is, and with everything else', () => {
    const dir = make('hoike-job-p1');
    const files = { 'agent-browser-chrome-764d47c2/Default/Cookies': 0, 'inner/profile/Local State': 0, 'inner/profile/Default/Cookies': 0, 'inner/run.log': 1, 'shots/step-1.png': 1 };
    for (const f of Object.keys(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), 'x'); }
    const kept = keepFolder(dir, NOW)!;
    expect(readdirSync(kept, { recursive: true }).sort()).toEqual(['f', 'inner', 'inner/run.log', 'shots', 'shots/step-1.png']);
    expect(existsSync(dir)).toBe(false);
  });

  it('a profile that cannot be taken away takes the folder with it, or at least it is not kept', () => {
    const dir = make('hoike-job-p2');
    const profile = join(dir, 'agent-browser-chrome-1');
    mkdirSync(join(profile, 'Default'), { recursive: true });
    writeFileSync(join(profile, 'Default/Cookies'), 'x');
    chmodSync(join(profile, 'Default'), 0o500);
    try { expect(keepFolder(dir, NOW)).toBeUndefined(); } finally { chmodSync(join(profile, 'Default'), 0o700); }
    expect(readdirSync(root).filter((f) => f.includes('kept'))).toEqual([]);
  });

  it('are for this user alone to read', () => {
    const p = keepFolder(mkdtempSync(join(root, 'hoike-job-')), NOW)!;
    expect(statSync(p).mode & 0o077).toBe(0);
  });
});

describe('the words', () => {
  it('no page can start a line of the log, and causes are told', () => {
    const text = errorInFull(new Error('outer', { cause: new Error('a\r\n2026 forged\u001b[31m hoike_run_abc123') }), {});
    expect(text).toMatch(/caused by Error: a\n {4}2026 forged \[31m \[redacted\]/);
    expect(text.split('\n').slice(1).every((l) => l.startsWith('    '))).toBe(true);
  });
  it('a long reason is cut before the place to look, not after', () => {
    const said = saidHere('x'.repeat(600), { load: { load: 1, processors: 10 }, logFile: LOG });
    expect(said).toHaveLength(500);
    expect(said).toMatch(/x\. Details in ~\/\.config\/hoike-runner\/logs\/runner\.log on that computer\.$/);
  });
  it('the log is named only when what the runner says goes there', () => {
    const [a, b] = [join(root, 'a.log'), join(root, 'b.log')];
    writeFileSync(b, '');
    const fd = openSync(a, 'a');
    try { expect([logBehind(a, fd), logBehind(b, fd), logBehind(join(root, 'none'), fd)]).toEqual([a, undefined, undefined]); } finally { closeSync(fd); }
  });
});
