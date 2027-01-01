import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import { AgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AgentBrowserCli, type ExecFn } from '../medium/browser/cli.js';
import { createStepEngine } from '../steps/engine.js';
import type { SessionDriverFactory } from './browser.js';
import { rawNature, SECRET_FIELD_PROBE } from './script-fence.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService, type SessionEnd, type SessionServiceDeps } from './service.js';
import { done, raw, refusal, script, send, sessionJob } from './session.testkit.js';

const SITE = 'https://books.test';
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'link', name: 'Dune', href: `${SITE}/books/dune`, box: { x: 1, y: 2, width: 30, height: 10 } }, { ref: '@e2', role: 'link', name: 'Elsewhere', href: 'https://other.test/' }], text: [{ text: 'Welcome', region: [] }] },
    { sig: 'dune', url: `${SITE}/books/dune`, elements: [{ ref: '@e1', role: 'heading', name: 'Dune' }], text: [{ text: 'A desert planet', region: [] }], console: [{ type: 'error', text: 'cover missing' }] },
  ],
  transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: '@e1', toSig: 'dune' }],
  results: { 'document.title': 'Books', 'attr @e1 type': null },
};

/** The fake browser, with the probe a script needs answered, and a way to lose it. */
class Fake extends FixtureDriver {
  field: 'filled' | 'empty' | 'broken' = 'empty';
  gone = false;
  closed = 0;
  killed = 0;
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    return commands.map((c) => (c.kind === 'eval' && c.script === SECRET_FIELD_PROBE && this.field !== 'broken' ? { ok: true, value: this.field } : { ok: false, error: 'no answer' }));
  }
  closedReason(): { reason: 'native_dialog_unhandled' } | undefined { return this.gone ? { reason: 'native_dialog_unhandled' } : undefined; }
  override async close(): Promise<void> { this.closed++; }
  async forceClose(): Promise<{ how: 'closed' }> { this.killed++; return { how: 'closed' }; }
}

const services: SessionService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((s) => s.shutdown()));
});

function setup(over: Partial<SessionServiceDeps> = {}) {
  const drivers: Fake[] = [];
  const opened: Array<Parameters<SessionDriverFactory>[1]> = [];
  const ends: SessionEnd[] = [];
  const service = new SessionService({
    keyType: 'customer', env: {}, engine: createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 300 }), onEnd: (e) => ends.push(e),
    createDriver: (_name, o) => { opened.push(o); const d = new Fake(spec); drivers.push(d); return d; },
    ...over,
  });
  services.push(service);
  return { service, ends, opened, get driver() { return drivers.at(-1)!; } };
}
async function opened(over: Partial<SessionServiceDeps> = {}, change?: Parameters<typeof sessionJob>[1]) {
  const t = setup(over);
  expect(await t.service.hold(sessionJob(SITE, change))).toMatchObject({ ok: true });
  await done(t.service, 'open');
  return t;
}

