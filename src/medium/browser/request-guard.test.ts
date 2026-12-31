import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli, AgentBrowserRefusedError, assertAllowedArgs, rawRefusal, type CliRunner } from './cli.js';
import { BLOCKED_MARKER, allowDeniedScript, TELL, parseNewTabForm, parseNewTabFormCanceled, parsePassLine, parseSentWrites, releaseScript, requestGuardScript, sentWritesScript, SIGN_IN_COOKIE, signInMarker, signInOverScript, signInScript, splitBlockedMessages, refusedScript, signInCallsMarker, unlistedSitesScript, waitsScript } from './request-guard.js';

// The in-page request guard. The script is run here against a small fake page (a `vm` context with a fake window, fetch, XMLHttpRequest,
// sendBeacon and document), and in a real Chrome by the opt-in integration test. What matters: a call the guard refuses never reaches the real
// fetch, a call it allows does, the other origins are never judged, and the reason is reported through the console, once.

const ORIGIN = 'https://staging.example.test';
const SPEC: RequestGuardSpec = {
  origins: [ORIGIN],
  blockUnsafe: true,
  allowUnsafePaths: [],
  deniedProcedures: [{ proc: 'feedback.submit', why: 'feedback.submit emails the product team' }, { proc: 'pray.speak', why: 'pray.speak is a paid text-to-speech call' }],
  deniedPaths: [{ pattern: '^/api/pray/(why|example)$', why: 'a paid model call' }],
};

interface FakePage {
  sent: Array<{ via: string; method: string; url: string }>;
  errors: string[];
  run<T>(js: string): T;
  /** What reached the network, as "METHOD url". */
  calls(): string[];
  window: Record<string, unknown>;
  xhr(method: string, url: string): { onerrorCalled: boolean };
  submit(form: { method: string; action: string; target?: string; shadow?: string[] }, pageCancels?: boolean): { prevented: boolean };
  /** Raises an event on the window, as a person's click or key press does. */
  fire(type: string): void;
  /** A client-side navigation to `path` (history.pushState). */
  pushState(path: string): void;
  /** `form.submit()` called by a script: the real implementation is the one counted in `formSubmits`. */
  scriptSubmit(form: { method: string; action: string; target?: string; shadow?: string[] }): void;
  formSubmits: Array<{ method: string; action: string }>;
}

function fakePage(origin: string = ORIGIN): FakePage {
  const sent: FakePage['sent'] = [];
  const errors: string[] = [];
  const formSubmits: Array<{ method: string; action: string }> = [];
  const byType = new Map<string, Array<(ev: unknown) => void>>();
  // A form as the DOM has it: `action` and `method` are accessors on the prototype, so a control NAMED action (an own property of the form) can shadow them.
  class FormEl {
    tagName = 'FORM';
    _method = 'get';
    _action = '';
    target = '';
    get method(): string { return this._method; }
    set method(v: string) { this._method = v; }
    get action(): string { return this._action; }
    set action(v: string) { this._action = v; }
    submit(): void { formSubmits.push({ method: this._method, action: this._action }); }
  }
  const shadowed = (f: FormEl, names: string[]): FormEl => { for (const n of names) Object.defineProperty(f, n, { value: { nodeName: 'INPUT', name: n }, configurable: true }); return f; };
  class XHR {
    onerror: ((e: unknown) => void) | null = null;
    private req = { m: '', u: '' };
    open(m: string, u: string): void { this.req = { m, u }; }
    send(): void { sent.push({ via: 'xhr', method: this.req.m, url: this.req.u }); }
    dispatchEvent(): boolean { return true; }
  }
  const listeners: Array<(ev: unknown) => void> = [];
  const location = { href: `${origin}/groups/x`, origin, pathname: '/groups/x' };
  const win: Record<string, unknown> = {
    location,
    addEventListener: (t: string, fn: (ev: unknown) => void) => { byType.set(t, [...(byType.get(t) ?? []), fn]); },
    history: { pushState: (_s: unknown, _t: string, url: string) => { location.pathname = url; } },
    HTMLFormElement: FormEl,
    fetch: (input: unknown, init?: { method?: string }) => { sent.push({ via: 'fetch', method: init?.method ?? 'GET', url: String(input) }); return Promise.resolve({ ok: true }); },
    XMLHttpRequest: XHR,
    navigator: { sendBeacon: (url: string) => { sent.push({ via: 'beacon', method: 'POST', url }); return true; } },
    document: { addEventListener: (_t: string, fn: (ev: unknown) => void) => { listeners.push(fn); } },
    setTimeout,
  };
  win['window'] = win;
  const ctx = { window: win, ...win, URL, console: { error: (...a: unknown[]) => errors.push(a.join(' ')) }, ProgressEvent: class { constructor(readonly type: string) {} }, DOMException, Request: class {}, encodeURIComponent, decodeURIComponent, JSON, Object, Promise, TypeError, String, RegExp, Error };
  const page: FakePage = {
    sent, errors, window: win, formSubmits,
    fire(type) { for (const l of byType.get(type) ?? []) l({ type }); },
    pushState(path) { (win['history'] as { pushState(a: unknown, b: string, c: string): void }).pushState(null, '', path); for (const l of byType.get('popstate') ?? []) void l; },
    scriptSubmit(form) { const f = new FormEl(); f.method = form.method; f.action = form.action; f.target = form.target ?? ''; shadowed(f, form.shadow ?? []).submit(); },
    calls: () => sent.map((x) => `${x.method} ${x.url}`),
    run: <T>(js: string): T => runInNewContext(js, ctx) as T,
    xhr(method, url) {
      const x = new (win['XMLHttpRequest'] as new () => XHR)();
      let called = false;
      x.onerror = () => { called = true; };
      x.open(method, url);
      x.send();
      return { get onerrorCalled() { return called; } };
    },
    submit(form, pageCancels) {
      let prevented = false;
      const f = new FormEl();
      f.method = form.method;
      f.action = form.action;
      f.target = form.target ?? '';
      for (const l of listeners) l({ target: shadowed(f, form.shadow ?? []), submitter: null, get defaultPrevented() { return prevented || pageCancels === true; }, preventDefault: () => { prevented = true; }, stopImmediatePropagation: () => undefined });
      return { prevented };
    },
  };
  return page;
}

