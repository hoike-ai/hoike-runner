import { describe, expect, it, vi } from 'vitest';
import type { FinishedEvent, JobEvent, StepEvent } from '../contract/index.js';
import { acceptEvent } from '../contract/index.js';
import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import type { MapEntry } from '../map/index.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { runCrawlJob, type CrawlJob, type CrawlJobDeps } from './crawl.js';

// What a crawl opens, the visits it reports, and what it says of what it did not open: a site in memory whose links have addresses, as a browser reads them.

const SITE = 'http://localhost:3000';

// Which pages are measured is the crawl's; how one is measured is tested with `measureStep`.
vi.mock('./measure.js', () => ({
  measureStep: async () => ({ device: { width: 1, height: 1, scale: 1, touch: false }, elements: [], segments: [], viewportHeight: 1, pageHeight: 1, gaps: [], timings: {} }),
}));

interface FakeLink { name?: string; href?: string; /** Where a click goes, for a link with no address. */ clicks?: string; /** What a click shows on the same page. */ shows?: FakeLink[] }
interface FakePage {
  links?: FakeLink[];
  others?: Array<{ role: string; name: string }>;
  /** Opening it lands here. */
  sendsTo?: string;
  /** It never looks the same twice. */
  restless?: true;
  /** It can't be opened. */
  broken?: true;
}

/** Every page looks alike but for its links: what tells pages apart is the address. */
function site(pages: Record<string, FakePage>) {
  const opened: string[] = [];
  const clicked: string[] = [];
  let at = '';
  let shown: FakeLink[] = [];
  let ticks = 0;
  const pathOf = (url: string): string => (url.startsWith(SITE) ? url.slice(SITE.length) : url);
  const page = (): FakePage => pages[at] ?? {};
  const links = (): FakeLink[] => [...(page().links ?? []), ...shown];
  const go = (path: string): void => {
    shown = [];
    at = path;
    const to = page().sendsTo;
    if (to !== undefined) at = to;
  };
  const driver: BrowserDriver = {
    applyAuth: async () => undefined,
    close: async () => undefined,
    open: async (url) => {
      opened.push(pathOf(url));
      if (pages[pathOf(url)]?.broken) throw new Error('net::ERR_ABORTED');
      go(pathOf(url));
    },
    snapshot: async (): Promise<A11ySnapshot> => ({
      url: at.startsWith('http') ? at : `${SITE}${at}`,
      sig: `look:${String(links().length)}${page().restless ? `~${String(++ticks)}` : ''}`,
      elements: [
        ...links().map((l, i) => ({ ref: `@e${String(i)}`, role: 'link', ...(l.name !== undefined ? { name: l.name } : {}) })),
        ...(page().others ?? []).map((f, i) => ({ ref: `@f${String(i)}`, value: 'typed', ...f })),
      ],
    }),
    hrefOf: async (ref) => {
      const href = links()[Number(ref.slice(2))]?.href;
      return href === undefined ? undefined : new URL(href, `${SITE}${at}`).toString();
    },
    dispatch: async (e: EngineEvent) => {
      const link = links()[Number(e.target?.ref.slice(2))];
      clicked.push(link?.name ?? e.target?.ref ?? '');
      if (link?.shows !== undefined) shown = link.shows;
      const to = link?.clicks ?? link?.href;
      if (to !== undefined) go(to);
    },
  };
  return { driver, opened, clicked };
}

const job = (over: Partial<CrawlJob> = {}, work: Partial<CrawlJob['work']> = {}): CrawlJob => ({
  jobId: 'jr_1', capture: 'full', target: { baseUrls: { web: SITE }, allowedOrigins: [SITE] }, maxSeconds: 900, ...over,
  work: { role: 'anonymous', startUrls: [`${SITE}/`], maxStates: 40, stopWhenFull: true, ...work },
});

