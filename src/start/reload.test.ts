import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, type ClaimResponse, type Job, type JobEvent } from '../contract/index.js';
import { OWN_SESSION, savedSessionsIn } from '../secrets/saved-sessions.js';
import type { JobExecutor } from '../serve/serve.js';
import { writeKeyFile } from '../setup/files.js';
import { startRunner, UPDATED, type Served, type StartDeps } from './start.js';

// The one runner while it runs: its config changes (a product added, stopped, removed) and it serves what the config says without dropping any other product's job; a restart
// someone asked for waits until no product holds a job. Every key is made up here; the browser is never opened (the executor is a stand-in).

const keyOf = (name: string): string => `hoike_rnk_${name}${randomBytes(8).toString('hex')}`;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 1));
const until = async (what: () => boolean, ms = 2_000): Promise<void> => {
  for (let waited = 0; !what(); waited += 5) {
    if (waited > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 5));
  }
};

let home: string;
let dir: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'reload-')); dir = join(home, 'config', 'hoike-runner'); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const jobOf = (id: string, product: string): Extract<ClaimResponse, { status: 'job' }> => ({
  status: 'job', heartbeatSeconds: 15, leaseExpiresAt: Date.now() + 60_000,
  job: {
    contract: CONTRACT_VERSION, jobId: id, leaseId: `lease-${id}`, kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: product }, environment: { id: 'e', name: 's' }, baseUrl: 'https://x.test/', baseUrls: {}, allowedOrigins: ['https://x.test'], refusedHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules(['https://x.test']) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [] },
  } as unknown as Job,
});
const passed = (jobId: string): JobEvent => ({ contract: CONTRACT_VERSION, jobId, type: 'finished', at: 1, status: 'passed', summary: { steps: 0 }, usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 } } as JobEvent);

function product(name: string, id: string, port: number): Served {
  const p: Served = { name, productId: id, hoike: 'https://hoike.example.com', app: `http://localhost:${String(port)}`, keyFile: join(dir, 'keys', `${name}.key`), place: `hoike.example.com--${name}` };
  writeKeyFile(p.keyFile, keyOf(name));
  return p;
}

/** A runner whose Hoʻike hands each product the jobs queued for it, and whose jobs run until they are let go. */
function world(initial: Served[]) {
  let config = initial;
  const queued: Record<string, Array<Extract<ClaimResponse, { status: 'job' }>>> = {};
  const claims: Record<string, number> = {};
  const finished: Record<string, string[]> = {};
  const running = new Map<string, () => void>();
  const aborted: string[] = [];
  const executed: string[] = [];
  const said: string[] = [];
  const asked = { reload: false, restart: false };
  const abort = new AbortController();
  const restarts: string[] = [];
  let restartOk = true;
  let failsLeft = 0;
  const execute: JobExecutor = async (job, run) => {
    executed.push(job.jobId);
    run.signal.addEventListener('abort', () => { aborted.push(job.jobId); });
    await new Promise<void>((r) => { running.set(job.jobId, r); run.signal.addEventListener('abort', () => r(), { once: true }); });
    running.delete(job.jobId);
    await run.emit(passed(job.jobId));
  };
  const env: NodeJS.ProcessEnv = { PATH: '/bin', HOME: home, HOIKE_RUNNER_CONCURRENCY: '3' };
  const deps: StartDeps = {
    argv: [], env, version: '0.1.0', nodeVersion: '22.1.0', products: config, log: (l) => said.push(l), signal: abort.signal,
    machine: { platform: 'darwin', env, home, isProgram: (p) => p.includes('Google Chrome'), versionOf: async () => 'agent-browser 0.45.1' },
    check: async () => ({ ok: true }), sleep: tick, execute,
    reread: () => config,
    requests: { take: () => { const got = { ...asked }; asked.reload = false; asked.restart = false; return got; }, everyMs: 5 },
    beforeRestart: () => { restarts.push('switch'); const ok = restartOk; if (failsLeft > 0) { failsLeft--; return false; } return ok; },
    restartRetryMs: 20,
    client: (options) => {
      const name = options.app.port === '3000' ? 'shop' : options.app.port === '4000' ? 'blog' : 'docs';
      return {
        claim: async (_req, signal) => {
          claims[name] = (claims[name] ?? 0) + 1;
          const next = queued[name]?.shift();
          if (next !== undefined) return next;
          await new Promise((r) => { const t = setTimeout(r, 3); signal?.addEventListener('abort', () => { clearTimeout(t); r(undefined); }, { once: true }); });
          return { status: 'none' as const };
        },
        heartbeat: async (held) => ({ jobs: held.map((h) => ({ ...h, state: 'active' as const })) }),
        events: async (_lease, sent) => {
          for (const e of sent) if (e.type === 'finished') (finished[name] ??= []).push(`${e.jobId}:${e.status}${e.status === 'error' ? `:${String((e.summary as { error?: string }).error)}` : ''}`);
          return { accepted: sent.length, repeated: 0, state: 'active' as const };
        },
      };
    },
  };
  return {
    deps, said, claims, finished, running, aborted, executed, abort, restarts,
    queue: (name: string, job: Extract<ClaimResponse, { status: 'job' }>) => { (queued[name] ??= []).push(job); },
    setConfig: (c: Served[]) => { config = c; asked.reload = true; },
    restart: () => { asked.restart = true; },
    restartFails: () => { restartOk = false; },
    restartFailsOnce: () => { failsLeft = 1; },
    /** What the config says now, without asking for a reload (setup writing it while the runner starts). */
    writeConfig: (c: Served[]) => { config = c; },
    asked,
    letGo: (jobId: string) => { running.get(jobId)?.(); },
  };
}