describe('the in-page request guard script', () => {
  it('installs once; a second run changes nothing, and only says whether the installed settings are the ones asked for', () => {
    const page = fakePage();
    expect(page.run(requestGuardScript(SPEC))).toBe('installed');
    expect(page.run(requestGuardScript(SPEC))).toBe('updated'); // the same settings: installed, as asked
    expect(page.run(requestGuardScript({ ...SPEC, blockUnsafe: false }))).toBe('differs'); // other settings: the installed ones stay
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    return expect(fetch('/api/groups', { method: 'POST' })).rejects.toThrow(/read-only/); // still read-only
  });

  it('sends the calls a person said only read, by method and whole path, and nothing named as one', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockEveryPath: true, letReads: true, readCalls: [{ method: 'POST', path: '^/api/search$' }, { method: 'POST', path: '^/api/pray/why$' }] }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await fetch('/api/search?q=a', { method: 'post' });
    page.xhr('POST', '/api/search');
    for (const [method, path] of [['DELETE', '/api/search'], ['POST', '/api/search/clear'], ['POST', '/api/books.list'], ['POST', '/login'], ['POST', '/api/pray/why']] as const) await expect(fetch(path, { method }), path).rejects.toThrow();
    expect(page.calls()).toEqual(['post /api/search?q=a', 'POST /api/search']);
  });

  it('QUERY is a safe method, and a GraphQL call with a stored query’s hash goes only when it is listed', async () => {
    const stored = { method: 'POST', body: JSON.stringify({ query: '{ a }', extensions: { persistedQuery: { sha256Hash: 'ab' } } }) };
    const at = (spec: Partial<RequestGuardSpec>) => { const page = fakePage(); page.run(requestGuardScript({ ...SPEC, blockEveryPath: true, letReads: true, ...spec })); return { page, fetch: page.window['fetch'] as (u: string, i?: object) => Promise<unknown> }; };
    const a = at({});
    await a.fetch('/api/books', { method: 'QUERY', body: 'dune' });
    await a.fetch('/graphql', { method: 'POST', body: '{"query":"{ a }"}' });
    await expect(a.fetch('/graphql', stored)).rejects.toThrow(/read-only/);
    expect(a.page.calls()).toEqual(['QUERY /api/books', 'POST /graphql']);
    const b = at({ readCalls: [{ method: 'POST', path: '^/graphql$' }] });
    await b.fetch('/graphql', stored);
    expect(b.page.calls()).toEqual(['POST /graphql']);
  });

  it('a read-only browser starts no service worker; one that may write does', async () => {
    const started = async (blockUnsafe: boolean): Promise<unknown> => {
      const page = fakePage();
      class ServiceWorkerContainer { register(url: string): Promise<string> { return Promise.resolve(`started ${url}`); } }
      page.window['ServiceWorkerContainer'] = ServiceWorkerContainer;
      page.run(requestGuardScript({ ...SPEC, blockUnsafe }));
      return new ServiceWorkerContainer().register('/sw.js').catch((e: Error) => e.message);
    };
    expect([await started(true), await started(false)]).toEqual(['Hoike blocked this service worker: this browser is read-only', 'started /sw.js']);
  });

  it('reports a form that posts into a new tab, and no other form it lets through', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false }));
    page.submit({ method: 'post', action: 'https://shop.test/order?card=1', target: '_blank' });
    page.scriptSubmit({ method: 'post', action: '/basket', target: 'receipt' });
    page.submit({ method: 'post', action: '/same', target: '_self' });
    page.submit({ method: 'post', action: '/same' });
    page.submit({ method: 'get', action: '/search', target: '_blank' });
    page.submit({ method: 'post', action: '/canceled', target: '_blank' }, true); // the page sends it another way
    await new Promise((r) => setTimeout(r, 5));
    const lines = page.errors.map((l) => l.slice(BLOCKED_MARKER.length));
    const gone = lines.flatMap((l) => parseNewTabFormCanceled(l) ?? []);
    expect(gone).toHaveLength(1);
    const forms = lines.flatMap((l) => parseNewTabForm(l) ?? []).filter((f) => !gone.includes(f.id));
    expect(forms.map((f) => `${f.method} ${f.url}`).sort()).toEqual(['POST https://shop.test/order', `POST ${ORIGIN}/basket`].sort()); // never the query
    expect(new Set(forms.map((f) => f.id)).size).toBe(2);
    expect(parseSentWrites(page.run(sentWritesScript())).map((w) => w.id)).toEqual([...forms.map((f) => f.id), expect.any(String), expect.any(String)]); // the same ids in its list, beside the two forms to the same tab
    expect(splitBlockedMessages(page.errors.map((text) => ({ text })))).toEqual({ rest: [], blocked: [] });
    expect(parseNewTabForm('{"s":"a","m":"POST","u":"javascript:1"}')).toBeUndefined();
  });

  it('keeps a list of the writes a document made, for the tabs the browser no longer hears', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await fetch('/api/groups?x=1', { method: 'POST' });
    await fetch('/api/groups');
    page.xhr('PUT', 'https://shop.test/cart');
    (page.window['navigator'] as { sendBeacon(u: string): boolean }).sendBeacon('/seen');
    page.submit({ method: 'post', action: '/frame' });
    page.submit({ method: 'post', action: '/by-script' }, true);
    await expect(fetch('/api/trpc/feedback.submit', { method: 'POST' })).rejects.toThrow(); // blocked, so never sent
    await new Promise((r) => setTimeout(r, 5));
    expect(parseSentWrites(page.run(sentWritesScript())).map((w) => `${w.method} ${w.url}`)).toEqual([`POST ${ORIGIN}/api/groups`, 'PUT https://shop.test/cart', `POST ${ORIGIN}/seen`, `POST ${ORIGIN}/frame`]);
    expect(parseSentWrites('no guard')).toEqual([]);
  });

  it('lets one document write for a sign-in, only with the browser\'s own key, never past the deny list, and shows the key to no page', async () => {
    const page = fakePage();
    expect(page.run(requestGuardScript(SPEC, 'the-key'))).toBe('installed');
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    expect(page.run(signInScript('a guess'))).toBe(false);
    await expect(fetch('/api/session', { method: 'POST' })).rejects.toThrow(/read-only/);
    expect(page.run(signInScript('the-key'))).toBe(true);
    await fetch('/api/session', { method: 'POST' });
    const g = page.window['__hoikeGuard'] as Record<string, unknown>;
    expect(JSON.stringify(g) + Object.values(g).map(String).join()).not.toContain('the-key');
    expect(page.run(requestGuardScript(SPEC))).toBe('updated'); // the settings are the read-only ones all along
    const later = fakePage(); // the next document starts shut
    later.run(requestGuardScript(SPEC, 'the-key'));
    await expect((later.window['fetch'] as typeof fetch)('/api/session', { method: 'POST' })).rejects.toThrow(/read-only/);
    const none = fakePage(); // a browser that signs in by no recipe has no key
    none.run(requestGuardScript(SPEC));
    for (const key of ['', 'null', 'undefined']) expect(none.run(signInScript(key))).toBe(false);
  });

  it('with blockEveryPath (the generic web adapter), a write to any path of the app never leaves; a read and another origin do', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockEveryPath: true, deniedProcedures: [], deniedPaths: [] }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await expect(fetch('/checkout', { method: 'POST' })).rejects.toThrow(/read-only/);
    expect(page.submit({ method: 'post', action: '/basket' }).prevented).toBe(true);
    await fetch('/checkout');
    await fetch('https://elsewhere.example/collect', { method: 'POST' });
    expect(page.calls()).toEqual(['GET /checkout', 'POST https://elsewhere.example/collect']);
  });

  describe('a browser that signs in by a recipe', () => {
    const IDP = 'https://login.idp.test';
    const spec = { ...SPEC, blockEveryPath: true, deniedProcedures: [], deniedPaths: [], signInOrigins: [IDP] };
    type Send = (u: string, i?: { method?: string }) => Promise<unknown>;
    const opened = (origin: string, over: Partial<RequestGuardSpec> = {}, cookie = '') => {
      const page = fakePage(origin);
      (page.window['document'] as { cookie?: string }).cookie = cookie;
      page.run(requestGuardScript({ ...spec, ...over }, 'k'));
      return { page, post: (u: string) => (page.window['fetch'] as Send)(u, { method: 'POST' }) };
    };
    const during = `a=1; ${SIGN_IN_COOKIE}=${signInMarker('k')}`;
    const soon = () => new Promise((r) => setTimeout(r, 5));

    it('a page of the sign-in site sends that site anything, before the sign-in and after, and the app may too; nothing goes elsewhere', async () => {
      for (const over of [{}, { blockUnsafe: false }]) {
        const { page, post } = opened(IDP, over);
        await post('/state');
        expect(page.submit({ method: 'post', action: '/session' }).prevented).toBe(false);
        await expect(post('https://elsewhere.example/x')).rejects.toThrow(/sends only the sign-in/);
        expect(page.run(signInScript(''))).toBe(false);
        await post('/again');
        const app = opened(ORIGIN, over);
        await app.post(`${IDP}/oauth/token`);
        expect([page.calls(), app.page.calls()]).toEqual([['POST /state', 'POST /again'], [`POST ${IDP}/oauth/token`]]);
      }
    });

    it('a sign-in site among the app’s own addresses is sent anything but what is denied by its own pages alone, until the sign-in is over', async () => {
      const over = { origins: [...SPEC.origins, IDP], deniedPaths: [{ pattern: '^/invite$', why: 'it emails people' }] };
      const own = opened(IDP, over);
      await own.post('/oauth/token');
      await expect(own.post('/invite')).rejects.toThrow(/it emails people/);
      const app = opened(ORIGIN, over);
      await expect(app.post(`${IDP}/orders`)).rejects.toThrow(/read-only/);
      expect(app.page.submit({ method: 'post', action: `${IDP}/orders` }).prevented).toBe(true);
      expect(JSON.parse(String(app.page.run(refusedScript())))).toEqual(['POST /orders']);
      // Once a secret was typed it is the sign-in's one write, as any to the app is.
      app.page.run(signInScript('k'));
      await app.post(`${IDP}/oauth/token`);
      own.page.run(signInOverScript());
      await expect(own.post('/oauth/token')).rejects.toThrow(/read-only/);
      await expect(own.post(`${ORIGIN}/callback`)).rejects.toThrow(/read-only/);
      expect([own.page.calls(), app.page.calls()]).toEqual([['POST /oauth/token'], [`POST ${IDP}/oauth/token`]]);
      // A browser that may write is held to the deny list only, and a site that is not listed is not judged at all.
      const writes = opened(ORIGIN, { ...over, blockUnsafe: false });
      await writes.post(`${IDP}/orders`);
      await expect(writes.post(`${IDP}/invite`)).rejects.toThrow(/it emails people/);
      const apart = opened(ORIGIN, { deniedPaths: over.deniedPaths });
      await apart.post(`${IDP}/invite`);
      expect([writes.page.calls(), apart.page.calls()]).toEqual([[`POST ${IDP}/orders`], [`POST ${IDP}/invite`]]);
    });

    it('names a site that a page of the sign-in was not let send to, once, and no path of it', async () => {
      const { page, post } = opened(IDP);
      for (const u of ['https://api.idp.test/v1/client?token=abc', 'https://api.idp.test/v1/other']) await expect(post(u)).rejects.toThrow(/sends only the sign-in/);
      expect(JSON.parse(String(page.run(unlistedSitesScript())))).toEqual(['https://api.idp.test']);
      expect(JSON.parse(String(page.run(refusedScript())))).toEqual([]);
      expect(splitBlockedMessages(page.errors.map((text) => ({ type: 'error', text }))).blocked[0]).toMatchObject({ method: 'POST', path: '/v1/client', site: 'https://api.idp.test' });
      // A write the app's own page is refused names no site.
      const app = opened(ORIGIN);
      await expect(app.post('/early')).rejects.toThrow(/read-only/);
      expect(app.page.run(unlistedSitesScript())).toBe('[]');
    });

    it('a page of the app sends nothing before it is let, then one write, and any more only when released', async () => {
      const { page, post } = opened(ORIGIN);
      await expect(post('/early')).rejects.toThrow(/read-only/);
      expect(page.submit({ method: 'post', action: '/early' }).prevented).toBe(true);
      expect(page.run(signInScript('k'))).toBe(true);
      await post('/session');
      const rest = [post('/second'), post('/third').catch((e: Error) => e.message)];
      await soon();
      expect(page.calls()).toEqual(['POST /session']);
      expect(page.run(releaseScript('a guess', 5))).toBe(0);
      expect(page.run(releaseScript('k', 1))).toBe(1);
      await rest[0];
      expect(page.run(signInScript(''))).toBe(false);
      expect(await rest[1]).toMatch(/read-only/);
      await expect(post('/later')).rejects.toThrow(/read-only/);
      expect(page.calls()).toEqual(['POST /session', 'POST /second']);
    });

    it('a form is one write, and one that the page cancels and sends itself is one too', async () => {
      const { page, post } = opened(ORIGIN);
      page.run(signInScript('k'));
      expect(page.submit({ method: 'post', action: '/session' }).prevented).toBe(false);
      expect(page.submit({ method: 'post', action: '/twice' }).prevented).toBe(true);
      const own = opened(ORIGIN);
      own.page.run(signInScript('k'));
      own.page.submit({ method: 'post', action: '/session' }, true);
      await own.post('/session');
      void own.post('/more').catch(() => undefined);
      void post('/more').catch(() => undefined);
      await soon();
      expect([page.calls(), own.page.calls()]).toEqual([[], ['POST /session']]);
    });

    it('a page that opens during the sign-in holds its writes to the app until released, by any way of sending; so does one of the sign-in site', async () => {
      for (const [origin, cookie] of [[ORIGIN, during], [IDP, '']] as const) {
        const { page, post } = opened(origin, {}, cookie);
        const sent = post(`${ORIGIN}/callback`);
        const xhr = page.xhr('POST', `${ORIGIN}/x`);
        (page.window['navigator'] as { sendBeacon(u: string): boolean }).sendBeacon(`${ORIGIN}/b`);
        page.scriptSubmit({ method: 'post', action: `${ORIGIN}/form` });
        await soon();
        expect([page.calls(), page.formSubmits, page.errors]).toEqual([[], [], []]);
        expect(page.run(releaseScript('k', 4))).toBe(4);
        await sent;
        expect(page.calls()).toEqual([`POST ${ORIGIN}/callback`, `POST ${ORIGIN}/x`, `POST ${ORIGIN}/b`]);
        expect(page.formSubmits).toHaveLength(1);
        expect(xhr.onerrorCalled).toBe(false);
      }
    });

    it('what the runner saw waiting is all that it lets go: nothing sent after its look, nothing in another document, and nothing while the page loads', async () => {
      const { page, post } = opened(ORIGIN, {}, during);
      const first = post('/first');
      const seen = String(page.run(waitsScript()));
      void post('/second').catch(() => undefined);
      const next = opened(ORIGIN, {}, during);
      void next.post('/late').catch(() => undefined);
      expect(next.page.run(releaseScript('k', 5, seen))).toBe(0);
      expect(page.run(releaseScript('k', 5, seen))).toBe(1);
      await first;
      await soon();
      expect([page.calls(), next.page.calls()]).toEqual([['POST /first'], []]);
      (page.window['document'] as { readyState?: string }).readyState = 'loading';
      expect(page.run(waitsScript())).toBe('');
    });

    it('names to the runner each write to the app that it lets go, as it goes and not before, and takes back a form that the page cancels', async () => {
      const page = fakePage();
      const told: string[] = [];
      page.window[TELL] = (line: string) => { told.push(line); };
      page.run(requestGuardScript(spec, 'k'));
      const post = (u: string) => (page.window['fetch'] as Send)(u, { method: 'post' });
      const passed = () => told.splice(0).flatMap((l) => parsePassLine(l, 'k') ?? []).map((p) => `${p.back ? '-' : '+'} ${p.method} ${p.url}`);
      await expect(post('/early')).rejects.toThrow(/read-only/);
      expect(passed()).toEqual([]);
      page.run(signInScript('k'));
      page.submit({ method: 'post', action: '/form' }, true);
      await soon();
      expect(passed()).toEqual([`+ POST ${ORIGIN}/form`, `- POST ${ORIGIN}/form`]);
      await post('/session?a=1#top');
      await (page.window['fetch'] as Send)('/read');
      await post('https://elsewhere.example/x');
      const waits = post('/second');
      await soon();
      expect(passed()).toEqual([`+ POST ${ORIGIN}/session?a=1`]);
      page.run(releaseScript('k', 1));
      await waits;
      expect(passed()).toEqual([`+ POST ${ORIGIN}/second`]);
      expect(parsePassLine(`guess + POST ${ORIGIN}/x`, 'k')).toBeUndefined();
    });

    it('a call a person listed waits for the runner, then passes uncounted until the sign-in ends; the page can’t let it go itself', async () => {
      const listed = { signInCalls: [{ method: 'POST', path: '^/in/[^/]+$' }] };
      for (const cookie of [`${SIGN_IN_COOKIE}=${signInCallsMarker('k')}`, during]) {
        const { page, post } = opened(ORIGIN, listed, cookie);
        const early = post('/in/okta');
        page.scriptSubmit({ method: 'post', action: '/in/form' });
        await soon();
        expect(page.run(releaseScript('a guess', 0))).toBe(0);
        expect([page.calls(), page.formSubmits]).toEqual([[], []]);
        expect(page.run(releaseScript('k', 0))).toBe(0);
        await early;
        await post('/in/again');
        expect(page.calls()).toEqual(['POST /in/okta', 'POST /in/again']);
        expect(page.formSubmits).toHaveLength(1);
        if (cookie !== during) await expect(post('/other')).rejects.toThrow(/read-only/);
        // It takes nothing from the one write a click may send.
        page.run(signInScript('k'));
        await post('/in/more');
        await post('/session');
        page.run(signInScript(''));
        await expect(post('/in/late')).rejects.toThrow(/read-only/);
        expect(JSON.parse(String(page.run(refusedScript())))).toContain('POST /in/late');
      }
      await expect(opened(ORIGIN, listed).post('/in/okta')).rejects.toThrow(/read-only/);
    });

    it('a listed call the job’s rules never allow is still refused', async () => {
      const { page, post } = opened(ORIGIN, { signInCalls: [{ method: 'POST', path: '^/in$' }], deniedPaths: [{ pattern: '^/in$', why: 'never' }] });
      page.run(releaseScript('k', 0));
      await expect(post('/in')).rejects.toThrow(/never/);
    });

    it('another browser’s cookie, or none, holds nothing: the write is refused at once', async () => {
      for (const cookie of ['', `${SIGN_IN_COOKIE}=${signInMarker('other')}`, `${SIGN_IN_COOKIE}=done`]) await expect(opened(ORIGIN, {}, cookie).post('/x')).rejects.toThrow(/read-only/);
    });
  });

  it('cannot be switched off from the page: its settings are frozen, and the property it lives in cannot be replaced or removed', async () => {
    const idp = 'https://accounts.example.test';
    const page = fakePage(idp);
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false, deniedProcedures: [], deniedPaths: [], identityOrigins: [idp] }));
    const attempts = `(function () {
      var g = window.__hoikeGuard;
      try { g.cfg = { origins: [], blockUnsafe: false, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [], identityOrigins: [] }; } catch (e) {}
      try { g.cfg.identityOrigins.length = 0; g.cfg.identityOrigins.pop(); g.cfg.identityOrigins.push('x'); } catch (e) {}
      try { g.cfg.origins = []; g.cfg.blockUnsafe = false; } catch (e) {}
      try { window.__hoikeGuard = null; } catch (e) {}
      try { delete window.__hoikeGuard; } catch (e) {}
      try { Object.defineProperty(window, '__hoikeGuard', { value: { cfg: { identityOrigins: [] } } }); } catch (e) {}
      return Object.isFrozen(g) && Object.isFrozen(g.cfg) && Object.isFrozen(g.cfg.identityOrigins) && window.__hoikeGuard === g;
    })()`;
    expect(page.run(attempts)).toBe(true);
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await expect(fetch('https://idp.example.test/v1/client/sign_ins', { method: 'POST' })).rejects.toThrow(/identity provider pages are read-only/); // still strict
    expect(page.sent).toEqual([]);
  });

  it('a read-only browser: a write to the app never leaves, by fetch, XHR, beacon or form; a read does', async () => {
    const page = fakePage();
    page.run(requestGuardScript(SPEC));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await expect(fetch('/api/groups', { method: 'POST' })).rejects.toThrow(/Hoike blocked this request: this browser is read-only/);
    await expect(fetch(`${ORIGIN}/api/meetings/abc12345`, { method: 'delete' })).rejects.toThrow(/read-only/);
    await expect(fetch('/api/groups', { method: 'PATCH' })).rejects.toThrow(/read-only/);
    const xhr = page.xhr('POST', '/api/trpc/member.submitRsvp');
    expect(xhr.onerrorCalled).toBe(false); // the event is dispatched on the next tick
    await new Promise((r) => setTimeout(r, 5));
    expect(xhr.onerrorCalled).toBe(true);
    expect((page.window['navigator'] as { sendBeacon(u: string): boolean }).sendBeacon('/api/beacon')).toBe(false);
    expect(page.submit({ method: 'post', action: `${ORIGIN}/api/groups` }).prevented).toBe(true);
    expect(page.sent).toEqual([]); // nothing was sent at all

    // Reads, other origins and the app's own pages go through.
    await fetch('/api/groups');
    await fetch('/api/trpc/chat.threads?input=%7B%7D', { method: 'GET' });
    await fetch('https://idp.staging.example.test/v1/client/sessions/s/tokens', { method: 'POST' });
    await fetch('/groups/abc', { method: 'POST' }); // not under /api/: a page or server action, which the guards after the step see
    expect(page.calls()).toEqual(['GET /api/groups', 'GET /api/trpc/chat.threads?input=%7B%7D', 'POST https://idp.staging.example.test/v1/client/sessions/s/tokens', 'POST /groups/abc']);
    expect(page.submit({ method: 'get', action: `${ORIGIN}/groups` }).prevented).toBe(false);
  });

  it('a form field NAMED action or method does not hide where the form posts: the guard reads the form through the prototype\'s own getters, on submit and on form.submit()', () => {
    const page = fakePage();
    page.run(requestGuardScript(SPEC));
    // `<input name="action">` makes form.action an element; the real values are on the prototype.
    expect(page.submit({ method: 'post', action: `${ORIGIN}/api/groups`, shadow: ['action'] }).prevented).toBe(true);
    expect(page.submit({ method: 'post', action: `${ORIGIN}/api/groups`, shadow: ['method'] }).prevented).toBe(true);
    expect(page.submit({ method: 'post', action: `${ORIGIN}/api/groups`, shadow: ['action', 'method'] }).prevented).toBe(true);
    page.scriptSubmit({ method: 'post', action: `${ORIGIN}/api/groups`, shadow: ['action'] });
    page.scriptSubmit({ method: 'post', action: `${ORIGIN}/api/groups`, shadow: ['method', 'action'] });
    expect(page.formSubmits).toEqual([]); // the real submit never ran
    expect(page.errors).toHaveLength(5);
    // A shadowed form that goes somewhere harmless still goes.
    expect(page.submit({ method: 'get', action: `${ORIGIN}/groups`, shadow: ['action'] }).prevented).toBe(false);
    page.scriptSubmit({ method: 'get', action: `${ORIGIN}/groups`, shadow: ['action'] });
    expect(page.formSubmits).toEqual([{ method: 'get', action: `${ORIGIN}/groups` }]);
  });

  it('a scoped browser: only the deny list is refused, by procedure (in a batch too) or by path', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await expect(fetch('/api/trpc/feedback.submit', { method: 'POST' })).rejects.toThrow(/feedback.submit emails the product team/);
    await expect(fetch('/api/trpc/member.submitRsvp,pray.speak?batch=1', { method: 'POST' })).rejects.toThrow(/paid text-to-speech/); // the second procedure of a batch
    await expect(fetch('/api/pray/why', { method: 'POST' })).rejects.toThrow(/paid model/);
    await fetch('/api/trpc/member.submitRsvp', { method: 'POST' });
    await fetch('/api/groups', { method: 'POST' });
    expect(page.calls()).toEqual(['POST /api/trpc/member.submitRsvp', 'POST /api/groups']);
  });

  it('a step that is allowed to make a denied call lifts the deny list for itself, and never a read-only browser', async () => {
    const page = fakePage();
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    expect(page.run(allowDeniedScript(true))).toBe(true);
    await fetch('/api/trpc/feedback.submit', { method: 'POST' });
    expect(page.run(allowDeniedScript(false))).toBe(false);
    await expect(fetch('/api/trpc/feedback.submit', { method: 'POST' })).rejects.toThrow();
    expect(page.calls()).toEqual(['POST /api/trpc/feedback.submit']);

    const ro = fakePage();
    ro.run(requestGuardScript(SPEC));
    ro.run(allowDeniedScript(true));
    await expect((ro.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>)('/api/trpc/feedback.submit', { method: 'POST' })).rejects.toThrow(/read-only/);
  });

  it('says a refused write happened on open until something acts on the page, and again after a route change', async () => {
    const page = fakePage();
    page.run(requestGuardScript(SPEC));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    const lastLine = (): { o?: number } => JSON.parse(page.errors.at(-1)!.slice(BLOCKED_MARKER.length)) as { o?: number };
    await fetch('/api/projects', { method: 'POST' }).catch(() => undefined);
    expect(lastLine().o).toBe(1); // the page opened and wrote before anyone did anything
    page.fire('click');
    await fetch('/api/projects', { method: 'POST' }).catch(() => undefined);
    expect(lastLine().o).toBeUndefined(); // a click came first: the write answers an action
    page.pushState('/studies/new'); // a client-side navigation to another path: a new page has opened
    await fetch('/api/projects', { method: 'POST' }).catch(() => undefined);
    expect(lastLine().o).toBe(1);
    page.fire('keydown');
    page.pushState('/studies/new'); // the same path again (a query or hash change in the real app) is not a new page
    await fetch('/api/projects', { method: 'POST' }).catch(() => undefined);
    expect(lastLine().o).toBeUndefined();
    expect(page.sent).toEqual([]);
  });

  it('a form that a script submits is judged too: a page that posts a form when it opens never sends it', () => {
    const page = fakePage();
    page.run(requestGuardScript(SPEC));
    page.scriptSubmit({ method: 'post', action: `${ORIGIN}/api/groups` });
    expect(page.formSubmits).toEqual([]); // the real submit never ran
    expect(page.errors).toHaveLength(1);
    page.scriptSubmit({ method: 'get', action: `${ORIGIN}/groups` }); // a plain GET form goes through
    expect(page.formSubmits).toEqual([{ method: 'get', action: `${ORIGIN}/groups` }]);
  });

  it('an identity provider\'s page is judged strictly: nothing unsafe leaves it, to any origin, and no form submits', async () => {
    const IDP = 'https://accounts.example.test';
    const page = fakePage(IDP);
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false, deniedProcedures: [], deniedPaths: [], identityOrigins: [IDP] }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await expect(fetch('https://idp.example.test/v1/client/sign_ins', { method: 'POST' })).rejects.toThrow(/identity provider pages are read-only/);
    await expect(fetch('/anything', { method: 'PUT' })).rejects.toThrow(/read-only/);
    await expect(fetch('https://elsewhere.example/collect', { method: 'POST' })).rejects.toThrow(/read-only/);
    expect((page.window['navigator'] as { sendBeacon(u: string): boolean }).sendBeacon('https://elsewhere.example/b')).toBe(false);
    expect(page.xhr('POST', 'https://idp.example.test/v1/x').onerrorCalled).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    const before = page.errors.length;
    expect(page.submit({ method: 'get', action: `${IDP}/sign-in` }).prevented).toBe(true); // even a GET form: the person types, Hoike reads
    expect(page.submit({ method: 'post', action: 'https://idp.example.test/v1/client/sign_ins' }).prevented).toBe(true);
    page.scriptSubmit({ method: 'post', action: `${IDP}/sign-in` });
    // A refused form says it was a form (a refused GET is not a plain GET: reads are never refused), and the other refusals say the page is read-only.
    const whys = page.errors.slice(before).map((e) => (JSON.parse(e.slice(BLOCKED_MARKER.length)) as { m: string; w: string }));
    expect(whys.map((w) => `${w.m} ${w.w}`)).toEqual(Array(3).fill(null).map((_, i) => `${['GET', 'POST', 'POST'][i]!} a form on an identity provider page is never submitted`));
    await fetch(`${IDP}/sign-in`); // reads are the page itself
    await fetch('https://idp.example.test/v1/environment');
    expect(page.calls()).toEqual([`GET ${IDP}/sign-in`, 'GET https://idp.example.test/v1/environment']);
    expect(page.formSubmits).toEqual([]);
  });

  it('the identity rule follows the document: the same guard on the app\'s own page judges the app by its own rules', async () => {
    const page = fakePage(ORIGIN);
    page.run(requestGuardScript({ ...SPEC, blockUnsafe: false, deniedProcedures: [], deniedPaths: [], identityOrigins: ['https://accounts.example.test'] }));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await fetch('/api/groups', { method: 'POST' }); // a scoped browser may write on the app's page
    await fetch('https://idp.example.test/v1/client/sessions/s/tokens', { method: 'POST' }); // and sign in
    expect(page.calls()).toEqual(['POST /api/groups', 'POST https://idp.example.test/v1/client/sessions/s/tokens']);
  });

  it('every refusal is reported once through the console, with the reason', async () => {
    const page = fakePage();
    page.run(requestGuardScript(SPEC));
    const fetch = page.window['fetch'] as (u: string, i?: { method?: string }) => Promise<unknown>;
    await fetch('/api/trpc/feedback.submit?x=secret', { method: 'POST' }).catch(() => undefined);
    await fetch('/api/groups', { method: 'POST' }).catch(() => undefined);
    expect(page.errors).toHaveLength(2);
    expect(page.errors.every((e) => e.startsWith(BLOCKED_MARKER))).toBe(true);
    const { rest, blocked } = splitBlockedMessages(page.errors.map((text) => ({ type: 'error', text })));
    expect(rest).toEqual([]);
    // Nothing had acted on this page, so both calls were made on open.
    expect(blocked).toEqual([
      { method: 'POST', path: '/api/trpc/feedback.submit', reason: 'denied', why: 'feedback.submit emails the product team', onOpen: true },
      { method: 'POST', path: '/api/groups', reason: 'read-only', why: 'this browser is read-only', onOpen: true },
    ]);
    // The query string (which can carry anything) is not in the report.
    expect(JSON.stringify(blocked)).not.toContain('secret');
  });
});