async function crawled(pages: Record<string, FakePage>, work: Partial<CrawlJob['work']> = {}, over: Partial<CrawlJob> = {}, deps: Partial<CrawlJobDeps> = {}) {
  const s = site(pages);
  const steps: StepEvent[] = [];
  const finished: FinishedEvent = await runCrawlJob(job(over, work), {
    driver: withSettleOnNavigate(s.driver), runner: { version: '1.0.0', where: 'customer' },
    emit: async (e: JobEvent) => {
      const wire = acceptEvent(JSON.parse(JSON.stringify(e)));
      if (!wire.ok) throw new Error(wire.message);
      if (e.type === 'step') steps.push(e);
    },
    ...deps,
  });
  const short = (address: string): string => (address === `${SITE}/` ? '/' : address.replace(SITE, ''));
  const visits = [...steps].sort((a, b) => a.step - b.step).flatMap((e) => e.visits ?? []);
  return {
    ...s, finished, steps, visits,
    pages: visits.map((v) => short(v.address)),
    links: visits.flatMap((v) => v.links.map((l) => `${short(v.address)} -${l.element.name ?? '(no name)'}-> ${short(l.to)}`)),
    skipped: (finished.skipped ?? []).map((x) => ({ ...x, address: short(x.address) })),
  };
}

const MENU: FakeLink[] = [{ name: 'Home', href: '/' }, { name: 'Books', href: '/books' }, { name: 'People', href: '/people' }, { name: 'About', href: '/about' }];
const MENUS = { '/': { links: MENU }, '/books': { links: MENU }, '/people': { links: MENU }, '/about': { links: MENU } };
const numbered = (n: number, path: string): FakeLink[] => Array.from({ length: n }, (_, i) => ({ name: `${path} ${String(i)}`, href: `/${path}/${String(i)}` }));

describe('what a crawl reports', () => {
  it('is one visit for each address, though the pages all look the same, and no graph of looks', async () => {
    const r = await crawled(MENUS);
    expect(r.pages).toEqual(['/', '/books', '/people', '/about']);
    expect(new Set(r.visits.map((v) => v.sig)).size).toBe(1);
    expect(r.steps.map((s) => s.visits?.length)).toEqual([1, 1, 1, 1]);
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 4 } });
    expect(r.finished).not.toHaveProperty('graph');
  });

  it('is what the page has, without what is in its fields, and where its links lead', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Books', href: '/books' }], others: [{ role: 'textbox', name: 'Search' }] } });
    expect(r.visits[0]).toEqual({
      at: expect.any(Number), address: `${SITE}/`, sig: 'look:1', elements: [{ role: 'link', name: 'Books' }, { role: 'textbox', name: 'Search' }],
      links: [{ to: `${SITE}/books`, element: { role: 'link', name: 'Books' } }],
    });
  });

  it('lists a link to a page it has been to, and none to the page itself', async () => {
    const r = await crawled(MENUS);
    expect(r.links).toHaveLength(12);
    expect(r.links).toEqual(expect.arrayContaining(['/ -Books-> /books', '/about -Home-> /']));
    expect(r.links).not.toContain('/books -Books-> /books');
  });

  it('shows no secret of an address, and keeps the words of the map', async () => {
    const long = 'how-we-rebuilt-our-billing-in-a-week';
    const pages = { '/': { links: [{ name: 'Post', href: `/blog/${long}` }, { name: 'Join', href: '/join?token=abc123' }] } };
    const entries = [{ screenId: 'scr_1', app: 'web', path: `/blog/${long}` }];
    const r = await crawled(pages, {}, { map: { revisionId: 'map_1', entries } });
    expect(r.pages).toEqual(['/', `/blog/${long}`, '/join?token=…']);
    expect(r.links).toEqual([`/ -Post-> /blog/${long}`, '/ -Join-> /join?token=…']);
    expect((await crawled(pages)).pages[1]).toBe('/blog/…');
  });

  it('is the address it ended on, and that one is not opened again', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Old', href: '/old' }, { name: 'New', href: '/new' }] }, '/old': { sendsTo: '/new' }, '/new': {} });
    expect(r.opened).toEqual(['/', '/old']);
    expect(r.pages).toEqual(['/', '/new']);
  });

  it('is sent as it goes: a page is told of before the next is opened, when it has nothing to click', async () => {
    const at: string[] = [];
    const s = site(MENUS);
    await runCrawlJob(job(), { driver: s.driver, runner: { version: '1.0.0', where: 'customer' }, emit: async (e) => { if (e.type === 'step') at.push(`${String(e.step)}:${String(s.opened.length)}`); } });
    expect(at).toEqual(['0:1', '1:2', '2:3', '3:4']);
  });
});