describe('the one runner, when its config changes while it runs', () => {
  it('a product added is served at once, and the job another product holds goes on', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.queue('shop', jobOf('s1', 'prd_shop'));
    const done = startRunner(w.deps);
    await until(() => w.running.has('s1'));
    const blog = product('blog', 'prd_blog', 4000);
    w.queue('blog', jobOf('b1', 'prd_blog'));
    w.setConfig([shop, blog]);
    await until(() => w.running.has('b1'));
    expect(w.aborted).toEqual([]);
    w.letGo('s1');
    w.letGo('b1');
    await until(() => (w.finished['shop']?.length ?? 0) + (w.finished['blog']?.length ?? 0) === 2);
    w.abort.abort();
    expect(await done).toBe(0);
    expect(w.finished).toEqual({ shop: ['s1:passed'], blog: ['b1:passed'] });
  });

  it('a product taken away finishes the job it holds, asks for no more, and the other product goes on', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const blog = product('blog', 'prd_blog', 4000);
    const w = world([shop, blog]);
    w.queue('blog', jobOf('b1', 'prd_blog'));
    w.queue('shop', jobOf('s1', 'prd_shop'));
    const done = startRunner(w.deps);
    await until(() => w.running.has('b1') && w.running.has('s1'));
    w.setConfig([shop]); // stop --product blog
    await until(() => w.said.some((l) => l.startsWith('[blog] Not serving it any more')));
    const blogClaims = w.claims['blog'];
    await new Promise((r) => setTimeout(r, 30));
    expect(w.claims['blog']).toBe(blogClaims);
    expect(w.aborted).toEqual([]);
    w.letGo('b1');
    await until(() => w.finished['blog']?.length === 1);
    expect(w.finished['blog']).toEqual(['b1:passed']);
    // shop goes on, claiming and running.
    const shopClaims = w.claims['shop'] ?? 0;
    w.letGo('s1');
    await until(() => (w.claims['shop'] ?? 0) > shopClaims + 2);
    w.abort.abort();
    expect(await done).toBe(0);
  });

  it('a product set up again with a new key is served with it, after its job with the old one finishes', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.queue('shop', jobOf('s1', 'prd_shop'));
    const done = startRunner(w.deps);
    await until(() => w.running.has('s1'));
    writeKeyFile(shop.keyFile, keyOf('shop2'));
    w.setConfig([{ ...shop }]);
    await until(() => w.said.some((l) => l.startsWith('[shop] Serving it again with what changed')));
    expect(w.aborted).toEqual([]);
    w.letGo('s1');
    await until(() => w.finished['shop']?.length === 1);
    w.abort.abort();
    expect(await done).toBe(0);
  });
});

