import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type Job, type JobEvent, type StepEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult, type ScreenshotImage } from '../core/driver.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';

// A job whose capture is `compare`, from the job to its events, on a fake browser.

const SITE = 'https://books.test';
const VALUE = randomBytes(12).toString('hex');
const image = (): ScreenshotImage => ({ bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png', width: 1280, height: 800 });
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }] },
    { sig: 'a', url: `${SITE}/a`, elements: [{ ref: 'e1', role: 'alert', name: 'Something went wrong' }] },
  ],
  transitions: [{ fromSig: 'home', eventKind: 'navigate', toSig: 'a' }],
};

class Browser extends FixtureDriver {
  constructor(private readonly shows = '', private readonly readable = true) { super(spec); }
  /** What the browser draws: the check for the secret reads this, and no script's answer. */
  override async shownText(): Promise<string[]> { if (!this.readable) throw new Error('no answer'); return [`Asked with ${this.shows}`]; }
  async screenshot(): Promise<ScreenshotImage> { return image(); }
  async openWithHeaders(url: string): Promise<void> { await super.open(url); }
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    const size = { viewport: { w: 1280, h: 800 }, doc: { w: 1280, h: 1_500 } };
    return commands.map((c): ReviewCommandResult => {
      if (c.kind !== 'eval') return c.kind === 'screenshot' ? { ok: true, image: image() } : { ok: true };
      if (c.script.includes('return await prepare(')) return { ok: true, value: { from: [0, 0], fonts: true, images: true, ...size } };
      if (c.script.includes('return await measure(')) return { ok: true, value: { settled: true, items: [{ role: 'text', name: `Asked with ${this.shows}`, box: { x: 0, y: 0, w: 9, h: 9 } }], cut: false, partial: false, ...size } };
      return { ok: true, value: null };
    });
  }
}

const jobOf = (over: { kind?: 'journey' | 'sweep'; steps?: unknown[]; locked?: boolean; compare?: object } = {}): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: over.kind ?? 'sweep', capture: 'compare', maxSeconds: 60, ...(over.compare !== undefined ? { compare: over.compare } : {}),
  target: {
    product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [],
    ...(over.locked === true ? { previewAccess: { origin: SITE, header: 'x-vercel-protection-bypass', secret: 'preview_bypass' } } : {}),
  },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: {
    journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [],
    steps: over.steps ?? [{ event: { kind: 'navigate', payload: '/a' }, checks: [{ kind: 'text', contains: 'not there' }] }, { event: { kind: 'scroll' } }],
  },
} as unknown as Job);

async function run(job: Job, browser = new Browser()) {
  const events: JobEvent[] = [];
  let kept = 0;
  const execute = makeExecutor({ keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], secrets: storeFor([SITE], { preview_bypass: VALUE }), createDriver: () => browser });
  await execute(job, { emit: async (e: JobEvent) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }), keepPicture: async () => ({ pictureId: `pic_${String(++kept)}`, sent: true }) } as never);
  for (const e of events) expect(acceptEvent(JSON.parse(JSON.stringify(e)))).toMatchObject({ ok: true });
  return { events, steps: events.filter((e): e is StepEvent => e.type === 'step'), finished: events.at(-1) as Extract<JobEvent, { type: 'finished' }> };
}

describe('a job whose capture is compare', () => {
  it('measures the page after every step, the same screen twice too, and judges nothing', async () => {
    for (const kind of ['sweep', 'journey'] as const) {
      const { steps, finished } = await run(jobOf({ kind }));
      expect(finished, JSON.stringify(steps)).toMatchObject({ status: 'passed', summary: { steps: 2, failed: false } });
      for (const s of steps) {
        expect(s).toMatchObject({ status: 'pass', checks: [], screenChecks: [], measurement: { layout: [{ role: 'text' }], gaps: [], segments: [{ scrollY: 0 }, { scrollY: 700 }] } });
        expect(s.picture).toBeUndefined();
        expect(s.measurement!.bundle).toBeUndefined();
      }
    }
  });

  it('takes no more screenshots than the job says', async () => {
    const { steps } = await run(jobOf({ compare: { segments: 1 } }));
    expect(steps[0]!.measurement).toMatchObject({ segments: [{ scrollY: 0 }], gaps: [{ code: 'page_cut' }] });
  });

  it('ends where its path breaks, with a picture of it and no measurement', async () => {
    const { events, steps, finished } = await run(jobOf({ steps: [{ event: { kind: 'click' }, targetName: 'Nobody has this' }, { event: { kind: 'scroll' } }] }));
    expect(finished).toMatchObject({ status: 'error', summary: { brokenAtStep: 0 } });
    expect(steps).toHaveLength(1);
    expect([steps[0]!.picture?.kept, steps[0]!.measurement]).toEqual(['pending', undefined]);
    expect(events.at(-2)).toMatchObject({ type: 'picture', step: 0, picture: { kept: 'stored' } });
  }, 30_000);
});

describe('a compare sweep on a protected preview', () => {
  it('opens it, and keeps its screenshots', async () => {
    const { steps, finished } = await run(jobOf({ locked: true }));
    expect(finished.status).toBe('passed');
    expect(steps[0]!.measurement!.segments).toHaveLength(2);
  });

  it('keeps no screenshot of a page that shows the secret, says so, and takes it out of the layout list', async () => {
    const { events, steps } = await run(jobOf({ locked: true }), new Browser(VALUE));
    expect(steps[0]!.measurement!.segments).toEqual([]);
    expect(steps[0]!.measurement!.gaps.map((g) => g.detail).join()).toContain('the page shows the secret that opens this preview');
    expect(steps[0]!.measurement!.layout![0]!.name).toBe('Asked with [redacted]');
    expect(JSON.stringify(events)).not.toContain(VALUE);
  });

  it('keeps no screenshot of a page whose text can’t be read', async () => {
    const { steps } = await run(jobOf({ locked: true }), new Browser('', false));
    expect(steps[0]!.measurement!.segments).toEqual([]);
    expect(steps[0]!.measurement!.gaps.map((g) => g.detail).join()).toContain('could not tell whether the page shows the secret that opens this preview');
  });
});
