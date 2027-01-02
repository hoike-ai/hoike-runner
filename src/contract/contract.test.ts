import { describe, expect, it } from 'vitest';
import { JOURNEY_MAX_STEPS } from '../control/limits.js';
import type { LookupAll } from '../net/public-address.js';
import {
  CONTRACT_VERSION, MIN_CONTRACT_VERSION, DEFAULT_RUNNER_SETTINGS, NEVER_OVERRIDABLE, acceptEvent, acceptJob, addressVerdict, checkRunnerVersion, claimRequestSchema, claimResponseSchema, classifyRequest,
  directUseVerdict, eventKey, eventsRequestSchema, guardSpecOf, heartbeatRequestSchema, heartbeatResponseSchema, jobSchema, MAX_RECORDING_SPANS, NO_RECORDING_REASONS, RUNNER_LIMITS, frameHeadersSchema, framePath, liveRequestSchema, liveResponseSchema, recordingRequestSchema, recordingResponseSchema, readOnlyRules, runnerSettingsSchema,
  MAX_JOB_SECRETS, liveOnSameHost, secretsFoundIn, secretsNamed, secretsTypedBy, siteMarking, signInSchema, uploadRequestSchema, uploadResponseSchema, writeModeVerdict, writePolicyOf, type AcceptContext, type RequestRules, type RunnerSettings,
} from './index.js';

const SITE = 'https://books.test';
const SHA = 'a'.repeat(64);
const lookup: LookupAll = async (host) => [{ address: host === 'inside.test' ? '10.0.0.5' : '93.184.216.34', family: 4 }];

