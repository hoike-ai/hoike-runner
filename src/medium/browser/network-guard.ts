import { setTimeout as sleep } from 'node:timers/promises';
import type { BlockedWrite, RequestGuardSpec } from '../../core/driver.js';
import { SAFE_METHODS } from '../../contract/safety.js';
import { connectCdp, type CdpMessage, type CdpParams } from './cdp.js';
import { knownRead } from './known-reads.js';
import { READ_ONLY, TELL, blockedKey, closeNowScript, parseBlockedLine, type KnownReadLine } from './request-guard.js';

// The wall behind the in-page guard (`request-guard.ts`), at the browser's network layer. A script in a page judges only what that page's own script sends: not a worker's calls, a
// link's `ping`, a form in a shadow root, or a tab that opened a moment ago. So the runner keeps a second DevTools connection to its own browser (`agent-browser get cdp-url`), beside
// agent-browser's. The browser stops every new tab, frame and worker before its first line runs until this side has set it up, and in a read-only browser it holds every request
// to the app's origins until this side has judged it. It does two things:
//   - every new tab and frame gets the browser's init script. agent-browser 0.27.0 gives it only to the tab it started with, so a second tab had no guard at all;
//   - from `arm` on (after the sign-in, whose own writes the in-page guard counts), no call that may write reaches the app, whatever sent it, and no worker starts.
//   - a page's own `window.close()` waits until no command runs (`request-guard.ts` says why).
// It fails closed. A tab that could not be set up stays stopped. When the connection is lost, the browser's process is ended at once, before anything else is
// done: chosen over taking the network away through agent-browser's connection, which is one more command to wait for. Chrome lets go what was held when the connection ends, so
// for the few milliseconds until then only the in-page guard stops a write.
// WebSocket messages are not judged: the browser does not offer them here.

/** Headers some servers take the method from, in place of the request's own. */
const OVERRIDE_HEADERS: ReadonlySet<string> = new Set(['x-http-method-override', 'x-http-method', 'x-method-override']);
const isSafe = (method: string): boolean => (SAFE_METHODS as readonly string[]).includes(method);

export interface SentRequest {
  method: string;
  url: string;
  headers: Readonly<Record<string, string>>;
  /** Null: there is one, and the browser did not show it. Undefined: there is none. */
  body?: string | null | undefined;
}

/** The methods a request asks for besides its own, by a header or by a `_method` field in its address or its body, each with where it says so. */
export function overridesOf(r: SentRequest): Array<{ method: string; by: string }> {
  const out: Array<{ method: string; by: string }> = [];
  const add = (value: unknown, by: string): void => {
    if (typeof value !== 'string') return;
    for (const m of value.split(',')) if (m.trim() !== '') out.push({ method: m.trim().toUpperCase().slice(0, 10), by });
  };
  let type = '';
  for (const [name, value] of Object.entries(r.headers)) {
    if (OVERRIDE_HEADERS.has(name.toLowerCase())) add(value, `the header ${name}`);
    if (name.toLowerCase() === 'content-type') type = value;
  }
  const field = (params: URLSearchParams, where: string): void => { for (const [k, v] of params) if (k.toLowerCase() === '_method') add(v, `the field _method in its ${where}`); };
  try { field(new URL(r.url).searchParams, 'address'); } catch { /* no address to read */ }
  if (typeof r.body === 'string' && r.body !== '') {
    if (/multipart\/form-data/i.test(type)) {
      for (const m of r.body.matchAll(/name="?_method"?[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]*)/gi)) add(m[1], 'the field _method in its body');
    } else if (/^\s*\{/.test(r.body)) {
      try { add((JSON.parse(r.body) as Record<string, unknown>)['_method'], 'the field _method in its body'); } catch { /* not JSON */ }
    } else field(new URLSearchParams(r.body), 'body');
  }
  return out;
}

export type Judgement = { go: true; read?: KnownReadLine } | { go: false; blocked: BlockedWrite };

