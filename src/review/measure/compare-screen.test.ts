import { describe, expect, it } from 'vitest';
import { COMPARE_LIMITS } from '../../contract/compare.js';
import type { A11ySnapshot, BrowserDriver, ReviewCommand, ReviewCommandResult } from '../../core/driver.js';
import { layoutFrom, measureForCompare, type CompareDeps } from './compare-screen.js';

// A compare capture on a fake browser: the order things are done in, what is kept, and what each failure is called. What the page programs do in a page is
// `compare-screen.integration.test.ts`'s, in a real one.

const DEVICE = { width: 1280, height: 800, scale: 1, touch: false };
const SNAPSHOT: A11ySnapshot = { url: 'https://books.test/', sig: 's1', elements: [{ ref: 'e1', role: 'button', name: 'Save' }] };
const item = (over: object = {}) => ({ role: 'text', name: 'Books', box: { x: 0, y: 0, w: 100, h: 20 }, ...over });

interface Page { ready?: object; read?: object; bot?: boolean; fails?: (did: string) => Error | undefined; noEmulation?: boolean; wrote?: boolean }

function browser(page: Page = {}): { driver: BrowserDriver; did: string[] } {
  const did: string[] = [];
  const nameOf = (c: ReviewCommand): string => {
    if (c.kind !== 'eval') return c.kind;
    if (c.script.includes('return await prepare(')) return 'prepare';
    if (c.script.includes('return await measure(')) return 'measure';
    if (c.script.includes('c.release()')) return 'put back';
    if (c.script.includes('hcaptcha')) return 'bot check';
    return c.script.includes('scrollTo') ? `scroll ${/top:(\d+)/.exec(c.script)![1]!}` : 'hold';
  };
  const size = { viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 2_000 } };
  const answer = (name: string): ReviewCommandResult => {
    if (name === 'bot check') return { ok: true, value: JSON.stringify(page.bot === true ? { found: true, signal: 'element .h-captcha' } : { found: false }) };
    if (name === 'prepare') return { ok: true, value: { from: [0, 120], fonts: true, images: true, ...size, ...page.ready } };
    if (name === 'measure') return { ok: true, value: { settled: true, items: [item()], cut: false, partial: false, ...size, ...page.read } };
    if (name === 'screenshot') return { ok: true, image: { bytes: new Uint8Array([1]), contentType: 'image/png', width: 1280, height: 800 } };
    return { ok: true, value: true };
  };
  const driver = {
    open: async () => undefined, applyAuth: async () => undefined, dispatch: async () => undefined, close: async () => undefined,
    snapshot: async () => { did.push('snapshot'); return SNAPSHOT; },
    elementBoxes: async () => { did.push('boxes'); return { viewport: { width: 1280, height: 800 }, byRef: { e1: { role: 'button', name: 'Save', box: { x: 1, y: 2, width: 3, height: 4 } } } }; },
    beginObservation: async () => { did.push('watch'); },
    endObservation: async () => { did.push('watched'); return { console: [], network: [] }; },
    ...(page.noEmulation === true ? {} : { setEmulation: async (s: object) => { did.push(`emulate ${JSON.stringify(s)}`); return { applied: [], unsupported: [] }; } }),
    reviewBatch: async (commands: readonly ReviewCommand[]) => {
      const names = commands.map(nameOf);
      for (const n of names) {
        const err = page.fails?.(n);
        if (err !== undefined) throw err;
      }
      did.push(...names);
      return names.map(answer);
    },
  } as unknown as BrowserDriver;
  return { driver, did };
}
async function capture(page: Page = {}, deps: CompareDeps = {}) {
  const { driver, did } = browser(page);
  const judgeWrites = () => (page.wrote === true ? [{ method: 'POST', path: '/api/read', class: 'not-allowed' as const, blocked: true }] : []);
  const out = (await measureForCompare(driver, { device: DEVICE, snapshot: SNAPSHOT, judgeWrites }, { pauseMs: 0, ...deps }))!;
  return { out, did, gaps: out.gaps.map((g) => g.code) };
}

