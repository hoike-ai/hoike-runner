import { URLPattern } from 'urlpattern-polyfill/urlpattern';
import { oneSpelling } from '../replay/scrub.js';
import { endsAgree,relationOf, startsAgree, together, type Relation, type Texts } from './segment.js';

// An entry of a product's map: the pattern of the addresses that show one screen. The accepted patterns are a part of URLPattern small enough that "does one contain the other" can
// be decided: fixed segments, `:name`, fixed text before or after a name (`foo-:c`), `(a|b)`, `(\d+)` (with a name or without), and `*` as the last segment. Anything else is
// refused with the reason. Node 22 has no URLPattern of its own, so both sides use the same polyfill.

export interface MapEntry {
  screenId: string;
  /** The key of the product's app whose address the path is on. */
  app: string;
  /** The whole path, from the address's origin: `/groups/:id`. */
  path: string;
  /** The route after `#`, for an app that keeps its routes there, without the `#`: `/groups/:id`. Absent: the address has none. */
  hash?: string | undefined;
  /** Keys the address's query must have, each with its value, or null for any value. Other keys, and the order, say nothing. With `hash`, the query of the route counts too. */
  query?: Readonly<Record<string, string | null>> | undefined;
}

/**
 * How long a map and its patterns may be, in characters: what a job carries (`contract/job.ts`) and what `map_entries` takes, so a map that is accepted once is never refused
 * later. `bytes`: of all its entries as JSON, which leaves a job as much again for the rest.
 */
export const MAP_LIMITS = { entries: 5000, bytes: 4 * 1024 * 1024, app: 100, path: 500, hash: 500, queryKeys: 20, queryKey: 100, queryValue: 500 } as const;

/** An entry's pattern in one line, as an address is written: `/groups/:id?tab=people#/x`. */
export function patternText(e: Pick<MapEntry, 'path' | 'hash' | 'query'>): string {
  const query = Object.entries(e.query ?? {}).map(([k, v]) => (v === null ? k : `${k}=${v}`)).join('&');
  return `${e.path}${query !== '' ? `?${query}` : ''}${e.hash !== undefined ? `#${e.hash}` : ''}`;
}

export interface Part {
  /** Of its parameter, if that has one. */
  name?: string | undefined;
  /** The segment as URLPattern reads it, its fixed text as a browser writes it. */
  source: string;
  texts: Texts;
  /** The segment has a parameter: `:name` or a group. */
  open: boolean;
  /** One text it takes. */
  sample: string;
  /** What every text it takes begins and ends with: the fixed text around the parameter, or the whole of a segment without one. */
  start: string;
  end: string;
}
export interface Route {
  parts: readonly Part[];
  /** It ends in `*`: one or more further segments, whatever they are. */
  rest: boolean;
  /** None when no segment has a parameter: its fixed texts say it all. */
  pattern: URLPattern | undefined;
}
export interface Pattern { path: Route; hash: Route | undefined; query: ReadonlyMap<string, string | null> }

/** Why a pattern isn't accepted, in words for whoever wrote it. */
export class PatternError extends Error {
  constructor(message: string) { super(message); this.name = 'PatternError'; }
}

/** NUL, and half of a character that takes two: Postgres keeps neither. */
export const NO_TEXT = /[\0\p{Surrogate}]/u;

/** Fixed text of a segment, as a browser writes it in an address, spelled one way. */
const written = (text: string): string => (text === '' ? '' : oneSpelling(new URL(`http://map.invalid/-${text}`).pathname.slice(2)));

