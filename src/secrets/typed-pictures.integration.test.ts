import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { withNamedSecrets } from './named-secrets.js';
import { storeFor } from './test-kit.js';

// A journey step that types a secret into a plain field, in a real Chrome. Two values of one length must give the same picture, to the byte: then the picture says nothing of either.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/secrets/typed-pictures.integration.test.ts
const ONE = `${'hunter'}2-iiii`;
const TWO = `${'WWWWWW'}9-mmmm`;
const PAGE = (extra: string): string => `<!doctype html><title>t</title><style>input,textarea{font-size:32px;width:600px;caret-color:transparent}</style>
<label>Search <input id="q"></label><label>Notes <textarea id="n"></textarea></label><p id="p"></p><div id="h"></div>${extra}`;
const ECHO = `<script>q.addEventListener('input',()=>{p.textContent='You typed '+q.value})</script>`;
const REDRAW = `<script>q.addEventListener('input',()=>{const c=document.createElement('input');c.value=q.value;p.replaceChildren(c)})</script>`;

describe.skipIf(!AB_BIN)('pictures after a step typed a secret', () => {
  const priv = privateAgentBrowserEnv();
  const session = `typed-${String(process.pid)}`;
  let server: http.Server; let origin = ''; let raw: ReturnType<typeof createAgentBrowserDriver>; let wall: BrowserDriver;
  beforeAll(async () => {
    server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE(req.url === '/echo' ? ECHO : req.url === '/redraw' ? REDRAW : '')); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    raw = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    wall = withNamedSecrets(raw, { secrets: storeFor([origin], { one: ONE, two: TWO }), allowedOrigins: () => [origin] });
  }, 60_000);
  afterAll(async () => {
    await closeBrowser(raw, { session, dir: priv.dir });
    await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  const type = async (path: string, field: string, secret: string): Promise<void> => {
    await wall.open(`${origin}${path}`);
    const ref = (await wall.snapshot()).elements.find((e) => e.name === field)!.ref;
    await wall.dispatch({ kind: 'fill', target: { ref }, payload: `{{secret.${secret}}}` });
  };
  const picture = async (): Promise<string> => Buffer.from((await wall.screenshot!()).bytes).toString('base64');

  it.each(['Search', 'Notes'])('the field %s shows dots', async (field) => {
    await type('/', field, 'one');
    const one = await picture();
    await type('/', field, 'two');
    expect(await picture() === one).toBe(true);
    await wall.open(`${origin}/`);
    expect(await picture() === one).toBe(false); // it was typed
  }, 60_000);

  it.each(['/echo', '/redraw'])('no picture is kept of a page that shows the value itself (%s)', async (path) => {
    await type(path, 'Search', 'one');
    await expect(wall.screenshot!()).rejects.toThrow(/no picture was kept: the page shows a secret/);
    const [shot, view] = await wall.reviewBatch!([{ kind: 'screenshot' }, { kind: 'eval', script: 'document.title' }] as never);
    expect(shot).toMatchObject({ ok: false });
    expect(view).toMatchObject({ ok: true });
    await wall.open(`${origin}/`);
    expect((await wall.screenshot!()).bytes.byteLength).toBeGreaterThan(0);
  }, 60_000);
});