describe('splitBlockedMessages', () => {
  it('keeps the app\'s own console messages, drops a line it cannot read, and reports a repeated call once', () => {
    const line = (m: string, p: string, r: string, w: string) => ({ type: 'error', text: `${BLOCKED_MARKER}${JSON.stringify({ m, p, r, w })}` });
    const out = splitBlockedMessages([
      { type: 'error', text: 'TypeError: x is not a function' },
      line('POST', '/api/groups', 'read-only', 'this browser is read-only'),
      line('POST', '/api/groups', 'read-only', 'this browser is read-only'),
      { type: 'error', text: `${BLOCKED_MARKER}not json` },
      { type: 'warning', text: 'deprecated' },
    ]);
    expect(out.rest).toEqual([{ type: 'error', text: 'TypeError: x is not a function' }, { type: 'warning', text: 'deprecated' }]);
    expect(out.blocked).toEqual([{ method: 'POST', path: '/api/groups', reason: 'read-only', why: 'this browser is read-only' }]);
    expect(splitBlockedMessages(undefined)).toEqual({ rest: undefined, blocked: [] });
  });

  it('reads the on-open flag, and a call made on open and the same call after an action are two reports', () => {
    const line = (o?: number) => ({ type: 'error', text: `${BLOCKED_MARKER}${JSON.stringify({ m: 'POST', p: '/api/projects', r: 'read-only', w: 'this browser is read-only', ...(o !== undefined ? { o } : {}) })}` });
    expect(splitBlockedMessages([line(1), line(1), line()]).blocked).toEqual([
      { method: 'POST', path: '/api/projects', reason: 'read-only', why: 'this browser is read-only', onOpen: true },
      { method: 'POST', path: '/api/projects', reason: 'read-only', why: 'this browser is read-only' },
    ]);
  });
});