describe('what a crawl opens', () => {
  it('is each address once, though every page repeats the menu', async () => {
    const r = await crawled(MENUS);
    expect([r.opened, r.clicked]).toEqual([['/', '/books', '/people', '/about'], []]);
  });

  it('is each address once over all its start paths', async () => {
    expect((await crawled(MENUS, { startUrls: [`${SITE}/`, `${SITE}/books`] })).opened).toEqual(['/', '/books', '/people', '/about']);
  });

  it('takes two spellings of one address as one: host, fragment, order of the query, last slash, campaign tags', async () => {
    const same = ['/books?b=2&a=1', '/books/?a=1&b=2', 'HTTP://LOCALHOST:3000/books?a=1&b=2#top', '/books?a=1&b=2&utm_source=mail'];
    const r = await crawled({ '/': { links: same.map((href, i) => ({ name: `Link ${'abcd'[i]!}`, href })) } });
    expect(r.opened).toEqual(['/', '/books?b=2&a=1']);
  });

  it('keeps the pages of an app that routes in the fragment apart', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Books', href: '/#/books' }, { name: 'People', href: '/#/people' }, { name: 'Top', href: '/#top' }] } });
    expect(r.opened).toEqual(['/', '/#/books', '/#/people']);
    expect(r.pages).toEqual(['/', '/#/books', '/#/people']);
  });

  it('is never a page of another origin, and never a button', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Partner', href: 'https://partner.test/' }], others: [{ role: 'button', name: 'New book' }] } });
    expect([r.opened, r.clicked, r.links]).toEqual([['/'], [], []]);
  });

  it('is no more pages than it may, and it says that some were left', async () => {
    const r = await crawled(MENUS, { maxStates: 2 });
    expect(r.pages).toEqual(['/', '/books']);
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 2, ended: 'page_limit' } });
    expect((await crawled(MENUS, { maxStates: 4 })).finished.summary).not.toHaveProperty('ended');
  });

  it('is nothing after its time, and it says so', async () => {
    const r = await crawled(MENUS, {}, {}, { beganAt: Date.now() - 901_000 });
    expect(r.pages).toEqual(['/']);
    expect(r.finished).toMatchObject({ status: 'passed', summary: { ended: 'time_limit' } });
  });
});

