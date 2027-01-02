import { scriptError } from '../../steps/plain-error.js';
import { describe, it, expect } from 'vitest';
import { AgentBrowserDriver, routePattern } from './agent-browser-driver.js';
import type { DateField } from '../../core/driver.js';
import type { CliRunner } from './cli.js';
import type { NetworkGuard } from './network-guard.js';

class FakeCli implements CliRunner {
  calls: string[][] = [];
  /** Commands (by first verb) that throw. */
  failing = new Set<string>();
  constructor(readonly responses: Record<string, unknown>) {}
  async run<T>(args: string[]): Promise<T> {
    this.calls.push(args);
    const key = args[0]!;
    const exact = this.responses[args.join(' ')];
    if (exact !== undefined) return exact as T;
    if (this.failing.has(args.slice(0, 2).join(' ')) || this.failing.has(key)) throw new Error(`fake ${key} failed`);
    return (this.responses[key] ?? null) as T;
  }
}

describe('AgentBrowserDriver', () => {
  it('open issues an open command', async () => {
    const cli = new FakeCli({ open: { title: 't', url: '/p' } });
    await new AgentBrowserDriver({ cli }).open('/p');
    expect(cli.calls).toEqual([['open', '/p']]);
  });

  it('snapshot parses refs and fetches url', async () => {
    const cli = new FakeCli({
      snapshot: { origin: '/p', refs: { e1: { name: 'Go', role: 'button' } }, snapshot: '- button "Go" [ref=e1]' },
      get: { url: '/p' },
    });
    const snap = await new AgentBrowserDriver({ cli }).snapshot();
    expect(snap.url).toBe('/p');
    expect(snap.elements).toEqual([{ ref: '@e1', role: 'button', name: 'Go', region: [] }]);
    // A plain `snapshot`: the compact tree (-c) drops most page text, and the refs map is the same either way.
    expect(cli.calls).toEqual([['snapshot'], ['get', 'url']]);
  });

  it('asks for the title only where the page has an alert, and reads the alert when there is none to be had', async () => {
    const page = (tree: string) => ({ snapshot: { origin: 'https://x.test/', refs: {}, snapshot: tree } });
    const read = async (cli: FakeCli) => (await new AgentBrowserDriver({ cli }).snapshot()).messages;
    const alert = '- main\n  - alert\n    - StaticText "Error tracking"';
    const quiet = new FakeCli(page('- main\n  - StaticText "an alert"\n  - alertdialog "Oops"'));
    await read(quiet);
    expect(quiet.calls.filter((c) => c[0] === 'get')).toEqual([]);
    expect(await read(new FakeCli({ ...page(alert), 'get title': { title: ' Error  tracking' } }))).toEqual([]);
    const none = new FakeCli(page(alert));
    none.failing.add('get title');
    expect(await read(none)).toEqual([{ role: 'alert', text: 'Error tracking' }]);
  });

  it('dispatch maps the event through the vocabulary', async () => {
    const cli = new FakeCli({ click: null });
    await new AgentBrowserDriver({ cli }).dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(cli.calls).toEqual([['click', '@e1']]);
  });

  it('close issues a close command', async () => {
    const cli = new FakeCli({ close: null });
    await new AgentBrowserDriver({ cli }).close();
    expect(cli.calls).toEqual([['close']]);
  });
});