type Raw = Record<string, any>; // a job as it arrives: not yet checked
const job = (change: (j: Raw) => void = () => undefined): Raw => {
  const j: Raw = {
    contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 600,
    target: { product: { id: 'books' }, environment: { id: 'books-staging', name: 'staging' }, baseUrl: `${SITE}/shop`, baseUrls: { web: `${SITE}/shop` }, allowedOrigins: [SITE], refusedHosts: ['www.books.test'] },
    signIn: { how: 'visitor', role: 'anonymous' },
    // What `recipe()` types: a list may hold a name the job does not use.
    secrets: ['owner_email', 'owner_password'],
    safety: { writes: 'none', rules: readOnlyRules([SITE]) },
    browser: { device: 'Desktop' },
    work: {
      journeyId: 'j1', versionId: 'jv_1', name: 'Look at a book', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [],
      steps: [{ event: { kind: 'navigate', payload: '/books' } }, { event: { kind: 'click' }, targetName: 'Dune' }],
    },
  };
  change(j);
  return j;
};
const moveTo = (origin: string) => (j: Raw): void => {
  j.target.baseUrl = origin; j.target.baseUrls = { web: origin }; j.target.allowedOrigins = [origin]; j.safety.rules = readOnlyRules([origin]);
};
const answer = async (raw: unknown, ctx: Partial<AcceptContext> = {}): Promise<string> => {
  const r = await acceptJob(raw, { keyType: 'hosted', lookup, ...ctx });
  return r.ok ? 'ok' : r.code;
};
const recipe = (over: Raw = {}): Raw => ({
  how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Your account' }],
  steps: [
    { event: { kind: 'navigate', payload: '/sign-in' } },
    { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
    { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' },
    { event: { kind: 'press', payload: 'Enter' } },
  ],
  ...over,
});

describe('versions', () => {
  it('takes a runner between the minimum and its own version, and tells an old one how to update', () => {
    const policy = { minContract: 2, contract: 3 };
    expect(checkRunnerVersion({ contract: 2, version: '1.0.0' }, policy)).toEqual({ ok: true });
    expect(checkRunnerVersion({ contract: 1, version: '0.9.0' }, policy)).toMatchObject({ ok: false, code: 'runner_too_old', message: expect.stringContaining('Update it') });
    expect(checkRunnerVersion({ contract: 4, version: '2.0.0' }, policy)).toMatchObject({ ok: false, code: 'runner_too_new' });
  });

  it('a runner of any contract before this one is told to update', () => {
    expect([CONTRACT_VERSION, MIN_CONTRACT_VERSION]).toEqual([20, 20]);
    for (const contract of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) expect(checkRunnerVersion({ contract, version: '1.0.0' }), String(contract)).toMatchObject({ ok: false, code: 'runner_too_old', message: expect.stringContaining('Update it') });
    expect(checkRunnerVersion({ contract: 20, version: '1.0.0' })).toEqual({ ok: true });
    expect(checkRunnerVersion({ contract: 21, version: '1.0.0' })).toMatchObject({ ok: false, code: 'runner_too_new' });
  });

  it('a journey job may be filmed, within limits, and no other type of job', async () => {
    const recording = { fps: 5, maxBytes: RUNNER_LIMITS.recordingBytes, frameBytes: RUNNER_LIMITS.frameBytes };
    expect(await answer(job((j) => { j.recording = recording; }))).toBe('ok');
    expect(jobSchema.parse(job((j) => { j.recording = recording; }))).toMatchObject({ recording });
    for (const bad of [{ ...recording, fps: 0 }, { ...recording, fps: 11 }, { ...recording, maxBytes: RUNNER_LIMITS.recordingBytes + 1 }, { ...recording, bucket: 'x' }]) expect(await answer(job((j) => { j.recording = bad; }))).toBe('invalid');
    expect(await answer(job((j) => { j.recording = recording; j.kind = 'sign_in_check'; j.work = { role: 'anonymous' }; }))).toBe('invalid');
  });

  it('what is said of a recording arrives as it was sent, and nothing more', () => {
    const lease = { contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1' };
    const event = (recording: object): object => ({ ...lease, events: [{ contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'recording', at: 5, recording }] });
    const kept = { kept: true, recordingId: 'rec_1', ms: 9_000, width: 1280, height: 577, partial: true, markers: [{ step: 0, at: 0 }, { step: 1, at: 4_000 }], spans: [{ kind: 'held', from: 1, to: 2 }, { kind: 'sign_in', from: 3, to: 4 }] };
    const good: Array<[{ safeParse: (v: unknown) => { success: boolean; data?: unknown } }, object]> = [
      [recordingRequestSchema, { ...lease, contentType: 'application/x-tar', bytes: 10, sha256: SHA, startedAt: 1 }],
      [recordingResponseSchema, { recordingId: 'rec_1', method: 'PUT', url: 'https://storage.test/x?sig=1', headers: { 'content-type': 'application/x-tar' }, expiresAt: 1 }],
      [liveRequestSchema, { ...lease, watching: true }], [liveResponseSchema, { state: 'active', watching: false }],
      [eventsRequestSchema, event(kept)], ...NO_RECORDING_REASONS.map((reason): [typeof eventsRequestSchema, object] => [eventsRequestSchema, event({ kept: false, reason })]),
    ];
    for (const [schema, value] of good) {
      const read = schema.safeParse(value);
      expect([read.success, read.data], JSON.stringify(value)).toEqual([true, value]);
      expect(schema.safeParse({ ...value, more: 1 }).success).toBe(false);
    }
    for (const bad of [{ ...kept, url: 'https://x.test' }, { ...kept, ms: 0 }, { ...kept, partial: false }, { kept: false, reason: 'page said: 123' }, { kept: false, reason: 'refused', recordingId: 'rec_1' }, { ...kept, spans: Array.from({ length: MAX_RECORDING_SPANS + 1 }, () => kept.spans[0]) }]) {
      expect(eventsRequestSchema.safeParse(event(bad)).success).toBe(false);
    }
    for (const over of [{ bytes: RUNNER_LIMITS.recordingBytes + 1 }, { contentType: 'video/webm' }, { sha256: 'x' }]) expect(recordingRequestSchema.safeParse({ ...good[0]![1], ...over }).success).toBe(false);
  });

  it('a live frame’s headers are read as numbers, and its path names the job and the lease', () => {
    const head = { 'x-hoike-frame-seq': '3', 'x-hoike-frame-at': '1700000000000', 'x-hoike-frame-state': 'shown' };
    expect(frameHeadersSchema.parse(head)).toEqual({ 'x-hoike-frame-seq': 3, 'x-hoike-frame-at': 1_700_000_000_000, 'x-hoike-frame-state': 'shown' });
    expect(frameHeadersSchema.safeParse({ ...head, 'x-hoike-frame-state': 'none' }).success).toBe(true);
    for (const over of [{ 'x-hoike-frame-seq': '-1' }, { 'x-hoike-frame-state': 'open' }, { 'x-hoike-frame-more': '1' }]) expect(frameHeadersSchema.safeParse({ ...head, ...over }).success).toBe(false);
    expect(framePath('jr/1', 'l')).toBe('/runner/v1/frames/jr%2F1/l');
  });

  it('a job has none of the fields that only older runners needed', async () => {
    expect(await answer(job())).toBe('ok');
    expect(await answer(job((j) => { j.target.environment.kind = 'tested'; }))).toBe('invalid');
    expect(await answer(job((j) => { j.work.templates.fixture = {}; }))).toBe('invalid');
    expect(await answer(job((j) => { j.work.checks = [{ route: '/shop', role: 'anonymous', tests: [] }]; }))).toBe('invalid');
  });

  it('a job holds as many steps as a journey can have, and not one more', async () => {
    const withSteps = (n: number) => job((j) => { j.work.steps = Array.from({ length: n }, () => ({ event: { kind: 'navigate', payload: '/books' } })); });
    expect(JOURNEY_MAX_STEPS).toBe(500);
    expect(await answer(withSteps(500))).toBe('ok');
    expect(await answer(withSteps(501))).toBe('invalid');
  });

  it('compares releases as numbers; an unreadable version or a pre-release of the minimum is too old', () => {
    const verdict = (version: string): boolean => checkRunnerVersion({ contract: CONTRACT_VERSION, version }, { minRunner: '1.10.0' }).ok;
    expect([verdict('1.10.0'), verdict('1.11.0'), verdict('2.0.0'), verdict('1.9.9'), verdict('1.10.0-rc.1'), verdict('latest')]).toEqual([true, true, true, false, false, false]);
  });

  it('answers a job or event of another version with that, not with a list of bad fields', async () => {
    expect(await answer({ contract: 99, anything: true })).toBe('contract_version');
    expect(acceptEvent({ contract: 99 })).toMatchObject({ ok: false, code: 'contract_version' });
    expect(await answer(undefined)).toBe('contract_version');
  });
});

describe('what a job may ask for', () => {
  it('accepts a read-only job of a public tested site', async () => {
    expect(await answer(job())).toBe('ok');
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://10.1.2.3', 'http://169.254.169.254', 'http://[::1]:3000', 'https://inside.test'])('refuses %s from a hosted key, and takes it from a customer\'s', async (origin) => {
    expect(await answer(job(moveTo(origin)))).toBe('env_not_public');
    expect(await answer(job(moveTo(origin)), { keyType: 'customer' })).toBe('ok');
  });

  it('checks every address, not only the first: a second origin, a sign-in provider', async () => {
    expect(await answer(job((j) => { j.target.allowedOrigins.push('http://10.0.0.9'); j.safety.rules.origins.push('http://10.0.0.9'); }))).toBe('env_not_public');
    expect(await answer(job((j) => { j.safety.rules.identityOrigins = ['http://10.0.0.9']; }))).toBe('env_not_public');
    expect(await answer(job((j) => { j.signIn = recipe({ origins: ['http://10.0.0.9'] }); j.work.role = 'owner'; }))).toBe('env_not_public');
  });

  it('has no field by which a job could say what runner it is for, or lift a rule', async () => {
    for (const extra of [{ keyType: 'customer' }, { allowPrivate: true }, { neverOverridable: [] }]) expect(await answer({ ...job(moveTo('http://10.0.0.9')), ...extra })).toBe('invalid');
    expect(await answer(job((j) => { j.work.guards = { 'sensitive-field': 'off' }; }))).toBe('invalid');
  });

  it('takes an environment whatever it is called, and refuses a denied host in any address', async () => {
    expect(await answer(job((j) => { j.target.environment.name = 'production'; }))).toBe('ok');
    for (const keyType of ['hosted', 'customer'] as const) expect(await answer(job(moveTo('https://WWW.books.test'.toLowerCase())), { keyType })).toBe('env_refused');
    expect(await answer(job(moveTo('https://www.books.test.')))).toBe('env_refused');
    expect(await answer(job(), { keyType: 'customer', settings: { ...DEFAULT_RUNNER_SETTINGS, refusedHosts: ['books.test'] } })).toBe('env_refused');
  });

  it('holds the hosted runner to reads: no scoped writes, and no exception to the rule', async () => {
    const scoped = job((j) => { j.safety.writes = 'scoped'; });
    expect(await answer(scoped)).toBe('writes_not_allowed');
    expect(await answer(scoped, { keyType: 'customer' })).toBe('ok');
    expect(await answer(scoped, { keyType: 'customer', settings: { ...DEFAULT_RUNNER_SETTINGS, sites: [{ origin: SITE, marking: 'live' }] } })).toBe('writes_not_allowed');
    for (const hole of [{ everyPath: false }, { ignoredPaths: ['.*'] }, { readCalls: [{ method: 'POST', path: '^/basket$' }] }]) expect(await answer(job((j) => { Object.assign(j.safety.rules, hole); }))).toBe('writes_not_allowed');
  });

  it('takes the calls a customer said only read on its own runner, and on Hoʻike’s only where every address is verified', async () => {
    const told = (hosts?: string[], method = 'POST') => job((j) => { j.safety.rules.readCalls = [{ method, path: '^/api/search$' }]; if (hosts !== undefined) j.safety.verifiedHosts = hosts; });
    const host = new URL(SITE).hostname;
    expect(await answer(told(), { keyType: 'customer' })).toBe('ok');
    expect([await answer(told([host])), await answer(told([])), await answer(told([`www.${host}`]))]).toEqual(['ok', 'writes_not_allowed', 'writes_not_allowed']);
    expect(await answer(told([host], 'DELETE'))).toBe('invalid');
  });

  it('refuses a job whose parts do not agree', async () => {
    const bad: Array<(j: Raw) => void> = [
      (j) => { j.target.baseUrl = 'https://elsewhere.test'; },
      (j) => { j.target.allowedOrigins.push('https://unjudged.test'); }, // no write rule covers it
      (j) => { j.work.role = 'owner'; },
      (j) => { j.work.window = { only: 2 }; },
      (j) => { j.work.window = { from: 1, to: 0 }; },
      (j) => { j.work.window = { only: 0, from: 1 }; },
      (j) => { j.safety.rules.denied.paths = [{ path: '(', why: 'x' }]; }, // the guard would skip it
      (j) => { j.target.baseUrl = 'https://me:pw@books.test/'; },
      (j) => { j.kind = 'sign_in_check'; j.work = { role: 'anonymous' }; },
    ];
    for (const change of bad) expect(await answer(job(change)), String(change)).toBe('invalid');
  });

  it('takes the other kinds, and lets none that only look write', async () => {
    const sweep = (j: Raw): void => { j.kind = 'sweep'; j.capture = 'compare'; };
    const crawl = (j: Raw): void => { j.kind = 'crawl'; j.work = { role: 'anonymous', startUrls: [SITE], maxStates: 40, stopWhenFull: true, checks: [] }; };
    const check = (j: Raw): void => { j.kind = 'sign_in_check'; j.signIn = recipe(); j.work = { role: 'owner' }; };
    const session = (j: Raw): void => { j.kind = 'session'; j.work = { role: 'anonymous', idleSeconds: 600 }; };
    for (const kind of [sweep, crawl, check, session]) expect(await answer(job(kind)), String(kind)).toBe('ok');
    for (const kind of [sweep, crawl]) expect(await answer(job((j) => { kind(j); j.safety.writes = 'scoped'; }), { keyType: 'customer' })).toBe('writes_not_allowed');
    expect(await answer(job((j) => { crawl(j); j.work.startUrls = ['https://elsewhere.test']; }))).toBe('invalid');
  });
});

describe('a journey on a protected preview', () => {
  const access = { origin: SITE, header: 'x-vercel-protection-bypass', secret: 'preview_bypass' };
  const with_ = (over: Raw = {}, change: (j: Raw) => void = () => undefined): Raw => job((j) => { j.target.previewAccess = { ...access, ...over }; change(j); });
  const mine = { keyType: 'customer' } as const;

  it('names a header, a secret and the one origin it goes to; only a customer\'s runner takes it', async () => {
    expect(await answer(with_(), mine)).toBe('ok');
    expect(await answer(with_())).toBe('invalid');
  });

  it('is refused for an origin that isn\'t the job\'s, a way others can read, or a value', async () => {
    for (const origin of ['https://elsewhere.test', `${SITE}/shop`, 'https://sub.books.test']) expect(await answer(with_({ origin }), mine), origin).toBe('invalid');
    expect(await answer(with_({ origin: 'http://books.test' }, moveTo('http://books.test')), mine)).toBe('invalid');
    expect(await answer(with_({ origin: 'http://localhost:3000' }, moveTo('http://localhost:3000')), mine)).toBe('ok');
    expect(await answer(with_({ value: 'anything' }), mine)).toBe('invalid');
    expect(await answer(with_({ secret: 'Not A Name' }), mine)).toBe('invalid');
  });

  it('never replaces a header the browser or the app sends itself', async () => {
    for (const header of ['authorization', 'cookie', 'host', 'origin', 'X-Upper', 'x-', 'x-a\r\nb', 'x-a: b']) expect(await answer(with_({ header }), mine), header).toBe('invalid');
    expect(await answer(with_({ header: 'cf-access-client-secret' }), mine)).toBe('ok');
  });

  it('is for a journey alone', async () => {
    expect(await answer(with_({}, (j) => { j.kind = 'session'; j.capture = 'light'; j.work = { role: 'anonymous', idleSeconds: 600 }; }), mine)).toBe('invalid');
  });
});

describe('an open job from Hoʻike: it changes data, with no setting needed', () => {
  const site = (origin: string, over: Raw = {}): Raw => ({ origin, marking: 'test', ...over });
  const settings = (...sites: Raw[]): RunnerSettings => runnerSettingsSchema.parse({ sites, allowOpenWrites: false, refusedHosts: [] });
  const open = (change: (j: Raw) => void = () => undefined): Raw => job((j) => { change(j); j.safety.writes = 'open'; });
  const asked = async (raw: Raw, ctx: Partial<AcceptContext>): Promise<{ ok: boolean; code?: string; message?: string }> => acceptJob(raw, { keyType: 'customer', lookup, ...ctx });

  it('is taken by a customer\'s runner with no settings at all, or with sites marked test', async () => {
    expect(await asked(open(), { settings: DEFAULT_RUNNER_SETTINGS })).toMatchObject({ ok: true, job: { safety: { writes: 'open' } } });
    expect(await asked(open(), {})).toMatchObject({ ok: true });
    expect(await asked(open(), { settings: settings(site(SITE)) })).toMatchObject({ ok: true });
  });

  it('is refused with a hosted key, whatever the settings, and the answer says to use your own runner', async () => {
    const r = await asked(open(), { keyType: 'hosted', settings: settings(site(SITE)) });
    expect(r).toMatchObject({ ok: false, code: 'writes_not_allowed', message: expect.stringContaining('use your own runner') });
    expect(r.message).toContain('is verified');
    expect(await asked(open(), { keyType: 'hosted', sitesCheckedByRunner: true })).toMatchObject({ ok: false, code: 'writes_not_allowed' });
  });

  it('is taken by Hoʻike\'s own runner only when every address is on a verified host, that exact host', async () => {
    const host = new URL(SITE).hostname;
    const verified = (hosts: string[], change: (j: Raw) => void = () => undefined): Raw => open((j) => { change(j); j.safety.verifiedHosts = hosts; });
    expect(await asked(verified([host]), { keyType: 'hosted' })).toMatchObject({ ok: true });
    for (const hosts of [[], [`www.${host}`], [host.split('.').slice(1).join('.')]]) expect(await asked(verified(hosts), { keyType: 'hosted' }), hosts.join()).toMatchObject({ ok: false, code: 'writes_not_allowed' });
    const wider = (j: Raw): void => { j.target.allowedOrigins = [...j.target.allowedOrigins, 'https://elsewhere.test']; j.safety.rules.origins = [...j.safety.rules.origins, 'https://elsewhere.test']; };
    expect(await asked(verified([host], wider), { keyType: 'hosted' })).toMatchObject({ ok: false, code: 'writes_not_allowed' });
    // A verified host that is a production one, or a private address, is refused all the same.
    expect(await asked(verified([host], (j) => { j.target.refusedHosts = [host]; }), { keyType: 'hosted' })).toMatchObject({ ok: false, code: 'env_refused' });
    expect(await acceptJob(verified([host]), { keyType: 'hosted', lookup: async () => [{ address: '10.0.0.1', family: 4 }] })).toMatchObject({ ok: false, code: 'env_not_public' });
  });

  it('a verified host opens nothing else on Hoʻike\'s own runner: no scoped writes, and no direct use', () => {
    const at = { keyType: 'hosted', origins: [SITE], settings: settings(site(SITE)), verifiedHosts: [new URL(SITE).hostname] } as const;
    expect(writeModeVerdict('open', { ...at, from: 'job' })).toEqual({ ok: true });
    expect(writeModeVerdict('scoped', { ...at, from: 'job' }).ok).toBe(false);
    expect(writeModeVerdict('open', { ...at, from: 'direct' }).ok).toBe(false);
  });

  it('a settings file that still has unattendedWrites loads, and the key changes nothing', async () => {
    for (const v of [true, false]) {
      const old = runnerSettingsSchema.parse({ sites: [{ origin: SITE, marking: 'test', unattendedWrites: v }], allowOpenWrites: false, refusedHosts: [] });
      expect(await asked(open(), { settings: old })).toMatchObject({ ok: true });
    }
  });

  it('takes a job whose other origins are not marked: a second app, a sign-in provider, a recipe\'s page', async () => {
    const other = 'https://admin.books.test';
    const second = open((j) => { j.target.baseUrls.admin = other; j.target.allowedOrigins.push(other); j.safety.rules = readOnlyRules([SITE, other]); });
    expect(await asked(second, { settings: settings(site(SITE)) })).toMatchObject({ ok: true });
    expect(await asked(open((j) => { j.safety.rules.identityOrigins = ['https://id.test']; }), { settings: settings(site(SITE)) })).toMatchObject({ ok: true });
    expect(await asked(open((j) => { j.signIn = recipe({ origins: ['https://login.test'] }); j.work.role = 'owner'; }), { settings: settings(site(SITE)) })).toMatchObject({ ok: true });
    expect(await asked(second, { settings: settings(site(SITE), { origin: other, marking: 'live' }) })).toMatchObject({ ok: false, code: 'writes_not_allowed', message: expect.stringContaining(other) });
  });

  it.each([
    ['the same origin', SITE, SITE], ['another port', SITE, 'https://books.test:8443'], ['another scheme', SITE, 'http://books.test'], ['a final dot', SITE, 'https://books.test.'],
    ['localhost by another name', 'http://localhost:3000', 'http://127.0.0.1:4000'], ['an app.localhost', 'http://localhost:3000', 'http://app.localhost'], ['IPv6 loopback', 'http://localhost:3000', 'http://[::1]:9000'],
    ['a mapped address', 'http://203.0.113.5:3000', 'http://[::ffff:203.0.113.5]'],
  ])('is refused when the same host is marked live: %s', async (_name, origin, live) => {
    const sites = origin === live ? [site(origin, { marking: 'live' })] : [site(origin), { origin: live, marking: 'live' }];
    const s = { sites, allowOpenWrites: true, refusedHosts: [] } as unknown as RunnerSettings;
    expect(await asked(open(moveTo(origin)), { settings: s })).toMatchObject({ ok: false, code: 'writes_not_allowed', message: expect.stringContaining('live') });
  });

  it('is refused on a refused host, from the job or the settings, before any permission', async () => {
    const s = settings(site(SITE));
    expect(await asked(open((j) => { j.target.refusedHosts = ['books.test']; }), { settings: s })).toMatchObject({ ok: false, code: 'env_refused' });
    expect(await asked(open(), { settings: { ...s, refusedHosts: ['books.test'] } })).toMatchObject({ ok: false, code: 'env_refused' });
    // What the environment is called decides nothing.
    expect(await asked(open((j) => { j.target.environment.name = 'production'; }),{ settings: s })).toMatchObject({ ok: true });
  });

  it.each([
    ['203.0.113.5', 'https://203.0.113.5'], ['203.0.113.5', 'https://[::ffff:cb00:7105]'], ['[::ffff:203.0.113.5]', 'https://203.0.113.5'],
    ['localhost', 'http://127.0.0.1'], ['127.0.0.1', 'http://localhost:3000'], ['LOCALHOST.', 'http://[::1]:3000'], ['Books.test.', 'https://books.test'],
  ])('is refused on a refused host in another spelling: %s is %s', async (host, origin) => {
    const s = settings(site(origin));
    expect(await asked(open((j) => { moveTo(origin)(j); j.target.refusedHosts = [host]; }), { settings: s })).toMatchObject({ ok: false, code: 'env_refused' });
    expect(await asked(open(moveTo(origin)), { settings: { ...s, refusedHosts: [host] } })).toMatchObject({ ok: false, code: 'env_refused' });
    expect(addressVerdict(`${origin}/x`, { allowedOrigins: [origin], refusedHosts: [host] })).toMatchObject({ ok: false, rule: 'never_open_refused_hosts' });
    expect(await asked(open(moveTo(origin)), { settings: { ...s, refusedHosts: ['203.0.113.6', 'other.test'] } })).toMatchObject({ ok: true });
  });

  it('is for a journey only: no sweep, crawl, sign-in check or live session', async () => {
    const kinds: Array<(j: Raw) => void> = [
      (j) => { j.kind = 'sweep'; j.capture = 'compare'; },
      (j) => { j.kind = 'crawl'; j.work = { role: 'anonymous', startUrls: [SITE], stopWhenFull: true, checks: [] }; },
      (j) => { j.kind = 'sign_in_check'; j.signIn = recipe(); j.work = { role: 'owner' }; },
      (j) => { j.kind = 'session'; j.work = { role: 'anonymous', idleSeconds: 600 }; },
    ];
    for (const kind of kinds) {
      expect(await asked(job(kind), { settings: settings(site(SITE)) }), String(kind)).toMatchObject({ ok: true });
      expect(await asked(open(kind), { settings: settings(site(SITE)) }), String(kind)).toMatchObject({ ok: false, code: 'writes_not_allowed' });
      expect(await asked(open(kind), { sitesCheckedByRunner: true }), String(kind)).toMatchObject({ ok: false, code: 'writes_not_allowed' });
    }
  });

  it('on Hoʻike\'s side the sites are left to the runner, and everything the job itself says is still checked', async () => {
    expect(await asked(open(), { sitesCheckedByRunner: true })).toMatchObject({ ok: true });
    expect(await asked(open((j) => { j.target.refusedHosts = ['books.test']; }), { sitesCheckedByRunner: true })).toMatchObject({ ok: false, code: 'env_refused' });
  });
});

describe('the sign-in recipe', () => {
  it('names its secrets', () => {
    const signIn = signInSchema.parse(recipe());
    expect(secretsNamed(signIn)).toEqual(['owner_email', 'owner_password']);
    expect(signIn).toEqual(recipe());
  });

  it('a job lists every secret its sign-in and steps name, or is refused; a job without the list types none', async () => {
    const signsIn = (j: Raw): void => { j.signIn = recipe(); j.work.role = 'owner'; };
    expect(await answer(job(signsIn), { keyType: 'customer' })).toBe('ok');
    expect(await answer(job((j) => { signsIn(j); j.secrets = ['owner_email']; }), { keyType: 'customer' })).toBe('invalid');
    expect(await answer(job((j) => { signsIn(j); delete j.secrets; }), { keyType: 'customer' })).toBe('invalid');
    const typesOne = (j: Raw): void => { j.work.steps.push({ event: { kind: 'fill', payload: '{{secret.reset_password}}' }, targetName: 'Password' }); };
    expect(await answer(job(typesOne), { keyType: 'customer' })).toBe('invalid');
    expect(await answer(job((j) => { typesOne(j); j.secrets = ['reset_password']; }), { keyType: 'customer' })).toBe('ok');
    expect(await answer(job((j) => { j.secrets = ['Not A Name']; }), { keyType: 'customer' })).toBe('invalid');
    expect(await answer(job((j) => { j.secrets = Array.from({ length: MAX_JOB_SECRETS + 1 }, (_, i) => `s${String(i)}`); }), { keyType: 'customer' })).toBe('invalid');
    expect(secretsTypedBy(signInSchema.parse(recipe()), [{ event: { kind: 'type', payload: '{{secret.a_pin}}' } }])).toEqual(['a_pin', 'owner_email', 'owner_password']);
  });

  it.each([
    ['a value', { kind: 'fill', payload: 'hunter22' }],
    ['a value beside a name', { kind: 'type', payload: 'x{{secret.owner_password}}' }],
    ['a script', { kind: 'script', payload: 'document.querySelector("#p").value = "hunter22"' }],
    ['a raw command', { kind: 'raw', payload: ['fill', '#p', 'hunter22'] }],
    ['a value typed key by key', { kind: 'press', payload: 'h' }],
    ['a secret in an address', { kind: 'navigate', payload: '/sign-in?p={{secret.owner_password}}' }],
    ['a password in an address', { kind: 'navigate', payload: 'https://me:hunter22@books.test/' }],
  ])('has no way to carry %s', (_what, event) => {
    expect(signInSchema.safeParse(recipe({ steps: [{ event, ...(event.kind === 'press' || event.kind === 'navigate' ? {} : { targetName: 'Password' }) }] })).success).toBe(false);
  });
});

describe('the rules as data', () => {
  const rules: RequestRules = {
    ...readOnlyRules([SITE]), everyPath: false, ignoredPaths: ['^/api/ingest/'], readCalls: [{ method: 'POST', path: '^/api/search$' }], allowed: [{ method: 'POST', path: '^/api/groups$' }], whyNot: 'not on the list',
    denied: { procedures: [{ name: 'mail.send', why: 'emails people' }], paths: [{ path: '^/api/pay', why: 'costs money' }] }, blockedRoutes: ['/api/billing*'], identityOrigins: ['https://id.test'],
    refusedAddresses: [{ contains: 'Acct-1', why: 'nobody may touch it' }],
  };

  it('classifies, allows and guards from one set of rules', () => {
    const kind = (m: string, path: string): string => classifyRequest(rules, m, `${SITE}${path}`);
    expect([kind('post', '/api/groups'), kind('GET', '/api/groups'), kind('POST', '/api/search'), kind('DELETE', '/api/search'), kind('POST', '/api/search/x'), kind('POST', '/api/ingest/x'), kind('POST', '/page'), kind('DELETE', '/api')]).toEqual(['write', 'read', 'read', 'write', 'write', 'ignore', 'ignore', 'write']);
    expect(classifyRequest(rules, 'POST', 'https://other.test/api/x')).toBe('ignore');
    const scoped = writePolicyOf(rules, 'scoped');
    expect(scoped.allowed({ method: 'POST', path: '/api/groups?x=1' })).toEqual({ ok: true });
    expect(scoped.allowed({ method: 'DELETE', path: '/api/groups' })).toEqual({ ok: false, why: 'not on the list' });
    expect(scoped.refusedAddress!(`${SITE}/a/acct%2D1`)).toBe('nobody may touch it');
    expect(guardSpecOf(rules, 'scoped')).toEqual({
      origins: [SITE], blockUnsafe: false, allowUnsafePaths: ['^/api/ingest/'], deniedProcedures: [{ proc: 'mail.send', why: 'emails people' }],
      deniedPaths: [{ pattern: '^/api/pay', why: 'costs money' }], identityOrigins: ['https://id.test'],
    });
    expect(guardSpecOf(rules, 'none').readCalls).toEqual([{ method: 'POST', path: '^/api/search$' }]);
    expect([guardSpecOf(rules, 'none').blockUnsafe, guardSpecOf(rules, 'open').blockUnsafe]).toEqual([true, false]);
    expect(guardSpecOf(rules, 'open').deniedPaths).toHaveLength(1); // open writes still never email people or pay
  });

  it('keeps the browser on the target and off production, in that order of words', () => {
    const target = { allowedOrigins: [SITE, 'https://www.books.test'], refusedHosts: ['www.books.test'] };
    expect(addressVerdict(`${SITE}/x`, target, rules)).toEqual({ ok: true });
    expect(addressVerdict('https://www.books.test/x', target)).toMatchObject({ ok: false, rule: 'never_open_refused_hosts' }); // even when it is listed as allowed
    expect(addressVerdict('https://evil.test/', target)).toMatchObject({ ok: false, rule: 'stay_on_allowed_origins' });
    expect(addressVerdict('javascript:alert(1)', target)).toMatchObject({ ok: false, rule: 'stay_on_allowed_origins' });
    expect(addressVerdict(`${SITE}/acct-1`, target, rules)).toMatchObject({ ok: false, rule: 'refused_address' });
    expect(NEVER_OVERRIDABLE.map((r) => r.id)).toEqual(['stay_on_allowed_origins', 'never_open_refused_hosts', 'never_record_secrets']);
  });

  it('finds a secret by name anywhere in what is about to be sent', () => {
    const secrets = { owner_password: 'p@ss word', owner_email: 'owner@books.test', pin: '12' };
    expect(secretsFoundIn({ a: [{ text: 'typed p@ss word' }] }, secrets)).toEqual(['owner_password']);
    expect(secretsFoundIn({ url: '/x?p=p%40ss%20word', 'owner@books.test': 1 }, secrets)).toEqual(['owner_password', 'owner_email']);
    expect(secretsFoundIn({ text: 'room 12' }, secrets)).toEqual([]); // too short to tell from ordinary text
  });
});

describe('using a runner directly', () => {
  const settings = (over: Partial<RunnerSettings> = {}): RunnerSettings => runnerSettingsSchema.parse({ ...DEFAULT_RUNNER_SETTINGS, ...over });
  const marked = settings({ sites: [{ origin: SITE, marking: 'test' }, { origin: 'https://live.test', marking: 'live' }], allowOpenWrites: true, refusedHosts: ['books.test'] });

  it('opens localhost, asks about any other address, and refuses production whatever it is marked', () => {
    for (const u of ['http://localhost:3000/x', 'http://127.0.0.1:8080', 'http://[::1]:3000', 'http://app.localhost']) expect(directUseVerdict(u, settings())).toEqual({ verdict: 'open' });
    for (const u of [SITE, 'http://192.168.1.4', 'https://localhost.evil.test', 'https://127.0.0.1.evil.test']) expect(directUseVerdict(u, settings())).toMatchObject({ verdict: 'ask' });
    expect(directUseVerdict('https://live.test/a', marked)).toEqual({ verdict: 'open', marking: 'live' });
    expect(directUseVerdict(SITE, marked)).toMatchObject({ verdict: 'refused' });
    expect(directUseVerdict('file:///etc/passwd', marked)).toMatchObject({ verdict: 'refused' });
  });

  it('all of localhost is one host, a mapped IPv6 address is its IPv4 one, and live wins when entries disagree', () => {
    const liveLocal = settings({ sites: [{ origin: 'http://localhost:3000', marking: 'live' }] });
    for (const u of ['http://127.0.0.1:3000', 'http://127.1:3000', 'http://127.0.0.2:3000', 'http://[::1]:3000', 'http://app.localhost:3000', 'http://[::ffff:127.0.0.1]:3000', 'http://0.0.0.0:3000', 'http://0:3000', 'http://[::]:3000']) {
      expect(liveOnSameHost(u, liveLocal), u).toBe('http://localhost:3000');
    }
    const liveIp = settings({ sites: [{ origin: 'http://203.0.113.5', marking: 'live' }] });
    for (const u of ['http://[::ffff:203.0.113.5]/', 'http://[::ffff:cb00:7105]/', 'http://203.0.113.5:8080/']) expect(liveOnSameHost(u, liveIp), u).toBe('http://203.0.113.5');
    expect(liveOnSameHost('http://203.0.113.6/', liveIp)).toBeUndefined();
    expect(liveOnSameHost('https://example.test', liveLocal)).toBeUndefined();
    expect(directUseVerdict('http://[::ffff:7f00:1]:3000', settings())).toEqual({ verdict: 'open' });
    const both = (order: Array<'test' | 'live'>) => settings({ sites: order.map((marking, i) => ({ origin: i === 0 ? 'https://staging.example.test.' : 'https://staging.example.test', marking })) });
    for (const order of [['test', 'live'], ['live', 'test']] as const) {
      expect(siteMarking('https://staging.example.test', both([...order])), order.join()).toBe('live');
      expect(writeModeVerdict('open', { from: 'direct', keyType: 'customer', origins: ['https://staging.example.test'], settings: { ...both([...order]), allowOpenWrites: true } }).ok).toBe(false);
    }
  });

  it('allows open writes only for a customer, used directly, on a marked test site, with permission', () => {
    const at = { from: 'direct', keyType: 'customer', origins: [SITE], settings: marked } as const;
    expect(writeModeVerdict('open', at)).toEqual({ ok: true });
    // A job from Hoʻike needs no marking and no setting; only a live host refuses it.
    expect(writeModeVerdict('open', { ...at, from: 'job', origins: ['http://localhost:3000'], settings: { ...marked, allowOpenWrites: false } })).toEqual({ ok: true });
    for (const change of [{ keyType: 'hosted' }, { origins: [] }, { origins: ['http://localhost:3000'] }, { origins: [SITE, 'https://live.test'] }, { settings: { ...marked, allowOpenWrites: false } }] as const) {
      expect(writeModeVerdict('open', { ...at, ...change }).ok, JSON.stringify(change)).toBe(false);
    }
    expect(writeModeVerdict('none', { ...at, origins: ['https://live.test'] })).toEqual({ ok: true });
  });
});

describe('events and transport', () => {
  const step = (over: Raw = {}): Raw => ({
    contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'step', step: 0, status: 'pass', action: 'Open /books', diffs: [], checks: [], screenChecks: [], writes: [], times: { started: 1, judged: 2, ended: 3 }, ...over,
  });
  const page = { url: `${SITE}/books`, route: '/books', sig: 's', elements: [{ role: 'link', name: 'Dune' }] };
  const usage = { browserSeconds: 4.2, bytesCaptured: 10, bytesUploaded: 10, picturesTaken: 1, picturesKept: 1, bytesRecorded: 0 };

  it('keys an event by its job and step, so a repeat is the same event', () => {
    const e = acceptEvent(step());
    expect(e.ok && eventKey(e.event)).toBe('jr_1:step:0');
    expect(eventKey({ jobId: 'jr_1', type: 'finished' })).toBe('jr_1:finished');
  });

  it('has no place for what must not leave: bodies, cookies, storage, a typed value, a script\'s output', () => {
    expect(acceptEvent(step({ after: page })).ok).toBe(true);
    const request = { method: 'GET', url: '/x', startMs: 0, failed: false };
    for (const leak of [
      { cookies: [] }, { storage: {} }, { result: 'x' },
      { observation: { console: [], network: [{ ...request, responseBody: 'x' }] } },
      { observation: { console: [], network: [{ ...request, headers: {} }] } },
      { after: { ...page, elements: [{ role: 'textbox', name: 'Password', value: 'hunter22' }] } },
    ]) expect(acceptEvent(step(leak)), JSON.stringify(leak)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('takes a picture that is stored, by the checksum of its bytes, or missing, and none that only looks like another', () => {
    for (const picture of [{ kept: 'stored', pictureId: 'shot_1', sha256: SHA, bytes: 9 }, { kept: 'none', reason: 'the browser closed' }]) {
      expect(acceptEvent(step({ picture })).ok).toBe(true);
      const later = acceptEvent({ contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'picture', at: 4, step: 0, picture });
      expect(later.ok && eventKey(later.event)).toBe('jr_1:picture:0');
    }
    for (const picture of [{ kept: 'same', sameAs: 'shot_0' }, { kept: 'stored', pictureId: 'shot_1', bytes: 9 }, { kept: 'stored', pictureId: 'shot_1', sha256: SHA, bytes: 9, why: 'unchanged' }]) expect(acceptEvent(step({ picture })).ok, JSON.stringify(picture)).toBe(false);
  });

  it('takes a pending picture in a step only, with what is on it, and no picture mode', () => {
    const picture = { kept: 'pending', image: { width: 2, height: 1 }, viewport: { width: 2, height: 1 }, boxes: { 'button:ok': { x: 0, y: 0, width: 1, height: 1 } }, hidden: ['link:home'] };
    expect(acceptEvent(step({ picture })).ok).toBe(true);
    expect(acceptEvent({ contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'picture', at: 4, step: 0, picture }).ok).toBe(false);
    expect(acceptEvent(step({ picture: { kept: 'stored', pictureId: 'shot_1', sha256: SHA, bytes: 9, wouldDrop: true } })).ok).toBe(false);
    expect(jobSchema.safeParse({ ...job(), work: { ...(job() as { work: Raw }).work, pictureMode: 'on' } }).success).toBe(false);
  });

  it('carries claims, heartbeats, batches and uploads through JSON unchanged', () => {
    const ids = { contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1' };
    const finished = { contract: CONTRACT_VERSION, jobId: 'jr_1', type: 'finished', at: 9, status: 'passed', summary: { steps: 1, failed: false, failedSteps: [] }, usage };
    const file = { ref: 'a', step: 0, contentType: 'image/png', bytes: 10, sha256: SHA, takenAt: 5 };
    const messages = [
      [claimRequestSchema, { contract: CONTRACT_VERSION, runner: { version: '0.1.0', platform: 'linux/arm64' }, kinds: ['journey'], free: 1, waitMs: 25_000 }],
      [claimResponseSchema, { status: 'none' }],
      [claimResponseSchema, { status: 'job', job: job(), heartbeatSeconds: 15, leaseExpiresAt: 99 }],
      [heartbeatRequestSchema, { contract: CONTRACT_VERSION, jobs: [{ jobId: 'jr_1', leaseId: 'lease_1' }] }],
      [heartbeatResponseSchema, { jobs: [{ jobId: 'jr_1', leaseId: 'lease_1', state: 'cancel' }] }],
      [eventsRequestSchema, { ...ids, events: [step(), finished] }],
      [uploadRequestSchema, { ...ids, files: [file] }],
      [uploadResponseSchema, { uploads: [{ ref: 'b', pictureId: 'shot_2', have: true }, { ref: 'a', pictureId: 'shot_1', have: false, method: 'PUT', url: 'https://bucket.example/x?sig=1', headers: { 'content-length': '10' }, expiresAt: 99 }] }],
    ] as const;
    for (const [schema, message] of messages) expect(schema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
    expect(claimRequestSchema.safeParse({ ...messages[0][1], keyType: 'customer' }).success).toBe(false);
    expect(eventsRequestSchema.safeParse({ ...ids, events: [step({ jobId: 'jr_2' })] }).success).toBe(false);
    expect(uploadRequestSchema.safeParse({ ...ids, files: [{ ...file, key: 'mine.png' }] }).success).toBe(false);
    expect(uploadRequestSchema.safeParse({ ...ids, files: [{ ...file, contentType: 'text/html' }] }).success).toBe(false);
  });
});