describe('the account changes while the runner runs', () => {
  it('an app that isn’t answering at the old address: Hoʻike is told why, and once the account has the new address the runner says so and takes work there', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    const reasons: Array<string | undefined> = [];
    let app = shop.app;
    const inner = w.deps.client!;
    w.deps.check = async (at) => (at.port === '3000' ? { ok: false, problem: 'Nothing is answering at http://localhost:3000. Is your app running, on that port?' } : { ok: true });
    w.deps.accountEveryMs = 5;
    w.deps.client = (options) => ({ ...inner(options), account: async ({ waitingFor } = {}) => { reasons.push(waitingFor); return { product: { id: 'prd_shop', key: 'shop', name: 'Shop', app } }; } });
    // Compared with the config, as the real one does: a change is said once, however often the account is asked before it is served.
    let kept = shop.app;
    w.deps.takeAccount = async (_served, now) => {
      if (now.app === kept) return [];
      kept = now.app!;
      w.writeConfig([{ ...shop, app: kept }]);
      return ['The address is now http://localhost:4000 (was :3000).'];
    };
    const done = startRunner(w.deps);
    await until(() => reasons.some((r) => r?.startsWith('Nothing is answering at http://localhost:3000') === true));
    expect(w.claims).toEqual({});
    app = 'http://localhost:4000';
    // The client of port 4000 is asked for work: the same product and key, at the new address.
    await until(() => (w.claims['blog'] ?? 0) > 0);
    expect(w.claims['shop']).toBeUndefined();
    expect(w.said.filter((l) => l.includes('address is now'))).toEqual(['[shop] The address is now http://localhost:4000 (was :3000).']);
    w.abort.abort();
    expect(await done).toBe(0);
  });
});

describe('a restart someone asked for (a new copy installed)', () => {
  it('waits until no product holds a job, takes none meanwhile, puts the new copy in place and ends with 75', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const blog = product('blog', 'prd_blog', 4000);
    const w = world([shop, blog]);
    w.queue('shop', jobOf('s1', 'prd_shop'));
    const done = startRunner(w.deps);
    await until(() => w.running.has('s1'));
    w.queue('blog', jobOf('b1', 'prd_blog'));
    w.restart();
    await until(() => w.said.some((l) => l.includes('starts again as it once no product holds a job')));
    await new Promise((r) => setTimeout(r, 30));
    expect(w.executed).toEqual(['s1']);
    expect(w.restarts).toEqual([]);
    w.letGo('s1');
    expect(await done).toBe(UPDATED);
    expect(w.restarts).toEqual(['switch']);
    expect(w.finished['shop']).toEqual(['s1:passed']);
    expect(w.aborted).toEqual([]);
  });

  it('when the new copy can’t be put in place, goes on as it is, and tries again later', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.restartFails();
    const done = startRunner(w.deps);
    await until(() => (w.claims['shop'] ?? 0) > 0);
    w.restart();
    await until(() => w.restarts.length >= 1);
    const before = w.claims['shop'] ?? 0;
    await until(() => (w.claims['shop'] ?? 0) > before + 2);
    await until(() => w.restarts.length >= 2);
    w.abort.abort();
    expect(await done).toBe(0);
    expect(w.said.some((l) => l.includes('tries again to start as the new copy'))).toBe(true);
  });

  it('a switch that fails keeps the restart: the next try puts the copy in place and ends with 75', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.restartFailsOnce();
    const done = startRunner(w.deps);
    await until(() => (w.claims['shop'] ?? 0) > 0);
    w.restart();
    expect(await done).toBe(UPDATED);
    expect(w.restarts).toEqual(['switch', 'switch']);
  });

  it('a copy the start couldn’t put in place is tried again while it serves, with the same retries, and nobody has to ask', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.restartFailsOnce();
    const done = startRunner({ ...w.deps, restartAtStart: true });
    expect(await done).toBe(UPDATED);
    expect(w.restarts).toEqual(['switch', 'switch']);
    expect(w.said.some((l) => l.startsWith('It tries again to start as the new copy in'))).toBe(true);
  });

  it('a restart asked when no new copy is waiting (the start put it in place already) is done without one', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    const done = startRunner({ ...w.deps, restartWanted: () => false });
    await until(() => (w.claims['shop'] ?? 0) > 0);
    w.restart();
    await new Promise((r) => setTimeout(r, 30));
    expect(w.restarts).toEqual([]);
    w.abort.abort();
    expect(await done).toBe(0);
  });
});

