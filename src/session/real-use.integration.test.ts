import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunnerKeyType } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, script, sessionJob } from './session.testkit.js';

// Opt-in: what a real user's agent ran into on an app on localhost, in a real Chrome.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/real-use.integration.test.ts

const PAGE = `<!doctype html><title>Books</title><main><h1 id="who">…</h1><p id="shelf"></p><p id="made"></p>
  <label>Search <input id="q" value="dune"></label><label>Notes <textarea id="n">old</textarea></label><p id="seen">nothing heard</p>
  <fieldset><legend>Delivery options</legend><label><input type="radio" name="d"> Fast</label></fieldset>
  <button onclick="post('/graphql',{query:'mutation { add }'},'Added')">Add a book</button></main>
  <script>
    const post = (u, b, id) => fetch(u, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
    post('/graphql', { query: '{ shelf }' }).then((r) => { shelf.textContent = r.text; }, () => { shelf.textContent = 'no shelf'; });
    if (location.pathname === '/new') post('/api/projects', {}).then(() => { made.textContent = 'made one'; }, () => { made.textContent = 'made none'; });
    // As React does: it keeps the value itself, and hears an input event only when the value isn't the one it knows.
    for (const el of [q, n]) {
      const p = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); let known = el.value;
      Object.defineProperty(el, 'value', { configurable: true, get() { return p.get.call(this); }, set(v) { known = String(v); p.set.call(this, v); } });
      el.addEventListener('input', () => { const v = p.get.call(el); if (v === known) return; known = v; seen.textContent = el.id + ' is now [' + v + ']'; });
    }
    who.textContent = document.cookie.includes('sid=1') ? 'Hello owner' : 'Not signed in';
  </script>`;

async function appOnLocalhost() {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    let body = '';
    req.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => {
      if (req.method === 'POST') hits.push(`${path} ${body}`);
      if (req.method === 'POST' && path === '/login') { res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; Path=/' }).end(); return; }
      if (req.method === 'POST') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"text":"Two books"}'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(path === '/login'
        ? '<!doctype html><title>Sign in</title><main><h1>Sign in</h1><form method="post"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form></main>' : PAGE);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://localhost:${String((server.address() as AddressInfo).port)}`, hits, close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
}

const field = (name: string, payload: string) => ({ event: { kind: 'fill', payload }, targetName: name });
const signIn = [{ event: { kind: 'navigate', payload: '/login' } }, field('Email', 'a@b.test'), field('Password', 'wrong-or-right'), { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }];

