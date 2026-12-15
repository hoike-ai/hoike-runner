import { describe, it, expect } from 'vitest';
import { findArgs, isFindTarget, parseTarget, selectorExpression, selectorTarget } from './target-ref.js';

describe('selector targets', () => {
  it('parses a ref, a bare CSS selector and each semantic locator', () => {
    expect(parseTarget('@e12')).toEqual({ kind: 'ref', value: '@e12' });
    expect(parseTarget('#save-button')).toEqual({ kind: 'css', value: '#save-button' });
    expect(parseTarget("button[data-x='a:b']")).toEqual({ kind: 'css', value: "button[data-x='a:b']" });
    expect(parseTarget('sel:label:Title')).toEqual({ kind: 'label', value: 'Title' });
    expect(parseTarget('sel:text.exact:Save: now')).toEqual({ kind: 'text', value: 'Save: now', exact: true });
    expect(parseTarget('sel:placeholder:Your nickname')).toEqual({ kind: 'placeholder', value: 'Your nickname' });
    expect(parseTarget('sel:testid:go-btn')).toEqual({ kind: 'testid', value: 'go-btn' });
    expect(parseTarget('sel:role:button:More options')).toEqual({ kind: 'role', value: 'button', name: 'More options' });
    expect(parseTarget('sel:role:button')).toEqual({ kind: 'role', value: 'button' });
    expect(parseTarget('sel:nonsense:x')).toEqual({ kind: 'css', value: 'sel:nonsense:x' });
  });

  it('selectorTarget and parseTarget round-trip', () => {
    for (const [kind, value, opts] of [
      ['label', 'Title', {}], ['text', 'Save: now', { exact: true }], ['testid', 'x', {}], ['role', 'button', { name: 'More: options' }], ['css', '.a > .b', {}],
    ] as const) {
      const parsed = parseTarget(selectorTarget(kind, value, opts));
      expect(parsed.kind).toBe(kind);
      expect(parsed.value).toBe(value);
      expect(parsed.name).toBe((opts as { name?: string }).name);
    }
    expect(parseTarget(selectorTarget('css', '@e3')).kind).toBe('css'); // a CSS selector that looks like a ref stays CSS
  });

  it('knows which targets use find, and builds its arguments', () => {
    expect(isFindTarget(parseTarget('@e1'))).toBe(false);
    expect(isFindTarget(parseTarget('#a'))).toBe(false);
    expect(isFindTarget(parseTarget('sel:label:Title'))).toBe(true);
    expect(findArgs(parseTarget('sel:label:Title'), 'fill', 'hello')).toEqual(['find', 'label', 'Title', 'fill', 'hello']);
    expect(findArgs(parseTarget('sel:role:button:More options'), 'click')).toEqual(['find', 'role', 'button', 'click', '--name', 'More options']);
    expect(findArgs(parseTarget('sel:text.exact:Go'), 'hover')).toEqual(['find', 'text', 'Go', 'hover', '--exact']);
  });

  it('writes a locator out as a selector for the places find cannot be used', () => {
    const sel = (ref: string) => selectorExpression(parseTarget(ref));
    expect(sel('#a')).toBe('#a');
    expect(sel('@e3')).toBe('@e3');
    expect(sel('sel:testid:go-btn')).toBe('[data-testid="go-btn"]');
    expect(sel('sel:placeholder:Your "nick"')).toBe('[placeholder*="Your \\"nick\\""]');
    expect(sel('sel:title.exact:Close')).toBe('[title="Close"]');
    expect(sel('sel:text:Save')).toBe('xpath=(//*[text()[contains(normalize-space(.), "Save")]])[1]');
    expect(sel('sel:text.exact:Save')).toBe('xpath=(//*[text()[normalize-space(.)="Save"]])[1]');
    expect(sel('sel:text:It\'s "fine"')).toContain('concat("It\'s ", \'"\', "fine", \'"\', "")');
    expect(sel('sel:label:Title')).toContain('//label[contains(normalize-space(.), "Title")]//*[self::input');
    expect(sel('sel:role:button:Go')).toBeUndefined();
  });
});
