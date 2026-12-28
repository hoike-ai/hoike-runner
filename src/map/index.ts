import { CUT_SHORT, MAX_ADDRESS, hiddenIn, hiddenValue, oneSpelling, segmentMayBe, valueMayBe, type MapWords } from '../replay/scrub.js';
import { MAP_LIMITS, NO_TEXT, PatternError, parsePattern, patternRelation, patternText, type MapEntry, type Parts, type Pattern, type Route } from './pattern.js';
import { scrubbedFit } from './segment.js';

export { MAP_LIMITS, patternText, type MapEntry } from './pattern.js';

// The product's map, as both sides read it: which screen an address shows. Hoʻike places every visit with it, and that is the record; a runner uses it to stop a journey that landed
// on another screen than its step expects. An address that fits no entry, or two equally, is on no screen: nothing here guesses.

/** One revision of a product's map, as a job carries it. */
export interface ProductMap { revisionId: string; entries: readonly MapEntry[] }

export type Placement =
  | { placed: true; screenId: string; entry: MapEntry }
  | { placed: false; why: 'no_match' }
  /** It was scrubbed where the entries differ, or where the only one has a fixed text, so nobody can tell which it was. Or two apps are at one address. */
  | { placed: false; why: 'tie'; screenIds: string[] };

export interface MapRefusal {
  /** Which entries, by their place in the list. None: the map as a whole. */
  entries: number[];
  patterns: string[];
  reason: string;
}
export type MapCheck =
  | { ok: true; /** Each before every one that is less specific. */ entries: MapEntry[] }
  | { ok: false; refusals: MapRefusal[]; /** There were `MOST_REFUSALS`, and the rest of the map was not checked. */ more?: true };

/** Thousands of entries that all fit the same addresses have millions of pairs, and nobody reads that many reasons. */
const MOST_REFUSALS = 100;

const read = new WeakMap<MapEntry, Pattern>();
/** An entry's pattern, read once. Throws for one `checkMap` refuses. */
function patternOf(e: MapEntry): Pattern {
  const had = read.get(e);
  if (had !== undefined) return had;
  const p = parsePattern(e);
  read.set(e, p);
  return p;
}

/**
 * Checks a whole map: each pattern on its own, then each pair of one app. Two may fit the same address only when one is strictly more specific: it wins. Equal ones, and ones that
 * cross, are refused. Every problem is said, not only the first, up to `MOST_REFUSALS`. A map that is accepted fits a job and the table (`MAP_LIMITS`). `apps`: the keys of the
 * product's apps, when the caller knows them. `together`: whether some environment has two of them at one address, so that their entries meet there. One may come later that does:
 * an address that both then show is a tie (`place`).
 */
export function checkMap(entries: readonly MapEntry[], apps?: readonly string[], together?: (one: string, other: string) => boolean): MapCheck {
  const whole = (reason: string): MapCheck => ({ ok: false, refusals: [{ entries: [], patterns: [], reason }] });
  if (entries.length > MAP_LIMITS.entries) return whole(`The map has ${String(entries.length)} entries, and the most is ${String(MAP_LIMITS.entries)}.`);
  const bytes = Buffer.byteLength(JSON.stringify(entries), 'utf8');
  if (bytes > MAP_LIMITS.bytes) return whole(`The map is ${String(bytes)} bytes long, and the most is ${String(MAP_LIMITS.bytes)}.`);
  const refusals: MapRefusal[] = [];
  const parts: Parts = new Map();
  const good: Array<{ i: number; e: MapEntry; p: Pattern; wider: number }> = [];
  for (const [i, e] of entries.entries()) {
    const say = (why: string): void => { refusals.push({ entries: [i], patterns: [patternText(e)], reason: `${patternText(e)}: ${why}.` }); };
    if (refusals.length >= MOST_REFUSALS) return { ok: false, refusals, more: true };
    if (apps !== undefined && !apps.includes(e.app)) say(`the product has no app ${e.app}`);
    else if (NO_TEXT.test(e.app)) say('its app has a character that is no text (NUL, or half of a pair)');
    else if (e.app === '' || e.app.length > MAP_LIMITS.app) say(`the key of its app has 1 to ${String(MAP_LIMITS.app)} characters`);
    else {
      try {
        const p = parsePattern(e, parts);
        read.set(e, p);
        if (canMatch(p)) good.push({ i, e, p, wider: 0 });
        else say('no address can fit it: a browser would write one another way, or it would be longer than any that is kept');
      } catch (err) {
        if (!(err instanceof PatternError)) throw err;
        say(err.message);
      }
    }
  }
  for (const [n, a] of good.entries()) {
    for (let m = n + 1; m < good.length; m++) {
      const b = good[m]!;
      const oneApp = a.e.app === b.e.app;
      if (!oneApp && together?.(a.e.app, b.e.app) !== true) continue;
      const r = patternRelation(a.p, b.p);
      if (r === 'narrower') a.wider++;
      else if (r === 'wider') b.wider++;
      else if (r !== 'disjoint') {
        const patterns = [patternText(a.e), patternText(b.e)];
        const where = oneApp ? '' : `The apps ${a.e.app} and ${b.e.app} are at one address on an environment. `;
        refusals.push({
          entries: [a.i, b.i], patterns,
          reason: where + (r === 'same' ? `${patterns.join(' and ')} fit the same addresses. Keep one.` : `${patterns.join(' and ')} both fit some addresses, and neither is more specific than the other. Change one so that no address fits both, or so that one is inside the other.`),
        });
        if (refusals.length >= MOST_REFUSALS) return { ok: false, refusals, more: true };
      }
    }
  }
  if (refusals.length > 0) return { ok: false, refusals };
  // One that is inside another has every wider one of it, and that one too, so the count alone puts it first.
  return { ok: true, entries: good.sort((a, b) => b.wider - a.wider || a.i - b.i).map((g) => g.e) };
}

