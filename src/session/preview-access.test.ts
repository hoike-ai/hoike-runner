import { randomBytes } from 'node:crypto';
import { PNG } from 'pngjs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, secretForms, type Job, type JobEvent, type StepEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec, type ScreenshotImage } from '../core/driver.js';
import { AgentBrowserTimeoutError } from '../medium/browser/cli.js';
import { DidNotOpenError, HeadersUnsupportedError } from '../medium/browser/direct.js';
import { type SecretStore } from '../secrets/store.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';

// A journey on a protected preview: the runner looks up the secret the job names and gives it to the browser as a header for the preview's origin, once, before anything else is
// opened there. The value is then looked for in everything that comes out. The same in a real browser, with a second site beside the preview: `preview-access.integration.test.ts`.

const VALUE = `${randomBytes(9).toString('hex')}"&</${randomBytes(4).toString('hex')}`;
const SITE = 'https://acme-pr-7-team.vercel.app';
const leaked = (text: string): string[] => secretForms(VALUE).filter((f) => text.includes(f));

const spec: FixtureSpec = {
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'heading', name: 'Books' }] },
    { sig: 'echo', url: `${SITE}/echo`, elements: [{ ref: '@e1', role: 'heading', name: `Asked with ${VALUE}` }], text: [{ text: `x-vercel-protection-bypass: ${VALUE}`, region: [] }] },
    { sig: 'wall', url: 'https://vercel.com/sso-api?url=x', elements: [{ ref: '@e1', role: 'heading', name: 'Log in to Vercel' }] },
  ],
  transitions: [{ fromSig: 'home', eventKind: 'navigate', toSig: 'echo' }],
};

class Browser extends FixtureDriver {
  readonly opened: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = [];
  constructor(private readonly lands: string | Error = `${SITE}/`) { super(spec); }
  override async open(url: string): Promise<void> { this.opened.push({ url }); await super.open(url); }
  async openWithHeaders(url: string, headers: Readonly<Record<string, string>>): Promise<void> {
    this.opened.push({ url, headers });
    if (this.lands instanceof Error) throw this.lands;
    await super.open(this.lands);
  }
  async screenshot(): Promise<ScreenshotImage> { return { bytes: PNG.sync.write(new PNG({ width: 4, height: 4 })), contentType: 'image/png', width: 4, height: 4 }; }
}

const jobOf = (header = 'x-vercel-protection-bypass'): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: 'full', maxSeconds: 60,
  target: {
    product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE, 'https://api.acme.test'], refusedHosts: [],
    previewAccess: { origin: SITE, header, secret: 'preview_bypass' },
  },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE, 'https://api.acme.test']) }, browser: { device: 'Desktop' },
  work: {
    journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [],
    steps: [{ event: { kind: 'scroll' } }, { event: { kind: 'navigate', payload: '/echo' } }],
  },
} as unknown as Job);