describe('taking on a session', () => {
  it('refuses another kind of job, a second of the same, one past its room, and one it cannot sign in to', async () => {
    const { service } = setup({ maxSessions: 1 });
    const recipe = { how: 'recipe', role: 'anonymous', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }] };
    expect(await service.hold(sessionJob(SITE, (j) => { j.signIn = recipe; }))).toMatchObject({ ok: false, message: expect.stringContaining('types no named secret') });
    expect(await service.hold(sessionJob(SITE, (j) => { j.target.refusedHosts = [new URL(SITE).hostname]; }))).toMatchObject({ ok: false, code: 'env_refused' });
    expect((await service.hold(sessionJob(SITE))).ok).toBe(true);
    expect(await service.hold(sessionJob(SITE))).toMatchObject({ ok: false, message: expect.stringContaining('already here') });
    expect(await service.hold(sessionJob(SITE, (j) => { j.jobId = 'ses_2'; }))).toMatchObject({ ok: false, message: expect.stringContaining('no room') });
  });

  it('from Hoʻike signs in with the values of its product and environment only; one asked for on this computer has those for any environment', async () => {
    const recipe = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps: [{ event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }] };
    const job = () => sessionJob(SITE, (j) => { j.signIn = recipe; j.secrets = ['owner_password']; j.work.role = 'owner'; });
    const holding = (entry: string, products?: string[]) => setup({ secrets: storeFor([SITE], { [entry]: { value: 'correct-horse', ...(products ? { products } : {}) } }) }).service;
    for (const [entry, products, taken] of [
      ['owner_password', undefined, true], ['owner_password', ['books'], true], ['owner_password', ['ledger'], false],
      ['owner_password@books-staging', undefined, true], ['owner_password@books-local', undefined, false],
    ] as const) expect((await holding(entry, products && [...products]).hold(job())).ok, `${entry} ${String(products)}`).toBe(taken);
    expect((await holding('owner_password', ['ledger']).holdDirect(job(), { writes: 'none' })).ok).toBe(true);
    expect((await holding('owner_password@books-staging').holdDirect(job(), { writes: 'none' })).ok).toBe(false);
  });

  it('types a code from the mail of its test account, and no answer holds it; asked for on this computer, it says there is no such mail', async () => {
    const CODE = '481516';
    const asked: unknown[] = [];
    const { service } = setup({ createDriver: () => new Fake({ start: 'code', transitions: [], states: [{ sig: 'code', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'textbox', name: 'Code' }], text: [{ text: `The code ${CODE} was sent`, region: [] }] }] }) });
    expect((await service.hold(sessionJob(SITE), async (want) => { asked.push(want); return CODE; })).ok).toBe(true);
    await done(service, 'open');
    const step = { event: { kind: 'fill', payload: '{{inbox.code}}' }, targetName: 'Code' };
    const answer = await done(service, 'execute', { steps: [step] });
    expect(asked).toEqual([{ want: 'code' }]);
    expect(JSON.stringify(answer)).toContain('{{inbox.code}}');
    expect(JSON.stringify([answer, await done(service, 'observe')])).not.toContain(CODE);
    const here = setup().service;
    const recipe = { how: 'recipe', role: 'anonymous', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps: [step] };
    expect(await here.holdDirect(sessionJob(SITE, (j) => { j.signIn = recipe; }), { writes: 'none' })).toMatchObject({ ok: false, message: expect.stringContaining('no mail can be read here') });
  });

  it('Hoʻike\'s own runner takes none without its egress proxy', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    expect(await setup({ keyType: 'hosted', lookup }).service.hold(sessionJob(SITE))).toMatchObject({ ok: false, message: expect.stringContaining('HOIKE_EGRESS_PROXY') });
    expect((await setup({ keyType: 'hosted', lookup, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } }).service.hold(sessionJob(SITE))).ok).toBe(true);
  });

  it('answers a malformed command, an unknown session, another lease, and a command before open', async () => {
    const { service } = setup();
    expect(await refusal(service, 'observe')).toMatchObject({ code: 'not_found' });
    await service.hold(sessionJob(SITE));
    expect(await refusal(service, 'observe')).toMatchObject({ code: 'not_open' });
    expect(await refusal(service, 'observe', { leaseId: 'lease_0' })).toMatchObject({ code: 'lease_lost' });
    expect(await refusal(service, 'observe', { contract: 1 })).toMatchObject({ code: 'contract_version' });
    expect(await refusal(service, 'observe', { surprise: true })).toMatchObject({ code: 'invalid' });
    expect(await refusal(service, 'dance')).toMatchObject({ code: 'invalid' });
  });
});

