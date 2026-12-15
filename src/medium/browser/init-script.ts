import { createHash } from 'node:crypto';
import type { RequestGuardSpec } from '../../core/driver.js';
import { dialogShimPart } from './dialog-shim.js';
import type { InitScriptContext, InitScriptEvent, InitScriptPart } from './init-script-part.js';
import { requestGuardPart } from './request-guard.js';

// The init-script assembler. Every Hoʻike browser is started with ONE init script, assembled for that browser from named
// parts: the request guard (when the adapter's policy gives one), the dialog shim, and the parts lane M hands over (the web-vitals observers and the
// loading tracker). agent-browser reads the script when the browser STARTS (the first command of a session), for every document of the session and
// before any page script (the F-17 ordering), so the browser is opened on a blank page first and the script is verified as applied, never assumed.

/** The property the assembled script leaves on the window once every part has run: `{ version, parts }`. A check reads it back. */
export const INIT_SENTINEL = '__hoikeInit';

/** A console marker one of the script's parts writes with, and how to read what follows it. */
export interface ConsoleLine {
  part: string;
  /** The marker including its trailing space (`[hoike-dialog] `). */
  prefix: string;
  readLine(text: string): InitScriptEvent | undefined;
}

export interface AssembledInitScript {
  /** The whole script, ready to be written to a file and named to agent-browser. */
  source: string;
  /** `hoike-init@<12 hex>`: a hash of every part's name, version, order and source. A change to any part changes it. */
  version: string;
  /** The parts that are in the script, in order. `required`: the browser is refused when the part did not run (see `InitScriptPart.required`). */
  parts: ReadonlyArray<{ name: string; version: string; required: boolean }>;
  /** The console markers of those parts, for the driver to take back out of the page's console. */
  lines: readonly ConsoleLine[];
}

/** An error in how the parts were given (two with one name, a part whose script is empty). Thrown before any browser exists. */
export class InitScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InitScriptError';
  }
}

/**
 * Assembles the parts that apply to this browser, lowest `order` first (then by name, so the result is deterministic). Each part runs in its own
 * `try`, so one that throws leaves the others in place; the sentinel is written last and lists the parts that ran to their end, so it proves which did.
 */
export function assembleInitScript(parts: readonly InitScriptPart[], ctx: InitScriptContext): AssembledInitScript {
  const names = new Set<string>();
  for (const p of parts) {
    if (names.has(p.name)) throw new InitScriptError(`two init-script parts are named '${p.name}'`);
    names.add(p.name);
  }
  const chosen = parts
    .filter((p) => p.appliesTo(ctx))
    .map((p) => ({ part: p, source: p.source(ctx) }))
    .sort((a, b) => a.part.order - b.part.order || a.part.name.localeCompare(b.part.name));
  for (const c of chosen) if (c.source.trim() === '') throw new InitScriptError(`the init-script part '${c.part.name}' has no script`);
  const hash = createHash('sha256');
  for (const c of chosen) hash.update(`${c.part.name}\u0000${c.part.version}\u0000${String(c.part.order)}\u0000${c.source}\u0000`);
  const version = `hoike-init@${hash.digest('hex').slice(0, 12)}`;
  const listed = chosen.map((c) => ({ name: c.part.name, version: c.part.version, required: c.part.required === true }));
  // Each part is its own `try`, and its name goes into the sentinel only AFTER it ran to its end: a part that threw (a global the page owns, a document the part cannot work in)
  // is missing from the sentinel, so `verifyInitScript` can tell a browser with the whole script from one with some of it.
  const body = chosen.map((c) => `  try {\n${c.source};\n    ran.push(${JSON.stringify(`${c.part.name}@${c.part.version}`)});\n  } catch (e) { /* one part failing leaves the others in place, and is not listed */ }`).join('\n');
  const source = `(function () {
  var w = window;
  if (w.${INIT_SENTINEL}) return;
  var ran = [];
${body}
  try { Object.defineProperty(w, ${JSON.stringify(INIT_SENTINEL)}, { value: Object.freeze({ version: ${JSON.stringify(version)}, parts: Object.freeze(ran) }), enumerable: false, configurable: false, writable: false }); } catch (e) { /* the page owns the name */ }
})();
`;
  const lines: ConsoleLine[] = [];
  for (const c of chosen) {
    if (c.part.consolePrefix === undefined || c.part.readLine === undefined) continue;
    lines.push({ part: c.part.name, prefix: c.part.consolePrefix, readLine: (t) => c.part.readLine!(t) });
  }
  return { source, version, parts: listed, lines };
}

/** The script that reads the sentinel back from the current page: `null` when no assembled script ran in it. */
export const initSentinelScript = (): string => `(function () { var s = window.${INIT_SENTINEL}; return s ? JSON.stringify({ version: s.version, parts: s.parts }) : null; })()`;

/** What a page's sentinel said, or undefined when it said nothing usable. */
export function readSentinel(result: unknown): { version: string; parts: string[] } | undefined {
  if (typeof result !== 'string') return undefined;
  try {
    const j = JSON.parse(result) as { version?: unknown; parts?: unknown };
    if (typeof j.version !== 'string' || !Array.isArray(j.parts) || !j.parts.every((p) => typeof p === 'string')) return undefined;
    return { version: j.version, parts: j.parts as string[] };
  } catch {
    return undefined;
  }
}

/**
 * The parts every Hoʻike browser has: the dialog shim, and the request guard when the adapter's policy gave one. `extra` is what other lanes hand in
 * (lane M's web-vitals observers and loading tracker), merged by `order`.
 */
export function builtinInitParts(opts: { requestGuard?: RequestGuardSpec | undefined; /** Only for a browser that signs in by a recipe. */ signInKey?: string | undefined; extra?: readonly InitScriptPart[] | undefined } = {}): InitScriptPart[] {
  return [...(opts.requestGuard !== undefined ? [requestGuardPart(opts.requestGuard, opts.signInKey)] : []), dialogShimPart, ...(opts.extra ?? [])];
}

/**
 * Takes the lines the script's parts wrote out of a console read, and returns what is left (the app's own console) and the events the lines carried,
 * in order. A page can write a marker line itself; it can only make a report that something happened: it blocks and allows nothing (the parts
 * decide in the page, before this reads anything).
 */
export function splitInitScriptLines(messages: unknown, lines: readonly ConsoleLine[]): { rest: unknown; events: InitScriptEvent[] } {
  if (!Array.isArray(messages) || lines.length === 0) return { rest: messages, events: [] };
  const rest: unknown[] = [];
  const events: InitScriptEvent[] = [];
  for (const raw of messages) {
    const text = raw !== null && typeof raw === 'object' ? (raw as { text?: unknown }).text : undefined;
    const line = typeof text === 'string' ? lines.find((l) => text.startsWith(l.prefix)) : undefined;
    if (line === undefined || typeof text !== 'string') {
      rest.push(raw);
      continue;
    }
    const event = line.readLine(text.slice(line.prefix.length));
    if (event !== undefined) events.push(event);
  }
  return { rest, events };
}