describe('AgentBrowserDriver.setDevice', () => {
  it('setDevice runs set device for a named device and set viewport for a custom one', async () => {
    const cli = new FakeCli({ set: { device: 'iPhone 15', deviceScaleFactor: 3.0, height: 852, mobile: true, width: 393 } });
    const driver = new AgentBrowserDriver({ cli });
    expect(await driver.setDevice('iPhone 15')).toEqual({ width: 393, height: 852, scale: 3, mobile: true });
    expect(cli.calls).toEqual([['set', 'device', 'iPhone 15']]);

    cli.calls.length = 0;
    cli.responses['set'] = { deviceScaleFactor: 2.0, height: 640, mobile: false, width: 360 };
    expect(await driver.setDevice({ width: 360, height: 640, scale: 2 })).toEqual({ width: 360, height: 640, scale: 2, mobile: false });
    expect(cli.calls).toEqual([['set', 'viewport', '360', '640', '2']]);

    // Desktop is a plain viewport, not an emulated device.
    cli.calls.length = 0;
    await driver.setDevice('Desktop');
    expect(cli.calls).toEqual([['set', 'viewport', '1280', '800', '1']]);
  });

  it('falls back to the requested viewport when the reply has an unexpected shape', async () => {
    const cli = new FakeCli({ set: 'ok' });
    expect(await new AgentBrowserDriver({ cli }).setDevice('iPhone 16')).toEqual({ width: 393, height: 852, scale: 3, mobile: true });
  });

  it('passes any other device name to agent-browser, which refuses an unknown one with its list', async () => {
    const cli = new FakeCli({ set: { device: 'Pixel 9', deviceScaleFactor: 2.625, height: 923, mobile: true, width: 412 } });
    expect(await new AgentBrowserDriver({ cli }).setDevice('Pixel 9')).toEqual({ width: 412, height: 923, scale: 2.625, mobile: true });
    expect(cli.calls).toEqual([['set', 'device', 'Pixel 9']]);
    const failing = new FakeCli({});
    failing.failing.add('set');
    await expect(new AgentBrowserDriver({ cli: failing }).setDevice('Nokia 3310')).rejects.toThrow(/fake set failed/);
    // A name agent-browser answers oddly (no sizes) is an error, not a guess.
    await expect(new AgentBrowserDriver({ cli: new FakeCli({ set: 'ok' }) }).setDevice('Nokia 3310')).rejects.toThrow(/unrecognised reply/);
  });

  it('applies what a custom size can take and reports the rest (mobile, touch, userAgent)', async () => {
    const cli = new FakeCli({ set: { deviceScaleFactor: 1.0, height: 800, mobile: false, width: 400 } });
    const vp = await new AgentBrowserDriver({ cli }).setDevice({ width: 400, height: 800, mobile: true, touch: true, userAgent: 'TestUA/1' });
    expect(cli.calls).toEqual([['set', 'viewport', '400', '800', '1'], ['set', 'headers', '{"User-Agent":"TestUA/1"}']]);
    expect(vp).toMatchObject({ width: 400, height: 800, scale: 1, mobile: false });
    expect(vp.notes).toHaveLength(3);
    expect(vp.notes!.join(' ')).toMatch(/mobile.*touch.*request header/);
  });

  it('refuses a name that is a flag, or a size outside the limits, without running a command', async () => {
    const cli = new FakeCli({});
    const driver = new AgentBrowserDriver({ cli });
    await expect(driver.setDevice('--headed')).rejects.toThrow(/not a device name/);
    await expect(driver.setDevice({ width: 100, height: 640, scale: 2 })).rejects.toThrow(/limits/);
    await expect(driver.setDevice({ width: 360, height: 640, scale: Number.NaN })).rejects.toThrow(/limits/);
    expect(cli.calls).toEqual([]);
  });
});

describe('AgentBrowserDriver.setDateField', () => {
  const seg = (ref: string, unit: DateField['segments'][number]['unit']) => ({ ref, unit, value: '' });
  const date: DateField = { name: 'Date', kind: 'date', region: [], segments: [seg('@e15', 'month'), seg('@e16', 'day'), seg('@e17', 'year')] };
  const starts: DateField = {
    name: 'Starts',
    kind: 'datetime',
    region: [],
    segments: [seg('@e18', 'month'), seg('@e19', 'day'), seg('@e20', 'year'), seg('@e21', 'hour'), seg('@e22', 'minute'), seg('@e23', 'ampm')],
  };

  it('setDateField focuses each segment and presses one key per digit', async () => {
    const cli = new FakeCli({});
    await new AgentBrowserDriver({ cli }).setDateField(date, '2026-12-01');
    expect(cli.calls).toEqual([
      ['focus', '@e15'], ['press', '1'], ['press', '2'],
      ['focus', '@e16'], ['press', '0'], ['press', '1'],
      ['focus', '@e17'], ['press', '2'], ['press', '0'], ['press', '2'], ['press', '6'],
    ]);
  });

  it('follows the order of the segments the page shows, not the order of the value', async () => {
    const cli = new FakeCli({});
    const dayFirst: DateField = { ...date, segments: [seg('@d', 'day'), seg('@m', 'month'), seg('@y', 'year')] };
    await new AgentBrowserDriver({ cli }).setDateField(dayFirst, '2026-03-15');
    expect(cli.calls.filter((c) => c[0] === 'focus').map((c) => c[1])).toEqual(['@d', '@m', '@y']);
    expect(cli.calls.slice(0, 3)).toEqual([['focus', '@d'], ['press', '1'], ['press', '5']]);
  });

  it('setDateField presses A or P for an AM/PM segment', async () => {
    const pm = new FakeCli({});
    await new AgentBrowserDriver({ cli: pm }).setDateField(starts, '2026-12-01T18:05');
    expect(pm.calls.slice(-8)).toEqual([
      ['focus', '@e21'], ['press', '0'], ['press', '6'], // 18:05 shows as 06 PM
      ['focus', '@e22'], ['press', '0'], ['press', '5'],
      ['focus', '@e23'], ['press', 'P'],
    ]);
    const am = new FakeCli({});
    await new AgentBrowserDriver({ cli: am }).setDateField(starts, '2026-12-01T00:30');
    expect(am.calls.slice(-8)).toEqual([
      ['focus', '@e21'], ['press', '1'], ['press', '2'], // midnight is 12 AM
      ['focus', '@e22'], ['press', '3'], ['press', '0'],
      ['focus', '@e23'], ['press', 'A'],
    ]);
  });

  it('sets a time-only field without touching a date', async () => {
    const cli = new FakeCli({});
    const time: DateField = { name: 'Time', kind: 'time', region: [], segments: [seg('@h', 'hour'), seg('@m', 'minute')] }; // a 24-hour field
    await new AgentBrowserDriver({ cli }).setDateField(time, '18:05');
    expect(cli.calls).toEqual([['focus', '@h'], ['press', '1'], ['press', '8'], ['focus', '@m'], ['press', '0'], ['press', '5']]);
  });

  it('rejects a malformed value before any command', async () => {
    const cli = new FakeCli({});
    await expect(new AgentBrowserDriver({ cli }).setDateField(date, '12/01/2026')).rejects.toThrow(/YYYY-MM-DD/);
    expect(cli.calls).toEqual([]);
  });
});