describe('opening the browser', () => {
  it('starts it behind the session\'s own proxy with the read-only guard, and shows the page', async () => {
    const t = setup();
    await t.service.hold(sessionJob(SITE, (j) => { j.browser.device = 'iPhone 15'; }));
    const a = await done(t.service, 'open');
    expect(a.screen).toMatchObject({ url: `${SITE}/`, text: ['Welcome'] });
    expect(t.opened[0]!.env['HOIKE_EGRESS_PROXY']).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(t.driver.deviceCalls).toEqual(['iPhone 15']);
    expect(t.driver.guardCalls[0]).toMatchObject({ origins: [SITE], blockUnsafe: true, blockEveryPath: true });
  });

  it('hands out no browser whose guard is missing, and closes it', async () => {
    let made: Fake | undefined;
    const t = setup({ createDriver: () => { made = new Fake(spec); made.guardRequests = async () => ({ applied: false }); return made; } });
    await t.service.hold(sessionJob(SITE));
    expect(await refusal(t.service, 'open')).toMatchObject({ code: 'open_failed', message: expect.stringContaining('stops writes') });
    expect(made!.killed).toBe(1);
  });

  it('hands out no browser whose stream port could not be closed, and closes it', async () => {
    const calls: string[] = [];
    const exec: ExecFn = async (_cmd, args) => {
      const command = args.slice(3).join(' ');
      calls.push(command);
      const failed = command === 'stream disable';
      return { stdout: JSON.stringify({ success: !failed, data: failed ? null : {}, error: failed ? 'it would not' : null }), exitCode: failed ? 1 : 0 };
    };
    const t = setup({ createDriver: () => new AgentBrowserDriver({ cli: new AgentBrowserCli({ session: 's', exec }) }) });
    await t.service.hold(sessionJob(SITE));
    expect(await refusal(t.service, 'open')).toMatchObject({ code: 'open_failed', message: expect.stringContaining('could not close the port') });
    // Nothing was done in it after the failure but to close it.
    expect(calls).toEqual(['open about:blank', 'stream disable', 'close']);
  });

  it('goes to a path or a save point, and refuses a refused host and an outside address', async () => {
    const { service } = await opened();
    expect((await done(service, 'open', { at: { url: '/books/dune' } })).screen?.route).toBe((await done(service, 'observe')).screen?.route);
    expect(await refusal(service, 'open', { at: { url: 'https://www.books-live.test/' } })).toMatchObject({ code: 'env_refused' });
    expect(await refusal(service, 'open', { at: { url: 'https://other.test/' } })).toMatchObject({ code: 'invalid' });
    expect(await refusal(service, 'open', { at: { savePoint: { url: '/books/dune', route: '/nowhere' } } })).toMatchObject({ code: 'save_point_unreachable' });
  });
});