describe('requests made while the runner starts', () => {
  it('a reload and a restart asked between the config read and the start are done once it serves', async () => {
    // The start read the config as [shop]; setup then wrote [shop, blog] and asked for a reload, and a restart for the copy it staged.
    const shop = product('shop', 'prd_shop', 3000);
    const blog = product('blog', 'prd_blog', 4000);
    const w = world([shop]);
    w.writeConfig([shop, blog]);
    w.asked.reload = true;
    w.asked.restart = true;
    const done = startRunner(w.deps);
    expect(await done).toBe(UPDATED);
    expect(w.restarts).toEqual(['switch']);
    expect(w.said.some((l) => l.startsWith('[blog] Serving it now'))).toBe(true);
  });

  it('a reload is said done only once it served the config, and failed, with why, when it couldn’t read it', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    const answers: string[] = [];
    let readable = false;
    let asks = 2;
    const done = startRunner({
      ...w.deps,
      reread: () => { if (!readable) throw new Error('unreadable'); return [shop]; },
      requests: {
        everyMs: 5,
        take: () => {
          if (asks === 0) return { reload: false, restart: false };
          asks--;
          return { reload: true, restart: false, done: (what) => { answers.push(`done ${what}`); readable = true; }, failed: (what, why) => { answers.push(`failed ${what}: ${why}`); readable = true; } };
        },
      },
    });
    await until(() => answers.length === 2);
    w.abort.abort();
    expect(await done).toBe(0);
    expect(answers[0]).toMatch(/^failed reload: .+/);
    expect(answers[1]).toBe('done reload');
  });

  it('a reload asked while it starts serves the product setup just added', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const blog = product('blog', 'prd_blog', 4000);
    const w = world([shop]);
    w.writeConfig([shop, blog]);
    w.asked.reload = true;
    const done = startRunner(w.deps);
    await until(() => (w.claims['blog'] ?? 0) > 0);
    w.abort.abort();
    expect(await done).toBe(0);
  });
});

describe('a job for another product', () => {
  it('is refused by the product’s loop as an error that names both, and never run', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const w = world([shop]);
    w.queue('shop', jobOf('x1', 'prd_other'));
    const done = startRunner(w.deps);
    await until(() => w.finished['shop']?.length === 1);
    w.abort.abort();
    await done;
    expect(w.finished['shop']).toEqual(['x1:error:wrong_product']);
    expect(w.executed).toEqual([]);
    expect(w.said.some((l) => l.startsWith('[shop] job x1: not run: it is for product prd_other, and this runner serves prd_shop here'))).toBe(true);
  });
});

describe('saved sign-ins at start', () => {
  it('each product’s start drops only its own retired roles: product A’s start keeps B’s sessions', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const blog = product('blog', 'prd_blog', 4000);
    const sessions = savedSessionsIn(join(home, 'sessions'));
    const state = { cookies: [{ name: 'sid', value: 'v', domain: 'x.test' }], origins: [] };
    const blogOwner = { product: 'prd_blog', role: 'owner', site: 'https://x.test' };
    const shopGone = { product: 'prd_shop', role: 'gone', site: 'https://x.test' };
    sessions.write(blogOwner, { recipe: 'r', names: [] }, state);
    sessions.write(shopGone, { recipe: 'r', names: [] }, state);
    const w = world([shop, blog]);
    const client = w.deps.client!;
    // Each Hoʻike lists its own product's roles only. blog's is slow to answer: shop's start comes first.
    w.deps.client = (options) => ({
      ...client(options),
      signInNames: async () => (options.app.port === '3000' ? [{ product: 'shop', role: 'owner', roleName: 'Owner', names: [], addresses: [], sites: [] }] : (await new Promise((r) => setTimeout(r, 20)), [{ product: 'blog', role: 'owner', roleName: 'Owner', names: [], addresses: [], sites: [] }])),
    });
    w.deps.savedSessions = sessions;
    const done = startRunner(w.deps);
    await until(() => (w.claims['blog'] ?? 0) > 0 && (w.claims['shop'] ?? 0) > 0);
    w.abort.abort();
    await done;
    expect(sessions.read(blogOwner, 'r', ['https://x.test'])).toBeDefined();
    expect(sessions.read(shopGone, 'r', ['https://x.test'])).toBeUndefined();
  });
});