describe('AgentBrowserDriver.blockRoutes', () => {
  const page = { url: 'https://staging.example.test/groups/g1?x=1' };

  it('turns origin-relative globs into prefixes of the page origin and aborts them', async () => {
    const cli = new FakeCli({ get: page });
    const res = await new AgentBrowserDriver({ cli }).blockRoutes(['/api/billing/*', '**/api/payments/**', 'https://other.example/pay/*', '/api/exact']);
    expect(res).toEqual({ applied: true });
    expect(cli.calls).toEqual([
      ['get', 'url'],
      ['network', 'route', 'https://staging.example.test/api/billing/*', '--abort'],
      ['network', 'route', 'https://staging.example.test/api/payments/*', '--abort'],
      ['network', 'route', 'https://other.example/pay/*', '--abort'],
      ['network', 'route', 'https://staging.example.test/api/exact', '--abort'],
    ]);
  });

  it('blockRoutes reports applied false when glob matching is not verified', async () => {
    // 0.27.0 only matches the full URL, exactly or as a prefix ending in `*`: a wildcard elsewhere matches nothing.
    const cli = new FakeCli({ get: page });
    const res = await new AgentBrowserDriver({ cli }).blockRoutes(['/api/*/billing', '/api/billing/*']);
    expect(res).toEqual({ applied: false });
    // The glob that could be translated is still applied; the other is never sent.
    expect(cli.calls.filter((c) => c[0] === 'network')).toEqual([['network', 'route', 'https://staging.example.test/api/billing/*', '--abort']]);
  });

  it('reports applied false when the page has no origin to join a relative glob to', async () => {
    const cli = new FakeCli({ get: { url: 'about:blank' } });
    expect(await new AgentBrowserDriver({ cli }).blockRoutes(['/api/billing/*'])).toEqual({ applied: false });
    expect(cli.calls.filter((c) => c[0] === 'network')).toEqual([]);
  });

  it('reports applied false when a route command fails', async () => {
    const cli = new FakeCli({ get: page });
    cli.failing.add('network');
    expect(await new AgentBrowserDriver({ cli }).blockRoutes(['/api/billing/*'])).toEqual({ applied: false });
  });

  it('an empty list is trivially applied and runs nothing', async () => {
    const cli = new FakeCli({});
    expect(await new AgentBrowserDriver({ cli }).blockRoutes([])).toEqual({ applied: true });
    expect(cli.calls).toEqual([]);
  });

  it('routePattern accepts only the forms 0.27.0 can match', () => {
    const o = 'https://x.test';
    expect(routePattern('/a/b/*', o)).toBe('https://x.test/a/b/*');
    expect(routePattern('/a/b/**', o)).toBe('https://x.test/a/b/*');
    expect(routePattern('**/a/b/*', o)).toBe('https://x.test/a/b/*');
    expect(routePattern('*/a/b', o)).toBe('https://x.test/a/b');
    expect(routePattern('https://y.test/a*', o)).toBe('https://y.test/a*');
    expect(routePattern('/a/*/b', o)).toBeUndefined();
    expect(routePattern('/a/*.json', o)).toBeUndefined();
    expect(routePattern('a/b', o)).toBeUndefined();
    expect(routePattern('/a/b/*', undefined)).toBeUndefined();
    expect(routePattern(' ', o)).toBeUndefined();
    expect(routePattern('/a b/*', o)).toBeUndefined();
  });
});

