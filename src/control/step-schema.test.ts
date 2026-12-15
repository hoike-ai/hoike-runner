import { describe, it, expect } from 'vitest';
import {
  journeyStepSchema, mcpStepSchema, targetLocatorSchema, conditionSchema, checkSchema, deviceSchema, fixtureRefSchema, storySchema,
  writeModeSchema, captureLevelSchema, stepIdSchema, EVENT_KINDS, CONDITION_KINDS, TEMPLATE_TOKEN, hasUnknownTemplateToken,
} from './step-schema.js';
import type { Check, Condition, DeviceSpec, FixtureRef, JourneyStep, Story } from './types.js';

const click = { event: { kind: 'click' } };

describe('target locator schema', () => {
  it('accepts a role, a region (including []) or an ordinal', () => {
    for (const l of [{ role: 'link' }, { region: [{ role: 'banner' }] }, { region: [] }, { ordinal: 2 }, { region: [{ role: 'navigation', name: 'Main' }], ordinal: 1 }]) {
      expect(targetLocatorSchema.safeParse(l).success, JSON.stringify(l)).toBe(true);
    }
  });
  it('rejects {}, an ordinal below 1 or fractional, unknown keys and a nameless landmark role', () => {
    for (const l of [{}, { ordinal: 0 }, { ordinal: 1.5 }, { href: '/x' }, { region: [{ role: '' }] }, { region: [{ role: 'banner', extra: 1 }] }]) {
      expect(targetLocatorSchema.safeParse(l).success, JSON.stringify(l)).toBe(false);
    }
  });
});

describe.each([['route step', journeyStepSchema], ['MCP step', mcpStepSchema]] as const)('%s', (_n, schema) => {
  it('a locator is valid only with a targetName', () => {
    expect(schema.safeParse({ ...click, targetName: 'For members', locator: { region: [{ role: 'banner' }] } }).success).toBe(true);
    expect(schema.safeParse({ ...click, locator: { region: [{ role: 'banner' }] } }).success).toBe(false);
  });
  it('existing steps without a locator are unchanged', () => {
    expect(schema.safeParse({ ...click, targetName: 'Go' }).success).toBe(true);
    expect(schema.safeParse(click).success).toBe(true);
  });
  it('keeps the locator in the parsed value', () => {
    const r = schema.safeParse({ ...click, targetName: 'x', locator: { ordinal: 2 } });
    expect(r.success && (r.data as { locator?: unknown }).locator).toEqual({ ordinal: 2 });
  });
});

// ---- Live authoring ----

const SAMPLES: Record<(typeof CONDITION_KINDS)[number], unknown> = {
  url: { kind: 'url', pattern: '/groups/:id/meetings' },
  text: { kind: 'text', contains: 'Saved', gone: false, region: [{ role: 'main' }] },
  textLoose: { kind: 'textLoose', allOf: ['grace'], noneOf: ['error'], minWords: 20, region: [] },
  element: { kind: 'element', targetName: 'Save', locator: { role: 'button' }, state: 'enabled' },
  dialog: { kind: 'dialog', name: 'Plan a study', state: 'open' },
  value: { kind: 'value', targetName: 'Title', equals: '{{gen.text:Chapter}}' },
  request: { kind: 'request', method: 'POST', path: '/api/trpc/*', outcome: 'ok' },
  nativeDialog: { kind: 'nativeDialog', type: 'confirm', contains: 'Leave without saving', seen: true },
  layout: { kind: 'layout', a: { targetName: 'New study' }, b: { targetName: 'Search studies', locator: { role: 'searchbox' } }, relation: 'above', tolerancePx: 4 },
  size: { kind: 'size', target: { targetName: 'Row menu' }, minWidthPx: 44, minHeightPx: 44, maxLines: 1 },
  stepRan: { kind: 'stepRan', stepId: 's1', ran: false },
  matched: { kind: 'matched', stepId: 's1', branch: 2, in: 'wait' },
  any: { kind: 'any', of: [{ kind: 'text', contains: 'a' }, { kind: 'url', contains: '/g/' }] },
};

