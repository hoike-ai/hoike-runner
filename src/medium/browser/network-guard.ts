import { setTimeout as sleep } from 'node:timers/promises';
import type { BlockedWrite, RequestGuardSpec, SignInWrites } from '../../core/driver.js';
import { SAFE_METHODS } from '../../contract/safety.js';
import { connectCdp, type CdpMessage, type CdpParams } from './cdp.js';
import { knownRead } from './known-reads.js';
import { READ_ONLY, TELL, blockedKey, parseBlockedLine, parsePassLine, signInOverScript, type KnownReadLine } from './request-guard.js';

// The wall behind the in-page guard (`request-guard.ts`), at the browser's network layer. A script in a page judges only what that page's own script sends: not a worker's calls, a
// link's `ping`, a form in a shadow root, or a tab that opened a moment ago. So the runner keeps a second DevTools connection to its own browser (`agent-browser get cdp-url`), beside
// agent-browser's. The browser stops every new tab, frame and worker before its first line runs until this side has set it up, and in a read-only browser it holds every request
// to the app's origins until this side has judged it. agent-browser (0.45.1) can stop a request by its address, and no route of it knows a method, so this connection stays. Two connections that hold the
// same request get along: each is asked, in either order, and it leaves only when both have let it go (measured, with routes, headers and 60 requests at once). It does this:
//   - every new tab and frame gets the browser's init script. agent-browser (0.45.1) gives it to the tabs it opens itself, and not to
//     one that a page opens, which would have no guard at all;
//   - while a recipe signs in, a write to one of the environment's addresses leaves only when the page's guard has named it (`pass` there), from the frame it named it in, and each naming is good
//     for one. The guard names a write just before it leaves, so what is not named was sent by a road no script sees (a form in a sandboxed frame, a page that loads itself again, a report). How many
//     may leave is counted here, against what the runner says (`limitSignIn`), so a page that fooled its guard gains nothing. Not counted: a call a person said is part of signing in, and what a listed
//     sign-in site's own page sends to that site;
//   - a write that another site sends on (a 307) to one of those addresses is stopped then too. The one exception is the provider coming back to the app, which is counted: a page of the recipe's
//     sign-in sites sent it first, and it opens a page of the app or is a call a person said is part of signing in. Who sent it first is what the browser says of the first request (`Origin`, and
//     `Sec-Fetch-Site` where the page keeps its address to itself), which no script can write;
//   - from `arm` on (after the sign-in), no call that may write reaches the app, whatever sent it, and no worker starts.
// It fails closed. A tab that could not be set up stays stopped. When the connection is lost, the browser's process is ended at once, before anything else is
// done: chosen over taking the network away through agent-browser's connection, which is one more command to wait for. Chrome lets go what was held when the connection ends, so
// for the few milliseconds until then only the in-page guard stops a write.
// A WebSocket can't be refused here: Chrome (159) neither holds one back (`Fetch.enable`) nor refuses one by its address (`Network.setBlockedURLs`, `Network.emulateNetworkConditionsByRule`), and only
// says that it was made. The guard in the page refuses it (`request-guard.ts`). For that it must be in a frame before the frame's first line:
//   - a frame with a process of its own (another site's, a sandboxed one's) is stopped until every connection that watches lets it go, agent-browser's and this one, so its being quicker does no harm.
//     The script is taken only where `Page.enable` was sent first;
//   - a sandboxed frame written in its `srcdoc` would start without being stopped, so the browser is started in a way that gives it no process of its own (`CHROME_ARGS` in `cli.ts`);
//   - a worker this side holds is told to close itself: left stopped, it would still run its script when its page is left.
// And nothing is taken for granted: a frame that was not stopped and has no guard, and a socket to the app that was made all the same, are said (`gaps`), and the step fails for it.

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
  const no = (method: string, why: string): Judgement => ({ go: false, blocked: { method, path: path.slice(0, 300), reason: 'read-only', why: why.slice(0, 200), ...(spec.otherOrigins?.includes(u.origin) === true ? { site: u.origin } : {}) } });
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
/** `gaps`: what this side could not prevent, or can't rule out, each in plain words. */
export interface Judged { blocked: BlockedWrite[]; reads: KnownReadLine[]; sent: Array<{ method: string; url: string }>; gaps: string[] }