describe('a journey on a protected preview', () => {
  const logs = [vi.spyOn(process.stderr, 'write'), vi.spyOn(process.stdout, 'write')];
  const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
  const logged = (): string => [...logs, ...consoles].flatMap((l) => l.mock.calls.map((c) => c.map(String).join(' '))).join('\n');
  afterEach(() => { expect(leaked(logged()), 'logs').toEqual([]); });
  afterAll(() => { for (const l of [...logs, ...consoles]) l.mockRestore(); });

  async function run(o: { secrets?: SecretStore; browser?: Browser; job?: Job } = {}) {
    const browser = o.browser ?? new Browser();
    let started = 0;
    const events: JobEvent[] = [];
    const pictures: number[] = [];
    const execute = makeExecutor({
      load: () => ({ load: 1, processors: 10 }),
      keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], secrets: o.secrets ?? storeFor([SITE], { preview_bypass: VALUE }),
      createDriver: () => { started++; return browser; },
    });
    await execute(o.job ?? jobOf(), {
      emit: async (e: JobEvent) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }),
      keepPicture: async (p: { step: number }) => { pictures.push(p.step); return { pictureId: `pic_${String(pictures.length)}`, sent: true }; },
    } as never);
    expect(leaked(JSON.stringify(events)), 'events').toEqual([]);
    return { browser, started, pictures, steps: events.filter((e): e is StepEvent => e.type === 'step'), finished: events.at(-1) as Extract<JobEvent, { type: 'finished' }> };
  }

  it('is opened first with the header, for the preview\'s origin alone, and asks Vercel for its cookie too', async () => {
    const { browser, finished } = await run();
    expect(finished.status, JSON.stringify(finished)).toBe('passed');
    const [blank, preview, ...rest] = browser.opened;
    expect(blank).toEqual({ url: 'about:blank' });
    expect(preview).toEqual({ url: `${SITE}/`, headers: { 'x-vercel-protection-bypass': VALUE, 'x-vercel-set-bypass-cookie': 'true' } });
    expect(rest.filter((x) => x.headers !== undefined)).toEqual([]);
    const other = await run({ job: jobOf('cf-access-client-secret') });
    expect(other.browser.opened[1]).toEqual({ url: `${SITE}/`, headers: { 'cf-access-client-secret': VALUE } });
  });

  it('keeps no picture of a page that shows the value, says so, and keeps the others', async () => {
    const { steps, pictures } = await run();
    expect(steps[0]!.picture).toMatchObject({ kept: 'pending' });
    expect(steps[1]!.picture).toEqual({ kept: 'none', reason: expect.stringContaining('the page shows the secret that opens this preview') });
    expect(pictures).toHaveLength(1);
    // The page really did show it.
    expect(JSON.stringify(steps[1])).toContain('[redacted]');
  });

  it('opens no browser without the secret, and gives the line that adds it', async () => {
    const { started, finished } = await run({ secrets: storeFor([SITE], { something_else: 'abcdefgh' }) });
    expect(started).toBe(0);
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'preview_protected', reason: expect.stringContaining('hoike-runner secrets set preview_bypass') } });
  });

  it('sends a secret kept to other sites nowhere else, and names this preview and the command that confirms it', async () => {
    const { started, finished } = await run({ secrets: storeFor([SITE], { preview_bypass: { value: VALUE, origins: ['https://staging.acme.test'] } }) });
    expect(started).toBe(0);
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'preview_protected', reason: expect.stringMatching(new RegExp(`${SITE}.*hoike-runner secrets confirm preview_bypass`)) } });
    expect((await run({ secrets: storeFor([SITE], { preview_bypass: { value: VALUE, origins: [SITE] } }) })).finished.status).toBe('passed');
  });

  it('refuses a value a header can\'t carry', async () => {
    const { started, finished } = await run({ secrets: storeFor([SITE], { preview_bypass: 'two words' }) });
    expect(started).toBe(0);
    expect(finished).toMatchObject({ summary: { error: 'preview_protected' } });
  });

  it('never blames the app when the sign-in page still answers, the browser can\'t send a header, or nothing opens', async () => {
    const end = async (lands: string | Error) => (await run({ browser: new Browser(lands) })).finished;
    expect(await end('https://vercel.com/sso-api?url=x')).toMatchObject({ status: 'error', summary: { error: 'preview_protected', reason: expect.stringContaining('current one') } });
    expect(await end(new HeadersUnsupportedError())).toMatchObject({ status: 'error', summary: { error: 'preview_protected', reason: expect.stringContaining('agent-browser') } });
    expect(await end(new DidNotOpenError(undefined))).toMatchObject({ status: 'error', summary: { error: 'app_unreachable', reason: `The preview ${SITE} did not open.` } });
  });

  it('says what stalled when it was not the preview, and why a preview did not open', async () => {
    const end = async (lands: Error) => (await run({ browser: new Browser(lands) })).finished.summary;
    const stalled = await end(new AgentBrowserTimeoutError('open', 30_000));
    expect(stalled.error).toBe('runner_error');
    expect(stalled.reason).toMatch(/^https:\/\/acme-pr-7-team\.vercel\.app\/? did not finish opening: no answer within 30 seconds\./);
    const refused = await end(new DidNotOpenError('net::ERR_CONNECTION_REFUSED'));
    expect(refused.error).toBe('app_unreachable');
    expect(refused.reason).toContain('did not open: nothing is listening there (net::ERR_CONNECTION_REFUSED).');
    expect((await end(new Error(`failed with ${VALUE}`))).reason).toContain('an error the runner did not expect');
  });
});
