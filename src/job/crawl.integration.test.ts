import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobEvent } from '../contract/result.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { runCrawlJob } from './crawl.js';

// Opt-in: a crawl of a small app in a real Chrome.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/job/crawl.integration.test.ts

const PEOPLE = ['anna', 'ben', 'cara', 'dan', 'eva'];
const row = (name: string) => `<tr><td><a href="/people/${name}">${name}</a></td><td><button>Edit</button></td></tr>`;
const FORM = '<h1>Sign in</h1><form aria-label="Sign in"><label>Email <input type="email"></label><label>Password <input type="password"></label><button>Sign in</button></form>';

const PAGES: Record<string, string> = {
  '/': `<h1>Home</h1><nav aria-label="Main"><a href="/people">People</a> <a href="/feed">Feed</a> <a href="/logout">Sign out</a> <a href="https://elsewhere.test/">Partner</a></nav>
    <span role="link" tabindex="0" onclick="location.href='/reports'">Reports</span>`,
  '/people': `<h1>People</h1><table>${PEOPLE.map(row).join('')}</table>`,
  '/reports': '<h1>Reports</h1><button>Export</button>',
  // Another button each time it is read.
  '/feed': '<h1>Feed</h1><div id="d"></div><script>let n = 0; setInterval(() => { n++; d.innerHTML = "<button>" + String.fromCharCode(97 + n % 26, 97 + (n * 7) % 25) + "</button>"; }, 20);</script>',
  ...Object.fromEntries(PEOPLE.map((p) => [`/people/${p}`, `<h1>Person</h1><button>Message</button>`])),
};

describe.skipIf(!AB_BIN)('a crawl in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const asked: string[] = [];
  /** The session is gone once this address was asked for. */
  let endsAt: string | undefined;
  let gone = false;
  let server: http.Server;
  let origin = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? '/';
      if (PAGES[path] === undefined && path !== '/logout') { res.writeHead(404).end(); return; }
      asked.push(path);
      if (path === endsAt) gone = true;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>App</title><main>${gone ? FORM : PAGES[path] ?? 'Bye'}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  const run = async (session: string) => {
    asked.length = 0;
    const raw = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    made.push({ session, driver: raw });
    const events: JobEvent[] = [];
    const finished = await runCrawlJob(
      { jobId: 'j', capture: 'light', target: { baseUrls: { web: origin }, allowedOrigins: [origin] }, map: { revisionId: 'map_1', entries: [{ screenId: 'scr_person', app: 'web', path: '/people/:name' }] }, signIn: { how: 'recipe' }, work: { role: 'admin', startUrls: [`${origin}/`], maxStates: 6, stopWhenFull: true } },
      { driver: withSemanticSig(withSettleOnNavigate(raw)), runner: { version: '1', where: 'customer' }, emit: async (e) => { events.push(e); } },
    );
    const visits = events.flatMap((e) => (e.type === 'step' ? e.visits ?? [] : []));
    const path = (a: string) => a.replace(origin, '');
    return { finished, visits: visits.map((v) => ({ path: path(v.address), sig: v.sig, links: v.links.map((l) => path(l.to)) })), skipped: (finished.skipped ?? []).map((s) => [path(s.address), s.reason]) };
  };

  it('finds each page by its address, spends its size on variety, and leaves the sign-out alone', async () => {
    const r = await run('hk-crawl-1');
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 6, ended: 'page_limit' } });
    expect(r.visits.map((v) => v.path).sort()).toEqual(['/', '/feed', '/people', '/people/anna', '/people/ben', '/reports']);
    expect(r.visits.find((v) => v.path === '/')!.links.sort()).toEqual(['/feed', '/people', '/reports']);
    expect(r.visits.find((v) => v.path === '/people')!.links).toEqual(PEOPLE.map((p) => `/people/${p}`));
    expect(r.visits.find((v) => v.path === '/people/anna')!.sig).toBe(r.visits.find((v) => v.path === '/people/ben')!.sig);
    expect(r.skipped).toEqual(expect.arrayContaining([['/logout', 'denied'], ['/feed', 'unsettled']]));
    expect(asked).not.toContain('/logout');
  }, 180_000);

  it('stops when the session ends', async () => {
    endsAt = '/people';
    const r = await run('hk-crawl-2');
    expect(r.finished).toMatchObject({ status: 'error', summary: { error: 'session_lost', ended: 'session_lost' } });
    expect(r.skipped).toContainEqual(['/people', 'session_lost']);
    expect(r.visits.map((v) => v.path)).not.toContain('/people');
  }, 180_000);
});