describe('a session a person made that Hoʻike no longer uses', () => {
  it('is deleted while the runner runs, within one ask of the account, and the product’s others stay', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const sessions = savedSessionsIn(join(home, 'sessions'));
    const at = (role: string) => ({ product: 'prd_shop', role, site: 'https://x.test' });
    for (const role of ['owner', 'admin']) {
      sessions.write(at(role), { recipe: OWN_SESSION, names: [], own: { environment: 'local', marks: { page: 'https://x.test/', outOnly: [], inOnly: [] } } }, { cookies: [{ name: 'sid', value: 'v', domain: 'x.test' }], origins: [] });
    }
    const w = world([shop]);
    const client = w.deps.client!;
    let ownSessions = ['owner', 'admin'].map((role) => ({ role, environment: 'local' }));
    let asks = 0;
    w.deps.accountEveryMs = 5;
    w.deps.client = (options) => ({ ...client(options), account: async () => { asks++; return { product: { id: 'prd_shop', key: 'shop', name: 'Shop' }, ownSessions }; } });
    w.deps.savedSessions = sessions;
    const done = startRunner(w.deps);
    await until(() => asks > 2);
    expect([sessions.has(at('owner')), sessions.has(at('admin'))]).toEqual([true, true]);
    ownSessions = [{ role: 'admin', environment: 'local' }];
    await until(() => !sessions.has(at('owner')));
    expect(sessions.has(at('admin'))).toBe(true);
    expect(w.said).toContain('[shop] Deleted 1 sign-in that a person made and Hoʻike no longer uses.');
    w.abort.abort();
    await done;
  });
});

describe('a session a person made, when Hoʻike says nothing of the product', () => {
  it('is deleted all the same once the account no longer lists it, and the runner goes on serving what it has', async () => {
    const shop = product('shop', 'prd_shop', 3000);
    const sessions = savedSessionsIn(join(home, 'sessions'));
    const at = (id: string, role: string) => ({ product: id, role, site: 'https://x.test' });
    for (const key of [at('prd_shop', 'owner'), at('prd_shop', 'admin'), at('prd_blog', 'owner')]) {
      sessions.write(key, { recipe: OWN_SESSION, names: [], own: { environment: 'local', marks: { page: 'https://x.test/', outOnly: [], inOnly: [] } } }, { cookies: [{ name: 'sid', value: 'v', domain: 'x.test' }], origins: [] });
    }
    const w = world([shop]);
    const client = w.deps.client!;
    const taken: unknown[] = [];
    w.deps.accountEveryMs = 5;
    w.deps.takeAccount = async (_p, now) => { taken.push(now); return []; };
    // What it answers while the visitor's app has no address.
    w.deps.client = (options) => ({ ...client(options), account: async () => ({ ownSessions: [{ role: 'admin', environment: 'local' }], testAccounts: [] }) });
    w.deps.savedSessions = sessions;
    const done = startRunner(w.deps);
    try {
      await until(() => !sessions.has(at('prd_shop', 'owner')));
      expect([sessions.has(at('prd_shop', 'admin')), sessions.has(at('prd_blog', 'owner'))]).toEqual([true, true]);
      expect(taken).toEqual([]);
    } finally {
      w.abort.abort();
      await done;
    }
  });
});