describe('how a crawl spends its pages', () => {
  const others = ['books', 'people', 'about', 'prices'].map((p) => ({ name: p, href: `/${p}` }));

  it('with no map: two addresses of one shape while another shape waits, then the rest', async () => {
    const pages = { '/': { links: [...numbered(6, 'lessons'), ...others] } };
    const r = await crawled(pages);
    expect(r.opened).toEqual(['/', '/lessons/0', '/lessons/1', '/books', '/people', '/about', '/prices', '/lessons/2', '/lessons/3', '/lessons/4', '/lessons/5']);
    expect((await crawled(pages, { maxStates: 7 })).pages).toEqual(['/', '/lessons/0', '/lessons/1', '/books', '/people', '/about', '/prices']);
  });

  const map = (...paths: Array<string | Partial<MapEntry>>) => ({ revisionId: 'map_1', entries: paths.map((p, i): MapEntry => ({ screenId: `scr_${String(i)}`, app: 'web', path: '/', ...(typeof p === 'string' ? { path: p } : p) })) });

  it('with a map: two addresses of one entry, whatever their shapes', async () => {
    const names = ['anna', 'ben', 'cleo', 'dora'].map((n) => ({ name: n, href: `/people/${n}` }));
    const pages = { '/': { links: [...names, ...others] } };
    expect((await crawled(pages, { maxStates: 5 })).pages).toEqual(['/', '/people/anna', '/people/ben', '/people/cleo', '/people/dora']);
    const r = await crawled(pages, { maxStates: 7 }, { map: map('/people/:name') });
    expect(r.pages).toEqual(['/', '/people/anna', '/people/ben', '/books', '/people', '/about', '/prices']);
  });

  it('with a map: two entries of one shape have two each', async () => {
    const tabs = ['a', 'b'].flatMap((tab) => numbered(3, 'groups').map((l) => ({ name: `${l.name!} ${tab}`, href: `${l.href!}?tab=${tab}` })));
    const r = await crawled({ '/': { links: [...tabs, { name: 'About', href: '/about' }] } }, { maxStates: 6 }, { map: map({ path: '/groups/:id', query: { tab: 'a' } }, { path: '/groups/:id', query: { tab: 'b' } }) });
    expect(r.pages).toEqual(['/', '/groups/0?tab=a', '/groups/1?tab=a', '/groups/0?tab=b', '/groups/1?tab=b', '/about']);
  });

  it('with a map: what fits no entry is still crawled, by its shape', async () => {
    const r = await crawled({ '/': { links: [...numbered(4, 'old'), ...others] } }, { maxStates: 5 }, { map: map('/books') });
    expect(r.pages).toEqual(['/', '/old/0', '/old/1', '/books', '/people']);
  });

  it('measures the first page of each entry, and the next one when the first was of no use', async () => {
    const measured = async (used: boolean): Promise<string[]> => {
      const out: string[] = [];
      const s = site({ '/': { links: numbered(3, 'lessons') } });
      await runCrawlJob(job({ capture: 'review' }), {
        driver: s.driver, runner: { version: '1.0.0', where: 'customer' }, pictures: { keep: async () => ({ pictureId: 'shot_1', sent: true }) }, measuring: {} as never,
        emit: async (e) => { if (e.type === 'step' && e.measurement !== undefined) { out.push(e.visits![0]!.address.replace(SITE, '')); return { measurementUsed: used }; } return undefined; },
      });
      return out;
    };
    expect(await measured(true)).toEqual(['/', '/lessons/0']);
    expect(await measured(false)).toEqual(['/', '/lessons/0', '/lessons/1', '/lessons/2']);
  });
});

describe('a link with no address', () => {
  it('is clicked, says where it led, and that page is opened by its address', async () => {
    const r = await crawled({ '/': { links: [{ href: '/icon' }, { name: 'Panel', clicks: '/panel' }, { name: 'Books', href: '/books' }] }, '/panel': { links: [{ name: 'Deep', href: '/deep' }] } });
    expect(r.clicked).toEqual(['Panel']);
    expect(r.opened).toEqual(['/', '/icon', '/books', '/', '/panel', '/deep']);
    expect(r.links).toEqual(['/ -(no name)-> /icon', '/ -Books-> /books', '/ -Panel-> /panel', '/panel -Deep-> /deep']);
    expect(r.pages).toEqual(['/', '/icon', '/books', '/panel', '/deep']);
  });

  it('that shows something on the same page adds the links it shows, and no visit', async () => {
    const r = await crawled({ '/': { links: [{ name: 'More', shows: [{ name: 'Archive', href: '/archive' }, { name: 'Sign out', href: '/bye' }] }] } });
    expect(r.pages).toEqual(['/', '/archive']);
    expect(r.links).toEqual(['/ -Archive-> /archive']);
    expect(r.skipped).toEqual([{ address: '/bye', reason: 'denied', link: 'Sign out' }]);
  });

  it('is not clicked once the crawl has all the pages it may have, and its page is told of all the same', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Panel', clicks: '/panel' }] } }, { maxStates: 1 });
    expect([r.pages, r.clicked, r.finished.summary.ended]).toEqual([['/'], [], 'page_limit']);
  });
});

