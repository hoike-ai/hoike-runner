import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';

// Opt-in: what a site keeps, copied from one real Chrome into another.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/storage-state.integration.test.ts

const ANSWER = 'const answer = (r) => new Promise((yes, no) => { r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error); }); const over = (t) => new Promise((r) => { t.oncomplete = r; });';

/** One value of each type that can be copied, one of them inside itself, and records with every type of key. */
const FILL = `(async () => {
  ${ANSWER}
  const open = indexedDB.open('all', 7);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('any', { autoIncrement: true }).createIndex('by', ['a', 'b'], { unique: true });
    open.result.createObjectStore('pairs', { keyPath: ['x', 'y'] });
  };
  const db = await answer(open);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const all = { n: 1.5, list: [1, , 3], none: undefined, minus: -0, most: Infinity, nan: NaN, big: 12n, date: new Date(5), bad: new Date(NaN), re: /a.b/gi, map: new Map([[{ k: 1 }, new Set([1, '2'])]]),
    text: 'Hoʻike “q”', part: bytes.subarray(2, 5), view: new DataView(bytes.buffer, 1, 3), raw: bytes.buffer };
  all.self = all;
  const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']);
  const tx = db.transaction(['any', 'pairs'], 'readwrite');
  const any = tx.objectStore('any');
  any.put(all);
  any.put('by date', new Date(9));
  any.put('by bytes', new Uint8Array([1, 2]));
  any.put('by list', [1, ['z', new Date(3)]]);
  any.put(key, 'key');
  tx.objectStore('pairs').put({ x: 1, y: 'q', z: true });
  await over(tx);
  db.close();
  localStorage.setItem('length', 'kept');
  return 'filled';
})()`;

const CHECK = `(async () => {
  ${ANSWER}
  const db = await answer(indexedDB.open('all'));
  const tx = db.transaction(['any', 'pairs']);
  const any = tx.objectStore('any');
  const [v, date, bytes, list, key, pair] = await Promise.all([any.get(1), any.get(new Date(9)), any.get(new Uint8Array([1, 2])), any.get([1, ['z', new Date(3)]]), any.get('key'), tx.objectStore('pairs').get([1, 'q'])].map(answer));
  const [k, set] = [...v.map][0];
  const data = new Uint8Array([1]);
  const signed = await crypto.subtle.verify('HMAC', key, await crypto.subtle.sign('HMAC', key, data), data);
  const right = {
    version: db.version === 7, n: v.n === 1.5, hole: v.list.length === 3 && !(1 in v.list), none: 'none' in v && v.none === undefined, minus: Object.is(v.minus, -0), most: v.most === Infinity, nan: Number.isNaN(v.nan),
    big: v.big === 12n, date: v.date.getTime() === 5, bad: Number.isNaN(v.bad.getTime()), re: String(v.re) === '/a.b/gi', map: k.k === 1 && set.has('2') && set.has(1), text: v.text === 'Hoʻike “q”',
    part: [...v.part].join() === '3,4,5', view: v.view.getUint8(0) === 2, shared: v.part.buffer === v.raw && v.view.buffer === v.raw, self: v.self === v,
    keys: [date, bytes, list].join() === 'by date,by bytes,by list', signed, pair: pair.z === true,
    index: any.autoIncrement && any.index('by').unique && any.index('by').keyPath.join() === 'a,b', local: localStorage.getItem('length') === 'kept',
  };
  return Object.entries(right).filter(([, ok]) => !ok).map(([name]) => name);
})()`;

const put = (value: string): string => `(async () => {
  ${ANSWER}
  await answer(indexedDB.deleteDatabase('odd'));
  const open = indexedDB.open('odd', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('things');
  const db = await answer(open);
  const value = ${value};
  const tx = db.transaction('things', 'readwrite');
  tx.objectStore('things').put(value, 1);
  await over(tx);
  db.close();
  return 'put';
})()`;

describe.skipIf(!AB_BIN)('what a site keeps, copied between real browsers', () => {
  const priv = privateAgentBrowserEnv();
  const browser = (name: string) => ({ session: `st-${name}-${String(process.pid)}`, driver: createAgentBrowserDriver(`st-${name}-${String(process.pid)}`, { binary: AB_BIN!, env: priv.env }) });
  const from = browser('from');
  const to = browser('to');
  let site: ProbeServer;
  beforeAll(async () => {
    site = await probeServer({ '/': '<title>x</title><script>localStorage.setItem("ran", "1")</script>' });
    await from.driver.open(site.origin);
    await to.driver.open('about:blank');
  }, 60_000);
  afterAll(async () => {
    await Promise.all([from, to].map((b) => closeBrowser(b.driver, { session: b.session, dir: priv.dir })));
    await site.close();
    priv.cleanup();
  }, 60_000);

  it('IndexedDB, local storage and cookies arrive as they were; no request reaches the site, and no tab is left', async () => {
    expect((await from.driver.evalScript(FILL)).value).toBe('filled');
    await from.driver.evalScript('document.cookie = "sid=1; path=/"; localStorage.removeItem("ran")');
    const before = site.hits.length;
    const state = await from.driver.saveState!([site.origin]);
    await to.driver.loadState!(state);
    expect(state.cookies.map((c) => [c.name, c.value])).toEqual([['sid', '1']]);
    expect(await to.driver.saveState!([site.origin])).toEqual(state);
    expect(site.hits.length).toBe(before);
    expect(JSON.stringify(state)).not.toContain('"ran"');
    expect(await to.driver.tabs()).toHaveLength(1);
    await to.driver.open(site.origin);
    expect((await to.driver.evalScript(CHECK)).value).toEqual([]);
    await to.driver.open('about:blank');
    await to.driver.clearState!([site.origin]);
    expect(await to.driver.saveState!([site.origin])).toEqual({ cookies: [], origins: [{ origin: site.origin, localStorage: [], indexedDB: [] }] });
  }, 60_000);

  it.each([
    ['a locked key', 'await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"])', 'keeps a locked key in its browser database “odd” (“things”), and a browser never lets a locked key be copied'],
    ['a file, deep in a value', '{ a: [new Map([[1, new File(["x"], "a.txt")]])] }', 'keeps a file in its browser database “odd” (“things”), and Hoʻike doesn’t copy files'],
    ['anything else', 'new Error("x")', 'keeps something Hoʻike can’t copy in its browser database “odd” (“things”): a value of the type “Error”'],
  ])('%s is refused by name, and never left out', async (_what, value, words) => {
    expect((await from.driver.evalScript(put(value))).value).toBe('put');
    await expect(from.driver.saveState!([site.origin])).rejects.toThrow(`${site.origin} ${words}`);
  }, 60_000);
});
