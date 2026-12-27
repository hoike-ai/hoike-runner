import { describe, expect, it } from 'vitest';
import { makeFingerprinter } from './fingerprint.js';
import { stepObservations } from './step-observations.js';

// What the step engine and the browser layer already saw becomes observations beside the bundle's.

const ctx = { fingerprint: makeFingerprinter({ productId: 'd', screenKey: 's', deviceClass: 'phone' }), version: 'hoike-measure@abcd1234' };

describe('stepObservations', () => {
  it('records a native dialog as a signal with the answer, and a write on open as a failure', () => {
    const o = stepObservations({ nativeDialogs: [{ type: 'confirm', message: 'Delete 3 items?', answer: 'dismiss' }], writesOnOpen: [{ method: 'POST', path: '/api/studies', why: 'creates a study' }] }, ctx);
    expect(o.find((x) => x.check === 'hk:native-dialog')).toMatchObject({ outcome: 'signal', value: { type: 'confirm', answer: 'dismiss', message: 'Delete 3 items?' }, implements: ['nn10:H4'] });
    expect(o.find((x) => x.check === 'hk:write-on-open')).toMatchObject({ outcome: 'fail', value: { method: 'POST', path: '/api/studies' }, implements: ['nn10:H3', 'nn10:H5'] });
    expect(o.find((x) => x.check === 'hk:write-on-open')!.summary).toMatch(/creates a study/);
  });

  it('lists console errors and failed requests once each, leaves warnings out, and caps them at ten', () => {
    const o = stepObservations({
      console: [{ level: 'error', text: 'Uncaught TypeError: x is undefined' }, { level: 'error', text: 'Uncaught TypeError: x is undefined' }, { level: 'warning', text: 'deprecated' }, { level: 'pageerror', text: 'boom' }],
      network: [{ method: 'GET', url: 'https://app.test/api/x?token=abc123secretvalue', status: 500, startMs: 1, failed: true }, { method: 'GET', url: 'https://app.test/ok', status: 200, startMs: 2, failed: false }],
    }, ctx);
    const c = o.filter((x) => x.check === 'hk:console');
    expect(c).toHaveLength(3);
    expect(c.map((x) => (x.value as { kind: string }).kind)).toEqual(['error', 'pageerror', 'failed-request']);
    expect(JSON.stringify(c)).not.toMatch(/abc123secretvalue/);
    const many = stepObservations({ console: Array.from({ length: 30 }, (_, i) => ({ level: 'error' as const, text: `error ${String(i)}` })) }, ctx);
    expect(many).toHaveLength(10);
  });

  it('scrubs e-mail addresses out of a dialog message, and makes nothing from nothing', () => {
    const o = stepObservations({ nativeDialogs: [{ type: 'alert', message: 'Sent to sam@example.com', answer: 'none' }] }, ctx);
    expect(JSON.stringify(o)).not.toMatch(/sam@example.com/);
    expect(stepObservations({}, ctx)).toEqual([]);
    for (const x of o) expect(x.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
});
