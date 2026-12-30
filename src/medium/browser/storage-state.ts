import { setTimeout as sleep } from 'node:timers/promises';
import { CannotCopyState, type SavedCookie, type SavedOrigin, type SavedState } from '../../core/browser-state.js';
import { connectCdp, type CdpMessage, type CdpParams } from './cdp.js';

// Copies what keeps a person signed in out of a browser and into another one: cookies, local storage and IndexedDB.
// agent-browser (0.45.1) can't: `state save` and `state load` know no IndexedDB (`cli/src/native/state.rs`, `OriginStorage`), and `state load` opens the site itself for half a second
// before it writes the storage (`restore_origin_storage`), so the app's own script runs with half a session and can spend a refresh token that works once.
// So this is done over the runner's own DevTools connection, in the way `state save` reads other sites (`collect_storage_via_temp_target`): a hidden page goes to each site's address and
// is answered here with an empty document. It has the site's storage, nothing is sent to the site, and none of the site's script runs. The state goes over the connection to this computer's
// own browser and through no file.

const EMPTY_PAGE = Buffer.from('<!doctype html><title></title>').toString('base64');
const VISIT_MS = 5_000;
/** The most one site may keep. More is an app's data and not a session, and every job would wait for it. */
const MAX_CHARS = 32 * 1024 * 1024;

/** An empty page that stands in for the pages of a site. */
interface StandIn {
  /** Goes to `origin`. */
  visit(origin: string): Promise<void>;
  /** Runs an expression that answers text. */
  ask(expression: string): Promise<string>;
  send(method: string, params?: CdpParams): Promise<CdpMessage>;
  /** To the browser itself. */
  browser(method: string, params?: CdpParams): Promise<CdpMessage>;
}

async function withStandIn<T>(cdpUrl: string, use: (page: StandIn) => Promise<T>): Promise<T> {
  let session: string | undefined;
  const cdp = await connectCdp(cdpUrl, {
    event: (m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== session) return;
      const { requestId, resourceType } = m.params as { requestId: string; resourceType: string };
      void (resourceType === 'Document'
        ? cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: EMPTY_PAGE }, session)
        : cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, session)).catch(() => undefined);
    },
  });
  let targetId: unknown;
  try {
    targetId = (await cdp.send('Target.createTarget', { url: 'about:blank', hidden: true, background: true })).result!['targetId'];
    session = String((await cdp.send('Target.attachToTarget', { targetId, flatten: true })).result!['sessionId']);
    const send = (method: string, params: CdpParams = {}): Promise<CdpMessage> => cdp.send(method, params, session);
    const ask = async (expression: string): Promise<string> => {
      const { result, exceptionDetails } = (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result as { result: { value?: unknown }; exceptionDetails?: unknown };
      if (exceptionDetails !== undefined || typeof result.value !== 'string') throw new Error('the browser could not copy the storage of a site');
      return result.value;
    };
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setBypassServiceWorker', { bypass: true }); // the site's own would answer in place of the empty page
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    return await use({
      ask, send, browser: (method, params) => cdp.send(method, params),
      async visit(origin) {
        await send('Page.navigate', { url: `${origin}/` });
        for (const until = Date.now() + VISIT_MS; ;) {
          if (await ask('document.readyState + " " + location.origin').catch(() => '') === `complete ${origin}`) return;
          if (Date.now() >= until) throw new Error(`the browser could not open a page of ${origin} to copy its storage`);
          await sleep(20);
        }
      },
    });
  } finally {
    if (targetId !== undefined) await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
    cdp.end();
  }
}

// ---------------------------------------------------------------- in the page