describe('AgentBrowserDriver escape hatches and diagnostics', () => {
  it('a script that throws keeps its author’s words, whatever is hidden in them, and its stack stays on lines of its own', async () => {
    const reason = async (thrown: string): Promise<string | undefined> => {
      const cli: CliRunner = { run: async () => { throw new Error(`agent-browser exited with exit code 1: ${JSON.stringify({ success: false, data: null, error: `Evaluation error: Error: ${thrown}\n    at <anonymous>:1:7` })}`); } };
      return new AgentBrowserDriver({ cli }).evalScript('x()').then(() => undefined, scriptError);
    };
    expect(await reason('line is dark, see https://books.test/a?ticket=1')).toBe('the script stopped with Error: line is dark, see https://books.test/a');
    const sample = ['tk', 'live', '99817261'].join('_'); // built at run time so the secret scan never sees a key-shaped literal
    const hidden = await reason(`the token: "${sample}" is shown`);
    expect(hidden).toMatch(/^the script stopped with Error: the token: .* is shown$/);
    expect(hidden).not.toContain('99817261');
  });

  it('evalScript returns the scrubbed JSON result and scrubs a page exception', async () => {
    const cli = new FakeCli({ eval: { origin: 'x', result: { title: 'Plan', cookie: 'sid=abc', rows: [1, 2] } } });
    const out = await new AgentBrowserDriver({ cli }).evalScript('({title: document.title})');
    expect(out).toEqual({ value: { title: 'Plan', cookie: '[redacted]', rows: [1, 2] }, truncated: false });
    expect(cli.calls).toEqual([['eval', '({title: document.title})']]);
    const failing = new FakeCli({});
    failing.failing.add('eval');
    await expect(new AgentBrowserDriver({ cli: failing }).evalScript('x')).rejects.toThrow(/fake eval failed/);
    await expect(new AgentBrowserDriver({ cli }).evalScript('  ')).rejects.toThrow(/empty/);
  });

  it('raw runs a command, scrubs its data, and refuses chat, close and file commands before running', async () => {
    const cli = new FakeCli({ 'storage local': { data: { theme: 'dark', jwt: 'abc' } } });
    const driver = new AgentBrowserDriver({ cli });
    expect(await driver.raw(['storage', 'local'])).toEqual({ value: { data: { theme: 'dark', jwt: '[redacted]' } }, truncated: false });
    for (const argv of [['chat', 'hi'], ['close'], ['upload', '#f', '/etc/passwd'], ['open', 'x', '--cdp', '1']]) await expect(driver.raw(argv), argv.join(' ')).rejects.toThrow(/refused/);
    expect(cli.calls).toEqual([['storage', 'local']]);
  });

  it('inspect maps each query to a get or is command, and resolves a semantic locator through find', async () => {
    const cli = new FakeCli({
      'get value #title': { value: 'Chapter' }, 'get text h1': { text: 'Plan' }, 'get attr #title id': { value: 'title' }, 'get box #title': { x: 1, y: 2, width: 3, height: 4, origin: 'o' },
      'get count input': { count: 5 }, 'get title': { title: 'T' }, 'get url': { url: 'u' }, 'is enabled #save': { enabled: false }, 'is visible @e3': { visible: true },
      'get styles #title': { styles: { display: 'block', color: 'red', junk: 'x' } }, 'get attr #title type': { value: 'text' },
      'get text [data-testid="go"]': { text: 'Located' },
    });
    const d = new AgentBrowserDriver({ cli });
    expect((await d.inspect({ what: 'value', target: '#title' })).value).toBe('Chapter');
    expect((await d.inspect({ what: 'text', target: 'h1' })).value).toBe('Plan');
    expect((await d.inspect({ what: 'attr', target: '#title', name: 'id' })).value).toBe('title');
    expect((await d.inspect({ what: 'box', target: '#title' })).value).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect((await d.inspect({ what: 'count', target: 'input' })).value).toBe(5);
    expect((await d.inspect({ what: 'title' })).value).toBe('T');
    expect((await d.inspect({ what: 'url' })).value).toBe('u');
    expect((await d.inspect({ what: 'enabled', target: '#save' })).value).toBe(false);
    expect((await d.inspect({ what: 'visible', target: '@e3' })).value).toBe(true);
    expect((await d.inspect({ what: 'styles', target: '#title', name: 'display, color' })).value).toEqual({ display: 'block', color: 'red' });
    expect((await d.inspect({ what: 'text', target: 'sel:testid:go' })).value).toBe('Located');
    await expect(d.inspect({ what: 'value' })).rejects.toThrow(/needs a target/);
    await expect(d.inspect({ what: 'count', target: '@e1' })).rejects.toThrow(/CSS selector/);
    await expect(d.inspect({ what: 'attr', target: '#a' })).rejects.toThrow(/needs a name/);
  });

  it('inspect never returns a password field value', async () => {
    const cli = new FakeCli({ 'get attr #pw type': { value: 'password' }, 'get value #pw': { value: 'hunter2' } });
    expect(await new AgentBrowserDriver({ cli }).inspect({ what: 'value', target: '#pw' })).toEqual({ value: '[hidden]', truncated: false });
    expect(cli.calls.some((c) => c.join(' ') === 'get value #pw')).toBe(false);
  });

  it('inspect attr value on a password field is hidden too, not just the value read', async () => {
    const cli = new FakeCli({ 'get attr #pw type': { value: 'password' }, 'get attr #pw value': { value: 'hunter2' }, 'get attr #pw VALUE': { value: 'hunter2' }, 'get attr #em type': { value: 'email' }, 'get attr #em value': { value: 'a@b.test' } });
    const d = new AgentBrowserDriver({ cli });
    expect(await d.inspect({ what: 'attr', target: '#pw', name: 'value' })).toEqual({ value: '[hidden]', truncated: false });
    expect(await d.inspect({ what: 'attr', target: '#pw', name: 'VALUE' })).toEqual({ value: '[hidden]', truncated: false });
    expect(cli.calls.some((c) => c.join(' ') === 'get attr #pw value')).toBe(false);
    expect((await d.inspect({ what: 'attr', target: '#em', name: 'value' })).value).toBe('a@b.test');
    expect((await d.inspect({ what: 'attr', target: '#pw', name: 'type' })).value).toBe('password'); // other attributes are not secrets
  });

  it('readNetwork keeps an allowlist of fields, scrubs URLs, and reads bodies only when asked', async () => {
    const requests = [
      { method: 'GET', url: 'https://x.test/api/groups?token=abcdefghijklmnopqrstuvwxyz0123456789', status: 200, resourceType: 'Fetch', timestamp: 1000.4, headers: { Authorization: 'Bearer abc' }, requestId: 'r1', mimeType: 'application/json' },
      { method: 'POST', url: 'https://x.test/api/trpc/groups.create', status: 500, resourceType: 'Fetch', timestamp: 2000, postData: '{"name":"Hoike QA","password":"hunter2"}', requestId: 'r2', mimeType: 'application/json', responseHeaders: { 'set-cookie': 'sid=1' } },
    ];
    const cli = new FakeCli({ 'network requests': { requests }, 'network requests --filter api --method POST --status 5xx': { requests }, 'network request r2': { responseBody: '{"error":"nope"}' }, 'network request r1': { responseBody: '{"ok":true}' } });
    const d = new AgentBrowserDriver({ cli });
    const plain = await d.readNetwork({ clear: true, filter: 'api', method: 'POST', status: '5xx' });
    expect(cli.calls[0]).toEqual(['network', 'requests', '--filter', 'api', '--method', 'POST', '--status', '5xx']);
    expect(cli.calls[1]).toEqual(['network', 'requests', '--clear']);
    expect(plain.total).toBe(2);
    expect(plain.requests).toEqual([
      { method: 'GET', url: 'https://x.test/api/groups?token=…', status: 200, resourceType: 'Fetch', at: 1000 },
      { method: 'POST', url: 'https://x.test/api/trpc/groups.create', status: 500, resourceType: 'Fetch', at: 2000 },
    ]);
    expect(JSON.stringify(plain)).not.toMatch(/Authorization|hunter2|set-cookie|requestId/i);
    const full = await d.readNetwork({ bodies: true });
    expect(full.requests[1]!.requestBody).not.toContain('hunter2');
    expect(full.requests[1]!.requestBody).toContain('password');
    expect(full.requests[1]!.responseBody).toBe('{"error":"nope"}');
    expect((await d.readNetwork({ limit: 1 })).requests).toHaveLength(1);
  });

  it('readNetwork adds the forms that posted into a new tab, which the log of the browser misses, each once', async () => {
    const line = (s: string, u: string) => ({ type: 'error', text: `[hoike-blocked] ${JSON.stringify({ s, m: 'POST', u, t: 5 })}` });
    const seen = { method: 'POST', url: 'https://x.test/seen?a=1', status: 200 };
    const cli = new FakeCli({ 'network requests': { requests: [seen] }, console: { messages: [line('1', 'https://shop.test/order'), line('2', 'https://x.test/seen'), line('3', 'https://x.test/canceled'), { type: 'error', text: '[hoike-blocked] {"x":"3"}' }, { type: 'log', text: 'hello' }] } });
    const d = new AgentBrowserDriver({ cli });
    const order = { method: 'POST', url: 'https://shop.test/order', resourceType: 'Document', at: 5 };
    expect((await d.readNetwork()).requests).toEqual([expect.objectContaining({ method: 'POST', status: 200 }), order]);
    expect((await d.readNetwork({ filter: 'shop', method: 'post' })).requests).toContainEqual(order);
    expect((await d.readConsole()).messages).toEqual([{ level: 'log', text: 'hello' }]);
    expect((await d.readNetwork({ clear: true })).requests).toContainEqual(order);
    expect((await d.readNetwork({ clear: true })).requests).toHaveLength(1); // the console still has the lines
  });

  it('readNetwork with everyTab asks each other tab for its own list, goes back, and names a write of both once', async () => {
    const list = JSON.stringify([{ s: 'a-1', m: 'POST', u: 'https://x.test/early', t: 1_000 }, { s: 'a-2', m: 'POST', u: 'https://x.test/late', t: 9_000 }, { s: 'a-3', m: 'POST', u: 'https://x.test/early', t: 9_100 }]);
    const tabs = [{ tabId: 't1', url: 'https://x.test/', active: false }, { tabId: 't2', url: 'https://x.test/receipt', active: true }];
    const cli = new FakeCli({ 'network requests': { requests: [{ method: 'POST', url: 'https://x.test/early?a=1', status: 200, timestamp: 1_020 }] }, tab: { tabs } });
    const evals: string[][] = [];
    const d = new AgentBrowserDriver({ cli, guardCli: { run: async (args: string[]) => { evals.push(args); return { result: list }; } } as unknown as FakeCli });
    expect((await d.readNetwork()).requests).toHaveLength(1);
    expect(evals).toEqual([]);
    const seen = await d.readNetwork({ everyTab: true, clear: true });
    expect(seen.requests.map((r) => [new URL(r.url).pathname, r.at])).toEqual([['/early', 1_020], ['/late', 9_000], ['/early', 9_100]]);
    expect(cli.calls.filter((c) => c[0] === 'tab')).toEqual([['tab'], ['tab', 't1'], ['tab', 't2']]);
    expect((await d.readNetwork({ everyTab: true, clear: true })).requests).toHaveLength(1); // the list is whole each time; what was said is not said again
  });

  it('readConsole and readStorage scrub, and never return a cookie value', async () => {
    const cli = new FakeCli({
      console: { messages: [{ type: 'error', text: 'failed with Bearer abcdef0123456789' }, { type: 'log', text: 'hello' }] },
      errors: { errors: [{ text: 'Error: boom at https://x.test/a?token=abcdefghijklmnopqrstuvwxyz0123456789' }] },
      'storage local': { data: { theme: 'dark', jwt: 'eyJabc.def.ghi', draft: { a: 1 } } },
      'storage session': { data: { step: '2' } },
      'cookies get': { cookies: [{ name: 'sid', value: 'SECRETVALUE', domain: 'x.test', path: '/', httpOnly: true, secure: true }] },
    });
    const d = new AgentBrowserDriver({ cli });
    const c = await d.readConsole({ clear: true });
    expect(c.messages).toEqual([{ level: 'error', text: 'failed with Bearer [redacted]' }, { level: 'log', text: 'hello' }]);
    expect(JSON.stringify(c.errors)).not.toMatch(/abcdefghijklmnop/);
    expect(cli.calls).toContainEqual(['console', '--clear']);
    const st = await d.readStorage();
    expect(st.local).toEqual({ theme: 'dark', jwt: '[redacted]', draft: '{"a":1}' });
    expect(st.session).toEqual({ step: '2' });
    expect(st.cookies).toEqual([{ name: 'sid', domain: 'x.test', path: '/', httpOnly: true, secure: true, value: '[redacted]' }]);
    expect(JSON.stringify(st)).not.toContain('SECRETVALUE');
  });

  it('setEmulation sets media, geolocation and offline, and keeps scheme and reduced motion together', async () => {
    const cli = new FakeCli({ set: { set: true } });
    const d = new AgentBrowserDriver({ cli });
    expect(await d.setEmulation({ colorScheme: 'dark' })).toEqual({ applied: ['colorScheme=dark'], unsupported: [] });
    expect(await d.setEmulation({ reducedMotion: true })).toEqual({ applied: ['reducedMotion=true'], unsupported: [] });
    expect(await d.setEmulation({ geolocation: { latitude: 21.3, longitude: -157.8 }, offline: true })).toEqual({ applied: ['geolocation=21.3,-157.8', 'offline=true'], unsupported: [] });
    expect(cli.calls).toEqual([
      ['set', 'media', 'dark'],
      ['set', 'media', 'dark', 'reduced-motion'], // `set media` replaces both, so the scheme is sent again
      ['set', 'geo', '21.3', '-157.8'],
      ['set', 'offline', 'on'],
    ]);
    const fresh = await new AgentBrowserDriver({ cli: new FakeCli({}) }).setEmulation({ reducedMotion: true, geolocation: null });
    expect(fresh.unsupported).toHaveLength(2);
    await expect(d.setEmulation({ geolocation: { latitude: 99, longitude: 0 } })).rejects.toThrow(/out of range/);
  });

  it('hrefOf follows a CSS selector, and a semantic locator is written out as a selector (find always acts)', async () => {
    const cli = new FakeCli({ 'get attr #more href': { value: '/x' }, 'get url': { url: 'https://x.test/p' }, 'get attr [data-testid="away"] href': { value: '/y' } });
    const d = new AgentBrowserDriver({ cli });
    expect(await d.hrefOf('#more')).toBe('https://x.test/x');
    expect(await d.hrefOf('sel:testid:away')).toBe('https://x.test/y');
    expect(cli.calls.some((c) => c[0] === 'find')).toBe(false);
  });

  it('inspect resolves a role target from the snapshot', async () => {
    const cli = new FakeCli({
      snapshot: { origin: 'o', refs: { e1: { role: 'button', name: 'Go' }, e2: { role: 'button', name: 'Stop now' } }, snapshot: '- button "Go" [ref=e1]\n- button "Stop now" [ref=e2]' },
      get: { url: 'https://x.test/' },
      'is enabled @e2': { enabled: true },
    });
    const d = new AgentBrowserDriver({ cli });
    expect((await d.inspect({ what: 'enabled', target: 'sel:role:button:Stop' })).value).toBe(true);
    await expect(d.inspect({ what: 'enabled', target: 'sel:role:link:Home' })).rejects.toThrow(/no link named "Home"/);
  });
});