describe('a test account that is no longer wanted', () => {
  it('loses its values within one ask of the account; the others keep theirs', async () => {
    const file = join(home, 'secrets.json');
    const value = (account: string) => ({ value: `password of ${account}`, account, products: ['prd_shop'] });
    writeFileSync(file, JSON.stringify({ 'admin_password@local': value('acc_1'), 'admin_password@local~acc_2': value('acc_2'), owner_password: 'given by a person' }), { mode: 0o600 });
    const w = world([product('shop', 'prd_shop', 3000)]);
    w.deps.env['HOIKE_SECRETS_FILE'] = file;
    const client = w.deps.client!;
    const account = { role: 'admin', environment: 'local' };
    let testAccounts: Array<{ id: string; role: string; environment: string; unwanted?: true }> = [{ id: 'acc_1', ...account }, { id: 'acc_2', ...account }];
    let asks = 0;
    w.deps.accountEveryMs = 5;
    w.deps.client = (options) => ({ ...client(options), account: async () => { asks++; return { product: { id: 'prd_shop', key: 'shop', name: 'Shop' }, testAccounts }; } });
    const done = startRunner(w.deps);
    const names = (): string[] => Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object);
    await until(() => asks > 2);
    expect(names()).toHaveLength(3);
    testAccounts = [{ id: 'acc_1', ...account, unwanted: true }];
    await until(() => names().length === 2);
    expect(names()).toEqual(['admin_password@local~acc_2', 'owner_password']);
    await until(() => w.said.includes('[shop] Deleted the values of a test account that is no longer wanted: admin_password.'));
    w.abort.abort();
    await done;
  });
});

describe('what the runner does to itself (registering its service again)', () => {
  const upkeepOf = (w: ReturnType<typeof world>, afterMs: number, run: () => Promise<void> = async () => undefined, wanted = true) => {
    const at: string[][] = [];
    w.deps.upkeep = { afterMs, wanted: () => wanted, run: async () => { at.push([...w.running.keys()]); await run(); } };
    return at;
  };

  it('waits for its time, and then for the job that is held; what waits is run after it', async () => {
    const w = world([product('shop', 'prd_shop', 3000)]);
    w.queue('shop', jobOf('s1', 'prd_shop'));
    const at = upkeepOf(w, 60);
    const done = startRunner(w.deps);
    await until(() => w.running.has('s1'));
    expect(at).toEqual([]);
    await new Promise((r) => setTimeout(r, 120));
    expect(at).toEqual([]);
    w.queue('shop', jobOf('s2', 'prd_shop'));
    w.letGo('s1');
    await until(() => w.running.has('s2'));
    expect(at).toEqual([[]]);
    w.letGo('s2');
    await until(() => w.finished['shop']?.length === 2);
    w.abort.abort();
    expect(await done).toBe(0);
    expect(w.aborted).toEqual([]);
  });

  it('is not done when the runner stopped first, or when there is nothing to do', async () => {
    const w = world([product('shop', 'prd_shop', 3000)]);
    const at = upkeepOf(w, 40);
    const done = startRunner(w.deps);
    await until(() => (w.claims['shop'] ?? 0) > 0);
    w.abort.abort();
    await done;
    const v = world([product('shop', 'prd_shop', 3000)]);
    const none = upkeepOf(v, 1, undefined, false);
    const other = startRunner(v.deps);
    await new Promise((r) => setTimeout(r, 80));
    v.abort.abort();
    await other;
    expect([at, none]).toEqual([[], []]);
  });

  it('that fails is one line in the log, and the runner goes on', async () => {
    const w = world([product('shop', 'prd_shop', 3000)]);
    upkeepOf(w, 1, async () => { throw new Error('no'); });
    const done = startRunner(w.deps);
    await until(() => w.said.some((l) => l.startsWith('The runner goes on as it is')));
    w.queue('shop', jobOf('s1', 'prd_shop'));
    await until(() => w.running.has('s1'));
    w.letGo('s1');
    await until(() => w.finished['shop']?.length === 1);
    w.abort.abort();
    expect(await done).toBe(0);
  });
});