describe('conditionSchema', () => {
  it('conditionSchema accepts each kind and rejects a nested any', () => {
    for (const kind of CONDITION_KINDS) expect(conditionSchema.safeParse(SAMPLES[kind]).success, kind).toBe(true);
    const nested = { kind: 'any', of: [{ kind: 'any', of: [{ kind: 'text', contains: 'a' }] }] };
    expect(conditionSchema.safeParse(nested).success).toBe(false);
    expect(conditionSchema.safeParse({ kind: 'any', of: [] }).success).toBe(false);
  });

  it('rejects an unknown kind, unknown keys and a malformed predicate', () => {
    const bad: unknown[] = [
      { kind: 'regex', contains: 'a' },
      { kind: 'text', contains: 'a', extra: 1 },
      { kind: 'text' },
      { kind: 'url' }, // none of is, pattern, contains
      { kind: 'url', is: '/a', contains: '/a' }, // two of them
      { kind: 'value', targetName: 'Title' }, // neither equals nor contains
      { kind: 'value', targetName: 'Title', equals: 'a', contains: 'a' },
      { kind: 'textLoose' },
      { kind: 'element', targetName: 'x', state: 'hidden' },
      { kind: 'dialog', state: 'maybe' },
      { kind: 'request', path: '/x', outcome: 'slow' },
      { kind: 'stepRan', stepId: 'Not A Slug' },
      { kind: 'text', contains: 'x'.repeat(501) },
    ];
    for (const c of bad) expect(conditionSchema.safeParse(c).success, JSON.stringify(c)).toBe(false);
  });

  it('a check is a condition plus an id and a label, and a bare condition carries neither', () => {
    expect(checkSchema.safeParse({ ...(SAMPLES.text as object), id: 'saved-banner', label: 'The saved banner shows' }).success).toBe(true);
    expect(checkSchema.safeParse({ ...(SAMPLES.any as object), id: 'either' }).success).toBe(true);
    expect(checkSchema.safeParse({ ...(SAMPLES.text as object), id: 'Bad Id' }).success).toBe(false);
    expect(conditionSchema.safeParse({ ...(SAMPLES.text as object), id: 'x' }).success).toBe(false);
  });

  it('the parsed value assigns to the hand-written types', () => {
    const c: Condition = conditionSchema.parse(SAMPLES.textLoose) as Condition;
    const k: Check = checkSchema.parse({ ...(SAMPLES.url as object), id: 'a' }) as Check;
    expect([c.kind, k.kind]).toEqual(['textLoose', 'url']);
  });
});

describe('templates', () => {
  it('a template token outside the vocabulary is rejected', () => {
    for (const ok of ['{{fixture.group.name}}', '{{gen.tag}}', '{{gen.text:Chapter}}', '{{gen.date:+14d}}', '{{gen.datetime:+14d@18:00}}', 'Hoike QA {{gen.tag}} / {{fixture.group.id}}']) {
      expect(hasUnknownTemplateToken(ok), ok).toBe(false);
    }
    // A named secret beside other text. Alone, in a fill or type step, it is allowed (`secrets/named-secrets.test.ts`).
    for (const bad of ['x {{secret.token}}', '{{gen.date:14d}}', '{{gen.datetime:+14d@25:00}}', '{{Fixture.group}}', '{{ gen.tag }}', '{{gen.tag', '{{fixture.}}']) {
      expect(hasUnknownTemplateToken(bad), bad).toBe(true);
      expect(conditionSchema.safeParse({ kind: 'text', contains: bad }).success, bad).toBe(false);
      expect(journeyStepSchema.safeParse({ event: { kind: 'fill', payload: bad }, targetName: 'Title' }).success, bad).toBe(false);
      expect(mcpStepSchema.safeParse({ event: { kind: 'navigate', payload: bad } }).success, bad).toBe(false);
    }
    expect(TEMPLATE_TOKEN.test('{{gen.tag}}')).toBe(true);
    expect(journeyStepSchema.safeParse({ event: { kind: 'fill', payload: '{{gen.text:Chapter 3-4}}' }, targetName: 'Title' }).success).toBe(true);
  });
});