describe('AgentBrowserDriver tabs', () => {
  it('lists the tabs with their real addresses and closes one by id, and refuses anything that is not a tab id', async () => {
    const calls: string[][] = [];
    const cli: CliRunner = {
      async run<T>(args: string[]): Promise<T> {
        calls.push(args);
        if (args.length === 1 && args[0] === 'tab') return { tabs: [{ active: false, tabId: 't1', url: 'https://staging.example.test/?__clerk_db_jwt=abcdef0123456789abcdef' }, { active: true, tabId: 't2', url: 'https://ewaloa.ai/', title: 'x' }, { tabId: 7 }] } as T;
        return { closed: true } as T;
      },
    };
    const d = new AgentBrowserDriver({ cli });
    expect(await d.tabs()).toEqual([
      { id: 't1', url: 'https://staging.example.test/?__clerk_db_jwt=abcdef0123456789abcdef', active: false },
      { id: 't2', url: 'https://ewaloa.ai/', active: true },
    ]);
    await d.closeTab('t2');
    expect(calls.at(-1)).toEqual(['tab', 'close', 't2']);
    await expect(d.closeTab('docs; rm')).rejects.toThrow(/not a tab id/);
    await expect(d.closeTab('--all')).rejects.toThrow(/not a tab id/);
  });
});

