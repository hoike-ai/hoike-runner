import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, type ClaimResponse, type Job, type JobEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { KeyRefused } from '../serve/client.js';
import { writeKeyFile } from '../setup/files.js';
import { startRunner, type Served, type StartDeps } from './start.js';

// One runner serving two products, from two Hoʻikes, in one process: each product has its own claim loop, key and app, and a job sees only its own product's secrets, whichever
// loop claimed it. A fixture browser stands in for Chrome; every key and secret is made up here, at run time.

const keyOf = (name: string): string => `hoike_rnk_${name}${randomBytes(8).toString('hex')}`;
const SHOP_PASSWORD = `pw-${randomBytes(8).toString('hex')}`;
const BLOG_PASSWORD = `pw-${randomBytes(8).toString('hex')}`;
const SITE = 'https://books.test';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'two-products-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** A wait that gives timers their turn: the heartbeat loop waits beside the claim loops, and an instant one would never let them go on. */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 1));

const spec: FixtureSpec = {
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'login', url: `${SITE}/login`, elements: [{ ref: '@e1', role: 'textbox', name: 'Password' }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'login' }],
  results: { 'attr @e1 type': 'password' },
};

/** A journey for `product` that types the secret `name` into the password box. */
const jobOf = (n: number, product: string, name: string): Extract<ClaimResponse, { status: 'job' }> => ({
  status: 'job', heartbeatSeconds: 15, leaseExpiresAt: Date.now() + 60_000,
  job: {
    contract: CONTRACT_VERSION, jobId: `job${String(n)}`, leaseId: `lease${String(n)}`, kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: product }, environment: { id: 'e', name: 's', kind: 'tested' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], productionHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' }, secrets: [name],
    work: {
      journeyId: 'j', name: 'type it', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [],
      steps: [{ event: { kind: 'navigate', payload: '/login' } }, { event: { kind: 'fill', payload: `{{secret.${name}}}` }, targetName: 'Password' }],
    },
  } as unknown as Job,
});