// Values in JSON. An object met again in the same record is named by when it was first met, so a record keeps its shape, loops included. Both sides count in the same order.
// Anything not listed here is refused, never left out.
const ENCODE = `
const REFUSED = {};
let refused;
const refuse = (what, type) => { refused = { what, type }; throw REFUSED; };
const base64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let text = '';
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
};
const encode = (value, keys) => {
  const seen = new Map();
  const put = (v) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (v === undefined) return ['undefined'];
    if (typeof v === 'bigint') return ['bigint', String(v)];
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : ['number', Object.is(v, -0) ? '-0' : String(v)];
    if (seen.has(v)) return ['again', seen.get(v)];
    seen.set(v, seen.size);
    const type = Object.prototype.toString.call(v).slice(8, -1);
    if (ArrayBuffer.isView(v)) return ['view', type, put(v.buffer), v.byteOffset, type === 'DataView' ? v.byteLength : v.length];
    const entries = () => Object.entries(v).map(([k, x]) => [k, put(x)]);
    switch (type) {
      case 'Object': return ['object', entries()];
      case 'Array': return ['array', v.length, entries()];
      case 'Map': return ['map', [...v].map(([k, x]) => [put(k), put(x)])];
      case 'Set': return ['set', [...v].map((x) => put(x))];
      case 'Date': return ['date', put(v.getTime())];
      case 'RegExp': return ['regexp', v.source, v.flags];
      case 'ArrayBuffer': return ['buffer', base64(v)];
      case 'CryptoKey':
        if (!v.extractable) refuse('locked key');
        return ['key', keys.push(v) - 1];
      case 'File': case 'Blob': case 'FileList': case 'FileSystemFileHandle': case 'FileSystemDirectoryHandle': return refuse('file');
      default: return refuse('other', type);
    }
  };
  return put(value);
};`;

const DECODE = `
const decode = (value, keys) => {
  const seen = [];
  const get = (v) => {
    if (!Array.isArray(v)) return v;
    const [type, a, b, c, d] = v;
    const met = (x) => { seen.push(x); return x; };
    const fill = (into, entries) => { for (const [k, x] of entries) Object.defineProperty(into, k, { value: get(x), writable: true, enumerable: true, configurable: true }); return into; };
    switch (type) {
      case 'undefined': return undefined;
      case 'bigint': return BigInt(a);
      case 'number': return Number(a);
      case 'again': return seen[a];
      case 'object': return fill(met({}), a);
      case 'array': return fill(met(new Array(a)), b);
      case 'map': { const m = met(new Map()); for (const [k, x] of a) { const key = get(k); m.set(key, get(x)); } return m; }
      case 'set': { const s = met(new Set()); for (const x of a) s.add(get(x)); return s; }
      case 'date': return met(new Date(get(a)));
      case 'regexp': return met(new RegExp(a, b));
      case 'buffer': return met(Uint8Array.from(atob(a), (ch) => ch.charCodeAt(0)).buffer);
      case 'view': { const at = seen.push(undefined) - 1; return (seen[at] = new globalThis[a](get(b), c, d)); }
      case 'key': return met(keys[a]);
      default: throw new Error('unknown type');
    }
  };
  return get(value);
};`;

const ANSWER = 'const answer = (request) => new Promise((yes, no) => { request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });';

const READ = `(async () => {
  ${ENCODE}
  ${ANSWER}
  let at = {};
  try {
    const items = [];
    for (let i = 0; i < localStorage.length; i++) { const name = localStorage.key(i); items.push({ name, value: localStorage.getItem(name) }); }
    const databases = [];
    for (const { name, version } of await indexedDB.databases()) {
      const db = await answer(indexedDB.open(name, version));
      const keys = [];
      const stores = [];
      try {
        const names = [...db.objectStoreNames];
        const tx = names.length > 0 ? db.transaction(names, 'readonly') : undefined;
        const read = await Promise.all(names.map((n) => { const s = tx.objectStore(n); return Promise.all([s, answer(s.getAllKeys()), answer(s.getAll())]); }));
        for (const [s, ids, values] of read) {
          at = { database: name, store: s.name };
          stores.push({
            name: s.name, keyPath: s.keyPath, autoIncrement: s.autoIncrement,
            indexes: [...s.indexNames].map((n) => { const x = s.index(n); return { name: x.name, keyPath: x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }),
            records: ids.map((id, i) => [encode(id, keys), encode(values[i], keys)]),
          });
        }
      } finally { db.close(); }
      const out = await Promise.all(keys.map(async (k) => encode({ jwk: await crypto.subtle.exportKey('jwk', k), algorithm: k.algorithm, usages: [...k.usages] }, [])));
      databases.push({ name, version, stores, keys: out });
    }
    const text = JSON.stringify({ origin: location.origin, localStorage: items, indexedDB: databases });
    if (text.length > ${String(MAX_CHARS)}) { at = {}; refuse('too much'); }
    return text;
  } catch (e) {
    if (e !== REFUSED) throw e;
    return JSON.stringify({ refused: { ...refused, ...at } });
  }
})()`;