const SCRUBBED = '…';

/**
 * How an address fits a pattern. `perhaps`: something of it was hidden where the pattern has a parameter that takes only some texts. `unknown`: where it has a fixed text, which may or
 * may not be what was hidden, so nobody can say that it was this page.
 */
type Fit = 'no' | 'unknown' | 'perhaps' | 'sure';
const FITS: readonly Fit[] = ['no', 'unknown', 'perhaps', 'sure'];
const least = (fits: readonly Fit[]): Fit => FITS.find((f) => fits.includes(f)) ?? 'sure';

interface Address { path: string[]; hash: string[] | undefined; query: ReadonlyMap<string, string> }

const segmentsOf = (path: string): string[] => {
  const p = oneSpelling(path).replace(/\/$/, '');
  return p === '' ? [] : p.slice(1).split('/').map((s) => s.replaceAll('%E2%80%A6', SCRUBBED));
};

/** The parts of an address that a map reads. Undefined for one that is no web address, or that `scrubAddress` had to cut: what is left of it may look like another page's. */
function readAddress(address: string): Address | undefined {
  let u: URL;
  try { u = new URL(address); } catch { return undefined; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.hash === encodeURI(CUT_SHORT)) return undefined;
  const route = /^#!?(\/.*)$/s.exec(u.hash)?.[1];
  const after = route !== undefined ? new URL(`http://map.invalid${route}`) : undefined;
  const query = new Map<string, string>();
  // The first of a repeated key counts, and the address's own before its route's.
  for (const [k, v] of [...u.searchParams, ...(after?.searchParams ?? [])]) if (!query.has(k)) query.set(k, v);
  return { path: segmentsOf(u.pathname), hash: after !== undefined ? segmentsOf(after.pathname) : undefined, query };
}

/** Whether an address of the pattern, written as a browser writes it, fits it and is no longer than one that is kept. */
function canMatch(p: Pattern): boolean {
  if ([...p.query.values()].some((v) => v !== null && hiddenValue(v) !== undefined)) return false;
  const path = (r: Route): string => `/${[...r.parts.map((x) => x.sample), ...(r.rest ? ['x'] : [])].join('/')}`;
  const query = new URLSearchParams([...p.query].map(([k, v]): [string, string] => [k, v ?? 'x'])).toString();
  const address = `http://map.invalid${path(p.path)}${query !== '' ? `?${query}` : ''}${p.hash !== undefined ? `#${path(p.hash)}` : ''}`;
  const a = readAddress(address);
  return address.length <= MAX_ADDRESS && a !== undefined && fitOf(p, a) !== 'no';
}

