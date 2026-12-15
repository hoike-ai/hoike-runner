import type { DeviceClass } from '../../review/contracts/common.js';

// Every Hoʻike browser is started with one init script, assembled per browser from named parts: the dialog shim, the web-vitals
// observers and the loading tracker, and the request guard. Lane P's assembler (`init-script.ts`) takes `InitScriptPart`s;
// each part says what script it contributes and how the console lines it writes are taken back out of the page's console.

/** What a part may know about the browser it is installed in. */
export interface InitScriptContext {
  /** The signed-in role, or `anonymous`. */
  role: string;
  /** True for a browser that must not write (every read-only role). */
  readOnly: boolean;
  deviceClass: DeviceClass;
  /** The environment's allowed origins (the request guard's). */
  origins: readonly string[];
}

/** One event a part reported through the console (`[hoike-dialog] {...}`, `[hoike-blocked] {...}`), parsed. */
export interface InitScriptEvent {
  /** The part's name. */
  part: string;
  /** What kind of event the part defines: `dialog`, `blocked`, `vitals`, `busy`. */
  kind: string;
  data: unknown;
}

/**
 * A named piece of the init script. A part's source is an immediately-invoked function with no top-level declarations that guards against being
 * installed twice in one document, uses no network, and changes the page only as its purpose says (the dialog shim and the request guard replace
 * page functions; the observers and the tracker change nothing).
 */
export interface InitScriptPart {
  /** Stable: `dialog-shim`, `web-vitals`, `loading-tracker`, `request-guard`. */
  readonly name: string;
  /** Changes when the part's script changes; the assembled script's version is a hash of every part's name, version and source. */
  readonly version: string;
  /** Assembly order: lower first. The request guard goes first, before any page script (the F-17 ordering). */
  readonly order: number;
  /**
   * True for a part the browser must not be handed out without: the request guard and the dialog shim, which are what keep a read-only role from writing and a native dialog
   * from holding the page. A browser whose page did not run a required part is refused. A part that is not required only measures (the web-vitals observers, the loading
   * tracker): if it did not run in a page (a build that lacks an observer type, a global the app owns), that is noted and the browser opens without it.
   */
  readonly required?: boolean;
  /** Whether this browser gets the part. A part that is not wanted is simply left out. */
  appliesTo(ctx: InitScriptContext): boolean;
  /** The script text for this browser. Deterministic for a given context. */
  source(ctx: InitScriptContext): string;
  /**
   * The console marker this part writes lines with, including its trailing space (`[hoike-dialog] `). The driver takes every console line
   * that starts with it out of the page's console (it is Hoʻike's, not the app's) and hands the rest of the line to `readLine`. Absent for a part that is silent.
   */
  readonly consolePrefix?: string;
  /** Parses the text after the marker. Returns `undefined` for a line it cannot read (the line is still removed from the console). */
  readLine?(text: string): InitScriptEvent | undefined;
}

/** A part from fixed text, for tests and for parts whose script does not depend on the context. */
export function staticInitScriptPart(spec: {
  name: string;
  version?: string;
  order?: number;
  source: string;
  required?: boolean;
  consolePrefix?: string;
  appliesTo?: (ctx: InitScriptContext) => boolean;
}): InitScriptPart {
  return {
    name: spec.name,
    version: spec.version ?? '1',
    order: spec.order ?? 100,
    ...(spec.required === true ? { required: true } : {}),
    appliesTo: spec.appliesTo ?? (() => true),
    source: () => spec.source,
    ...(spec.consolePrefix !== undefined
      ? {
          consolePrefix: spec.consolePrefix,
          readLine: (text: string): InitScriptEvent | undefined => {
            try {
              return { part: spec.name, kind: spec.name, data: JSON.parse(text) as unknown };
            } catch {
              return undefined;
            }
          },
        }
      : {}),
  };
}
