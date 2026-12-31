import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { withNamedSecrets } from './named-secrets.js';
import { storeFor } from './test-kit.js';

// Which fields a password goes into, in a real Chrome. Every page keeps its field as `window.f`, one in a closed shadow root too.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/secrets/password-fields.integration.test.ts
const PASSWORD = `${'correct'}-horse-9`;
const inRoot = (mode: string, field: string): string => `<div id="h"></div><script>const r=h.attachShadow({mode:'${mode}'});r.innerHTML='<label>Key ${field}</label>';window.f=r.querySelector('input')</script>`;
const plain = (field: string): string => `<label>Key ${field}</label><script>window.f=document.querySelector('input')</script>`;
const PAGES: Record<string, string> = {
  '/password': plain('<input type="password">'),
  '/shown': plain('<input type="text" autocomplete="current-password">'),
  '/open': inRoot('open', '<input type="password">'),
  '/closed': inRoot('closed', '<input type="password">'),
  '/text': plain('<input type="text">'),
  '/code': plain('<input type="text" autocomplete="one-time-code">'),
  '/open-text': inRoot('open', '<input type="text">'),
  '/closed-user': inRoot('closed', '<input type="text" autocomplete="username">'),
  '/closed-text': inRoot('closed', '<input type="text">'),
};

describe.skipIf(!AB_BIN)('the fields a password is typed into', () => {
  const priv = privateAgentBrowserEnv();
  const session = `pwf-${String(process.pid)}`;
  let server: http.Server; let origin = ''; let raw: ReturnType<typeof createAgentBrowserDriver>; let wall: BrowserDriver;
  let afterLook: string | undefined;
  beforeAll(async () => {
    server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title>${PAGES[req.url ?? ''] ?? ''}`); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    raw = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    // What the page does between the look at the field and the typing.
    const look = raw.hideTyping.bind(raw);
    raw.hideTyping = async (e) => { const kind = await look(e); if (afterLook !== undefined) await raw.evalScript!(afterLook); return kind; };
    wall = withNamedSecrets(raw, { secrets: storeFor([origin], { admin_password: PASSWORD, admin_code: PASSWORD, admin_name: 'booksadmin' }), allowedOrigins: () => [origin] });
  }, 60_000);
  afterAll(async () => {
    await closeBrowser(raw, { session, dir: priv.dir });
    await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  /** What the field holds after the wall was asked to type `name` there, and what it said if it refused. */
  const typed = async (path: string, name = 'admin_password'): Promise<{ held: unknown; said: string }> => {
    await wall.open(`${origin}${path}`);
    const { ref } = (await wall.snapshot()).elements.find((e) => e.role === 'textbox')!;
    const said = await wall.dispatch({ kind: 'fill', target: { ref }, payload: `{{secret.${name}}}` }).then(() => '', (e: unknown) => (e as Error).message);
    return { held: (await raw.evalScript!('window.f.value')).value, said };
  };

  it.each(['/password', '/shown', '/open', '/closed'])('types it at %s', async (path) => {
    expect(await typed(path)).toEqual({ held: PASSWORD, said: '' });
  }, 60_000);

  it.each(['/text', '/code', '/open-text', '/closed-text'])('refuses it at %s', async (path) => {
    expect(await typed(path)).toEqual({ held: '', said: expect.stringContaining('isn’t a password field') });
  }, 60_000);

  it('types a code into a field for one', async () => {
    expect(await typed('/code', 'admin_code')).toEqual({ held: PASSWORD, said: '' });
  }, 60_000);

  it('types a user name into a closed shadow root', async () => {
    expect(await typed('/closed-user', 'admin_name')).toEqual({ held: 'booksadmin', said: '' });
  }, 60_000);

  it.each(['/password', '/open'])('types nothing at %s when the field turned to text after it was looked at', async (path) => {
    afterLook = "window.f.type = 'text'";
    try { expect(await typed(path)).toEqual({ held: '', said: expect.stringContaining('isn’t a password field any more') }); } finally { afterLook = undefined; }
  }, 60_000);
});