describe.each([['route step', journeyStepSchema], ['MCP step', mcpStepSchema]] as const)('live fields on a %s', (_n, schema) => {
  const full = {
    id: 's1',
    event: { kind: 'select', payload: 'Weekly' },
    targetName: 'Cadence',
    locator: { role: 'combobox' },
    when: { if: { kind: 'dialog', state: 'open' }, withinMs: 2000 },
    wait: { for: { kind: 'text', contains: 'Saved' }, timeoutMs: 5000 },
    checks: [{ kind: 'value', targetName: 'Cadence', equals: 'Weekly', id: 'cadence', label: 'Cadence is weekly' }],
    allow: ['no-change', 'failed-request'],
    savePoint: { url: '{{fixture.group.path}}', route: '/groups/:id' },
    note: 'Pick the cadence',
  };

  it('journeyStepSchema keeps every live-authoring field through a round trip', () => {
    const r = schema.safeParse(full);
    expect(r.success).toBe(true);
    const out = r.success ? (r.data as unknown as Record<string, unknown>) : {};
    for (const key of ['id', 'when', 'wait', 'checks', 'allow', 'savePoint', 'note', 'locator', 'targetName']) {
      expect(out[key], key).toEqual((full as Record<string, unknown>)[key]);
    }
    const typed: JourneyStep | undefined = r.success ? (r.data as unknown as JourneyStep) : undefined;
    expect(typed?.checks?.[0]?.id).toBe('cadence');
  });

  it('accepts each new event kind', () => {
    for (const kind of ['setDate', 'check', 'uncheck', 'wait']) expect(schema.safeParse({ event: { kind } }).success, kind).toBe(true);
  });

  it('still needs a targetName for a locator, and rejects out-of-range or malformed live fields', () => {
    expect(schema.safeParse({ event: { kind: 'click' }, locator: { role: 'button' }, wait: full.wait }).success).toBe(false);
    for (const bad of [
      { id: 'Not A Slug' },
      { when: { if: { kind: 'dialog', state: 'open' }, withinMs: 15_001 } },
      { wait: { for: { kind: 'text', contains: 'x' }, timeoutMs: 120_001 } },
      { wait: { for: { kind: 'text', contains: 'x' }, timeoutMs: 0 } },
      { checks: Array.from({ length: 11 }, () => ({ kind: 'text', contains: 'x' })) },
      { allow: ['everything'] },
      { savePoint: { url: '/x' } },
      { note: 'x'.repeat(201) },
    ]) {
      expect(schema.safeParse({ event: { kind: 'click' }, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('existing steps without live fields parse unchanged', () => {
    const r = schema.safeParse({ event: { kind: 'click' }, targetName: 'Go' });
    expect(r.success && r.data).toEqual({ event: { kind: 'click' }, targetName: 'Go' });
  });
});

describe('journey-level live schemas', () => {
  it('deviceSchema takes any device name or a bounded custom viewport', () => {
    for (const d of ['Desktop', 'iPhone 15', 'iPhone 99', 'Pixel 9', { width: 393, height: 852, scale: 3 }, { width: 200, height: 200 }, { width: 4096, height: 4096, scale: 5 },
      { width: 390, height: 844, scale: 3, mobile: true, touch: true, userAgent: 'Mozilla/5.0 test' }]) {
      expect(deviceSchema.safeParse(d).success, JSON.stringify(d)).toBe(true);
    }
    for (const d of ['', '--headed', ' leading space', { width: 199, height: 800, scale: 1 }, { width: 400, height: 4097, scale: 1 }, { width: 400, height: 800, scale: 5.5 }, { width: 400.5, height: 800, scale: 1 }, { width: 400, height: 800, extra: 1 }, { width: 400 }]) {
      expect(deviceSchema.safeParse(d).success, JSON.stringify(d)).toBe(false);
    }
    const typed = deviceSchema.parse('iPhone 15') as DeviceSpec;
    expect(typed).toBe('iPhone 15');
  });

  it('fixtureRefSchema, storySchema, writeModeSchema, captureLevelSchema and stepIdSchema', () => {
    const f = fixtureRefSchema.parse({ name: 'leader-with-group', params: { cadence: 'weekly' } }) as FixtureRef;
    expect(f.name).toBe('leader-with-group');
    expect(fixtureRefSchema.safeParse({ name: 'Leader With Group' }).success).toBe(false);
    expect(fixtureRefSchema.safeParse({ name: 'x', params: { a: 1 } }).success).toBe(false);
    const story: Story = storySchema.parse({ narrative: 'The leader plans the next study.', doneWhen: [{ kind: 'text', contains: 'Chapter 3-4' }] }) as Story;
    expect(story.doneWhen).toHaveLength(1);
    expect(storySchema.safeParse({ narrative: '', doneWhen: [] }).success).toBe(false);
    expect(storySchema.safeParse({ narrative: 'x', doneWhen: Array.from({ length: 11 }, () => ({ kind: 'text', contains: 'x' })) }).success).toBe(false);
    expect(writeModeSchema.options).toEqual(['none', 'scoped']);
    expect(captureLevelSchema.options).toEqual(['light', 'full', 'review']);
    expect(stepIdSchema.safeParse('s1').success).toBe(true);
    expect(stepIdSchema.safeParse('-s1').success).toBe(false);
    expect(stepIdSchema.safeParse('a'.repeat(41)).success).toBe(false);
  });

  it('EVENT_KINDS gains setDate, check, uncheck and wait and keeps the rest', () => {
    for (const k of ['click', 'type', 'fill', 'press', 'scroll', 'hover', 'navigate', 'back', 'forward', 'select', 'fileSelect', 'key', 'systemEvent', 'setDate', 'check', 'uncheck', 'wait']) {
      expect(EVENT_KINDS, k).toContain(k);
    }
  });
});