describe('commands', () => {
  it('executes steps: outcomes without field values, the story, and a picture when the route changed', async () => {
    const { service } = await opened();
    const a = await done(service, 'execute', {
      steps: [{ id: 'go', event: { kind: 'click' }, targetName: 'Dune' }, { event: { kind: 'wait' }, when: { if: { kind: 'stepRan', stepId: 'go' } }, wait: { for: { kind: 'text', contains: 'desert' } } }],
      story: { narrative: 'Look at a book', doneWhen: [{ kind: 'text', contains: 'desert' }] }, extras: ['console', 'snapshot'],
    });
    expect(a.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
    expect(a.outcomes[0]!.after.elements).toEqual([{ role: 'heading', name: 'Dune' }]);
    expect(a.story).toEqual({ done: true, unmet: [] });
    expect(a.screen?.console).toEqual([{ level: 'error', text: 'cover missing' }]);
    expect(a.screen?.snapshot).toContain('heading "Dune"');
    expect(a.picture).toMatchObject({ contentType: 'image/png', data: expect.any(String) });
  });

  it('reports the page it opened on and the one each step ended on, by addresses that keep the map’s own words', async () => {
    const long = 'preferences0for0every0reader0of0books0123456789';
    const at = (url: string): FixtureSpec => ({ start: 'home', states: [spec.states[1]!, { sig: 'long', url, elements: [{ ref: '@e1', role: 'heading', name: 'Settings' }] }], transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: '@e1', toSig: 'long' }] });
    const t = setup({ createDriver: () => new Fake(at(`${SITE}/${long}?token=sample-value`)) });
    await t.service.hold(sessionJob(SITE, (j) => { j.map = { revisionId: 'mrv_1', entries: [{ screenId: 'settings', app: 'web', path: `/${long}`, query: {} }] }; }));
    expect((await done(t.service, 'open')).visits).toMatchObject([{ address: `${SITE}/`, sig: expect.any(String), links: [] }]);
    const a = await done(t.service, 'execute', { steps: [{ event: { kind: 'click' }, targetName: 'Dune' }, { event: { kind: 'click' }, targetName: 'Nothing' }] });
    expect(a.outcomes.map((o) => o.visits?.map((v) => v.address))).toEqual([[`${SITE}/${long}?token=…`], [`${SITE}/${long}?token=…`]]);
    expect(a.outcomes[0]!.visits![0]!.elements).toEqual([{ role: 'heading', name: 'Settings' }]);
  }, 30_000);

  it('stops at the first failure unless told to go on, and vets every step before the first runs', async () => {
    const { service } = await opened();
    const steps = [{ event: { kind: 'click' }, targetName: 'Nothing' }, { event: { kind: 'click' }, targetName: 'Dune' }];
    expect(await done(service, 'execute', { steps, guards: {} })).toMatchObject({ outcomes: [{ status: 'fail' }], stoppedAt: 0 });
    expect((await done(service, 'execute', { steps, continueOnFailure: true })).outcomes.map((o) => o.status)).toEqual(['fail', 'pass']);
    expect(await refusal(service, 'execute', { steps: [steps[1], { event: { kind: 'wait' } }] })).toMatchObject({ code: 'invalid_step', message: expect.stringContaining('steps[1]') });
  }, 30_000);

  it('refuses a link out of the target whatever the guards say', async () => {
    const { service } = await opened();
    const a = await done(service, 'execute', { steps: [{ event: { kind: 'click' }, targetName: 'Elsewhere' }], guards: { 'no-change': 'off' } });
    expect(a.outcomes[0]).toMatchObject({ status: 'fail' });
    expect(a.screen?.url).toBe(`${SITE}/`);
  });

  it('inspects, observes and emulates', async () => {
    const t = await opened();
    t.driver.scripted.set('text @e1', 'Dune');
    expect(await done(t.service, 'inspect', { verb: 'text', target: { name: 'Dune' } })).toMatchObject({ value: 'Dune', truncated: false });
    expect(await refusal(t.service, 'inspect', { verb: 'attr', target: { name: 'Dune' } })).toMatchObject({ code: 'invalid_step' });
    const seen = await done(t.service, 'observe', { detail: 'summary', picture: true });
    expect(seen.screen?.elements).toEqual([]);
    expect(seen.picture?.boxes).toBeDefined();
    const e = await done(t.service, 'emulate', { device: { width: 400, height: 700 }, settings: { colorScheme: 'dark' } });
    expect(e.applied).toEqual(['device', 'colorScheme']);
    expect(e.screen?.viewport).toEqual({ width: 400, height: 700 });
  });

  it('does a repeated command once', async () => {
    const t = await opened();
    const body = { commandId: 'same', ...script('document.title') };
    const [a, b] = await Promise.all([send(t.service, 'execute', body), send(t.service, 'execute', body)]);
    expect(b).toEqual(a);
    expect(t.driver.scriptCalls).toEqual(['document.title']);
  });
});