/** May a read-only browser open this WebSocket? As in the page: other sites are not judged, nor a path that is never the app's data, nor one a person listed as a call that only reads. */
export function socketMayOpen(spec: RequestGuardSpec, url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return true; }
  if (!spec.blockUnsafe || !spec.origins.includes(u.origin.replace(/^ws/, 'http'))) return true;
  const matches = (source: string): boolean => { try { return new RegExp(source).test(u.pathname); } catch { return false; } };
  if (spec.blockEveryPath !== true && u.pathname !== '/api' && !u.pathname.startsWith('/api/')) return true;
  return spec.allowUnsafePaths.some(matches) || (spec.readCalls ?? []).some((c) => matches(c.path));
}

export interface NetworkGuard {
  /** While a recipe signs in: how many writes may reach the app in all (`BrowserDriver.limitSignIn`). */
  limitSignIn(most: number | undefined): SignInWrites;
  /** From here on the browser is held to `spec`. False: it could not be, and must not be used. */
  arm(spec: RequestGuardSpec): Promise<boolean>;
  readonly armed: boolean;
  take(): Judged;
  /** Resolves once the browser has answered: whatever it sent before, its own end included, has been heard by then. */
  answers(): Promise<void>;
  /**
   * The browser is being closed on purpose, and its end is no loss. One that is held to a rule is ended here, at once, and this resolves when it is gone: Chrome that closes in its own
   * time lets go of its watchers before its pages, and a page writes in between.
   */
  ending(): Promise<void>;
  /** Ends the browser whatever it is held to, and its end is no loss. False: it was still there when the wait was over. */
  end(): Promise<boolean>;
  /** The browser has ended. */
  release(): void;
}

type Params = CdpParams;
interface Attached { type: string; ready: Promise<void>; /** It ran already when it was met. */ late: boolean }

const patternsOf = (origins: readonly string[]): Array<{ urlPattern: string }> => origins.map((origin) => ({ urlPattern: `${origin}/*` }));

const KEPT = 500;
const headerOf = (headers: Readonly<Record<string, string>>, name: string): string | undefined => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
const onPath = (source: string, path: string): boolean => { try { return new RegExp(source).test(path); } catch { return false; } };

/** A write and all it is sent on to. */
interface Chain {
  /** Did a page of the recipe's sign-in sites send it? Undefined: the browser has not said yet. */
  bySignIn: boolean | undefined;
  /** What waits to be judged until it has. */
  then?: () => void;
}

/** A write that a page's guard let go: from which frame, and at which address its page is. */
interface Named { method: string; url: string; frame: string; origin: string }
const contextOf = (sessionId: string | undefined, id: unknown): string => `${sessionId ?? ''} ${String(id)}`;

/** How long a browser that was ended is waited for. */
const ENDING_MS = 2_000;

export interface NetworkGuardOptions {
  cdpUrl: string;
  initScript: string;
  /** What the browser is held to until `arm`, while a recipe may sign in. */
  signingIn?: RequestGuardSpec | undefined;
  /** What the page's guard proves with that a write it names is one it let go. */
  signInKey?: string | undefined;
  /** The connection ended and nobody released it. The browser's process has been ended by then, if there still was one. `died`: there was not. */
  onLost: (died: boolean) => void;
}