const WRITE = `(async (site) => {
  ${DECODE}
  ${ANSWER}
  for (const { name, value } of site.localStorage) localStorage.setItem(name, value);
  for (const d of site.indexedDB) {
    const keys = await Promise.all(d.keys.map((k) => { const { jwk, algorithm, usages } = decode(k, []); return crypto.subtle.importKey('jwk', jwk, algorithm, true, usages); }));
    const opening = indexedDB.open(d.name, d.version);
    opening.onupgradeneeded = () => {
      for (const s of d.stores) {
        const store = opening.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
        for (const x of s.indexes) store.createIndex(x.name, x.keyPath, { unique: x.unique, multiEntry: x.multiEntry });
      }
    };
    const db = await answer(opening);
    try {
      if (d.stores.length === 0) continue;
      const tx = db.transaction(d.stores.map((s) => s.name), 'readwrite');
      const over = new Promise((yes, no) => { tx.oncomplete = yes; tx.onabort = () => no(tx.error); });
      for (const s of d.stores) {
        const store = tx.objectStore(s.name);
        for (const [id, value] of s.records) s.keyPath === null ? store.put(decode(value, keys), decode(id, keys)) : store.put(decode(value, keys));
      }
      await over;
    } finally { db.close(); }
  }
  return 'done';
})`;

// ---------------------------------------------------------------- outside it

interface Refused { what: 'locked key' | 'file' | 'other' | 'too much'; type?: string; database?: string; store?: string }

const named = (name: string | undefined): string => `“${(name ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 80)}”`;

/** Why a site's state was refused, for a person. */
function refusal(origin: string, r: Refused): CannotCopyState {
  const where = `in its browser database ${named(r.database)} (${named(r.store)})`;
  switch (r.what) {
    case 'locked key': return new CannotCopyState(`${origin} keeps a locked key ${where}, and a browser never lets a locked key be copied`);
    case 'file': return new CannotCopyState(`${origin} keeps a file ${where}, and Hoʻike doesn’t copy files`);
    case 'other': return new CannotCopyState(`${origin} keeps something Hoʻike can’t copy ${where}: a value of the type ${named(r.type)}`);
    case 'too much': return new CannotCopyState(`${origin} keeps more than ${String(MAX_CHARS / 1024 / 1024)} MB in the browser, which is too much to copy for each job`);
  }
}

/** Every cookie of the browser, and what each of `sites` keeps in local storage and IndexedDB. Throws `CannotCopyState` when a site keeps something that can't be copied. */
export async function readState(cdpUrl: string, sites: readonly string[]): Promise<SavedState> {
  return withStandIn(cdpUrl, async (page) => {
    const origins: SavedOrigin[] = [];
    for (const site of sites) {
      await page.visit(site);
      const said = JSON.parse(await page.ask(READ)) as SavedOrigin | { refused: Refused };
      if ('refused' in said) throw refusal(site, said.refused);
      origins.push(said);
    }
    const cookies = (await page.browser('Storage.getCookies')).result!['cookies'] as SavedCookie[];
    return { cookies, origins };
  });
}

/** Puts `state` into a browser that has opened none of its sites yet. */
export async function writeState(cdpUrl: string, state: SavedState): Promise<void> {
  await withStandIn(cdpUrl, async (page) => {
    const cookies = state.cookies.map(({ expires, ...c }) => ({ ...c, ...(expires !== undefined && expires > 0 ? { expires } : {}) })); // -1: until the browser closes
    if (cookies.length > 0) await page.browser('Storage.setCookies', { cookies });
    for (const o of state.origins) {
      await page.visit(o.origin);
      await page.ask(`${WRITE}(${JSON.stringify(o)})`);
    }
  });
}

/** Empties the browser of every cookie, and of all that `sites` keep in it. */
export async function clearState(cdpUrl: string, sites: readonly string[]): Promise<void> {
  await withStandIn(cdpUrl, async (page) => {
    await page.browser('Storage.clearCookies');
    for (const origin of sites) {
      await page.visit(origin);
      await page.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    }
  });
}