function routeFit(route: Route, segments: readonly string[]): Fit {
  // URLPattern lets `*` stand for nothing, so `/*` would take `/`. Here it is at least one segment.
  if (route.rest ? segments.length <= route.parts.length : segments.length !== route.parts.length) return 'no';
  // Most entries are told apart by a fixed segment, which costs far less than asking URLPattern.
  if (route.parts.some((p, i) => !p.open && p.source !== segments[i] && !segments[i]!.includes(SCRUBBED))) return 'no';
  const fits: Fit[] = [];
  const asked: string[] = [];
  for (const [i, s] of segments.entries()) {
    const part = route.parts[i];
    const hidden = part !== undefined ? hiddenIn(s) : undefined;
    if (part === undefined || hidden === undefined) {
      asked.push(s);
      continue;
    }
    const { texts } = part;
    const f = !('words' in texts) ? scrubbedFit(hidden.text.split(SCRUBBED), texts)
      : ![...texts.words].some((w) => segmentMayBe(hidden, w, segments[i - 1] ?? '')) ? 'no' : part.open ? 'perhaps' : 'unknown';
    if (f === 'no') return f;
    fits.push(f);
    asked.push(part.sample);
  }
  return route.pattern === undefined || route.pattern.test({ pathname: `/${asked.join('/')}` }) ? least(fits) : 'no';
}

function fitOf(p: Pattern, a: Address): Fit {
  if ((p.hash === undefined) !== (a.hash === undefined)) return 'no';
  let query: Fit = 'sure';
  for (const [key, value] of p.query) {
    const has = a.query.get(key);
    if (has === undefined) return 'no';
    if (value === null || has === value) continue;
    const hidden = hiddenValue(has);
    if (hidden === undefined || !valueMayBe(hidden, value)) return 'no';
    query = 'unknown';
  }
  const path = routeFit(p.path, a.path);
  return path === 'no' ? path : least([query, path, ...(p.hash !== undefined && a.hash !== undefined ? [routeFit(p.hash, a.hash)] : [])]);
}

/** The screen an address shows: that of the most specific entry it fits. The entries are of a map `checkMap` took, and of the apps at the address (`entriesAt`). */
export function place(entries: readonly MapEntry[], address: string): Placement {
  const a = readAddress(address);
  let left = a === undefined ? [] : entries.flatMap((entry) => {
    const p = patternOf(entry);
    const fit = fitOf(p, a);
    return fit === 'no' ? [] : [{ entry, p, fit }];
  });
  const could: typeof left = [];
  while (left.length > 0) {
    const all = left;
    const first = all.filter((x) => !all.some((y) => y !== x && patternRelation(y.p, x.p) === 'narrower'));
    could.push(...first);
    // One that fits only perhaps leaves the next most specific possible too.
    if (first.every((x) => x.fit === 'sure')) break;
    left = all.filter((x) => !first.includes(x));
  }
  if (could.length === 0) return { placed: false, why: 'no_match' };
  const screenIds = [...new Set(could.map((x) => x.entry.screenId))];
  return screenIds.length === 1 && could.some((x) => x.fit !== 'unknown') ? { placed: true, screenId: screenIds[0]!, entry: could[0]!.entry } : { placed: false, why: 'tie', screenIds };
}

const originOf = (url: string): string | undefined => { try { return new URL(url).origin; } catch { return undefined; } };

/** The entries of the apps an environment has at the address's origin. None at any other place, such as a sign-in provider's. */
export function entriesAt(entries: readonly MapEntry[], baseUrls: Readonly<Record<string, string>>, address: string): MapEntry[] {
  const origin = originOf(address);
  return origin === undefined ? [] : entries.filter((e) => baseUrls[e.app] !== undefined && originOf(baseUrls[e.app]!) === origin);
}

/** The fixed words of a map, for `scrubAddress`: a page's own name in the product's map is no secret, however long it is. */
export function wordsOf(entries: readonly MapEntry[]): MapWords {
  const segments = new Set<string>();
  const after = new Map<string | null, Set<string>>();
  const around = new Map<string, { start: string; end: string }>();
  const values = new Map<string, Set<string>>();
  const add = <K>(to: Map<K, Set<string>>, key: K, word: string): void => { to.set(key, (to.get(key) ?? new Set()).add(word)); };
  for (const e of entries) {
    const p = patternOf(e);
    for (const { parts } of [p.path, ...(p.hash !== undefined ? [p.hash] : [])]) {
      for (const [i, { texts, start, end }] of parts.entries()) {
        const before = parts[i - 1];
        if ('words' in texts) for (const w of texts.words) { segments.add(w); add(after, before === undefined ? '' : before.open ? null : before.source, w); }
        else if (start !== '' || end !== '') around.set(`${start}/${end}`, { start, end });
      }
    }
    for (const [k, v] of p.query) if (v !== null) add(values, k, v);
  }
  // The most fixed text first: that says most of what the segment is.
  return { segments, after, around:[...around.values()].sort((a, b) => b.start.length + b.end.length - a.start.length - a.end.length), values };
}
