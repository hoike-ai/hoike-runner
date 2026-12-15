import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { createStepEngine } from '../steps/engine.js';
import { createLocalServer } from './server.js';

const APP = 'http://localhost:3000';
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'home', url: `${APP}/`, elements: [{ ref: '@e1', role: 'link', name: 'Dune', href: `${APP}/books/dune` }, { ref: '@e2', role: 'link', name: 'Elsewhere', href: 'https://other.test/' }], text: [{ text: 'Welcome', region: [] }] },
    { sig: 'dune', url: `${APP}/books/dune`, elements: [{ ref: '@e1', role: 'heading', name: 'Dune' }, { ref: '@e2', role: 'link', name: 'Home', href: `${APP}/` }], text: [{ text: 'A desert planet', region: [] }] },
  ],
  transitions: [
    { fromSig: 'home', eventKind: 'click', targetRef: '@e1', toSig: 'dune' },
    { fromSig: 'dune', eventKind: 'click', targetRef: '@e2', toSig: 'home' },
  ],
};

let dir: string;
let drivers: FixtureDriver[];
const open: Array<() => Promise<void>> = [];

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-local-')); drivers = []; });
afterEach(async () => { await Promise.all(open.splice(0).map((f) => f())); rmSync(dir, { recursive: true, force: true }); });