describe.skipIf(!AB_BIN)('a read-only session on an app on localhost, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const services: SessionService[] = [];
  let app: Awaited<ReturnType<typeof appOnLocalhost>>;
  const open = async (change?: Parameters<typeof sessionJob>[1], keyType: RunnerKeyType = 'customer'): Promise<SessionService> => {
    const s = new SessionService({
      keyType, env: priv.env, secrets: storeFor([app.origin], { owner_email: 'owner@books.test', owner_password: 'correct-horse-9' }),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; },
    });
    services.push(s);
    const held = await s.hold(sessionJob(app.origin, change));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
    return s;
  };
  beforeAll(async () => { app = await appOnLocalhost(); });
  afterAll(async () => {
    await Promise.all(services.map((s) => s.shutdown()));
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await app.close();
    priv.cleanup();
  }, 60_000);
  const reasons = (a: { outcomes: Array<{ reason?: string | undefined }> }) => a.outcomes.map((o) => o.reason);

  it('the page loads by its GraphQL query; a mutation, a sign-in no recipe makes, and a record made on opening are stopped', async () => {
    const s = await open();
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Two books' } } }] });
    expect(reasons(a)).toEqual([undefined]);
    app.hits.length = 0;
    const l = await done(s, 'execute', { steps: signIn });
    expect(l.outcomes.map((o) => o.status)).toEqual(['pass', 'pass', 'pass', 'fail']);
    await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] });
    const b = await done(s, 'execute', { continueOnFailure: true, steps: [{ event: { kind: 'click' }, targetName: 'Add a book' }, { event: { kind: 'navigate', payload: '/new' }, wait: { for: { kind: 'text', contains: 'made none' } } }] });
    expect(b.outcomes.map((o) => o.status)).toEqual(['fail', 'fail']);
    expect(b.outcomes[1]!.reason).toContain('adds `POST /api/projects` in Settings › Runs and test data › Calls that only read');
    expect(b.outcomes[1]!.reason).toContain('If the page works without this call, add guards');
    const c = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/new?again=1' }, guards: { 'failed-request': 'warn', 'unscoped-write': 'warn' }, wait: { for: { kind: 'text', contains: 'made none' } } }] });
    expect(c.outcomes.map((o) => o.status), JSON.stringify(reasons(c))).toEqual(['pass']);
    expect(app.hits.filter((h) => !h.includes('{ shelf }'))).toEqual([]);
  }, 60_000);

  it('a call that a person said only reads is sent, and no other', async () => {
    const s = await open((j) => { j['safety'].rules.readCalls = [{ method: 'POST', path: '^/api/projects$' }]; });
    app.hits.length = 0;
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/new' }, wait: { for: { kind: 'text', contains: 'made one' } } }] });
    expect(reasons(a)).toEqual([undefined]);
    expect(app.hits.filter((h) => h.startsWith('/api/projects'))).toHaveLength(1);
    const b = await done(s, 'execute', { steps: [{ event: { kind: 'click' }, targetName: 'Add a book' }] });
    expect(b.outcomes[0]!.status).toBe('fail');
  }, 60_000);

  it('emptying a field reaches an app that keeps the value itself; the legend is read; a script’s own error is told', async () => {
    const s = await open();
    const heard = (what: string) => [{ kind: 'text', contains: what }];
    const a = await done(s, 'execute', { steps: [{ ...field('Search', ''), checks: heard('q is now []') }, { ...field('Notes', ''), checks: heard('n is now []') }, { ...field('Search', 'sand'), checks: heard('q is now [sand]') }, { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Delivery options' } } }] });
    expect(reasons(a)).toEqual(Array(4).fill(undefined));
    const b = await done(s, 'execute', script('throw new Error("no basket on page")'));
    expect(b.outcomes[0]!.reason).toBe('step could not be performed: the script stopped with Error: no basket on page');
  }, 60_000);

  it('a script that checks the page and throws fails the step in its author’s words', async () => {
    const s = await open();
    const dark = (how: string) => `(${how}() => { const c = getComputedStyle(document.body).color; if (c === 'rgb(0, 0, 0)') throw new Error('line is dark: ' + c + ', see ' + location.origin + '/a?ticket=1'); return 'light'; })()`;
    for (const how of ['', 'async ']) {
      const { outcomes: [o] } = await done(s, 'execute', script(dark(how)));
      expect([o!.status, o!.reason], how).toEqual(['fail', `step could not be performed: the script stopped with Error: line is dark: rgb(0, 0, 0), see ${app.origin}/a`]);
    }
    // Chrome keeps no words of what is thrown and is no Error, so the reason says what to write.
    for (const js of ['throw "line is dark"', 'Promise.reject("line is dark")']) {
      const { outcomes: [o] } = await done(s, 'execute', script(js));
      expect(o!.reason, js).toBe('step could not be performed: the script threw something that is not an Error, so there is no message to show: use throw new Error("…")');
    }
  }, 60_000);

  it('a session as a role signs in by its recipe on localhost', async () => {
    const s = await open((j) => {
      j['signIn'] = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }], steps: [signIn[0], field('Email', '{{secret.owner_email}}'), field('Password', '{{secret.owner_password}}'), signIn[3]] };
      j['secrets'] = ['owner_email', 'owner_password'];
      j['work'].role = 'owner';
    });
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Hello owner' } } }] });
    expect(reasons(a)).toEqual([undefined]);
    expect(app.hits.some((h) => h.startsWith('/login') && h.includes('correct-horse-9'))).toBe(true);
  }, 60_000);
});
