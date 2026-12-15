import { describe, it, expect } from 'vitest';
import { resolveStep, describeAction } from './step-resolver.js';
import type { A11ySnapshot } from '../core/driver.js';
import type { JourneyStep } from '../control/types.js';

const snap = (elements: A11ySnapshot['elements']): A11ySnapshot => ({ url: 'http://x/', sig: 's', elements });

describe('resolveStep', () => {
  it('journey step resolves targetName to the matching link ref', () => {
    const r = resolveStep(
      { event: { kind: 'click' }, targetName: 'Story' },
      snap([
        { ref: '@e1', role: 'button', name: 'Story' },
        { ref: '@e2', role: 'link', name: 'Story' },
        { ref: '@e3', role: 'link', name: 'Other' },
      ]),
    );
    expect(r).toMatchObject({ ok: true, event: { kind: 'click', target: { ref: '@e2' } }, target: { ref: '@e2', role: 'link', name: 'Story' } });
  });

  it('falls back to a button, then any role, when there is no link', () => {
    expect(resolveStep({ event: { kind: 'click' }, targetName: 'Go' }, snap([{ ref: '@e1', role: 'button', name: 'Go' }]))).toMatchObject({
      ok: true,
      event: { target: { ref: '@e1' } },
    });
    expect(resolveStep({ event: { kind: 'click' }, targetName: 'Go' }, snap([{ ref: '@e9', role: 'tab', name: 'Go' }]))).toMatchObject({
      ok: true,
      event: { target: { ref: '@e9' } },
    });
  });

  it('journey step fails with a clear diff when targetName is ambiguous or missing', () => {
    const amb = resolveStep(
      { event: { kind: 'click' }, targetName: 'Story' },
      snap([
        { ref: '@e1', role: 'link', name: 'Story' },
        { ref: '@e2', role: 'link', name: 'Story' },
      ]),
    );
    expect(amb.ok).toBe(false);
    if (!amb.ok) expect(amb.diff.message).toMatch(/matches 2 links/);
    const miss = resolveStep({ event: { kind: 'click' }, targetName: 'Nope' }, snap([{ ref: '@e1', role: 'link', name: 'Story' }]));
    expect(miss.ok).toBe(false);
    if (!miss.ok) {
      expect(miss.diff.message).toBe('step target "Nope" was not found on the page');
      expect(miss.diff.actual).toEqual(['Story']);
    }
  });

  it('is a pass-through when the step already has a ref', () => {
    const ev = { kind: 'click' as const, target: { ref: '@e5' } };
    expect(resolveStep({ event: ev }, snap([]))).toEqual({ ok: true, event: ev });
  });

  it('journey navigate step resolves a relative path against the env base url', () => {
    const r = resolveStep({ event: { kind: 'navigate', payload: '/pricing?x=1' } }, snap([]), 'https://staging.example.com/app');
    expect(r).toEqual({ ok: true, event: { kind: 'navigate', payload: 'https://staging.example.com/pricing?x=1' } });
    const abs = resolveStep({ event: { kind: 'navigate', payload: 'https://other.example.com/' } }, snap([]), 'https://staging.example.com');
    expect(abs).toMatchObject({ event: { payload: 'https://other.example.com/' } });
  });

  it('describes actions in plain words', () => {
    expect(describeAction({ event: { kind: 'click' }, targetName: 'Story' })).toBe('Click "Story"');
    expect(describeAction({ event: { kind: 'navigate', payload: '/pricing' } })).toBe('Go to /pricing');
    expect(describeAction({ event: { kind: 'scroll', payload: 'down' } })).toBe('Scroll down');
    expect(describeAction({ event: { kind: 'back' } })).toBe('Go back');
  });

  describe('navigate stays on the environment origin', () => {
    const base = 'https://staging.example.com';
    const allowed = ['https://staging.example.com'];
    const nav = (payload: unknown) => resolveStep({ event: { kind: 'navigate', payload } }, snap([]), base, allowed);

    it('allows relative paths and same-origin absolute urls', () => {
      expect(nav('/pricing')).toEqual({ ok: true, event: { kind: 'navigate', payload: 'https://staging.example.com/pricing' } });
      expect(nav('https://staging.example.com/story')).toMatchObject({ ok: true });
    });

    it('fails the step for production, internal, protocol-relative and odd-scheme targets', () => {
      for (const bad of ['https://example.com/', 'http://169.254.169.254/latest/', '//evil.example/x', 'file:///etc/passwd', 'javascript:alert(1)', 'pricing']) {
        const r = nav(bad);
        expect(r.ok, bad).toBe(false);
        if (!r.ok) expect(r.diff.message).toMatch(/outside this environment/);
      }
    });

    it('without an allowlist (fixture runs) nothing is blocked', () => {
      expect(resolveStep({ event: { kind: 'navigate', payload: 'https://anywhere.example/' } }, snap([]), undefined, undefined)).toMatchObject({ ok: true });
    });
  });

  describe('identity: role + name + region (+ ordinal)', () => {
    const MENU = [{ role: 'banner' }, { role: 'navigation', name: 'Main' }];
    const FOOT = [{ role: 'contentinfo' }];
    const pricing = snap([
      { ref: '@e6', role: 'link', name: 'For members', region: MENU },
      { ref: '@e7', role: 'link', name: 'Pricing', region: MENU },
      { ref: '@e4', role: 'link', name: 'For members', region: [{ role: 'complementary' }] },
      { ref: '@e5', role: 'link', name: 'For members', region: FOOT },
    ]);
    const click = (locator?: JourneyStep['locator']): JourneyStep => ({ event: { kind: 'click' }, targetName: 'For members', ...(locator ? { locator } : {}) });

    it('a unique name resolves with no locator and records its identity', () => {
      const r = resolveStep({ event: { kind: 'click' }, targetName: 'Pricing' }, pricing);
      expect(r).toMatchObject({ ok: true, target: { ref: '@e7', identity: 'link "Pricing" in banner > navigation "Main"' } });
    });

    it('the same name in several regions and no locator is ambiguous: it lists every identity and never picks the first', () => {
      const r = resolveStep(click(), pricing);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.diff.message).toBe(
        'step target "For members" matches 3 links: link "For members" in banner > navigation "Main"; link "For members" in complementary; link "For members" in contentinfo. Give the step a locator region (or an ordinal) to pick one.',
      );
      expect(r.diff).toMatchObject({ kind: 'ui-mismatch', expected: 'For members' });
      expect(r.diff.candidates).toHaveLength(3);
      expect(r.diff.candidates![0]).toEqual({ role: 'link', name: 'For members', region: MENU, identity: 'link "For members" in banner > navigation "Main"' });
    });

    it('a region locator picks the menu link, the footer link, or whatever the subsequence names', () => {
      expect(resolveStep(click({ region: [{ role: 'banner' }] }), pricing)).toMatchObject({ ok: true, event: { target: { ref: '@e6' } } });
      expect(resolveStep(click({ region: [{ role: 'navigation', name: 'Main' }] }), pricing)).toMatchObject({ ok: true, event: { target: { ref: '@e6' } } });
      expect(resolveStep(click({ region: [{ role: 'contentinfo' }] }), pricing)).toMatchObject({ ok: true, event: { target: { ref: '@e5' } } });
    });

    it('a region with no match says where the link is instead', () => {
      const r = resolveStep(click({ region: [{ role: 'main' }] }), pricing);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diff.message).toBe('step target "For members" is not in main; it is in: banner > navigation "Main"; complementary; contentinfo');
        expect(r.diff.candidates).toHaveLength(3);
      }
    });

    const edits = snap([
      { ref: '@e7', role: 'link', name: 'Edit', region: [] },
      { ref: '@e8', role: 'link', name: 'Edit', region: [] },
    ]);
    const edit = (locator?: JourneyStep['locator']): JourneyStep => ({ event: { kind: 'click' }, targetName: 'Edit', ...(locator ? { locator } : {}) });

    it('the same name twice in one region: a region alone is still ambiguous (and says ordinal); the ordinal picks', () => {
      const r = resolveStep(edit({ region: [] }), edits);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.diff.message).toMatch(/link "Edit" in page #1; link "Edit" in page #2\. Give the step a locator ordinal \(1 to 2\)/);
      expect(resolveStep(edit({ region: [], ordinal: 2 }), edits)).toMatchObject({ ok: true, event: { target: { ref: '@e8' } }, target: { identity: 'link "Edit" in page #2' } });
      expect(resolveStep(edit({ ordinal: 1 }), edits)).toMatchObject({ ok: true, event: { target: { ref: '@e7' } } });
    });

    it('an ordinal beyond the count fails; an ordinal other than 1 on a single match fails', () => {
      const r = resolveStep(edit({ ordinal: 3 }), edits);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.diff.message).toMatch(/has only 2 matches/);
      const one = resolveStep(click({ region: [{ role: 'banner' }], ordinal: 2 }), pricing);
      expect(one.ok).toBe(false);
      if (!one.ok) expect(one.diff.message).toMatch(/has only 1 match/);
      expect(resolveStep(click({ region: [{ role: 'banner' }], ordinal: 1 }), pricing)).toMatchObject({ ok: true });
    });

    it('an ordinal counts among what the region leaves: the full region + #n picks the identity with that #n, a short region may not', () => {
      const PLANS = [{ role: 'main' }, { role: 'region', name: 'Plans' }];
      const page = snap([
        { ref: '@a', role: 'button', name: 'Choose', region: [{ role: 'main' }] },
        { ref: '@b', role: 'button', name: 'Choose', region: PLANS },
        { ref: '@c', role: 'button', name: 'Choose', region: PLANS },
      ]);
      const choose = (locator: NonNullable<JourneyStep['locator']>) => resolveStep({ event: { kind: 'click' }, targetName: 'Choose', locator }, page);
      // the identity of @c is `button "Choose" in main > region "Plans" #2`; its full region + ordinal 2 picks it
      expect(choose({ region: PLANS, ordinal: 2 })).toMatchObject({ ok: true, target: { ref: '@c', identity: 'button "Choose" in main > region "Plans" #2' } });
      // a short region leaves all three, so ordinal 2 is a different element
      expect(choose({ region: [{ role: 'main' }], ordinal: 2 })).toMatchObject({ ok: true, target: { ref: '@b' } });
    });

    it('a missing name is "not found" and carries no candidates', () => {
      const r = resolveStep({ event: { kind: 'click' }, targetName: 'Nope', locator: { ordinal: 1 } }, pricing);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diff.message).toBe('step target "Nope" was not found on the page');
        expect(r.diff.candidates).toBeUndefined();
      }
    });

    it('locator.role overrides the link > button tier', () => {
      const both = snap([
        { ref: '@e1', role: 'link', name: 'Go', region: [] },
        { ref: '@e2', role: 'button', name: 'Go', region: [] },
      ]);
      expect(resolveStep({ event: { kind: 'click' }, targetName: 'Go' }, both)).toMatchObject({ event: { target: { ref: '@e1' } } });
      expect(resolveStep({ event: { kind: 'click' }, targetName: 'Go', locator: { role: 'button' } }, both)).toMatchObject({ event: { target: { ref: '@e2' } } });
      const none = resolveStep({ event: { kind: 'click' }, targetName: 'Go', locator: { role: 'tab' } }, both);
      expect(none.ok).toBe(false);
    });

    it('an element with no ancestry never satisfies a region locator', () => {
      const bare = snap([{ ref: '@e1', role: 'link', name: 'Go' }]);
      const r = resolveStep({ event: { kind: 'click' }, targetName: 'Go', locator: { region: [] } }, bare);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.diff.message).toMatch(/is not in page; it is in: unknown/);
      expect(resolveStep({ event: { kind: 'click' }, targetName: 'Go' }, bare)).toMatchObject({ ok: true });
    });

    it('describes a located action in plain words', () => {
      expect(describeAction(click({ region: [{ role: 'banner' }, { role: 'navigation', name: 'Main' }] }))).toBe('Click "For members" in banner > navigation "Main"');
      expect(describeAction(edit({ ordinal: 2 }))).toBe('Click "Edit" #2');
      expect(describeAction(click({ role: 'button' }))).toBe('Click "For members" (button)');
    });

    it('a step that already has a ref records the element it points at', () => {
      expect(resolveStep({ event: { kind: 'click', target: { ref: '@e5' } } }, pricing)).toMatchObject({ ok: true, target: { ref: '@e5', identity: 'link "For members" in contentinfo' } });
    });
  });
});