/** A client and the server, joined in memory, the way Claude Code joins them over stdio. No Hoʻike address is set anywhere: `env` is empty. */
async function connect(over: { elicit?: 'test' | 'live' | 'decline'; settings?: string } = {}) {
  const settingsFile = join(dir, 'settings.json');
  if (over.settings !== undefined) writeFileSync(settingsFile, over.settings);
  const { server, shutdown } = createLocalServer({
    dir: join(dir, '.hoike'), version: '0.0.0-test', env: {}, settingsFile,
    session: { createDriver: () => { const d = new FixtureDriver(spec); drivers.push(d); return d; }, engine: createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 300 }) },
  });
  const client = new Client({ name: 'test', version: '1' }, { capabilities: over.elicit !== undefined ? { elicitation: {} } : {} });
  const asked: string[] = [];
  if (over.elicit !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return over.elicit === 'decline' ? { action: 'decline' } : { action: 'accept', content: { site: over.elicit! } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  open.push(async () => { await shutdown(); await client.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    return { text, isError: r.isError === true, content: r.content as Array<{ type: string }> };
  };
  return { client, call, asked, settingsFile };
}

const click = (targetName: string) => ({ event: { kind: 'click' }, targetName });
const slow = 30_000;

describe('Claude\'s tools, with no Hoʻike address', () => {
  it('lists about twelve tools, and their descriptions say what each guard does', async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['act', 'check', 'close', 'inspect', 'list_journeys', 'look', 'open', 'raw_command', 'replay', 'run_script', 'save_journey', 'undo']);
    const text = (n: string): string => tools.find((t) => t.name === n)!.description ?? '';
    expect(text('open')).toMatch(/only localhost opens by itself/);
    expect(text('open')).toMatch(/test site.*live site/);
    expect(text('open')).toMatch(/production host is never opened/);
    expect(text('act')).toMatch(/POST, PUT, PATCH, DELETE\) is refused/);
    expect(text('run_script')).toMatch(/cannot reach any other site/);
    expect(text('run_script')).toMatch(/Not available on a live site/);
    expect(text('raw_command')).toMatch(/cannot leave the site/);
    expect(text('replay')).toMatch(/already be marked test or live/);
    for (const t of tools) expect(t.description!.length, t.name).toBeGreaterThan(40);
  });

  it('opens a fixture app, records three steps, saves, replays, and writes a report', async () => {
    const { call } = await connect();
    const opened = await call('open', { url: `${APP}/` });
    expect(opened.isError).toBe(false);
    expect(opened.text).toContain('Welcome');

    const steps = [click('Dune'), click('Home'), click('Dune')];
    for (const s of steps) expect((await call('act', { steps: [s] })).text).toMatch(/worked/);
    const last = await call('look');
    expect(last.text).toContain('A desert planet');

    const checked = await call('check', { story: { narrative: 'Look at a book', doneWhen: [{ kind: 'text', contains: 'desert' }] } });
    expect(checked.text).toContain('Done: everything holds');

    const saved = await call('save_journey', { name: 'Look at a book' });
    expect(saved.isError).toBe(false);
    const file = join(dir, '.hoike', 'journeys', 'look-at-a-book.json');
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored.format).toBe('hoike-journey/1');
    expect(stored.journey).toMatchObject({ id: 'look-at-a-book', name: 'Look at a book', role: 'anonymous', story: { narrative: 'Look at a book' } });
    expect(stored.journey.steps).toHaveLength(3);
    expect((await call('list_journeys')).text).toContain('Look at a book: 3 steps');

    const replayed = await call('replay', { name: 'look-at-a-book' });
    expect(replayed.text).toMatch(/^Passed: All 3 steps ran and the done conditions hold/);

    const runs = readdirSync(join(dir, '.hoike', 'runs'));
    expect(runs).toHaveLength(1);
    const run = join(dir, '.hoike', 'runs', runs[0]!);
    const result = JSON.parse(readFileSync(join(run, 'result.json'), 'utf8'));
    expect(result).toMatchObject({ format: 'hoike-local-run/1', status: 'passed', journey: 'Look at a book', story: { done: true } });
    expect(result.steps.map((s: { status: string }) => s.status)).toEqual(['pass', 'pass', 'pass']);
    expect(readdirSync(run).filter((f) => f.endsWith('.png'))).toHaveLength(3);
    const html = readFileSync(join(run, 'report.html'), 'utf8');
    expect(html).toContain('Look at a book');
    expect(html).toContain('step-01.png');
    expect(readFileSync(join(dir, '.hoike', '.gitignore'), 'utf8')).toMatch(/^runs\/$/m);
    expect(readFileSync(join(dir, '.hoike', 'config.json'), 'utf8')).toContain(APP);

    expect((await call('close')).text).toContain('Closed');
  }, slow);

  it('a replay that fails says which step, shows it first in the report, and stops there', async () => {
    const { call } = await connect();
    await call('open', { url: `${APP}/` });
    await call('act', { steps: [click('Dune')] });
    await call('save_journey', { name: 'Broken' });
    // The saved journey now names a link the page does not have.
    const file = join(dir, '.hoike', 'journeys', 'broken.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.journey.steps.push({ event: { kind: 'click' }, targetName: 'Checkout' }, { event: { kind: 'click' }, targetName: 'Dune' });
    writeFileSync(file, JSON.stringify(j));
    const replayed = await call('replay', { name: 'broken' });
    expect(replayed.text).toMatch(/^Failed: Step 2 failed/);
    const run = join(dir, '.hoike', 'runs', readdirSync(join(dir, '.hoike', 'runs'))[0]!);
    const result = JSON.parse(readFileSync(join(run, 'result.json'), 'utf8'));
    expect(result.steps.map((s: { status: string }) => s.status)).toEqual(['pass', 'fail', 'not_run']);
    const html = readFileSync(join(run, 'report.html'), 'utf8');
    expect(html.indexOf('What failed')).toBeGreaterThan(-1);
    expect(html.indexOf('What failed')).toBeLessThan(html.indexOf('All steps'));
  }, slow);

  it('undo takes the last step off the draft and puts the page back', async () => {
    const { call } = await connect();
    await call('open', { url: `${APP}/` });
    await call('act', { steps: [click('Dune'), click('Home')] });
    const undone = await call('undo');
    expect(undone.text).toContain('The draft has 1');
    expect(undone.text).toContain('A desert planet');
    expect((await call('save_journey', { name: 'One' })).text).toContain('1 steps');
  }, slow);

  it('a name cannot point outside the journeys folder, and nothing recorded is not saved', async () => {
    const { call } = await connect();
    expect((await call('save_journey', { name: 'x' })).text).toMatch(/No page is open/);
    await call('open', { url: `${APP}/` });
    expect((await call('save_journey', { name: 'x' })).text).toMatch(/Nothing is recorded/);
    await call('act', { steps: [click('Dune')] });
    await call('save_journey', { name: '../../escape' });
    expect(existsSync(join(dir, '.hoike', 'journeys', 'escape.json'))).toBe(true);
    expect(existsSync(join(dir, 'escape.json'))).toBe(false);
    expect((await call('replay', { name: '../../../../etc/passwd' })).isError).toBe(true);
  }, slow);

  it('a step that would leave the site is refused', async () => {
    const { call } = await connect();
    await call('open', { url: `${APP}/` });
    const r = await call('act', { steps: [click('Elsewhere')] });
    expect(r.text).toMatch(/FAILED/);
  }, slow);
});

