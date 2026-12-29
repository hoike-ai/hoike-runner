import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli, AgentBrowserRefusedError, AgentBrowserTimeoutError, type BatchItem, type CliRunner, type ExecFn } from './cli.js';
import type { DateField } from '../../core/driver.js';
import { FixtureDriver, type BrowserDriver, type FixtureSpec } from '../../core/driver.js';
import { withOriginGuard } from '../../screens/origin-guard.js';

// A step used to spawn 15 to 23 agent-browser processes at about 0.27 s each. These tests pin how the count came down:
// commands that go together share one process (`batch`), a read of the page that is still good is not repeated, and a link is read
// once per click. 
afterEach(() => vi.restoreAllMocks());

describe('AgentBrowserCli.batch', () => {
  const answer = (items: unknown[], exitCode = 0): ExecFn => async () => ({ stdout: JSON.stringify(items), exitCode });

  it('sends the commands on standard input in ONE process, and answers each on its own', async () => {
    const seen: Array<{ args: string[]; input?: string }> = [];
    const exec: ExecFn = async (_c, args, opts) => {
      seen.push({ args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
      return { stdout: JSON.stringify([{ command: ['get', 'url'], success: true, error: null, result: { url: '/x' } }, { command: ['click', '@e9'], success: false, error: 'Element not found', result: null }, { command: ['console'], success: true, error: null, result: null }]), exitCode: 1 };
    };
    const items = await new AgentBrowserCli({ session: 's1', exec }).batch([['get', 'url'], ['click', '@e9'], ['console']]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args).toEqual(['--json', '--session', 's1', 'batch']);
    expect(JSON.parse(seen[0]!.input!)).toEqual([['get', 'url'], ['click', '@e9'], ['console']]);
    // A batch exits non-zero when one command failed; the answer is still read, and says which one failed.
    expect(items).toEqual([{ ok: true, data: { url: '/x' } }, { ok: false, error: 'Element not found' }, { ok: true, data: null }]);
  });

  it('can stop at the first failure', async () => {
    const seen: string[][] = [];
    const exec: ExecFn = async (_c, args) => { seen.push(args); return { stdout: '[]', exitCode: 0 }; };
    await new AgentBrowserCli({ session: 's', exec }).batch([['focus', '@e1']], { bail: true });
    expect(seen[0]).toEqual(['--json', '--session', 's', 'batch', '--bail']);
  });

  it('holds every command to the same policy as a single call, before anything is spawned', async () => {
    let spawned = 0;
    const exec: ExecFn = async () => { spawned++; return { stdout: '[]', exitCode: 0 }; };
    const cli = new AgentBrowserCli({ session: 's', exec, allowEval: false });
    await expect(cli.batch([['get', 'url'], ['chat', 'hello']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(cli.batch([['eval', 'document.cookie']])).rejects.toThrow(/page script/);
    await expect(cli.batch([['open', 'https://x.test', '--profile', '/p']])).rejects.toThrow(/--profile/);
    await expect(cli.batch([['batch', 'x']])).rejects.toThrow(/not allowed/); // a batch cannot hide a batch
    expect(spawned).toBe(0);
    // The raw policy refuses what raw refuses.
    await expect(new AgentBrowserCli({ session: 's', exec, policy: 'raw' }).batch([['close']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
  });

  it('throws for output it cannot read, and for a timeout; an empty list spawns nothing', async () => {
    await expect(new AgentBrowserCli({ session: 's', exec: async () => ({ stdout: 'nope', exitCode: 0 }) }).batch([['get', 'url']])).rejects.toThrow(/unparseable/);
    await expect(new AgentBrowserCli({ session: 's', exec: async () => ({ stdout: JSON.stringify({ success: false, error: 'no session' }), exitCode: 1 }) }).batch([['get', 'url']])).rejects.toThrow(/no session/);
    await expect(new AgentBrowserCli({ session: 's', exec: async () => ({ stdout: '', exitCode: 1, timedOut: true }) }).batch([['get', 'url']])).rejects.toBeInstanceOf(AgentBrowserTimeoutError);
    let spawned = 0;
    expect(await new AgentBrowserCli({ session: 's', exec: async () => { spawned++; return answer([])(undefined as never, [], undefined); } }).batch([])).toEqual([]);
    expect(spawned).toBe(0);
  });
});

/** A CLI that answers like agent-browser and counts PROCESSES: a batch is one. */
function countingCli(answers: Record<string, unknown> = {}) {
  const processes: string[] = [];
  const respond = (c: string[]): unknown => answers[c.join(' ')] ?? answers[c[0]!] ?? null;
  const cli: CliRunner = {
    async run<T>(args: string[]): Promise<T> {
      processes.push(args.join(' '));
      return respond(args) as T;
    },
    async batch(commands: string[][]): Promise<BatchItem[]> {
      processes.push(`[${commands.map((c) => c.join(' ')).join(' | ')}]`);
      return commands.map((c) => ({ ok: true as const, data: respond(c) }));
    },
  };
  return { cli, processes };
}

const PAGE = (url: string, name = 'Go') => ({ origin: url, refs: { e1: { name, role: 'button' } }, snapshot: `- button "${name}" [ref=e1]` });

describe('reading the page', () => {
  it('takes the address from the snapshot itself, and asks for it only when the snapshot has none', async () => {
    const own = countingCli({ snapshot: PAGE('https://staging.example.test/groups/g1/meetings?x=1#top') });
    expect((await new AgentBrowserDriver({ cli: own.cli }).snapshot()).url).toBe('https://staging.example.test/groups/g1/meetings?x=1#top');
    expect(own.processes).toEqual(['snapshot']);
    const none = countingCli({ snapshot: PAGE('/p'), 'get url': { url: 'https://staging.example.test/p' } });
    expect((await new AgentBrowserDriver({ cli: none.cli }).snapshot()).url).toBe('https://staging.example.test/p');
    expect(none.processes).toEqual(['snapshot', 'get url']);
  });

  it('hands back a read that is young enough and that nothing has changed since; never to a caller that did not ask', async () => {
    const { cli, processes } = countingCli({ snapshot: PAGE('https://x.test/a') });
    const d = new AgentBrowserDriver({ cli });
    const a = await d.snapshot();
    expect(await d.snapshot({ maxAgeMs: 2000 })).toBe(a);
    expect(processes).toEqual(['snapshot']);
    await d.snapshot(); // a caller that did not say it can reuse always reads (a wait that polls)
    expect(processes).toEqual(['snapshot', 'snapshot']);
  });

  it('reads again after any command that can change the page, and after the age runs out', async () => {
    const { cli, processes } = countingCli({ snapshot: PAGE('https://x.test/a') });
    const d = new AgentBrowserDriver({ cli });
    await d.snapshot();
    await d.dispatch({ kind: 'click', target: { ref: '@e1' } });
    await d.snapshot({ maxAgeMs: 2000 });
    await d.open('https://x.test/b');
    await d.snapshot({ maxAgeMs: 2000 });
    await d.setDateField({ name: 'D', kind: 'date', region: [], segments: [{ ref: '@m', unit: 'month', value: '' }, { ref: '@d', unit: 'day', value: '' }, { ref: '@y', unit: 'year', value: '' }] }, '2026-12-01');
    await d.snapshot({ maxAgeMs: 2000 });
    expect(processes.filter((p) => p === 'snapshot')).toHaveLength(4);
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    await d.snapshot(); // read at t0
    const n = processes.length;
    now.mockReturnValue(1_001_900);
    await d.snapshot({ maxAgeMs: 2000 });
    expect(processes).toHaveLength(n); // 1.9 s old: still good
    now.mockReturnValue(1_002_100);
    await d.snapshot({ maxAgeMs: 2000 });
    expect(processes).toHaveLength(n + 1); // 2.1 s old: read again
  });

  it('a read-only raw command leaves an earlier read good; a script does not', async () => {
    const raw = countingCli({ 'get title': { title: 'T' }, eval: { result: 1 } });
    const { cli, processes } = countingCli({ snapshot: PAGE('https://x.test/a') });
    const d = new AgentBrowserDriver({ cli, rawCli: raw.cli });
    await d.snapshot();
    await d.raw(['get', 'title']);
    await d.snapshot({ maxAgeMs: 2000 });
    expect(processes).toEqual(['snapshot']);
    await d.evalScript('1');
    await d.snapshot({ maxAgeMs: 2000 });
    expect(processes).toEqual(['snapshot', 'snapshot']);
  });
});

describe('a step\'s commands share processes', () => {
  it('begin is ONE process that also reads the page, so the first read of the step is free; end is ONE process', async () => {
    const { cli, processes } = countingCli({ snapshot: PAGE('https://x.test/a'), errors: { errors: [] }, console: { messages: [] }, 'network har stop': { requestCount: 0 } });
    const d = new AgentBrowserDriver({ cli });
    await d.beginObservation();
    expect(processes).toEqual(['[snapshot | console --clear | errors --clear | network har start]']);
    const page = await d.snapshot({ maxAgeMs: 2000 });
    expect(page.url).toBe('https://x.test/a');
    expect(processes).toHaveLength(1);
    await d.endObservation();
    expect(processes).toHaveLength(2);
    expect(processes[1]).toMatch(/^\[network har stop \S+step\.har \| console \| errors \| console --clear \| errors --clear\]$/);
  });

  it('a date is set in ONE process, and a failing key press says so', async () => {
    const { cli, processes } = countingCli();
    const field: DateField = { name: 'Starts', kind: 'datetime', region: [], segments: ['month', 'day', 'year', 'hour', 'minute', 'ampm'].map((unit, i) => ({ ref: `@s${String(i)}`, unit: unit as DateField['segments'][number]['unit'], value: '' })) };
    await new AgentBrowserDriver({ cli }).setDateField(field, '2026-12-01T18:05');
    expect(processes).toHaveLength(1);
    const failing: CliRunner = { run: async <T>() => null as T, batch: async () => [{ ok: true, data: null }, { ok: false, error: 'Element not found' }] };
    await expect(new AgentBrowserDriver({ cli: failing }).setDateField(field, '2026-12-01T18:05')).rejects.toThrow(/Element not found/);
  });

  it('a link target is read in ONE command: the address comes from the answer', async () => {
    const { cli, processes } = countingCli({ 'get attr @e1 href': { origin: 'https://staging.example.test/groups/g1', value: '/groups/g1/meetings' } });
    expect(await new AgentBrowserDriver({ cli }).hrefOf('@e1')).toBe('https://staging.example.test/groups/g1/meetings');
    expect(processes).toEqual(['get attr @e1 href']);
  });
});

describe('the origin guard reads a link once per click', () => {
  const ORIGIN = 'https://staging.example.test';
  const spec: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: `${ORIGIN}/a`, elements: [{ ref: '@e1', role: 'link', name: 'Go' }] }], transitions: [] };
  function guarded() {
    const inner = new FixtureDriver(spec);
    let reads = 0;
    inner.hrefOf = async (ref) => { reads++; return ref === '@away' ? 'https://evil.example/x' : `${ORIGIN}/b`; };
    return { driver: withOriginGuard(inner as BrowserDriver, [ORIGIN], ORIGIN), reads: () => reads };
  }

  it('the click that follows the executor\'s own check does not read the link again', async () => {
    const g = guarded();
    await g.driver.hrefOf!('@e1');
    await g.driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(g.reads()).toBe(1);
  });

  it('a click with no check before it reads the link, and so does the next click on the same one', async () => {
    const g = guarded();
    await g.driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    await g.driver.hrefOf!('@e1');
    await g.driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    await g.driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(g.reads()).toBe(3); // 1 (click) + 1 (check) + 0 (its click) + 1 (the second click had nothing remembered)
  });

  it('never trusts a read after the page was read again, or for another link', async () => {
    const g = guarded();
    await g.driver.hrefOf!('@e1');
    await g.driver.snapshot();
    await g.driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(g.reads()).toBe(2);
    await g.driver.hrefOf!('@e1');
    await g.driver.dispatch({ kind: 'click', target: { ref: '@other' } });
    expect(g.reads()).toBe(4);
  });

  it('still refuses a link that leaves the environment, checked or not', async () => {
    const g = guarded();
    await g.driver.hrefOf!('@away');
    await expect(g.driver.dispatch({ kind: 'click', target: { ref: '@away' } })).rejects.toThrow(/leads outside this environment/);
    await expect(g.driver.dispatch({ kind: 'click', target: { ref: '@away' } })).rejects.toThrow(/leads outside this environment/);
  });
});