describe('AgentBrowserDriver.snapshot of a page that moves on by itself', () => {
  const moved = 'agent-browser exited with exit code 1: {"error":"The document changed while the snapshot was being captured (the page navigated or the frame was removed). Take the snapshot again."}';
  const reads = async (fails: number, message = moved) => {
    let n = 0;
    const cli: CliRunner = { run: async <T>(args: string[]) => { if (args[0] === 'snapshot' && n++ < fails) throw new Error(message); return (args[0] === 'snapshot' ? { snapshot: '- heading "Plain" [ref=e1]', refs: { e1: { role: 'heading', name: 'Plain' } } } : { url: 'https://x.test/' }) as T; } };
    return { snap: new AgentBrowserDriver({ cli }).snapshot(), times: () => n };
  };
  it('reads the page it moved to, a few times at most, and tries nothing else again', async () => {
    const twice = await reads(2);
    expect((await twice.snap).elements.map((e) => e.name)).toEqual(['Plain']);
    expect(twice.times()).toBe(3);
    await expect((await reads(99)).snap).rejects.toThrow(/document changed/);
    const other = await reads(1, 'Element not found');
    await expect(other.snap).rejects.toThrow(/not found/);
    expect(other.times()).toBe(1);
  });
});

// `phone-sign-in.integration.test.ts` shows in a real browser that agent-browser brings the element into view.
describe('AgentBrowserDriver.dispatch of a click', () => {
  it('is one command: nothing is read or scrolled first', async () => {
    const cli = new FakeCli({ click: null, find: null });
    const d = new AgentBrowserDriver({ cli });
    await d.dispatch({ kind: 'click', target: { ref: '@e1' } });
    await d.dispatch({ kind: 'click', target: { ref: 'sel:testid:go' } });
    expect(cli.calls).toEqual([['click', '@e1'], ['find', 'testid', 'go', 'click']]);
  });
});