describe('one runner, two products', () => {
  it('runs each product’s job with its own secrets only, and never types one product’s secret for the other', async () => {
    const dir = join(home, 'config', 'hoike-runner');
    const products: Served[] = [
      { name: 'shop', hoike: 'https://hoike.example.com', app: 'http://localhost:3000', keyFile: join(dir, 'keys', 'shop.key'), place: 'hoike.example.com--shop' },
      { name: 'blog', hoike: 'http://localhost:8080', app: 'http://localhost:4000', keyFile: join(dir, 'keys', 'blog.key'), place: 'localhost_8080--blog' },
    ];
    const keys = { shop: keyOf('shop'), blog: keyOf('blog') };
    writeKeyFile(products[0]!.keyFile, keys.shop);
    writeKeyFile(products[1]!.keyFile, keys.blog);
    // Each secret is bound to its own product, as `hoike-runner secrets set` records it.
    const secretsFile = join(home, 'secrets.json');
    writeFileSync(secretsFile, JSON.stringify({ shop_password: { value: SHOP_PASSWORD, products: ['prd_shop'] }, blog_password: { value: BLOG_PASSWORD, products: ['prd_blog'] } }), { mode: 0o600 });

    const typed: EngineEvent[] = [];
    const events: Record<string, JobEvent[]> = { shop: [], blog: [] };
    const asked: Record<string, string[]> = { shop: [], blog: [] };
    const said: string[] = [];
    const abort = new AbortController();
    // shop's job types shop's secret. blog's first job asks for shop's secret (it must not get it), its second for its own.
    const jobs: Record<string, Array<Extract<ClaimResponse, { status: 'job' }>>> = {
      shop: [jobOf(1, 'prd_shop', 'shop_password')],
      blog: [jobOf(2, 'prd_blog', 'shop_password'), jobOf(3, 'prd_blog', 'blog_password')],
    };
    const finished = (): number => Object.values(events).flat().filter((e) => e.type === 'finished').length;
    const env: NodeJS.ProcessEnv = { PATH: '/bin', HOIKE_SECRETS_FILE: secretsFile, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), HOIKE_RUNNER_CONCURRENCY: '2' };
    const deps: StartDeps = {
      argv: [], env, version: '0.1.0', nodeVersion: '22.1.0', products, log: (l) => said.push(l), signal: abort.signal,
      machine: { platform: 'darwin', env, home, isProgram: (p) => p.includes('Google Chrome'), versionOf: async () => 'agent-browser 0.27.0' },
      check: async () => ({ ok: true }), sleep: tick,
      executor: {
        createDriver: () => { const d = new FixtureDriver(spec); const real = d.dispatch.bind(d); d.dispatch = async (e) => { typed.push(e); await real(e); }; return d; },
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
      client: (options) => {
        const name = options.config.url.includes('8080') ? 'blog' : 'shop';
        asked[name]!.push(options.config.key);
        return {
          claim: async (_req, signal) => {
            const next = jobs[name]!.shift();
            if (next !== undefined) return next;
            if (finished() >= 3) { abort.abort(); throw new KeyRefused(401); }
            await new Promise((r) => { const t = setTimeout(r, 5); signal?.addEventListener('abort', () => { clearTimeout(t); r(undefined); }); });
            return { status: 'none' };
          },
          heartbeat: async (held) => ({ jobs: held.map((h) => ({ ...h, state: 'active' as const })) }),
          events: async (_lease, sent) => { events[name]!.push(...sent); return { accepted: sent.length, repeated: 0, state: 'active' as const }; },
        };
      },
    };
    expect(await startRunner(deps)).toBe(0);
    // Each loop used its own product's key against its own Hoʻike.
    expect(asked).toEqual({ shop: [keys.shop], blog: [keys.blog] });
    const status = (name: string, jobId: string) => (events[name]!.find((e) => e.type === 'finished' && e.jobId === jobId) as Extract<JobEvent, { type: 'finished' }> | undefined);
    expect(status('shop', 'job1')?.status).toBe('passed');
    expect(status('blog', 'job2')).toMatchObject({ status: 'error', summary: { error: 'missing_secrets' } });
    expect(status('blog', 'job3')?.status).toBe('passed');
    const fills = typed.filter((e) => e.kind === 'fill').map((e) => e.payload);
    expect(fills.sort()).toEqual([SHOP_PASSWORD, BLOG_PASSWORD].sort());
    // What blog's Hoʻike was sent holds no value of shop's secret, and the other way round.
    expect(JSON.stringify(events.blog)).not.toContain(SHOP_PASSWORD);
    expect(JSON.stringify(events.shop)).not.toContain(BLOG_PASSWORD);
    // Every line says which product it is about, and no line holds a key.
    expect(said.some((l) => l.startsWith('[shop] Connected to https://hoike.example.com'))).toBe(true);
    expect(said.some((l) => l.startsWith('[blog] Connected to http://localhost:8080'))).toBe(true);
    expect(said.join('\n')).not.toContain('hoike_rnk_');
  });

  it('a product whose key is refused stops alone; the other goes on', async () => {
    const dir = join(home, 'config', 'hoike-runner');
    const products: Served[] = [
      { name: 'shop', hoike: 'https://hoike.example.com', app: 'http://localhost:3000', keyFile: join(dir, 'keys', 'shop.key') },
      { name: 'blog', hoike: 'https://hoike.example.com', app: 'http://localhost:4000', keyFile: join(dir, 'keys', 'blog.key') },
    ];
    writeKeyFile(products[0]!.keyFile, keyOf('shop'));
    writeKeyFile(products[1]!.keyFile, keyOf('blog'));
    const said: string[] = [];
    const abort = new AbortController();
    let blogClaims = 0;
    const env: NodeJS.ProcessEnv = { PATH: '/bin', HOME: home };
    const code = await startRunner({
      argv: [], env, version: '0.1.0', nodeVersion: '22.1.0', products, log: (l) => said.push(l), signal: abort.signal,
      machine: { platform: 'darwin', env, home, isProgram: (p) => p.includes('Google Chrome'), versionOf: async () => 'agent-browser 0.27.0' },
      check: async () => ({ ok: true }), sleep: tick,
      client: (options) => ({
        claim: async () => {
          if (options.app.port === '3000') throw new KeyRefused(401);
          if (++blogClaims === 5) abort.abort();
          await new Promise((r) => setTimeout(r, 1));
          return { status: 'none' };
        },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' as const }),
      }),
    });
    expect(code).toBe(0);
    expect(blogClaims).toBeGreaterThanOrEqual(5);
    expect(said.filter((l) => l.startsWith('[shop] Hoʻike refused this product’s runner key'))).toHaveLength(1);
  });

  it('a product with no key file is left out, with a line saying so, and the runner serves the rest', async () => {
    const dir = join(home, 'config', 'hoike-runner');
    const products: Served[] = [
      { name: 'shop', hoike: 'https://hoike.example.com', app: 'http://localhost:3000', keyFile: join(dir, 'keys', 'shop.key') },
      { name: 'blog', hoike: 'https://hoike.example.com', app: 'http://localhost:4000', keyFile: join(dir, 'keys', 'missing.key') },
    ];
    writeKeyFile(products[0]!.keyFile, keyOf('shop'));
    const said: string[] = [];
    const env: NodeJS.ProcessEnv = { PATH: '/bin', HOME: home };
    const code = await startRunner({
      argv: [], env, version: '0.1.0', nodeVersion: '22.1.0', products, log: (l) => said.push(l), signal: new AbortController().signal,
      machine: { platform: 'darwin', env, home, isProgram: (p) => p.includes('Google Chrome'), versionOf: async () => 'agent-browser 0.27.0' },
      check: async () => ({ ok: true }), sleep: async () => undefined,
      client: () => ({ claim: async () => { throw new KeyRefused(401); }, heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' as const }) }),
    });
    expect(code).toBe(77);
    expect(said.some((l) => l.startsWith('[blog] ') && l.endsWith('Run setup for it again.'))).toBe(true);
    expect(said.some((l) => l.startsWith('[shop] Hoʻike refused'))).toBe(true);
  });
});
