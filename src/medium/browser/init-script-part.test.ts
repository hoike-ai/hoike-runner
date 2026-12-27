import { describe, it, expect } from 'vitest';
import { staticInitScriptPart, type InitScriptContext, type InitScriptPart } from './init-script-part.js';

const ctx: InitScriptContext = { role: 'leader', readOnly: true, deviceClass: 'phone', origins: ['https://staging.example.test'] };

describe('InitScriptPart', () => {
  it('a static part says its name, version, order and script, and applies everywhere by default', () => {
    const p = staticInitScriptPart({ name: 'dialog-shim', version: '3', order: 10, source: '(function(){})();' });
    expect(p).toMatchObject({ name: 'dialog-shim', version: '3', order: 10 });
    expect(p.source(ctx)).toBe('(function(){})();');
    expect(p.appliesTo(ctx)).toBe(true);
    expect(p.consolePrefix).toBeUndefined();
    expect(p.readLine).toBeUndefined();
  });

  it('a part with a console marker reads its lines back, and a line it cannot read is undefined', () => {
    const p = staticInitScriptPart({ name: 'dialog', source: '', consolePrefix: '[hoike-dialog] ' });
    expect(p.consolePrefix).toBe('[hoike-dialog] ');
    expect(p.readLine?.('{"type":"confirm","answer":"dismiss"}')).toEqual({ part: 'dialog', kind: 'dialog', data: { type: 'confirm', answer: 'dismiss' } });
    expect(p.readLine?.('not json')).toBeUndefined();
  });

  it('a part can choose its browsers, and parts sort by order into an assembly', () => {
    const guard = staticInitScriptPart({ name: 'request-guard', order: 0, source: 'g', appliesTo: (c) => c.readOnly });
    const vitals = staticInitScriptPart({ name: 'web-vitals', order: 20, source: 'v' });
    const shim = staticInitScriptPart({ name: 'dialog-shim', order: 10, source: 's' });
    const parts: InitScriptPart[] = [vitals, shim, guard];
    const assemble = (c: InitScriptContext): string => parts.filter((p) => p.appliesTo(c)).sort((a, b) => a.order - b.order).map((p) => p.source(c)).join('\n');
    expect(assemble(ctx)).toBe('g\ns\nv');
    expect(assemble({ ...ctx, readOnly: false })).toBe('s\nv'); // no guard for a browser that may write
  });
});