describe('what a crawl never follows', () => {
  it.each<[string, FakeLink, string]>([
    ['its name', { name: 'Log out', href: '/bye' }, '/bye'], ['its name, with no address', { name: 'Sign out', clicks: '/bye' }, '/'], ['a segment', { name: 'Leave', href: '/users/sign_out' }, '/users/sign_out'],
    ['a word in camel case', { name: 'Leave', href: '/account/logOut' }, '/account/logOut'], ['a word of the query', { name: 'Leave', href: '/index.php?action=logout' }, '/index.php?action=logout'],
    ['delete', { name: 'Bin', href: '/books/5/delete' }, '/books/5/delete'], ['remove', { name: 'REMOVE', href: '/books/5/x' }, '/books/5/x'], ['unsubscribe', { name: 'Stop mail', href: '/mail/unsubscribe?u=1' }, '/mail/unsubscribe?u=1'],
  ])('a link that signs out or acts in one click, by %s', async (_by, link, address) => {
    const r = await crawled({ '/': { links: [link, { name: 'Books', href: '/books' }] } });
    expect([r.opened, r.clicked]).toEqual([['/', '/books'], []]);
    expect(r.skipped).toEqual([{ address, reason: 'denied', link: link.name }]);
    expect(r.finished.status).toBe('passed');
  });

  it('an address that one link says deletes, from another link either', async () => {
    const r = await crawled({ '/': { links: [{ href: '/books/5/rm' }, { name: 'Delete', href: '/books/5/rm' }, { name: 'Books', href: '/books' }] } });
    expect(r.opened).toEqual(['/', '/books']);
  });

  it('and lists one of each kind, so that a long table does not fill the list', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ name: 'Delete', href: `/books/${String(i)}/delete` }));
    const r = await crawled({ '/': { links: [...rows, { name: 'Log out', href: '/bye' }] } });
    expect(r.skipped.map((s) => s.address)).toEqual(['/books/0/delete', '/bye']);
  });

  it('but a word that only holds one of those is followed', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Deleted items', href: '/deleted-items' }, { name: 'Undeletable', href: '/undeletable' }] } });
    expect(r.opened).toEqual(['/', '/deleted-items', '/undeletable']);
  });
});

describe('what a crawl says of the places it could not go on from', () => {
  it('a page that never settles is reported, its links are left, and the crawl goes on', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Clock', href: '/clock/7' }, { name: 'Books', href: '/books' }] }, '/clock/7': { restless: true, links: [{ name: 'Hidden', href: '/hidden' }] } });
    expect(r.finished.status).toBe('passed');
    expect(r.skipped).toEqual([{ address: '/clock/7', reason: 'unsettled' }]);
    expect(r.pages).toEqual(['/', '/clock/7', '/books']);
    expect(r.visits[1]!.links).toEqual([]);
  });

  it('so is a start page that never settles', async () => {
    const r = await crawled({ '/': { restless: true, links: [{ name: 'Books', href: '/books' }] } });
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 1 } });
    expect(r.skipped).toEqual([{ address: '/', reason: 'unsettled' }]);
  });

  it('an address that does not open, or that leads out of the site', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Report', href: '/report.pdf' }, { name: 'Go', href: '/go' }, { name: 'Books', href: '/books' }] }, '/report.pdf': { broken: true }, '/go': { sendsTo: 'https://partner.test/' } });
    expect(r.skipped).toEqual([{ address: '/report.pdf', reason: 'not_opened' }, { address: '/go', reason: 'not_opened' }]);
    expect(r.pages).toEqual(['/', '/books']);
  });

  it('a page that is another one when it is opened again to click a link', async () => {
    const pages: Record<string, FakePage> = { '/': { links: [{ name: 'Panel', clicks: '/panel' }, { name: 'Side', clicks: '/side' }, { name: 'Books', href: '/books' }] } };
    // Opening the books changes what the home page is.
    Object.defineProperty(pages, '/books', { get: () => { pages['/'] = { sendsTo: '/other' }; return {}; } });
    const r = await crawled(pages);
    expect(r.clicked).toEqual([]);
    expect(r.finished.status).toBe('passed');
    expect(r.skipped).toEqual([{ address: '/', reason: 'drifted' }]);
    expect(r.opened).toEqual(['/', '/books', '/']);
  });

  it('nothing when it left nothing out', async () => {
    expect((await crawled({ '/': {} })).finished).not.toHaveProperty('skipped');
  });
});

