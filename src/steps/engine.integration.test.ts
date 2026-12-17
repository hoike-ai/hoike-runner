import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withOriginGuard } from '../screens/origin-guard.js';
import { createStepEngine } from './engine.js';
import { stepCtx } from './test-kit.js';

// Opt-in: the real step engine over the real driver stack (the same wrappers the live factory builds) and a real Chrome, on the
// pages in test/fixtures/live-authoring served from 127.0.0.1. It proves the two lanes' contracts meet: selector targets,
// script and raw results, the select and date guards, and a refused sensitive field, through `executeStep`.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/steps/engine.integration.test.ts
const BIN = process.env['HOIKE_AB_BIN'];
const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'live-authoring');

describe.skipIf(!BIN)('the step engine over a real browser', () => {
  const session = `eng-it-${String(process.pid)}`;
  const raw = createAgentBrowserDriver(session, BIN ? { binary: BIN } : {});
  let server: http.Server;
  let base = '';
  let driver: BrowserDriver;
  const engine = createStepEngine({ pollMs: 100, env: {} });
  const ctx = () => stepCtx(driver, { baseUrl: base, allowedOrigins: [base], deadline: Date.now() + 90_000 });

  /** `localhost` is another origin than `127.0.0.1`: the same server is both the environment and a third party. */
  let outside = '';
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const name = (req.url ?? '/').split('?')[0]!.replace(/^\//, '');
      if (name === 'allowed-hit') {
        hits.push(String(req.headers.host));
        res.writeHead(200).end('ok');
      } else if (['selectors.html', 'form.html', 'login.html', 'outside.html', 'busy.html'].includes(name)) res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(join(FIXTURES, name)));
      else if (name === 'redirect.html') {
        const delay = new URL(req.url ?? '/', 'http://x').searchParams.get('delay') ?? '3000';
        res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(join(FIXTURES, name), 'utf8').replace('__OUTSIDE__', outside).replace('__DELAY__', delay));
      } else res.writeHead(404).end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = String((server.address() as AddressInfo).port);
    base = `http://127.0.0.1:${port}`;
    outside = `http://localhost:${port}`;
    driver = withOriginGuard(withSemanticSig(withSettleOnNavigate(raw), { role: 'leader' }), [base], base);
  });
  afterAll(async () => {
    await raw.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('real Chrome: a selector step, a typed step, a script and a raw command run through the one executor', async () => {
    const nav = await engine.execute({ event: { kind: 'navigate', payload: '/selectors.html' } }, ctx());
    expect(nav.status).toBe('pass');

    // A selector target travels as one string to the driver: `fill` by label, checked by the value guard, recorded fragile with a role and name suggestion.
    const fill = await engine.execute({ event: { kind: 'fill', payload: 'Hana' }, selector: { by: 'label', value: 'Nickname' } }, ctx());
    expect(fill.status, fill.reason).toBe('pass');
    expect(fill.recordable).toMatchObject({ selector: { by: 'label', value: 'Nickname' }, fragile: true });
    expect(fill.suggestion).toMatchObject({ targetName: 'Nickname' });

    // A typed step by role and name: it changes the page text, so the no-change guard holds.
    const stop = await engine.execute({ event: { kind: 'click' }, targetName: 'Stop now', wait: { for: { kind: 'text', contains: 'stop' } } }, ctx());
    expect(stop.status, stop.reason).toBe('pass');
    expect(stop.recordable).toMatchObject({ targetName: 'Stop now' });
    expect(stop.recordable.fragile).toBeUndefined();

    // A script returns its JSON, scrubbed; the page's cookie string is a secret by shape.
    const script = await engine.execute({ event: { kind: 'script', payload: '({ title: document.title, cookie: document.cookie })' }, guards: { 'no-change': 'off' } }, ctx());
    expect(script.status, script.reason).toBe('pass');
    expect(script.result).toEqual({ title: 'Selectors probe', cookie: '[redacted]' });
    expect(script.recordable).toMatchObject({ fragile: true });

    // A raw read verb returns the CLI's JSON and is marked read-only (nothing to replay).
    const get = await engine.execute({ event: { kind: 'raw', payload: ['get', 'title'] } }, ctx());
    expect(get.status, get.reason).toBe('pass');
    expect(get.result).toMatchObject({ title: 'Selectors probe' });
    expect(get.readOnly).toBe(true);

    // A refused raw verb is a step failure with the reason, never a thrown error, and nothing reaches the browser.
    const chat = await engine.execute({ event: { kind: 'raw', payload: ['chat', 'hello'] } }, ctx());
    expect(chat.status).toBe('fail');
    expect(chat.reason).toMatch(/not available through raw/);

    // A password field takes text written in the step (a wrong password for a lockout test): it is in the journey already.
    const pw = await engine.execute({ event: { kind: 'fill', payload: 'hunter3-typed' }, selector: { by: 'label', value: 'Secret' } }, ctx());
    expect(pw.status, pw.reason).toBe('pass');
  }, 180_000);

  it('real Chrome: a step waits for a target that is not there yet, then for it to be enabled, then acts (actionability, opt-in)', async () => {
    // The page shows "Stop" for 6 s (long enough that a loaded machine's navigate has not used it up), then a disabled "Send" for 0.8 s,
    // then an enabled one: the click arrives while it is still "Stop".
    await engine.execute({ event: { kind: 'navigate', payload: '/busy.html?delay=6000' } }, ctx());
    const sent = await engine.execute({ event: { kind: 'click' }, targetName: 'Send', checks: [{ kind: 'text', contains: 'Sent: hello' }] }, ctx());
    expect(sent.status, sent.reason).toBe('pass');
    expect(sent.timing.readyMs, 'it waited for the target').toBeGreaterThan(500);
    expect(sent.timing.readyMs!).toBeLessThan(10_000);

    // Another page that never leaves "Stop": the step gives up at its limit and says what the page has instead.
    await engine.execute({ event: { kind: 'navigate', payload: '/busy.html?never=1' } }, ctx());
    const t0 = Date.now();
    const never = await engine.execute({ event: { kind: 'click' }, targetName: 'Send', guards: { actionTimeoutMs: 1200 } }, ctx());
    expect(never.status).toBe('fail');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(never.reason).toContain('step target "Send" was not found on the page');
    expect(never.reason).toContain('button "Stop"');
    expect(never.reason).toMatch(/waited 1\.\d s/);

    // 0 acts at once, as before.
    const none = await engine.execute({ event: { kind: 'click' }, targetName: 'Send', guards: { actionTimeoutMs: 0 } }, ctx());
    expect(none.status).toBe('fail');
    expect(none.reason).not.toMatch(/waited/);
  }, 180_000);

  it('real Chrome: no raw command or key reaches a password field, and the password is stored nowhere; a typed step puts its own text there', async () => {
    const SECRET = 'hunter9-never-kept';
    await engine.execute({ event: { kind: 'navigate', payload: '/login.html' } }, ctx());
    // The live value of the field, which an attribute read would not show.
    const value = async (sel: string): Promise<unknown> => (await driver.evalScript!(`document.querySelector(${JSON.stringify(sel)}).value`)).value;
    const attempts: Array<[string, Parameters<typeof engine.execute>[0]]> = [
      ['raw fill', { event: { kind: 'raw', payload: ['fill', '#rc', SECRET] } }],
      ['raw find label fill', { event: { kind: 'raw', payload: ['find', 'label', 'Account recovery', 'fill', SECRET] } }],
    ];
    for (const [name, step] of attempts) {
      const o = await engine.execute(step, ctx());
      expect(o.status, name).toBe('fail');
      expect(o.reason, name).toMatch(/^sensitive_field:/);
      expect(JSON.stringify(o), name).not.toContain(SECRET);
    }
    // keyboard and a single key go to the focused field
    await driver.raw!(['focus', '#rc']);
    for (const argv of [['keyboard', 'type', SECRET], ['keyboard', 'inserttext', SECRET], ['press', 'h']]) {
      const o = await engine.execute({ event: { kind: 'raw', payload: argv } }, ctx());
      expect(o.status, argv.join(' ')).toBe('fail');
      expect(JSON.stringify(o), argv.join(' ')).not.toContain(SECRET);
    }
    expect(await value('#rc')).toBe('');
    expect(await value('#ph')).toBe('');
    // find first cannot be told first: it runs, and is then failed and scrubbed
    const first = await engine.execute({ event: { kind: 'raw', payload: ['find', 'first', '#rc', 'fill', SECRET] } }, ctx());
    expect(first.status).toBe('fail');
    expect(first.checks.map((c) => c.id)).toContain('guard:sensitive-field');
    expect(JSON.stringify(first)).not.toContain(SECRET);
    // a plain field is typed into as before
    const email = await engine.execute({ event: { kind: 'fill', payload: 'a@b.test' }, selector: { by: 'css', value: '#em' } }, ctx());
    expect(email.status, email.reason).toBe('pass');
    // a fill or type step puts the text written in it into a password, token or code field, found by css, label or autocomplete
    for (const [name, step] of [
      ['fill by css', { event: { kind: 'fill', payload: 'wrong-1' }, selector: { by: 'css', value: '#rc' } }],
      ['fill by label', { event: { kind: 'fill', payload: 'wrong-2' }, selector: { by: 'label', value: 'Account recovery' } }],
      ['fill by autocomplete', { event: { kind: 'fill', payload: 'wrong-3' }, selector: { by: 'css', value: '#ph' } }],
    ] as Array<[string, Parameters<typeof engine.execute>[0]]>) {
      const o = await engine.execute(step, ctx());
      expect(o.status, `${name}: ${o.reason ?? ''}`).toBe('pass');
    }
    expect(await value('#rc')).toBe('wrong-2');
    expect(await value('#ph')).toBe('wrong-3');
  }, 240_000);

  it('real Chrome: a redirect that lands after a step is caught at the start of the next one, and the third party never acts', async () => {
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const hitsBefore = hits.length;
    // 1. An app button "Connect" moves the page to another origin 3 s after the click, long after the step's own after-read.
    expect((await engine.execute({ event: { kind: 'navigate', payload: '/redirect.html?delay=3000' } }, ctx())).status).toBe('pass');
    const connect = await engine.execute({ event: { kind: 'click' }, targetName: 'Connect', wait: { for: { kind: 'text', contains: 'Connecting' } } }, ctx());
    expect(connect.status, connect.reason).toBe('pass');
    await sleep(4_000); // the agent thinks; the redirect lands
    expect(String((await driver.inspect!({ what: 'url' })).value).startsWith(outside)).toBe(true);
    // The next step would click "Allow" on the third party's page. It is refused, nothing is done, and the browser is sent back.
    const allow = await engine.execute({ event: { kind: 'click' }, targetName: 'Allow' }, ctx());
    expect(allow.status).toBe('fail');
    expect(allow.reason).toMatch(/had left this environment.*localhost.*nothing was done.*sent back/);
    expect(hits.length).toBe(hitsBefore); // the third party's handler never ran
    expect(String((await driver.inspect!({ what: 'url' })).value).startsWith(base)).toBe(true);

    // 2. A script schedules the move: the tab sweep after the script finds nothing, and the step passes.
    const scheduled = await engine.execute({ event: { kind: 'script', payload: `setTimeout(function () { location.href = '${outside}/outside.html'; }, 2000); 1` }, guards: { 'no-change': 'off' } }, ctx());
    expect(scheduled.status, scheduled.reason).toBe('pass');
    await sleep(3_500);
    const allowAgain = await engine.execute({ event: { kind: 'click' }, targetName: 'Allow' }, ctx());
    expect(allowAgain.status).toBe('fail');
    expect(allowAgain.reason).toMatch(/had left this environment/);
    expect(hits.length).toBe(hitsBefore);

    // 3. A look at the screen never shows the third party as the app: the browser is sent back, and the screen says where it went.
    await engine.execute({ event: { kind: 'script', payload: `setTimeout(function () { location.href = '${outside}/outside.html'; }, 2000); 1` }, guards: { 'no-change': 'off' } }, ctx());
    await sleep(3_500);
    const look = await engine.observe(ctx());
    expect(look.state.url.startsWith(base)).toBe(true);
    expect(look.screen.alerts.join(' ')).toMatch(/had left this environment.*localhost.*sent back/);
    expect(look.screen.text.join(' ')).not.toContain('Authorize this app');
    expect((await engine.observe(ctx())).screen.alerts.join(' ')).not.toMatch(/had left/); // and the next look is an ordinary one
  }, 240_000);

  it('real Chrome: a select with a missing option fails before dispatch, a date is set and verified (opt-in)', async () => {
    await engine.execute({ event: { kind: 'navigate', payload: '/form.html' } }, ctx());
    const bad = await engine.execute({ event: { kind: 'select', payload: 'Monthly' }, targetName: 'Cadence' }, ctx());
    expect(bad.status).toBe('fail');
    expect(bad.reason).toContain('no such option "Monthly"; options are: Weekly, Biweekly');
    const good = await engine.execute({ event: { kind: 'select', payload: 'Biweekly' }, targetName: 'Cadence' }, ctx());
    expect(good.status, good.reason).toBe('pass');
    const date = await engine.execute({ event: { kind: 'setDate', payload: '2026-12-01' }, targetName: 'Date', wait: { for: { kind: 'text', contains: 'overlaps another meeting' } } }, ctx());
    expect(date.status, date.reason).toBe('pass');
    expect(date.checks.find((c) => c.id === 'guard:value')).toBeUndefined(); // a guard that passed writes nothing
  }, 240_000);
});