export async function startNetworkGuard(o: NetworkGuardOptions): Promise<NetworkGuard> {
  const targets = new Map<string, Attached>();
  let spec: RequestGuardSpec | undefined;
  const nothing = (): Judged => ({ blocked: [], reads: [], sent: [], gaps: [] });
  let judged = nothing();
  /**
   * While a recipe signs in: its sites, the addresses that are the app's and not theirs, the address each write that may go on was let go to, and the writes under way by the browser's own id
   * for each.
   */
  const during = o.signingIn?.blockUnsafe === true ? o.signingIn : undefined;
  const sites = during?.signInOrigins ?? [];
  const apps = during?.origins.filter((x) => !sites.includes(x)) ?? [];
  const letGo = new Map<string, string>();
  const chains = new Map<string, Chain>();
  /** The writes the pages' guards named and that have not left yet, and the frame and address of each script context, by its session and its number there. */
  let named: Named[] = [];
  const contexts = new Map<string, { frame: string; origin: string }>();
  let most: number | undefined;
  const signIn: SignInWrites = { sent: 0, stopped: [] };
  let pid: number | undefined;
  let expected = false;

  const cdp = await connectCdp(o.cdpUrl, {
    event: (m) => event(m),
    lost: (clean) => {
      if (pid !== undefined) try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ }
      if (!expected) o.onLost(!clean);
    },
  });
  const { send } = cdp;

  const add = (to: BlockedWrite[], b: BlockedWrite): void => {
    if (to.length < KEPT && !to.some((x) => blockedKey(x) === blockedKey(b))) to.push(b);
  };
  const note = (b: BlockedWrite): void => {
    add(judged.blocked, b);
    if (spec === undefined) add(signIn.stopped, b);
  };

  /** What the guard in a page says (`TELL`). */
  const told = (text: string, context: string): void => {
    const pass = o.signInKey !== undefined ? parsePassLine(text, o.signInKey) : undefined;
    if (pass !== undefined) {
      const from = contexts.get(context);
      if (spec !== undefined || from === undefined) return;
      if (pass.back) takeNamed(pass, from.frame); else named.push({ ...pass, ...from });
      return;
    }
    // While a recipe signs in too: the page that says it may be gone, or no longer answer, by the time the sign-in fails.
    const b = (spec ?? during)?.blockUnsafe === true ? parseBlockedLine(text) : undefined;
    if (b !== undefined) note(b);
  };

  const gap = (words: string): void => { if (judged.gaps.length < 20 && !judged.gaps.includes(words)) judged.gaps.push(words); };

  /** Holds a target's requests to the app until they are judged. A page's own worker has no such switch: its calls come through the page. */
  const hold = async (sessionId: string, type: string): Promise<void> => {
    const rules = spec ?? during;
    if (rules?.blockUnsafe !== true) return;
    // It says which sockets are made, and with what headers a request really left.
    void send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, sessionId).catch(() => undefined);
    if (type === 'worker') return;
    await send('Fetch.enable', { patterns: patternsOf(spec !== undefined ? spec.origins : [...new Set([...rules.origins, ...sites])]) }, sessionId);
  };

  /** Every document to come is told, after its guard is in and before its own first line, that the sign-in is over. */
  const tellOver = (sessionId: string, type: string): void => {
    if (spec?.signInOrigins === undefined || (type !== 'page' && type !== 'iframe')) return;
    void send('Page.addScriptToEvaluateOnNewDocument', { source: signInOverScript() }, sessionId).catch(() => undefined);
    void send('Runtime.evaluate', { expression: signInOverScript() }, sessionId).catch(() => undefined);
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
      void send('Page.enable', {}, sessionId).catch(() => undefined); // without it the script is taken and never run
      void send('Runtime.enable', {}, sessionId).catch(() => undefined); // without it nothing is told
      void send('Runtime.addBinding', { name: TELL }, sessionId).catch(() => undefined);
    }
    if (type === 'page' || type === 'iframe') void send('Page.addScriptToEvaluateOnNewDocument', { source: o.initScript }, sessionId).catch(() => undefined);
    tellOver(sessionId, type);
    // A worker is let start by nobody in a read-only browser, as a service worker isn't. The page's own guard has told the page so already, where it has one.
    if (spec?.blockUnsafe === true && (type === 'worker' || type === 'shared_worker')) {
      void send('Runtime.evaluate', { expression: 'self.close()' }, sessionId).catch(() => undefined);
      return;
    }
    void send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
  };

  /**
   * A frame that runs already. One the browser kept and shows again has had its guard since it was first opened; any other may have done something before it could be watched. Not the browser's
   * own error page, which stands where a site, or the page's rules, did not let the frame be shown: nothing of the frame's runs there, and no page can give itself that address.
   */
  const wasGuarded = async (sessionId: string): Promise<void> => {
    const has = await send('Runtime.evaluate', { expression: 'location.protocol === "chrome-error:" || typeof window.__hoikeGuard === "object"', returnByValue: true }, sessionId).then((m) => (m.result?.['result'] as { value?: unknown } | undefined)?.value === true, () => false);
    if (!has) gap('a frame of this page started before Hoʻike could guard it, so a live connection (WebSocket) it opened could not be stopped. This browser is read-only, so the step fails');
  };

  const attach = (sessionId: string, type: string, own: boolean, stopped: boolean): void => {
    const watched = !stopped && !own && type === 'iframe' && spec?.blockUnsafe === true ? wasGuarded(sessionId) : undefined;
    const ready = setUp(sessionId, type, own).then(() => watched);
    ready.catch(() => undefined); // it is gone, or it stays stopped
    targets.set(sessionId, { type, ready, late: watched !== undefined });
  };

  /** The oldest naming of this write, used up. `frame`: only one made there. */
  const takeNamed = (w: { method: string; url: string }, frame?: string): Named | undefined => {
    const i = named.findIndex((n) => n.method === w.method && n.url === w.url && (frame === undefined || n.frame === frame));
    return i < 0 ? undefined : named.splice(i, 1)[0];
  };

  /** One more write to the app, if the sign-in has one left. */
  const count = (): boolean => {
    if (most === undefined || signIn.sent >= most) return false;
    signIn.sent++;
    return true;
  };

  /** A write that leaves a page while a recipe signs in: who sent it, as far as the browser says so yet. */
  const begin = (id: string, r: { method: string; headers?: Record<string, string> }, to: string): void => {
    if (isSafe(r.method.toUpperCase())) return;
    const from = headerOf(r.headers ?? {}, 'origin') ?? 'null';
    chains.set(id, { bySignIn: from !== 'null' ? sites.includes(from) : sites.includes(to) ? undefined : false });
  };

  /** What the browser really sent: whether the page that sent it is of the address it was sent to. */
  const left = (id: string, headers: Record<string, string>): void => {
    const chain = chains.get(id);
    if (chain === undefined || chain.bySignIn !== undefined) return;
    chain.bySignIn = headerOf(headers, 'sec-fetch-site') === 'same-origin';
    const { then } = chain;
    delete chain.then; // judged once
    then?.();
  };

  /** May this write to one of the environment's addresses leave while a recipe signs in? Undefined: that can't be said yet, and `again` is called when it can. */
  const partOfSignIn = (rules: RequestGuardSpec, p: Params, sessionId: string | undefined, asked: boolean, again: (asked: boolean) => void): boolean | undefined => {
    const r = p['request'] as { method: string; url: string };
    const method = r.method.toUpperCase();
    const { origin, pathname } = new URL(r.url);
    const opensPage = p['resourceType'] === 'Document';
    const from = p['redirectedRequestId'] as string | undefined;
    if (rules.deniedPaths.some((d) => onPath(d.pattern, pathname))) return false;
    const listed = most !== undefined && (rules.signInCalls ?? []).some((c) => c.method === method && onPath(c.path, pathname));
    if (from === undefined) {
      const by = takeNamed({ method, url: r.url }, opensPage ? undefined : String(p['frameId'])); // a form may open its answer in another frame, or a new tab
      if (by !== undefined) return listed || (sites.includes(origin) && by.origin === origin) || count();
      // A page's guard is heard before the form it let go, which comes the same way. A call comes by another, so the page is asked first: by its answer, what it said before has been heard.
      if (opensPage || asked) return false;
      void send('Runtime.evaluate', { expression: '0' }, sessionId).catch(() => undefined).then(() => again(true));
      return undefined;
    }
    // What an address sends on to itself, or one of the app's to another, is the write that was let go.
    const before = letGo.get(from);
    if (before === origin || (before !== undefined && apps.includes(before) && apps.includes(origin))) return true;
    // The provider comes back to the app: it opens a page there, or is a call a person listed.
    if (!apps.includes(origin) || !(opensPage || listed)) return false;
    const chain = chains.get(String(p['networkId']));
    if (chain !== undefined && chain.bySignIn === undefined) { chain.then = () => again(asked); return undefined; }
    return chain?.bySignIn === true && (listed || count());
  };

  const paused = (p: Params, sessionId: string | undefined, asked = false): void => {
    const r = p['request'] as { method: string; url: string; headers?: Record<string, string>; postData?: string; hasPostData?: boolean };
    const requestId = p['requestId'];
    const { origin } = new URL(r.url);
    if (spec === undefined && p['redirectedRequestId'] === undefined && !asked) begin(String(p['networkId']), r, origin);
    const rules = spec ?? during;
    let verdict: Judgement = rules === undefined ? { go: true } : judgeRequest(rules, { method: r.method, url: r.url, headers: r.headers ?? {}, body: r.postData ?? (r.hasPostData === true ? null : undefined) });
    if (!verdict.go && spec === undefined) {
      const part = partOfSignIn(rules!, p, sessionId, asked, (a) => paused(p, sessionId, a));
      if (part === undefined) return;
      if (part) { verdict = { go: true }; letGo.set(String(requestId), origin); }
    }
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
      else attach(id, type, /^chrome(-untrusted)?:/.test(url ?? ''), m.params!['waitingForDebugger'] === true);
    } else if (m.method === 'Target.detachedFromTarget') targets.delete(String(m.params!['sessionId']));
    else if (m.method === 'Runtime.executionContextCreated') {
      const c = m.params!['context'] as { id: number; origin: string; auxData?: { frameId?: string } };
      if (during !== undefined && spec === undefined && c.auxData?.frameId !== undefined) contexts.set(contextOf(m.sessionId, c.id), { frame: c.auxData.frameId, origin: c.origin });
    } else if (m.method === 'Fetch.requestPaused') paused(m.params!, m.sessionId);
    else if (m.method === 'Network.requestWillBeSentExtraInfo') left(String(m.params!['requestId']), m.params!['headers'] as Record<string, string>);
    else if (m.method === 'Network.webSocketCreated') {
      const address = String(m.params!['url']);
      if (spec !== undefined && !socketMayOpen(spec, address)) gap(`the page opened a live connection (WebSocket) to ${new URL(address).pathname.slice(0, 200)} that this read-only browser could not stop, so something may have been changed through it`);
    }
    else if (m.method === 'Runtime.bindingCalled' && m.params!['name'] === TELL) told(String(m.params!['payload']), contextOf(m.sessionId, m.params!['executionContextId']));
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

  const end = async (): Promise<boolean> => {
    expected = true;
    if (cdp.over || pid === undefined) return true;
    try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ }
    for (const until = Date.now() + ENDING_MS; !cdp.over && Date.now() < until;) await sleep(5);
    return cdp.over;
  };

  return {
    end,
    limitSignIn(next) {
      most = next;
      return { sent: signIn.sent, stopped: [...signIn.stopped] };
    },
    async arm(next) {
      const waiting = [...chains.values()];
      letGo.clear();
      contexts.clear();
      named = [];
      chains.clear();
      judged = nothing(); // what the sign-in was refused is no part of the work
      const first = spec === undefined;
      spec = next; // a target that comes from here on is held as it is set up
      for (const c of waiting) c.then?.(); // the sign-in is over for it too
      // The whole browser as well: agent-browser is told of a new frame too, and can let it start before it is held here. A page that was open before this has only its own hold.
      if (next.blockUnsafe) try { await send('Fetch.enable', { patterns: patternsOf(next.origins) }); } catch { return false; }
      return settled(async (id, t) => { await t.ready; await hold(id, t.type); if (first) tellOver(id, t.type); });
    },
    get armed() { return spec?.blockUnsafe === true && !cdp.over; },
    take: () => { const out = judged; judged = nothing(); return out; },
    ending: async () => {
      expected = true;
      if (spec?.blockUnsafe === true) await end();
    },
    release: () => cdp.end(),
    answers: async () => {
      await send('Browser.getVersion').catch(() => undefined);
      await Promise.all([...targets.values()].map((t) => t.late ? t.ready.catch(() => undefined) : undefined));
    },
  };
}