describe('a crawl as a role that signs in', () => {
  const LOGIN: FakePage = { others: [{ role: 'textbox', name: 'Password' }, { role: 'button', name: 'Sign in' }] };
  /** From the moment `path` is opened, everything asks to sign in. */
  const losesSessionAt = (pages: Record<string, FakePage>, path: string): Record<string, FakePage> => {
    Object.defineProperty(pages, path, { get: () => { pages['/'] = { sendsTo: '/login' }; return { sendsTo: '/login' }; } });
    return pages;
  };

  it('stops when the session is lost, says so, and keeps what it found', async () => {
    const links = [{ name: 'Panel', clicks: '/panel' }, { name: 'Books', href: '/books' }, { name: 'People', href: '/people' }, { name: 'About', href: '/about' }];
    const r = await crawled(losesSessionAt({ '/': { links }, '/login': LOGIN, '/books': {} }, '/people'), { role: 'member' });
    expect(r.finished).toMatchObject({ status: 'error', summary: { steps: 2, error: 'session_lost', ended: 'session_lost', reason: expect.stringMatching(/signed out/) } });
    expect(r.skipped).toEqual([{ address: '/people', reason: 'session_lost' }]);
    expect(r.pages).toEqual(['/', '/books']);
    expect(r.opened).not.toContain('/about');
  });

  it('stops too when it finds out on the way back to click a link', async () => {
    const pages: Record<string, FakePage> = { '/': { links: [{ name: 'Panel', clicks: '/panel' }, { name: 'Books', href: '/books' }] }, '/login': LOGIN };
    Object.defineProperty(pages, '/books', { get: () => { pages['/'] = { sendsTo: '/login' }; return {}; } });
    const r = await crawled(pages, { role: 'member' });
    expect(r.finished.summary).toMatchObject({ error: 'session_lost' });
    expect(r.pages).toEqual(['/', '/books']);
  });

  it('goes on past one page that asks to sign in again while the start page does not', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Admin', href: '/admin' }, { name: 'Books', href: '/books' }] }, '/admin': { sendsTo: '/login' }, '/login': LOGIN, '/books': {} }, { role: 'member' });
    expect(r.finished.status).toBe('passed');
    expect(r.skipped).toEqual([{ address: '/admin', reason: 'sign_in' }]);
    expect(r.pages).toEqual(['/', '/books']);
  });

  it('a visitor finds the sign-in page like any other', async () => {
    const r = await crawled({ '/': { links: [{ name: 'Admin', href: '/admin' }] }, '/admin': { sendsTo: '/login' }, '/login': LOGIN });
    expect([r.finished.status, r.pages]).toEqual(['passed', ['/', '/login']]);
  });

  it('a whole app: parameters, buttons and links with no address, a sign-out link, a page that never settles, and a session that ends', async () => {
    const menu: FakeLink[] = [{ name: 'Groups', href: '/groups' }, { name: 'Live', href: '/live' }, { name: 'Sign out', href: '/session/end' }];
    const app: Record<string, FakePage> = {
      '/': { links: [...menu, { name: 'What is new', clicks: '/news' }], others: [{ role: 'button', name: 'Invite' }] },
      '/groups': { links: [...menu, ...['red', 'green', 'blue'].map((n) => ({ name: n, href: `/groups/${n}` })), { name: 'Billing', href: '/billing' }] },
      '/groups/red': { links: menu }, '/groups/green': { links: menu }, '/groups/blue': { links: menu }, '/live': { restless: true }, '/news': { links: [{ name: 'Account', href: '/account' }] }, '/login': LOGIN,
    };
    const entries = ['/', '/groups', '/groups/:color', '/billing', '/live', '/news', '/account'].map((path, i) => ({ screenId: `scr_${String(i)}`, app: 'web', path }));
    const r = await crawled(losesSessionAt(app, '/account'), { role: 'member' }, { map: { revisionId: 'map_1', entries } });
    expect(r.pages).toEqual(['/', '/groups', '/live', '/groups/red', '/groups/green', '/billing', '/news']);
    expect(r.clicked).toEqual(['What is new']);
    expect(r.links).toContain('/ -What is new-> /news');
    expect(r.skipped).toEqual([{ address: '/session/end', reason: 'denied', link: 'Sign out' }, { address: '/live', reason: 'unsettled' }, { address: '/account', reason: 'session_lost' }]);
    expect(r.finished.summary).toMatchObject({ steps: 7, error: 'session_lost' });
  });
});
