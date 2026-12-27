import type { Check, Condition, Predicate, TargetLocator } from '../control/types.js';
import { regionLabel } from '../screens/identity.js';
import { describeLayout, describeSize } from './layout.js';

// A condition in plain words. Pure. The step results, the storyboard and the skipped-step reason all show these
// sentences, so they are written for a person, not a parser.

const q = (s: string): string => `"${s}"`;

/** `a`, `a and b`, `a, b and c` (the same joiner core/describe-check uses; local so the two modules do not import each other). */
function joinPlain(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]!}`;
}
const quotedList = (xs: readonly string[]): string => joinPlain(xs.map(q));

function where(region: Parameters<typeof regionLabel>[0] | undefined): string {
  return region !== undefined ? ` in ${regionLabel(region)}` : '';
}

function target(name: string, locator: TargetLocator | undefined): string {
  const bits = [
    locator?.role !== undefined ? ` ${locator.role}` : '',
    locator?.region !== undefined ? ` in ${regionLabel(locator.region)}` : '',
    locator?.ordinal !== undefined ? ` #${String(locator.ordinal)}` : '',
  ].join('');
  return `${q(name)}${bits}`;
}

function describePredicate(p: Predicate): string {
  switch (p.kind) {
    case 'url':
      if (p.is !== undefined) return `the address is ${p.is}`;
      if (p.pattern !== undefined) return `the address matches ${p.pattern}`;
      return `the address contains ${q(p.contains ?? '')}`;
    case 'text':
      return p.gone === true ? `${q(p.contains)} is no longer shown${where(p.region)}${p.inFields === true ? ' (fields included)' : ''}` : `the page shows ${q(p.contains)}${where(p.region)}${p.inFields === true ? ' (fields included)' : ''}`;
    case 'textLoose': {
      const parts: string[] = [];
      if (p.allOf?.length) parts.push(`all of ${quotedList(p.allOf)}`);
      if (p.anyOf?.length) parts.push(`any of ${quotedList(p.anyOf)}`);
      if (p.noneOf?.length) parts.push(`none of ${quotedList(p.noneOf)}`);
      if (p.minWords !== undefined) parts.push(`at least ${String(p.minWords)} words`);
      return `the text${where(p.region)}${p.inFields === true ? ' (fields included)' : ''} has ${joinPlain(parts)}`;
    }
    case 'element':
      return `${target(p.targetName, p.locator)} is ${p.state}`;
    case 'dialog':
      return p.name !== undefined ? `the dialog ${q(p.name)} is ${p.state}` : p.state === 'open' ? 'a dialog is open' : 'no dialog is open';
    case 'value':
      return p.equals !== undefined ? `the field ${target(p.targetName, p.locator)} equals ${q(p.equals)}` : `the field ${target(p.targetName, p.locator)} contains ${q(p.contains ?? '')}`;
    case 'request': {
      const what = `${p.method !== undefined ? `${p.method.toUpperCase()} ` : ''}request to ${p.path}`;
      return p.outcome === 'none' ? `no ${what} was made` : `a ${what} ${p.outcome === 'ok' ? 'succeeded' : 'failed'}`;
    }
    case 'nativeDialog': {
      const what = `${p.type !== undefined ? `${/^[aeiou]/.test(p.type) ? 'an' : 'a'} ${p.type}` : 'a native'} dialog${p.contains !== undefined ? ` that says ${q(p.contains)}` : ''}`;
      return p.seen === false ? `the page raised no ${what.replace(/^an? /, '')}` : `the page raised ${what}`;
    }
    case 'layout':
      return describeLayout(p);
    case 'size':
      return describeSize(p);
    case 'stepRan':
      return p.ran === false ? `step ${p.stepId} did not run` : `step ${p.stepId} ran`;
    case 'matched':
      return `the ${p.in === undefined || p.in === 'wait' ? 'wait' : `check ${p.in}`} of step ${p.stepId} matched branch ${String(p.branch)}`;
  }
}

const upper = (s: string): string => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s);

/** One condition as a lower-case clause (`the page shows "Saved"`). */
export function describeConditionClause(c: Condition): string {
  if (c.kind === 'any') return `any of: ${c.of.map(describePredicate).join('; ')}`;
  return describePredicate(c);
}

/** One condition as a sentence (`The page shows "Saved"`). */
export function describeCondition(c: Condition): string {
  return upper(describeConditionClause(c));
}

/** A check in words: its own label when it has one, else the condition. */
export function describeCheck(c: Check): string {
  return c.label !== undefined && c.label !== '' ? c.label : describeCondition(c);
}

/** `condition not met: <condition in words>` (the skip reason of a conditional step). */
export function skipReason(c: Condition): string {
  return `condition not met: ${describeConditionClause(c)}`;
}