/** May a read-only browser send this? The same rules as the in-page guard's, but for the sign-in, which is over. Also: a request that names another method is judged by both. */
export function judgeRequest(spec: RequestGuardSpec, r: SentRequest): Judgement {
  const go: Judgement = { go: true };
  let u: URL;
  try { u = new URL(r.url); } catch { return go; }
  if (!spec.blockUnsafe || !spec.origins.includes(u.origin)) return go;
  const path = u.pathname;
  const matches = (source: string): boolean => { try { return new RegExp(source).test(path); } catch { return false; } };
  if (spec.blockEveryPath !== true && path !== '/api' && !path.startsWith('/api/')) return go;
  if (spec.allowUnsafePaths.some(matches)) return go;
  const no = (method: string, why: string): Judgement => ({ go: false, blocked: { method, path: path.slice(0, 300), reason: 'read-only', why: why.slice(0, 200) } });
  const method = r.method.toUpperCase();
  const asked = overridesOf(r).find((o) => !isSafe(o.method));
  if (asked !== undefined) return no(asked.method, `${READ_ONLY}, and this ${method} asks to be taken as ${asked.method} by ${asked.by}`);
  if (isSafe(method)) return go;
  if ((spec.readCalls ?? []).some((c) => c.method === method && matches(c.path))) {
    // A form can name another method in a field, so one that can't be read is not taken for the call a person listed.
    const type = Object.entries(r.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
    return r.body === null && /form/i.test(type) ? no(method, `${READ_ONLY}, and the form this call sends could not be read`) : go;
  }
  if (spec.letReads === true && knownRead(method, path + u.search, r.body ?? null)) return { go: true, read: { method, path: path.slice(0, 2_000) } };
  return no(method, READ_ONLY);
}

/** What was judged since the last `take`. `sent`: the refused requests as the page made them, for the network record, which lists them too. */
export interface Judged { blocked: BlockedWrite[]; reads: KnownReadLine[]; sent: Array<{ method: string; url: string }> }

export interface NetworkGuard {
  /** From here on the browser is held to `spec`. False: it could not be, and must not be used. */
  arm(spec: RequestGuardSpec): Promise<boolean>;
  readonly armed: boolean;
  take(): Judged;
  /** Resolves once the browser has answered: whatever it sent before, its own end included, has been heard by then, and no tab is on its way out. */
  answers(): Promise<void>;
  /** Lets the tabs whose page asked to close do so. Called when no command runs. */
  closeTabs(): Promise<void>;
  /**
   * The browser is being closed on purpose, and its end is no loss. One that is held to a rule is ended here, at once, and this resolves when it is gone: Chrome that closes in its own
   * time lets go of its watchers before its pages, and a page writes in between.
   */
  ending(): Promise<void>;
  /** The browser has ended. */
  release(): void;
}

type Params = CdpParams;
interface Attached { type: string; ready: Promise<void> }

const patternsOf = (spec: RequestGuardSpec): Array<{ urlPattern: string }> => spec.origins.map((origin) => ({ urlPattern: `${origin}/*` }));

const KEPT = 500;
/** How long a tab that asked to close is waited for, and agent-browser to hear of it. */
const CLOSING_MS = 500;
const HEARD_MS = 50;
/** How long a browser that was ended is waited for. */
const ENDING_MS = 2_000;

export interface NetworkGuardOptions {
  cdpUrl: string;
  initScript: string;
  /** The connection ended and nobody released it. The browser's process has been ended by then, if there still was one. `died`: there was not. */
  onLost: (died: boolean) => void;
  /** Whether no command runs in the browser now, so a tab may close. Absent: never known, and a page's own close waits its few seconds. */
  idle?: () => boolean;
}

export async function startNetworkGuard(o: NetworkGuardOptions): Promise<NetworkGuard> {
  const targets = new Map<string, Attached>();
  let spec: RequestGuardSpec | undefined;
  let judged: Judged = { blocked: [], reads: [], sent: [] };
  let pid: number | undefined;
  let asked: string[] = [];
  let closing: Promise<void> = Promise.resolve();
  let expected = false;

  const cdp = await connectCdp(o.cdpUrl, {
    event: (m) => event(m),
    lost: (clean) => {
      if (pid !== undefined) try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ }
      if (!expected) o.onLost(!clean);
    },
  });
  const { send } = cdp;

  const note = (b: BlockedWrite): void => {
    if (judged.blocked.length < KEPT && !judged.blocked.some((x) => blockedKey(x) === blockedKey(b))) judged.blocked.push(b);
  };

  /** Lets the tabs that asked to close do so. The browser has answered for each before the next command is sent. */
  const closeTabs = (): Promise<void> => {
    const ids = asked;
    asked = [];
    if (ids.length === 0) return closing;
    return closing = closing.then(async () => {
      for (const id of ids) void send('Runtime.evaluate', { expression: closeNowScript() }, id).catch(() => undefined);
      for (const until = Date.now() + CLOSING_MS; !cdp.over && Date.now() < until && ids.some((id) => targets.has(id));) await sleep(5);
      await sleep(HEARD_MS);
    });
  };

  /** What the guard in a page says (`TELL`). */
  const told = (text: string, sessionId: string): void => {
    if (text === '{"close":1}') {
      asked.push(sessionId);
      if (o.idle?.() === true) void closeTabs();
      return;
    }
    const b = spec?.blockUnsafe === true ? parseBlockedLine(text) : undefined;
    if (b !== undefined) note(b);
  };

  /** Holds a target's requests to the app until they are judged. A page's own worker has no such switch: its calls come through the page. */
  const hold = async (sessionId: string, type: string): Promise<void> => {
    if (spec?.blockUnsafe !== true || type === 'worker') return;
    await send('Fetch.enable', { patterns: patternsOf(spec) }, sessionId);
  };

  /**
   * Watched and held, and let go only then. What the browser itself answers is waited for; what the page's own process answers (the script, the release) is only sent, in this order: a tab
   * that is stopped answers it once it is let go, and a busy page whenever it can. Chrome's own pages (the new tab page) are not waited for at all beyond the hold.
   */
  const setUp = async (sessionId: string, type: string, own: boolean): Promise<void> => {
    const watched = send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    watched.catch(() => undefined);
    await hold(sessionId, type);
    if (!own) await watched;
    if (type === 'page' || type === 'iframe') {
      void send('Runtime.enable', {}, sessionId).catch(() => undefined); // without it nothing is told
      void send('Runtime.addBinding', { name: TELL }, sessionId).catch(() => undefined);
    }
    if (type === 'page' || type === 'iframe') void send('Page.addScriptToEvaluateOnNewDocument', { source: o.initScript }, sessionId).catch(() => undefined);
    // A worker is let start by nobody in a read-only browser, as a service worker isn't. The page's own guard has told the page so already, where it has one.
    if (spec?.blockUnsafe === true && (type === 'worker' || type === 'shared_worker')) return;
    void send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
  };

  const attach = (sessionId: string, type: string, own: boolean): void => {
    const ready = setUp(sessionId, type, own);
    ready.catch(() => undefined); // it is gone, or it stays stopped
    targets.set(sessionId, { type, ready });
  };

  const paused = (p: Params, sessionId: string | undefined): void => {
    const r = p['request'] as { method: string; url: string; headers?: Record<string, string>; postData?: string; hasPostData?: boolean };
    const requestId = p['requestId'];
    const verdict = spec === undefined ? { go: true as const } : judgeRequest(spec, { method: r.method, url: r.url, headers: r.headers ?? {}, body: r.postData ?? (r.hasPostData === true ? null : undefined) });
    if (verdict.go) {
      if ('read' in verdict && verdict.read !== undefined && judged.reads.length < KEPT) judged.reads.push(verdict.read);
      void send('Fetch.continueRequest', { requestId }, sessionId).catch(() => undefined);
      return;
    }
    if (judged.sent.length < KEPT) judged.sent.push({ method: r.method.toUpperCase(), url: r.url });
    note(verdict.blocked);
    // An answer of "no content" to a form keeps the page that sent it. A failure would put the browser's error page in its place.
    void (p['resourceType'] === 'Document'
      ? send('Fetch.fulfillRequest', { requestId, responseCode: 204 }, sessionId)
      : send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)).catch(() => undefined);
  };

  const event = (m: CdpMessage): void => {
    if (m.method === 'Target.attachedToTarget') {
      const { type, url } = m.params!['targetInfo'] as { type: string; url?: string };
      const id = String(m.params!['sessionId']);
      // Chrome's own extensions are no part of the app, and come and go as they like.
      if (url?.startsWith('chrome-extension://') === true) void send('Runtime.runIfWaitingForDebugger', {}, id).catch(() => undefined);
      else attach(id, type, /^chrome(-untrusted)?:/.test(url ?? ''));
    } else if (m.method === 'Target.detachedFromTarget') targets.delete(String(m.params!['sessionId']));
    else if (m.method === 'Fetch.requestPaused') paused(m.params!, m.sessionId);
    else if (m.method === 'Runtime.bindingCalled' && m.params!['name'] === TELL && m.sessionId !== undefined) told(String(m.params!['payload']), m.sessionId);
  };

  /** Every target there is, set up. One that closed meanwhile needs nothing. */
  const settled = async (each: (sessionId: string, t: Attached) => Promise<void>): Promise<boolean> => {
    const done = await Promise.all([...targets].map(async ([id, t]) => {
      try { await each(id, t); return true; } catch { return !targets.has(id); }
    }));
    return !cdp.over && done.every(Boolean);
  };

  try {
    pid = ((await send('SystemInfo.getProcessInfo')).result!['processInfo'] as Array<{ type: string; id: number }>).find((x) => x.type === 'browser')?.id;
    if (pid === undefined) throw new Error('the browser did not say which process it is');
    // `tab` and `browser` targets hold no page of their own. Those there are already are attached to before this is answered.
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}] });
    if (!await settled((_id, t) => t.ready)) throw new Error('a page of the browser could not be watched');
  } catch (err) {
    cdp.end();
    throw err;
  }

  return {
    async arm(next) {
      spec = next; // a target that comes from here on is held as it is set up
      // The whole browser as well: agent-browser is told of a new frame too, and can let it start before it is held here. A page that was open before this has only its own hold.
      if (next.blockUnsafe) try { await send('Fetch.enable', { patterns: patternsOf(next) }); } catch { return false; }
      return settled(async (id, t) => { await t.ready; await hold(id, t.type); });
    },
    get armed() { return spec?.blockUnsafe === true && !cdp.over; },
    take: () => { const out = judged; judged = { blocked: [], reads: [], sent: [] }; return out; },
    ending: async () => {
      expected = true;
      if (spec?.blockUnsafe !== true || cdp.over || pid === undefined) return;
      try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ }
      for (const until = Date.now() + ENDING_MS; !cdp.over && Date.now() < until;) await sleep(5);
    },
    release: () => cdp.end(),
    answers: async () => { await send('Browser.getVersion').catch(() => undefined); await closing; },
    closeTabs,
  };
}