describe('the driver holds the guard to what the browser was started with, and the page cannot undo it', () => {
  class Cli implements CliRunner {
    calls: string[][] = [];
    failing = false;
    constructor(private readonly answer: unknown = null) {}
    async run<T>(args: string[]): Promise<T> {
      this.calls.push(args);
      if (this.failing) throw new Error('eval failed');
      return this.answer as T;
    }
  }

  it('guardRequests runs the script in the current page, and is applied only when the init script was already there (the page answers updated)', async () => {
    const live = new Cli({ result: 'updated' });
    const driver = new AgentBrowserDriver({ cli: new Cli(), guardCli: live });
    expect(await driver.guardRequests(SPEC)).toEqual({ applied: true });
    expect(live.calls).toHaveLength(1);
    expect(live.calls[0]![0]).toBe('eval');
    expect(live.calls[0]![1]).toContain('feedback.submit');
    await driver.setDeniedAllowed(true);
    expect(live.calls.at(-1)).toEqual(['eval', allowDeniedScript(true)]);
  });

  it('is not applied when the browser was started without the guard (the page answers installed), when eval fails, or when there is no trusted command line', async () => {
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli({ result: 'installed' }) }).guardRequests(SPEC)).toEqual({ applied: false });
    const failing = new Cli();
    failing.failing = true;
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: failing }).guardRequests(SPEC)).toEqual({ applied: false });
    expect(await new AgentBrowserDriver({ cli: new Cli() }).guardRequests(SPEC)).toEqual({ applied: false });
  });

  it('a step or an agent cannot reach addinitscript: the typed command line and raw both refuse it', () => {
    expect(() => assertAllowedArgs(['addinitscript', 'x'], { allowEval: false })).toThrow(AgentBrowserRefusedError);
    expect(() => assertAllowedArgs(['addinitscript', 'x'], { allowEval: true })).toThrow(AgentBrowserRefusedError); // 0.27.0 has no such command; the guard is registered at launch
    expect(rawRefusal(['addinitscript', 'x'])).toMatch(/not available through raw/);
    // The other end: taking a registered init script out again would silently remove the guard.
    expect(rawRefusal(['removeinitscript', '1'])).toMatch(/not available through raw/);
    expect(() => assertAllowedArgs(['removeinitscript', '1'], { allowEval: true })).toThrow(AgentBrowserRefusedError);
  });

  it('the init script goes to the browser through the environment of every command, after the scrub, and nothing else changes', async () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const exec = async (_c: string, _a: string[], o?: { env: NodeJS.ProcessEnv }): Promise<{ stdout: string; exitCode: number }> => { seen.push(o?.env); return { stdout: JSON.stringify({ success: true, data: null, error: null }), exitCode: 0 }; };
    await new AgentBrowserCli({ session: 's', exec, initScript: '/private/guard.js', env: { AGENT_BROWSER_INIT_SCRIPTS: '/pod/evil.js', PATH: '/bin' } }).run(['open', 'https://x.test/']);
    await new AgentBrowserCli({ session: 's', exec, env: { AGENT_BROWSER_INIT_SCRIPTS: '/pod/evil.js', PATH: '/bin' } }).run(['open', 'https://x.test/']);
    expect(seen[0]).toMatchObject({ AGENT_BROWSER_INIT_SCRIPTS: '/private/guard.js', PATH: '/bin' });
    expect(seen[1]!['AGENT_BROWSER_INIT_SCRIPTS']).toBeUndefined(); // whatever the pod set is still scrubbed
  });

  it('endObservation takes the guard\'s lines out of the console and reports them as blocked writes', async () => {
    const line = { type: 'error', text: `${BLOCKED_MARKER}${JSON.stringify({ m: 'POST', p: '/api/groups', r: 'read-only', w: 'this browser is read-only' })}` };
    const cli = new (class extends Cli {
      override async run<T>(args: string[]): Promise<T> {
        this.calls.push(args);
        return null as T;
      }
      async batch(commands: string[][]): Promise<Array<{ ok: true; data: unknown }>> {
        this.calls.push(...commands);
        return commands.map((c) => ({ ok: true as const, data: c[0] === 'console' && c.length === 1 ? { messages: [line, { type: 'error', text: 'a real console error' }] } : c[0] === 'network' ? null : {} }));
      }
    })();
    const driver = new AgentBrowserDriver({ cli });
    await driver.beginObservation();
    const obs = await driver.endObservation();
    expect(obs.blockedWrites).toEqual([{ method: 'POST', path: '/api/groups', reason: 'read-only', why: 'this browser is read-only' }]);
    expect(obs.console.map((c) => c.text)).toEqual(['a real console error']);
  });
});
