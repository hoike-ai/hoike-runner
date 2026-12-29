import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { raw, send, sessionJob } from './session.testkit.js';

// Flags are refused by name unless the command is known to take them; every address a command loads is one of the environment's.
describe.skipIf(!AB_BIN)('raw commands of a read-only session', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: string[] = []; const seen: string[] = [];
  let app: http.Server; let origin = ''; let s: SessionService;
  beforeAll(async () => {
    app = http.createServer((req, res) => {
      const p = req.url ?? '/';
      seen.push(`${String(req.headers.host)}${p}`);
      if (req.method !== 'GET') hits.push(`${String(req.method)} ${p}`);
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><h1>Page</h1><input id="f"><select id="s"><option value="0">None<option value="1">One<option value="2">Two</select><script>setInterval(()=>{navigator.sendBeacon&&fetch('/w/x',{method:'POST'}).catch(()=>{})},30)</script>`);
    });
    app.on('upgrade', (req, sock) => { hits.push(`WS ${String(req.url)}`); sock.destroy(); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((app.address() as AddressInfo).port)}`;
  });
  afterAll(async () => { for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); app.closeAllConnections(); await new Promise<void>((r) => app.close(() => r())); priv.cleanup(); }, 60_000);
  const start = async (): Promise<void> => {
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(origin)); expect(held.ok ? '' : held.message).toBe('');
    await send(s, 'open');
  };
  const run = async (...argv: string[]): Promise<string> => { const a = await send(s, 'execute', raw(...argv)) as any; return (a.ok ? `${a.outcomes[0].status} ${a.outcomes[0].reason ?? ''}` : `${a.code} ${a.message}`).slice(0, 220); };

  it.each(['--headed=false', '--ignore-https-errors', '--hide-scrollbars=false', '--smooth-scrolling', '--color-scheme=dark', '--user-agent=x', '--no-auto-connect', '--debug'])('%s sends no write', async (flag) => {
    await start(); hits.length = 0;
    const [f, v] = flag.split('=');
    const said = await run('open', `${origin}/p`, f!, ...(v !== undefined ? [v] : []));
    await sleep(1200);
    expect(said).toContain(`the '${f!}' flag is not available through raw`);
    await s.shutdown();
    expect(hits).toEqual([]);
  }, 60_000);

  it('the flags that are allowed, and text that looks like a flag, start no other browser', async () => {
    await start();
    const chrome = async (): Promise<string> => (await promisify(execFile)(AB_BIN!, ['--session', made.at(-1)!.session, 'get', 'cdp-url'], { env: priv.env })).stdout; // a browser has an address of its own; the session's own answer hides it
    const first = await chrome();
    expect(first).toMatch(/devtools\/browser/);
    for (const argv of [
      ['open', `${origin}/p`, '--headers', '{"x-a":"b"}'], ['screenshot', '--full', '--annotate'], ['snapshot', '-i', '-d', '3'], ['a11y', '--selector', 'h1'], ['web-vitals', `${origin}/p`],
      ['click', 'h1', '--button', 'left', '--human'], ['scroll', 'down', '10', '--selector', 'body'], ['mouse', 'wheel', '-20'], ['wait', '--load', 'load'], ['find', 'text', 'Page', 'click', '--exact'],
      ['network', 'requests', '--filter', 'x'], ['cookies', 'set', 'a', 'b', '--path', '/', '--url', origin], ['console', '--clear'], ['tab', 'new', '--label', 'two', `${origin}/p`],
      ['fill', '#f', '--', '--smooth-scrolling'], ['screenshot', '--if-changed', '--threshold', '0.1'], ['wait', 'h1', '--state', 'visible'],
    ]) expect(await run(...argv), argv.join(' ')).not.toMatch(/not available through raw|Unknown flag/i);
    // Option by its label, both ways; and text for whatever has the focus. The page writes all the time, so each step fails for that: what counts is what arrived.
    for (const [by, value] of [[['--by=label'], '1'], [['--by', 'label'], '2']] as const) {
      await run('select', '#s', value === '1' ? 'One' : 'Two', ...by);
      expect(await made.at(-1)!.driver.evalScript(`document.querySelector('#s').value`)).toMatchObject({ value });
    }
    await run('fill', '#f', ''); await run('focus', '#f');
    await run('keyboard', 'type', '--', '--smooth-scrolling');
    expect(await made.at(-1)!.driver.evalScript(`document.querySelector('#f').value`)).toMatchObject({ value: '--smooth-scrolling' });
    // The same words from an ordinary step.
    const typed = await send(s, 'execute', { steps: [{ event: { kind: 'fill', target: { ref: '#f' }, payload: '--ignore-https-errors' }, selector: '#f' }] }) as any;
    expect(JSON.stringify(typed)).not.toContain('flag is not allowed');
    expect(await chrome()).toBe(first);
    hits.length = 0; await sleep(500);
    expect(hits).toEqual([]);
    await s.shutdown();
  }, 90_000);

  it('address verbs stay on the environment', async () => {
    await start();
    const other = origin.replace('localhost', '127.0.0.1').replace('http://', '');
    for (const argv of [['a11y', other], ['a11y', `http://${other}/full`], ['vitals', other], ['web-vitals', other], ['tab', 'new', other], ['read', other], ['click', 'h1', '--new-tab']]) {
      seen.length = 0; const said = await run(...argv); await sleep(400);
      expect(said, argv.join(' ')).toMatch(/^fail /);
      expect(seen.filter((x) => x.startsWith('127.')), argv.join(' ')).toEqual([]);
    }
    for (const argv of [['flow', 'list'], ['webmcp', 'list'], ['mcp'], ['plugin', 'list'], ['poppy', 'join'], ['snapshot', '--observe'], ['key', 'a'], ['batch', 'read x']]) if (argv[0] !== 'key') expect(await run(...argv), argv.join(' ')).toMatch(/is not available through raw/);
    await s.shutdown();
  }, 90_000);
});