// `stream-off.integration.test.ts` shows the same on a real browser.
describe('AgentBrowserDriver when its daemon changes', () => {
  const spec = { origins: ['https://x.test'], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
  /** A guarded driver whose daemon is process 100, and everything done to its browser, in order. */
  const guarded = async (ends = true) => {
    const log: string[] = [];
    const now: { daemon: number | undefined; unreadable?: boolean; during?: (() => void) | undefined } = { daemon: 100 };
    let walls = 0;
    const cli: CliRunner = {
      run: async <T>(args: string[]) => {
        log.push(args[0] === 'eval' ? 'eval' : args.join(' '));
        if (args[0] === 'open') now.daemon ??= 200; // a command that finds no daemon starts one
        const { during } = now;
        now.during = undefined;
        during?.();
        return (args[0] === 'eval' ? { result: 'updated' } : {}) as T;
      },
      closeStream: async () => { log.push('close stream'); },
    };
    const networkGuard = async (): Promise<NetworkGuard> => {
      const n = ++walls;
      log.push(`wall ${String(n)}`);
      return {
        limitSignIn: () => ({ sent: 0, stopped: [] }), arm: async () => { log.push(`arm ${String(n)}`); return true; }, armed: true,
        take: () => ({ blocked: [], reads: [], sent: [], gaps: [] }), answers: async () => undefined, ending: async () => undefined,
        end: async () => { log.push(`end ${String(n)}`); return ends; }, release: () => undefined,
      };
    };
    const killer = async () => { log.push('kill'); return { how: 'killed' as const, killed: [] }; };
    const driver = new AgentBrowserDriver({ cli, guardCli: cli, networkGuard, daemon: async () => { if (now.unreadable === true) throw new Error('not readable'); return now.daemon; }, killer });
    await driver.open('about:blank');
    expect((await driver.guardRequests(spec)).applied).toBe(true);
    log.length = 0;
    return { driver, log, now };
  };
  const again = ['end 1', 'open about:blank', 'close stream', 'wall 2', 'eval', 'arm 2'];

  it('does nothing while it is the same', async () => {
    const { driver, log } = await guarded();
    await driver.open('https://x.test/');
    expect(log).toEqual(['open https://x.test/']);
  });

  it.each([['gone', undefined], ['another', 300]])('ends the old Chrome and holds the new one before the next command, when it is %s', async (_what, daemon) => {
    const { driver, log, now } = await guarded();
    now.daemon = daemon;
    await driver.open('https://x.test/');
    expect(log).toEqual([...again, 'open https://x.test/']);
    log.length = 0;
    await driver.open('https://x.test/2'); // the new one is known from here on
    expect(log).toEqual(['open https://x.test/2']);
  });

  it('does it once for commands that come together', async () => {
    const { driver, log, now } = await guarded();
    now.daemon = undefined;
    await Promise.all([driver.open('https://x.test/1'), driver.open('https://x.test/2')]);
    expect(log.slice(0, again.length)).toEqual(again);
    expect(log.slice(again.length).sort()).toEqual(['open https://x.test/1', 'open https://x.test/2']);
  });

  it('holds the new one at once when it came while a command ran, and that command fails', async () => {
    const { driver, log, now } = await guarded();
    now.during = () => { now.daemon = 200; };
    await expect(driver.open('https://x.test/')).rejects.toThrow('another took its place');
    expect(log).toEqual(['open https://x.test/', ...again]);
    log.length = 0;
    await driver.open('https://x.test/2');
    expect(log).toEqual(['open https://x.test/2']);
  });

  it('leaves the answer of a command alone when the daemon died after it', async () => {
    const { driver, log, now } = await guarded();
    now.during = () => { now.daemon = undefined; };
    await driver.open('https://x.test/');
    expect(log).toEqual(['open https://x.test/']);
    await driver.open('https://x.test/2');
    expect(log).toEqual(['open https://x.test/', ...again, 'open https://x.test/2']);
  });

  it('ends no browser, and sends nothing, when it can\'t be read which one it is', async () => {
    const { driver, log, now } = await guarded();
    now.unreadable = true;
    await expect(driver.open('https://x.test/')).rejects.toThrow('not readable');
    expect(log).toEqual([]);
    now.unreadable = false;
    await driver.open('https://x.test/');
    expect(log).toEqual(['open https://x.test/']);
  });

  it('sends nothing more when the old Chrome would not end', async () => {
    const { driver, log, now } = await guarded(false);
    now.daemon = undefined;
    await expect(driver.open('https://x.test/')).rejects.toMatchObject({ reason: 'guard_lost' });
    expect(log).toEqual(['end 1', 'kill']);
  });
});