describe('a compare capture', () => {
  it('holds the page still before it keeps anything, takes the page from top to bottom, and puts it back', async () => {
    const { out, did, gaps } = await capture();
    const shot = (y: number): string[] => [`scroll ${String(y)}`, 'wait', 'hold', 'screenshot'];
    expect(did).toEqual(['bot check', 'watch', 'emulate {"reducedMotion":true}', 'prepare', 'measure', 'snapshot', 'boxes', ...shot(0), ...shot(720), ...shot(1200), 'put back', 'watched']);
    expect(gaps).toEqual([]);
    expect(out).toMatchObject({ layout: [item()], viewportHeight: 800, pageHeight: 2_000, elements: [{ identity: expect.stringContaining('Save') }] });
    expect(out.images.map((i) => [i.index, i.scrollY])).toEqual([[0, 0], [1, 720], [2, 1200]]);
  });

  it('takes up to 20 screenshots, or as many as the job says, and says when the page goes on', async () => {
    const long = { viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 40_000 } };
    const all = await capture({ read: long });
    expect(all.out.images).toHaveLength(COMPARE_LIMITS.segments);
    expect(all.gaps).toEqual(['page_cut']);
    expect((await capture({ read: long }, { segments: 5 })).out.images).toHaveLength(5);
    expect((await capture({ read: { ...long, doc: { w: 1280, h: 800 + 19 * 720 } } })).gaps).toEqual([]);
  });

  it('a page that never settles, or whose fonts or pictures never load, is a gap and is still captured', async () => {
    const { out, gaps } = await capture({ ready: { fonts: false, images: false }, read: { settled: false } });
    expect(gaps).toEqual(['not_settled', 'not_settled', 'not_settled']);
    expect([out.layout.length, out.images.length]).toEqual([1, 3]);
  });

  it('leaves the page moving when the job says so', async () => {
    expect((await capture({}, { freeze: false })).did.filter((d) => d.startsWith('emulate'))).toEqual([]);
  });

  it('says when it could not ask for reduced motion, and goes on', async () => {
    const { out, gaps } = await capture({ noEmulation: true });
    expect([gaps, out.images.length]).toEqual([['capture_failed'], 3]);
  });

  it('a list that was cut, or an answer that is no list, is a gap', async () => {
    expect((await capture({ read: { cut: true } })).gaps).toEqual(['layout_cut']);
    expect((await capture({ read: { partial: true } })).gaps).toEqual(['layout_cut']);
    const forged = await capture({ read: { items: [item({ parent: 5 })] } });
    expect([forged.gaps, forged.out.layout]).toEqual([['capture_failed'], []]);
  });

  it('touches nothing on a page that shows a bot check', async () => {
    const { out, did, gaps } = await capture({ bot: true });
    expect([did, gaps, out.images, out.layout]).toEqual([['bot check'], ['bot_check'], [], []]);
  });

  it('never throws: a failed command is a gap, and nothing more is asked of a browser that is gone', async () => {
    const some = await capture({ fails: (d) => (d === 'measure' ? new Error('no answer') : undefined) });
    expect([some.gaps, some.out.images.length, some.out.layout]).toEqual([['capture_failed'], 3, []]);
    const gone = await capture({ fails: (d) => (d === 'prepare' ? Object.assign(new Error('closed'), { name: 'BrowserClosedError' }) : undefined) });
    expect([gone.gaps, gone.did]).toEqual([['browser_closed'], ['bot check', 'watch', 'emulate {"reducedMotion":true}']]);
  });

  it('starts no screenshot after its own time, and still puts the page back', async () => {
    const { out, did, gaps } = await capture({}, { budgetMs: 0 });
    expect([out.images, gaps, did.includes('put back')]).toEqual([[], ['budget_exhausted'], true]);
  });

  it('reports what the page wrote while it was captured', async () => {
    const { out, gaps } = await capture({ wrote: true });
    expect([gaps, out.writes]).toEqual([['write_during_capture'], [expect.objectContaining({ path: '/api/read' })]]);
  });
});

describe('the layout list as it is kept', () => {
  const limits = { items: 100, bytes: COMPARE_LIMITS.layoutBytes };

  it('has its text scrubbed and cut', () => {
    const { layout } = layoutFrom([item({ name: 'Write to ann@example.com', heading: 'Call (843) 555-0123', landmark: { role: 'main', name: 'x'.repeat(600) } })], limits)!;
    expect(layout[0]).toMatchObject({ name: 'Write to [email]', heading: 'Call [phone]' });
    expect(layout[0]!.landmark!.name!.length).toBeLessThanOrEqual(COMPARE_LIMITS.nameChars);
  });

  it('is cut from the end by items and by bytes, so what is left still has its parents', () => {
    const many = Array.from({ length: 200 }, (_, i) => item(i === 0 ? {} : { parent: i - 1 }));
    expect(layoutFrom(many, limits)).toMatchObject({ cut: true, layout: { length: 100 } });
    const small = layoutFrom(many.slice(0, 50), { items: 100, bytes: 1_000 })!;
    expect(small.cut).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(small.layout))).toBeLessThanOrEqual(1_000);
    expect(layoutFrom(many.slice(0, 50), limits)).toMatchObject({ cut: false, layout: { length: 50 } });
  });
});
