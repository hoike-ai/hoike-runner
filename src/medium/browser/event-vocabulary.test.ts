import { describe, it, expect } from 'vitest';
import { eventToArgv, UnsupportedEventError } from './event-vocabulary.js';

describe('eventToArgv', () => {
  it('maps click to [click, ref]', () => {
    expect(eventToArgv({ kind: 'click', target: { ref: '@e2' } })).toEqual(['click', '@e2']);
  });
  it('maps type to [type, ref, text]', () => {
    expect(eventToArgv({ kind: 'type', target: { ref: '@e3' }, payload: 'hello' })).toEqual(['type', '@e3', 'hello']);
  });
  it('maps fill, press, hover, scroll, navigate, back', () => {
    expect(eventToArgv({ kind: 'fill', target: { ref: '@e1' }, payload: 'x' })).toEqual(['fill', '@e1', 'x']);
    expect(eventToArgv({ kind: 'press', payload: 'Enter' })).toEqual(['press', 'Enter']);
    expect(eventToArgv({ kind: 'hover', target: { ref: '@e1' } })).toEqual(['hover', '@e1']);
    expect(eventToArgv({ kind: 'scroll', payload: 'down' })).toEqual(['scroll', 'down']);
    expect(eventToArgv({ kind: 'navigate', payload: 'https://x.test' })).toEqual(['open', 'https://x.test']);
    expect(eventToArgv({ kind: 'back' })).toEqual(['back']);
  });
  it('text that starts with a dash can’t be taken for a flag', () => {
    expect(eventToArgv({ kind: 'fill', target: { ref: '@e1' }, payload: '--smooth-scrolling' })).toEqual(['fill', '@e1', '--', '--smooth-scrolling']);
    expect(eventToArgv({ kind: 'type', target: { ref: '@e1' }, payload: '-5' })).toEqual(['type', '@e1', '--', '-5']);
    expect(eventToArgv({ kind: 'select', target: { ref: '@e1' }, payload: ['a', '-none-'] })).toEqual(['select', '@e1', '--', 'a', '-none-']);
  });
  it('maps select with multiple values', () => {
    expect(eventToArgv({ kind: 'select', target: { ref: '@e1' }, payload: ['a', 'b'] })).toEqual(['select', '@e1', 'a', 'b']);
  });
  it('throws when a ref-target event has no target', () => {
    expect(() => eventToArgv({ kind: 'click' })).toThrow(UnsupportedEventError);
  });
  it('throws on an unsupported kind', () => {
    expect(() => eventToArgv({ kind: 'systemEvent' })).toThrow(UnsupportedEventError);
  });
  it('eventToArgv maps check and uncheck and refuses setDate and wait', () => {
    expect(eventToArgv({ kind: 'check', target: { ref: '@e4' } })).toEqual(['check', '@e4']);
    expect(eventToArgv({ kind: 'uncheck', target: { ref: '@e4' } })).toEqual(['uncheck', '@e4']);
    expect(() => eventToArgv({ kind: 'check' })).toThrow(UnsupportedEventError);
    // A date field is several segments, and a wait is Hoʻike-side polling: neither is one agent-browser command.
    expect(() => eventToArgv({ kind: 'setDate', target: { ref: '@e15' }, payload: '2026-12-01' })).toThrow(/setDateField/);
    expect(() => eventToArgv({ kind: 'wait' })).toThrow(/Hoʻike-side wait/);
    expect(() => eventToArgv({ kind: 'setDate' })).toThrow(UnsupportedEventError);
  });

  it('aims a step by CSS selector or semantic locator', () => {
    expect(eventToArgv({ kind: 'click', target: { ref: '#save' } })).toEqual(['click', '#save']);
    expect(eventToArgv({ kind: 'fill', target: { ref: 'input[name=title]' }, payload: 'x' })).toEqual(['fill', 'input[name=title]', 'x']);
    expect(eventToArgv({ kind: 'select', target: { ref: '#cadence' }, payload: 'Weekly' })).toEqual(['select', '#cadence', 'Weekly']);
    expect(eventToArgv({ kind: 'click', target: { ref: 'sel:text:Open dialog' } })).toEqual(['find', 'text', 'Open dialog', 'click']);
    expect(eventToArgv({ kind: 'fill', target: { ref: 'sel:label:Title' }, payload: 'Chapter 3-4' })).toEqual(['find', 'label', 'Title', 'fill', 'Chapter 3-4']);
    expect(eventToArgv({ kind: 'type', target: { ref: 'sel:placeholder:Your nickname' }, payload: 'ab' })).toEqual(['find', 'placeholder', 'Your nickname', 'type', 'ab']);
    expect(eventToArgv({ kind: 'check', target: { ref: 'sel:role:checkbox:Remind me' } })).toEqual(['find', 'role', 'checkbox', 'check', '--name', 'Remind me']);
    expect(eventToArgv({ kind: 'hover', target: { ref: 'sel:testid:go-btn' } })).toEqual(['find', 'testid', 'go-btn', 'hover']);
    // `find` cannot select an option: use a ref or a CSS selector.
    expect(() => eventToArgv({ kind: 'select', target: { ref: 'sel:label:Cadence' }, payload: 'Weekly' })).toThrow(/use a ref or a CSS selector/);
  });
});