describe('how a session ends', () => {
  it('closes once, says so afterwards, and cuts off what is running', async () => {
    const t = await opened();
    const waiting = send(t.service, 'execute', { steps: [{ event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'never' }, timeoutMs: 60_000 } }] });
    await new Promise((r) => setTimeout(r, 30));
    expect((await send(t.service, 'close')).ok).toBe(true);
    expect(await waiting).toMatchObject({ ok: false, code: 'session_ended' });
    expect(t.driver.killed).toBe(1);
    expect(await refusal(t.service, 'observe')).toMatchObject({ code: 'session_ended' });
    expect((await send(t.service, 'close')).ok).toBe(true);
    expect(t.ends).toMatchObject([{ jobId: 'ses_1', reason: 'closed' }]);
    expect(t.service.active()).toEqual([]);
  });

  it('closes when nothing was asked for long enough, and when its time is up', async () => {
    const idle = await opened({}, (j) => { j.work.idleSeconds = 1; });
    await vi.waitFor(() => expect(idle.ends).toMatchObject([{ reason: 'idle' }]), 4_000);
    expect(idle.driver.closed).toBe(1);
    const time = await opened({}, (j) => { j.maxSeconds = 1; });
    await vi.waitFor(() => expect(time.ends).toMatchObject([{ reason: 'time_up' }]), 4_000);
  }, 10_000);

  it('says session_lost when the browser was closed under it, or came back empty', async () => {
    const t = await opened();
    t.driver.gone = true;
    expect(await refusal(t.service, 'observe')).toMatchObject({ code: 'session_lost' });
    expect(await refusal(t.service, 'observe')).toMatchObject({ code: 'session_lost' });
    expect(t.ends).toMatchObject([{ reason: 'lost' }]);
    const again = await opened();
    await again.driver.open('about:blank');
    expect(await refusal(again.service, 'observe')).toMatchObject({ code: 'session_lost' });
  });
});

describe('scripts, raw commands and secrets', () => {
  it('runs a script, and runs none while a secret field is filled, or when that cannot be told', async () => {
    const t = await opened();
    expect((await done(t.service, 'execute', script('document.title'))).outcomes[0]).toMatchObject({ status: 'pass', result: 'Books' });
    t.driver.field = 'filled';
    for (const body of [script('document.title'), raw('eval', 'document.title'), raw('get', 'value', '#pw'), raw('wait', '--fn', 'true')]) {
      expect((await done(t.service, 'execute', body)).outcomes[0]).toMatchObject({ status: 'fail', reason: expect.stringContaining('sensitive_field') });
    }
    t.driver.field = 'broken';
    expect((await done(t.service, 'execute', script('document.title'))).outcomes[0]).toMatchObject({ status: 'fail', reason: expect.stringContaining('could not tell') });
    expect(t.driver.scriptCalls).toEqual(['document.title']);
    expect(t.driver.rawCalls).toEqual([]);
  }, 20_000);

  it('withholds the answer of a script during which the field was filled', async () => {
    const t = await opened();
    t.driver.evalScript = async () => { t.driver.field = 'filled'; return { value: 'hunter2-typed', truncated: false }; };
    // The capability is bound when the browser opens, so this one is opened again.
    const again = setup({ createDriver: () => t.driver });
    await again.service.hold(sessionJob(SITE));
    await done(again.service, 'open');
    const a = await done(again.service, 'execute', script('read()'));
    expect(a.outcomes[0]).toMatchObject({ status: 'fail', reason: expect.stringContaining('withheld') });
    expect(JSON.stringify(a)).not.toContain('hunter2');
  });

  it('takes a known secret out of every answer, as written and URL-encoded', async () => {
    const t = await opened({ secrets: storeFor([SITE], { owner_password: 'p@ss word/1' }) });
    t.driver.scripted.set('leak', { a: 'x p@ss word/1 y', b: ['p%40ss%20word%2F1'] });
    const a = await done(t.service, 'execute', script('leak'));
    expect(a.outcomes[0]!.result).toEqual({ a: 'x [redacted] y', b: ['[redacted]'] });
  });

  it('knows a raw command that acts from one that reads and one that runs code; what it does not know runs code', () => {
    const nature = (line: string): string => rawNature(line.split(' '));
    expect(['click @e1', 'get url', 'find role button click', 'wait 200', 'wait --text Hi'].map(nature)).toEqual(Array(5).fill('hand'));
    expect(['get value #pw', 'get html body', 'snapshot', 'network requests', 'find role textbox text'].map(nature)).toEqual(Array(5).fill('read'));
    expect(['eval 1', 'wait --fn x', 'network route ** --body x', 'storage local set a b', 'something new'].map(nature)).toEqual(Array(5).fill('program'));
  });
});