describe('which addresses open', () => {
  const SITE = 'https://staging.example.test/';

  it('localhost opens by itself; another address is not opened until the person answers', async () => {
    const t = await connect();
    const r = await t.call('open', { url: SITE });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Is https://staging.example.test a test site or a live site?');
    expect(r.text).toContain('Do not answer it yourself');
    expect(drivers).toHaveLength(0); // no browser was started
    expect(existsSync(t.settingsFile)).toBe(false);
  });

  it('remembers the answer, and does not ask again', async () => {
    const t = await connect();
    expect((await t.call('open', { url: SITE, site: 'test' })).isError).toBe(false);
    expect(JSON.parse(readFileSync(t.settingsFile, 'utf8'))).toMatchObject({ sites: [{ origin: 'https://staging.example.test', marking: 'test' }] });
    await t.call('close');
    expect((await t.call('open', { url: `${SITE}pricing` })).isError).toBe(false);
    await t.call('close');
    // a new server process reads the same file
    const again = await connect({ settings: readFileSync(t.settingsFile, 'utf8') });
    expect((await again.call('open', { url: SITE })).isError).toBe(false);
  });

  it('asks the person through the client when it can, and an unanswered question opens nothing', async () => {
    const yes = await connect({ elicit: 'live' });
    const r = await yes.call('open', { url: SITE });
    expect(r.isError).toBe(false);
    expect(yes.asked[0]).toContain('test site or a live site');
    expect(JSON.parse(readFileSync(yes.settingsFile, 'utf8')).sites[0].marking).toBe('live');
    await yes.call('close');

    rmSync(yes.settingsFile);
    const before = drivers.length;
    const no = await connect({ elicit: 'decline' });
    expect((await no.call('open', { url: SITE })).isError).toBe(true);
    expect(drivers.length).toBe(before);
    expect(existsSync(no.settingsFile)).toBe(false);
  });

  it('a live site is for looking: scripts and raw commands are refused, and a journey with one is not replayed', async () => {
    const t = await connect();
    await t.call('open', { url: SITE, site: 'live' });
    for (const [name, args] of [['run_script', { script: 'document.title' }], ['raw_command', { argv: ['get', 'text', 'h1'] }]] as const) {
      const r = await t.call(name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('not available on a live site');
    }
    expect((await t.call('look')).isError).toBe(false);
    await t.call('close');
    const dirFor = join(dir, '.hoike', 'journeys');
    await t.call('open', { url: APP });
    await t.call('act', { steps: [click('Dune')] });
    await t.call('save_journey', { name: 'Has a script' });
    const file = join(dirFor, 'has-a-script.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.journey.steps.push({ event: { kind: 'script', payload: 'document.title' } });
    writeFileSync(file, JSON.stringify(j));
    await t.call('close');
    expect((await t.call('replay', { name: 'has-a-script', url: SITE })).text).toContain('script or raw steps');
  }, slow);

  it('a script runs on a test site and on localhost', async () => {
    const t = await connect();
    await t.call('open', { url: APP });
    const r = await t.call('run_script', { script: 'document.title' });
    expect(r.text).not.toMatch(/live site/);
  }, slow);

  it('another spelling of a live site is not a new site', async () => {
    const live = JSON.stringify({ sites: [{ origin: 'https://staging.example.test', marking: 'live' }], allowOpenWrites: true, productionHosts: [] });
    for (const url of ['https://staging.example.test./', 'http://staging.example.test/', 'https://staging.example.test:8443/', 'https://STAGING.example.test:443/', 'https://user@staging.example.test/']) {
      const t = await connect({ settings: live });
      const r = await t.call('open', { url, site: 'test', writes: 'open' });
      expect(r.isError, url).toBe(true);
      expect(r.text, url).not.toContain('Writes go through');
      expect(r.text, url).toContain(t.settingsFile);
      expect(readFileSync(t.settingsFile, 'utf8')).toBe(live);
    }
    expect(drivers).toHaveLength(0);
  }, slow);

  it('localhost marked live cannot be written to at another address of this computer', async () => {
    const live = JSON.stringify({ sites: [{ origin: APP, marking: 'live' }], allowOpenWrites: true, productionHosts: [] });
    for (const url of ['http://127.0.0.1:3000/', 'http://127.1:3000/', 'http://127.0.0.2:3000/', 'http://[::1]:3000/', 'http://app.localhost:3000/']) {
      const t = await connect({ settings: live });
      const r = await t.call('open', { url, site: 'test', writes: 'open' });
      expect(r.isError, url).toBe(true);
      expect(r.text, url).not.toContain('Writes go through');
      expect(readFileSync(t.settingsFile, 'utf8')).toBe(live);
    }
    const ip = JSON.stringify({ sites: [{ origin: 'http://203.0.113.5', marking: 'live' }], allowOpenWrites: true, productionHosts: [] });
    const t = await connect({ settings: ip });
    const r = await t.call('open', { url: 'http://[::ffff:203.0.113.5]/', site: 'test', writes: 'open' });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('Writes go through');
    expect(drivers).toHaveLength(0);
  }, slow);

  it('a file that lists a site as test above the same site as live is read as live', async () => {
    const both = JSON.stringify({ sites: [{ origin: 'https://staging.example.test.', marking: 'test' }, { origin: 'https://staging.example.test', marking: 'live' }], allowOpenWrites: true, productionHosts: [] });
    const t = await connect({ settings: both });
    const r = await t.call('open', { url: SITE, writes: 'open' });
    expect(r.text).not.toContain('Writes go through');
  }, slow);

  it('a marking written with a final dot still matches', async () => {
    const t = await connect({ settings: JSON.stringify({ sites: [{ origin: 'https://staging.example.test.', marking: 'live' }], allowOpenWrites: true, productionHosts: [] }) });
    const r = await t.call('open', { url: SITE, site: 'test', writes: 'open' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('marked as a live site');
  }, slow);

  it('after a declined question, says to edit the settings file, not to call open again', async () => {
    const t = await connect({ elicit: 'decline' });
    const r = await t.call('open', { url: SITE });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(t.settingsFile);
    expect(r.text).not.toContain('call open again with site set');
  }, slow);

  it('an argument never replaces a marking the person made', async () => {
    const live = JSON.stringify({ sites: [{ origin: 'https://staging.example.test', marking: 'live' }], allowOpenWrites: true, productionHosts: [] });
    for (const elicit of [undefined, 'test' as const]) {
      const t = await connect({ settings: live, ...(elicit !== undefined ? { elicit } : {}) });
      const r = await t.call('open', { url: SITE, site: 'test', writes: 'open' });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('marked as a live site');
      expect(r.text).toContain(t.settingsFile);
      expect(r.text).toContain('Only the person can change it');
      expect(r.text).not.toContain('Writes go through');
      expect(readFileSync(t.settingsFile, 'utf8')).toBe(live); // not rewritten
      expect(t.asked).toHaveLength(0); // and nobody was asked to approve it
    }
    expect(drivers).toHaveLength(0);
    // the same holds the other way, and for a test site named by its own marking
    const test = await connect({ settings: JSON.stringify({ sites: [{ origin: 'https://staging.example.test', marking: 'test' }], allowOpenWrites: false, productionHosts: [] }) });
    expect((await test.call('open', { url: SITE, site: 'live' })).isError).toBe(true);
    expect((await test.call('open', { url: SITE, site: 'test' })).isError).toBe(false);
    expect(JSON.parse(readFileSync(test.settingsFile, 'utf8')).sites[0].marking).toBe('test');
  }, slow);

  it('a new site: when the client can ask, only the person\'s answer counts, not the argument', async () => {
    const t = await connect({ elicit: 'live' });
    const r = await t.call('open', { url: SITE, site: 'test' });
    expect(r.isError).toBe(false);
    expect(t.asked).toHaveLength(1);
    expect(r.text).toContain('This is a live site');
    expect(JSON.parse(readFileSync(t.settingsFile, 'utf8')).sites).toEqual([{ origin: 'https://staging.example.test', marking: 'live' }]);
    await t.call('close');

    rmSync(t.settingsFile);
    const declined = await connect({ elicit: 'decline' });
    const d = await declined.call('open', { url: SITE, site: 'test' });
    expect(d.isError).toBe(true);
    expect(existsSync(declined.settingsFile)).toBe(false);
  }, slow);

  it('a new site: when the client cannot ask, the argument is taken as before', async () => {
    const t = await connect();
    expect((await t.call('open', { url: SITE, site: 'test' })).isError).toBe(false);
    expect(JSON.parse(readFileSync(t.settingsFile, 'utf8')).sites).toEqual([{ origin: 'https://staging.example.test', marking: 'test' }]);
  }, slow);

  it('a production host stays refused, whatever the site is marked', async () => {
    const t = await connect({ settings: JSON.stringify({ sites: [{ origin: 'https://www.example.test', marking: 'test' }], allowOpenWrites: false, productionHosts: ['www.example.test'] }) });
    const r = await t.call('open', { url: 'https://www.example.test/', site: 'test' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('production host');
    expect(drivers).toHaveLength(0);
  });

  it('settings that cannot be read are never "no settings": only localhost opens', async () => {
    const t = await connect({ settings: '{ not json' });
    const r = await t.call('open', { url: SITE, site: 'test' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Nothing but localhost is opened');
    expect(readFileSync(t.settingsFile, 'utf8')).toBe('{ not json'); // not overwritten
    expect((await t.call('open', { url: APP })).isError).toBe(false);
  });

  it('only http and https addresses open', async () => {
    const t = await connect();
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.test/']) expect((await t.call('open', { url })).isError, url).toBe(true);
    expect(drivers).toHaveLength(0);
  });

  it('a second site cannot be opened inside a session', async () => {
    const t = await connect();
    await t.call('open', { url: APP });
    const r = await t.call('open', { url: SITE, site: 'test' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Call close first');
  }, slow);
});

describe('writes that go through', () => {
  const test = (allowOpenWrites: boolean): string => JSON.stringify({ sites: [{ origin: APP, marking: 'test' }], allowOpenWrites, productionHosts: [] });

  it('need the site marked a test site (localhost too) and the person\'s permission, and say which is missing', async () => {
    const unmarked = await connect({ settings: JSON.stringify({ sites: [], allowOpenWrites: true, productionHosts: [] }) });
    expect((await unmarked.call('open', { url: APP, writes: 'open' })).text).toMatch(/is http:\/\/localhost:3000 a test site or a live site/);
    const forbidden = await connect({ settings: test(false) });
    const r = await forbidden.call('open', { url: APP, writes: 'open' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"allowOpenWrites": true');
    expect(r.text).toContain(forbidden.settingsFile);
    const live = await connect({ settings: JSON.stringify({ sites: [{ origin: APP, marking: 'live' }], allowOpenWrites: true, productionHosts: [] }) });
    expect((await live.call('open', { url: APP, writes: 'open' })).text).toContain('live site');
    expect(drivers).toHaveLength(0);
  });

  it('are listed, kept in the journey, and repeated only when asked for by name', async () => {
    const t = await connect({ settings: test(true) });
    expect((await t.call('open', { url: APP, writes: 'open' })).text).toContain('Writes go through in this session');
    expect(drivers[0]!.guardCalls).toMatchObject([{ blockUnsafe: false }]);
    drivers[0]!.endObservation = async () => ({ console: [], network: [{ method: 'POST', url: `${APP}/api/books`, status: 201, startMs: 1, durationMs: 1 }] }) as never;
    expect((await t.call('act', { steps: [click('Dune')] })).text).toContain('a POST to /api/books went through (201)');
    expect((await t.call('act', { steps: [click('Home')] })).isError).toBe(false);
    const undone = await t.call('undo');
    expect(undone.text).toMatch(/doing them again would save it twice/);
    await t.call('save_journey', { name: 'Add a book' });
    await t.call('close');
    expect((await t.call('replay', { name: 'add-a-book' })).text).toMatch(/Tell the person what it will change/);
    const before = drivers.length;
    const ran = await t.call('replay', { name: 'add-a-book', writes: 'open' });
    expect(drivers).toHaveLength(before + 1);
    expect(ran.text).toContain('It changed the app (nothing is cleaned up)');
    const run = join(dir, '.hoike', 'runs', readdirSync(join(dir, '.hoike', 'runs'))[0]!);
    expect(JSON.parse(readFileSync(join(run, 'result.json'), 'utf8')).writes).toEqual([]);
    expect(readFileSync(join(run, 'report.html'), 'utf8')).toContain('What it changed');
  }, slow);
});
