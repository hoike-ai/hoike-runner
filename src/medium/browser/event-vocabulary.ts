import type { EngineEvent } from '../../core/types.js';
import { findArgs, isFindTarget, parseTarget } from './target-ref.js';

export class UnsupportedEventError extends Error {
  constructor(kind: string, reason: string) {
    super(`unsupported browser event '${kind}': ${reason}`);
    this.name = 'UnsupportedEventError';
  }
}

function requireRef(event: EngineEvent): string {
  if (!event.target) throw new UnsupportedEventError(event.kind, 'requires a target ref');
  return event.target.ref;
}

/** Actions agent-browser's `find <locator> <value> <action>` can perform. */
const FIND_ACTIONS: Readonly<Record<string, string>> = { click: 'click', hover: 'hover', focus: 'focus', fill: 'fill', type: 'type', check: 'check', uncheck: 'uncheck' };

/** Text that starts with a dash goes after `--`, or agent-browser would take `--smooth-scrolling` for a flag of its own, and start another browser with it. */
const literal = (text: string[]): string[] => (text.some((t) => t.startsWith('-')) ? ['--', ...text] : text);

/**
 * `verb target ...rest` for a ref or CSS selector, or `find <locator> <value> <action> [text]` for a semantic locator
 * (see target-ref.ts for how a target is written).
 */
function targeted(event: EngineEvent, verb: string, text?: string): string[] {
  const raw = requireRef(event);
  const target = parseTarget(raw);
  if (!isFindTarget(target)) return [verb, target.value, ...(text !== undefined ? literal([text]) : [])];
  const action = FIND_ACTIONS[verb];
  if (action === undefined) throw new UnsupportedEventError(event.kind, `cannot be aimed by ${target.kind}; use a ref or a CSS selector`);
  return findArgs(target, action, text);
}

/** Puts the focus on an event's target: how a field is emptied by hand (`AgentBrowserDriver.clearByKey`). No step does it by itself. */
export const focusArgv = (event: EngineEvent): string[] => targeted(event, 'focus');

/** `select` takes a ref or a CSS selector only (agent-browser has no `find … select`). */
function selectTarget(event: EngineEvent): string {
  const target = parseTarget(requireRef(event));
  if (isFindTarget(target)) throw new UnsupportedEventError(event.kind, `cannot be aimed by ${target.kind}; use a ref or a CSS selector`);
  return target.value;
}

export function eventToArgv(event: EngineEvent): string[] {
  switch (event.kind) {
    case 'click':
      return targeted(event, 'click');
    case 'hover':
      return targeted(event, 'hover');
    case 'type':
      return targeted(event, 'type', String(event.payload ?? ''));
    case 'fill':
      return targeted(event, 'fill', String(event.payload ?? ''));
    case 'press':
      return ['press', String(event.payload ?? '')];
    case 'select':
      return ['select', selectTarget(event), ...literal(Array.isArray(event.payload) ? event.payload.map(String) : [String(event.payload ?? '')])];
    case 'check':
      return targeted(event, 'check');
    case 'uncheck':
      return targeted(event, 'uncheck');
    case 'scroll':
      return ['scroll', String(event.payload ?? 'down')];
    case 'navigate':
      return ['open', String(event.payload ?? '')];
    case 'back':
      return ['back'];
    case 'forward':
      return ['forward'];
    case 'setDate':
      // A date field is several segments, each focused and typed by ref (driver.setDateField); the step executor drives it.
      throw new UnsupportedEventError(event.kind, 'is set by the driver\'s setDateField, not by one command');
    case 'wait':
      // Waiting is Hoʻike-side polling of the page state; there is no command for it.
      throw new UnsupportedEventError(event.kind, 'is a Hoʻike-side wait, not a browser command');
    case 'fileSelect':
    case 'key':
    case 'systemEvent':
    // `script` and `raw` return a result, so they run through the driver's `evalScript` and `raw` capabilities, not `dispatch`.
    case 'script':
    case 'raw':
      throw new UnsupportedEventError(event.kind, 'not driven by the browser medium in phase 2');
    default: {
      const _exhaustive: never = event.kind;
      throw new UnsupportedEventError(String(_exhaustive), 'unknown kind');
    }
  }
}
