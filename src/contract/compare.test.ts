import { describe, expect, it } from 'vitest';
import type { LookupAll } from '../net/public-address.js';
import { COMPARE_LIMITS, CONTRACT_VERSION, acceptEvent, acceptJob, readOnlyRules, type LayoutItem } from './index.js';

// What a compare capture's job may ask for, and what its steps may answer.

const SITE = 'https://books.test';
const lookup: LookupAll = async () => [{ address: '93.184.216.34', family: 4 }];
type Raw = Record<string, any>; // a message as it arrives: not yet checked

const answer = async (change: (j: Raw) => void = () => undefined): Promise<string> => {
  const j: Raw = {
    contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1', kind: 'sweep', capture: 'compare', maxSeconds: 600,
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'preview', kind: 'tested' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j1', name: 'Books', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [], steps: [{ event: { kind: 'navigate', payload: '/books' } }] },
  };
  change(j);
  const r = await acceptJob(j, { keyType: 'customer', lookup });
  return r.ok ? 'ok' : r.code;
};

describe('a compare capture\'s job', () => {
  it('is a journey or a sweep, with its limits or without', async () => {
    expect(await answer()).toBe('ok');
    expect(await answer((j) => { j.kind = 'journey'; })).toBe('ok');
    expect(await answer((j) => { j.compare = { segments: 20, layoutItems: 3_000, freeze: false }; })).toBe('ok');
    expect(await answer((j) => { j.kind = 'crawl'; j.work = { role: 'anonymous', startUrls: [SITE], stopWhenFull: true, checks: [] }; })).toBe('invalid');
  });

  it('asks for no more than the limits, and for nothing nobody knows', async () => {
    for (const compare of [{ segments: 21 }, { segments: 0 }, { layoutItems: 3_001 }, { wait: 1 }]) expect(await answer((j) => { j.compare = compare; }), JSON.stringify(compare)).toBe('invalid');
    expect(await answer((j) => { j.kind = 'journey'; j.capture = 'full'; j.compare = {}; })).toBe('invalid');
  });

  it('never writes', async () => {
    for (const kind of ['sweep', 'journey']) for (const writes of ['scoped', 'open']) expect(await answer((j) => { j.kind = kind; j.safety.writes = writes; }), `${kind} ${writes}`).toBe('writes_not_allowed');
  });

  it('opens a protected preview, which a review does not',async () => {
    const locked = (kind: string, capture: string) => answer((j) => { j.kind = kind; j.capture = capture; j.target.previewAccess = { origin: SITE, header: 'x-vercel-protection-bypass', secret: 'preview_bypass' }; });
    expect([await locked('sweep', 'compare'), await locked('journey', 'compare'), await locked('journey', 'full')]).toEqual(['ok', 'ok', 'ok']);
    expect(await locked('journey', 'review')).toBe('invalid');
  });
});

describe('a compare capture\'s measurement', () => {
  const item = (over: Partial<LayoutItem> = {}): LayoutItem => ({ role: 'text', box: { x: 0, y: 0, w: 10, h: 10 }, ...over });
  const segments = (n: number) => Array.from({ length: n }, (_, index) => ({ index, scrollY: index * 700, pictureId: `shot_${String(index)}` }));
  const taken = (over: Raw): boolean => acceptEvent({
    contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'step', step: 0, status: 'pass', action: 'Open', diffs: [], checks: [], screenChecks: [], writes: [], times: { started: 1, judged: 2, ended: 3 },
    measurement: { device: { width: 1280, height: 800, scale: 1, touch: false }, elements: [], segments: segments(1), viewportHeight: 800, pageHeight: 800, gaps: [], timings: {}, ...over },
  }).ok;

  it('has a layout list whose items come after the ones they are in', () => {
    expect(taken({ layout: [item({ role: 'main', name: 'Books' }), item({ parent: 0, landmark: { role: 'main', name: 'Books' }, heading: 'New', lines: 2, pinned: 'sticky' })] })).toBe(true);
    expect(taken({ layout: [item({ parent: 0 })] })).toBe(false);
    expect(taken({ layout: [item(), item({ parent: 2 }), item()] })).toBe(false);
    expect(taken({ layout: [{ ...item(), value: 'typed' }] })).toBe(false);
  });

  it('has at most 3,000 items, and a name no longer than its limit', () => {
    expect(taken({ layout: Array.from({ length: COMPARE_LIMITS.layoutItems }, () => item()) })).toBe(true);
    expect(taken({ layout: Array.from({ length: COMPARE_LIMITS.layoutItems + 1 }, () => item()) })).toBe(false);
    expect(taken({ layout: [item({ name: 'x'.repeat(COMPARE_LIMITS.nameChars + 1) })] })).toBe(false);
  });

  it('has up to 20 screenshots; a review capture, which has no layout list, keeps to 8', () => {
    expect([taken({ segments: segments(8) }), taken({ segments: segments(9) })]).toEqual([true, false]);
    expect([taken({ layout: [], segments: segments(20) }), taken({ layout: [], segments: segments(21) })]).toEqual([true, false]);
  });
});