const GROUP = /^(?:\\d\+|[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*)$/;
const ONLY_GROUPS = 'a group is (a|b) or (\\d+), with letters, digits, - and _ in its words';

/** Segments that were read, by their text. The patterns of one map share them, so that two are compared at no cost where they are alike. */
export type Parts = Map<string, Part>;

function partOf(segment: string, names: Set<string>, read: Parts): Part {
  const part = read.get(segment) ?? readPart(segment);
  read.set(segment, part);
  if (part.name !== undefined) {
    if (names.has(part.name)) throw new PatternError(`it has the name :${part.name} twice`);
    names.add(part.name);
  }
  return part;
}

function readPart(segment: string): Part {
  if (segment === '') throw new PatternError('it has an empty segment (//)');
  if (segment === '.' || segment === '..') throw new PatternError(`a browser never keeps a segment ${segment} in an address`);
  if (segment.replace('(\\d+)', '').includes('\\')) throw new PatternError('a \\ is accepted only in (\\d+)');
  if (/\s/.test(segment)) throw new PatternError('it has a space: write it as %20');
  if (/[{}]/.test(segment)) throw new PatternError('braces { } are not accepted: write each address it stands for as an entry of its own');
  const m = /^([^:()]*)(?::([A-Za-z_][A-Za-z0-9_]*)?)?(?:\(([^()]*)\))?(.*)$/s.exec(segment)!;
  const [, before = '', name, group, after = ''] = m;
  const named = segment[before.length] === ':';
  const open = named || group !== undefined;
  if (named && name === undefined) throw new PatternError('a : is followed by a name, such as :id');
  // URLPattern takes these into the name, and the parameter would then stand for text that is written here as fixed.
  if (name !== undefined && group === undefined && /^[$\u200c\u200d\p{ID_Continue}]/u.test(after)) throw new PatternError(`a name has only letters, digits and _, and :${name} is followed by ${[...after][0]!}`);
  if (/^\?/.test(after) || before.includes('?')) throw new PatternError('? is not accepted: an optional part is two entries, one with it and one without, and what the query must have goes in query');
  if (open && /^[+*]/.test(after)) throw new PatternError(`${after[0]!} after a parameter is not accepted: write each depth as separate entries, or end the pattern with /*`);
  if (segment.includes('*')) throw new PatternError('* is accepted only at the end, as the whole last segment (/docs/*)');
  if (!open && /[()]/.test(segment)) throw new PatternError(ONLY_GROUPS);
  if (after.includes(':')) throw new PatternError('a segment has at most one parameter');
  if (/[()]/.test(after)) throw new PatternError(group !== undefined ? 'a segment has at most one parameter' : ONLY_GROUPS);
  if (/[+?#]/.test(`${before}${after}`)) throw new PatternError('+, ? and # are not accepted in fixed text');
  if (group !== undefined && !GROUP.test(group)) throw new PatternError(ONLY_GROUPS);
  const [start, end] = [written(before), written(after)];
  const around = (middle: string): string => `${start}${middle}${end}`;
  if (!open) return { source: start, texts: { words: new Set([start]) }, open, sample: start, start, end: start };
  const source = around(`${name !== undefined ? `:${name}` : ''}${group !== undefined ? `(${group})` : ''}`);
  if (group !== undefined && group !== '\\d+') {
    const words = group.split('|').map(around);
    return { name, source, texts: { words: new Set(words) }, open, sample: words[0]!, start, end };
  }
  const digits = group !== undefined;
  return { name, source, texts: { start, middle: digits ? 'digit' : 'any', end }, open, sample: around(digits ? '0' : 'x'), start, end };
}

function routeOf(text: string, read: Parts): Route {
  const names = new Set<string>();
  if (!text.startsWith('/')) throw new PatternError('a path starts with /');
  if (text !== '/' && text.endsWith('/')) throw new PatternError('leave out the last slash: an address with one and one without are the same');
  const segments = text === '/' ? [] : text.slice(1).split('/');
  const rest = segments.at(-1) === '*';
  const parts = (rest ? segments.slice(0, -1) : segments).map((s) => partOf(s, names, read));
  const source = `/${[...parts.map((p) => p.source), ...(rest ? ['*'] : [])].join('/')}`;
  return { parts, rest, pattern: parts.some((p) => p.open) ? new URLPattern({ pathname: source }) : undefined };
}

/** Reads an entry's pattern. Throws `PatternError` for one that isn't accepted. `read`: the segments of the map's other patterns. */
export function parsePattern(e: Pick<MapEntry, 'path' | 'hash' | 'query'>, read: Parts = new Map()): Pattern {
  const most = (what: string, n: number, max: number, of = 'characters'): void => { if (n > max) throw new PatternError(`${what} has ${String(n)} ${of}, and the most is ${String(max)}`); };
  if ([e.path, e.hash ?? '', ...Object.entries(e.query ?? {}).flat()].some((t) => t !== null && NO_TEXT.test(t))) throw new PatternError('it has a character that is no text (NUL, or half of a pair)');
  most('its path', e.path.length, MAP_LIMITS.path);
  most('its route after #', e.hash?.length ?? 0, MAP_LIMITS.hash);
  most('its query', Object.keys(e.query ?? {}).length, MAP_LIMITS.queryKeys, 'keys');
  for (const [k, v] of Object.entries(e.query ?? {})) {
    if (k === '') throw new PatternError('a key of the query has no name');
    most('a key of the query', k.length, MAP_LIMITS.queryKey);
    most('a value of the query', v?.length ?? 0, MAP_LIMITS.queryValue);
  }
  return { path: routeOf(e.path, read), hash: e.hash !== undefined ? routeOf(e.hash, read) : undefined, query: new Map(Object.entries(e.query ?? {})) };
}

function routeRelation(a: Route, b: Route): Relation {
  const [n, m] = [a.parts.length, b.parts.length];
  // `*` stands for at least one segment, so a pattern without one is inside it only when it goes on past where the `*` stands.
  if ((!a.rest && !b.rest && n !== m) || (a.rest && !b.rest && m <= n) || (b.rest && !a.rest && n <= m)) return 'disjoint';
  const further: Relation = a.rest === b.rest ? (n === m ? 'same' : n > m ? 'narrower' : 'wider') : b.rest ? 'narrower' : 'wider';
  const shared: Relation[] = [];
  for (let i = 0; i < Math.min(n, m); i++) {
    if (a.parts[i] === b.parts[i]) continue;
    const r = relationOf(a.parts[i]!.texts, b.parts[i]!.texts);
    if (r === 'disjoint') return r;
    shared.push(r);
  }
  return together([...shared, further]);
}

function queryRelation(a: Pattern['query'], b: Pattern['query']): Relation {
  return together([...new Set([...a.keys(), ...b.keys()])].map((key): Relation => {
    if (!b.has(key)) return 'narrower';
    if (!a.has(key)) return 'wider';
    const [x, y] = [a.get(key), b.get(key)];
    // A key counts once, with its first value, so an address never has two.
    return x === y ? 'same' : y === null ? 'narrower' : x === null ? 'wider' : 'disjoint';
  }));
}

/** Two segments at one place whose fixed text differs: most pairs of a map are told apart by this alone, and it costs next to nothing. */
function plainlyApart(a: Route, b: Route): boolean {
  if (a.parts.length !== b.parts.length && !a.rest && !b.rest) return true;
  for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
    const x = a.parts[i]!;
    const y = b.parts[i]!;
    if (x === y) continue;
    if (!x.open && !y.open ? x.source !== y.source : !startsAgree(x.start, y.start) || !endsAgree(x.end, y.end)) return true;
  }
  return false;
}

/** How the addresses of `a` lie to those of `b`. `narrower`: `a` is the more specific. */
export function patternRelation(a: Pattern, b: Pattern): Relation {
  if ((a.hash === undefined) !== (b.hash === undefined) || plainlyApart(a.path, b.path) || (a.hash !== undefined && b.hash !== undefined && plainlyApart(a.hash, b.hash))) return 'disjoint';
  const query = queryRelation(a.query, b.query);
  if (query === 'disjoint') return query;
  const path = routeRelation(a.path, b.path);
  if (path === 'disjoint') return path;
  return together([path, query, ...(a.hash !== undefined && b.hash !== undefined ? [routeRelation(a.hash, b.hash)] : [])]);
}
