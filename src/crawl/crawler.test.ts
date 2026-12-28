import { describe, it, expect } from 'vitest';
import { crawl as crawlFrom, type CrawledPage, type CrawlOptions } from './crawler.js';
import type { BrowserDriver, A11ySnapshot, Landmark } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';

// The crawler on its own: which link it follows, and which it stays away from. What a job reports of it, the budgets, the deny list and the places left out are in `job/crawl-visits.test.ts`.

const STAGING = 'https://staging.example.com';

interface FakeLink { name: string; region?: Landmark[]; href?: string; /** Where a click goes. */ to?: string }

/** Pages by address. `reads` false: a driver that can't say where a link goes. */
function browser(pages: Record<string, FakeLink[]>, o: { reads?: boolean; shows?: (url: string, links: FakeLink[]) => FakeLink[] } = {}) {
  let current = '';
  let links: FakeLink[] = [];
  const clicked: string[] = [];
  const opened: string[] = [];
  const at = (ref: string): FakeLink => links[Number(ref.slice(2))]!;
  const driver: BrowserDriver = {
    open: async (url) => { opened.push(url); current = url; },
    applyAuth: async () => {},
    close: async () => {},
    snapshot: async (): Promise<A11ySnapshot> => {
      const page = pages[current];
      if (!page) throw new Error(`a page outside the fixture was loaded: ${current}`);
      links = o.shows?.(current, page) ?? page;
      return { url: current, sig: `look of ${String(page.length)}`, elements: links.map((l, i) => ({ ref: `@e${String(i)}`, role: 'link', name: l.name, ...(l.region !== undefined ? { region: l.region } : {}) })) };
    },
    dispatch: async (event: EngineEvent) => {
      const link = at(event.target!.ref);
      clicked.push(link.name);
      current = link.to ?? link.href ?? current;
    },
    ...(o.reads === false ? {} : { hrefOf: async (ref: string) => at(ref).href }),
  };
  return { driver, clicked, opened };
}

async function crawl(b: ReturnType<typeof browser>, start: string, opts: Partial<CrawlOptions> = {}) {
  const pages: CrawledPage[] = [];
  const found = await crawlFrom(b.driver, { startUrls: [start], onDone: (p) => { pages.push(p); }, ...opts });
  pages.sort((x, y) => x.order - y.order);
  return { ...found, pages: pages.map((p) => p.snapshot.url), links: pages.flatMap((p) => p.links) };
}

describe('how far a crawl goes', () => {
  const chain = { '/a': [{ name: 'B', to: '/b' }], '/b': [{ name: 'C', to: '/c' }, { name: 'A', to: '/a' }], '/c': [] };

  it('to every page it can reach, and round in no circles', async () => {
    const r = await crawl(browser(chain), '/a');
    expect(r.pages).toEqual(['/a', '/b', '/c']);
    expect(r.links.map((l) => l.to)).toEqual(['/b', '/c', '/a']);
    expect(r).not.toHaveProperty('ended');
  });

  it('no deeper than it may', async () => {
    const b = browser(chain);
    expect((await crawl(b, '/a', { maxDepth: 1 })).pages).toEqual(['/a', '/b']);
    expect(b.clicked).toEqual(['B']);
  });

  it('nowhere once it is told to stop, and that is no end of its own', async () => {
    const stop = new AbortController();
    const r = await crawl(browser(chain), '/a', { signal: stop.signal, onPage: () => stop.abort() });
    expect(r.pages).toEqual(['/a']);
    expect(r).not.toHaveProperty('ended');
  });

  it('tells of every page it found when it ends in an error', async () => {
    const pages: string[] = [];
    const b = browser({ '/a': [{ name: 'B', to: '/b' }, { name: 'Gone', to: '/gone' }], '/b': [] });
    await expect(crawlFrom(b.driver, { startUrls: ['/a'], onDone: (p) => { pages.push(p.snapshot.url); } })).rejects.toThrow('/gone');
    // /a waited for its last click, which broke the browser.
    expect(pages).toEqual(['/b', '/a']);
  });
});

describe('crawl never loads a page outside the allowed origins', () => {
  const pages = {
    [`${STAGING}/`]: [{ name: 'Story', href: `${STAGING}/story` }, { name: 'Footer: example.com', href: 'https://example.com/' }, { name: 'Metadata', href: 'http://169.254.169.254/latest/' }, { name: 'Mail', href: 'mailto:a@b.test' }],
    [`${STAGING}/story`]: [],
  };

  it('skips a footer link to production without opening it, but follows internal links', async () => {
    const b = browser(pages);
    const r = await crawl(b, `${STAGING}/`, { allowedOrigins: [STAGING] });
    expect([b.opened, b.clicked]).toEqual([[`${STAGING}/`, `${STAGING}/story`], []]);
    expect(r.links.map((l) => l.to)).toEqual([`${STAGING}/story`]);
  });

  it('fails closed when an allowlist is set but the driver cannot read link addresses', async () => {
    const b = browser(pages, { reads: false });
    expect((await crawl(b, `${STAGING}/`, { allowedOrigins: [STAGING] })).pages).toEqual([`${STAGING}/`]);
    expect(b.clicked).toEqual([]);
  });

  it('without an allowlist (fixture crawls) opens no page of another origin either', async () => {
    const b = browser(pages);
    await crawl(b, `${STAGING}/`);
    expect(b.opened).toEqual([`${STAGING}/`, `${STAGING}/story`]);
  });

  it('lists a link to another app of the environment, and does not go there', async () => {
    const other = 'https://docs.example.com';
    const b = browser({ [`${STAGING}/`]: [{ name: 'Docs', href: `${other}/start` }] });
    const r = await crawl(b, `${STAGING}/`, { allowedOrigins: [STAGING, other] });
    expect(r.links.map((l) => l.to)).toEqual([`${other}/start`]);
    expect(b.opened).toEqual([`${STAGING}/`]);
  });

  it('a start address that leads out of it ends the crawl', async () => {
    const b = browser({ 'https://login.test/': [] });
    const { driver } = b;
    const away: BrowserDriver = { ...driver, open: () => driver.open('https://login.test/') };
    await expect(crawlFrom(away, { startUrls: [`${STAGING}/`], allowedOrigins: [STAGING] })).rejects.toThrow('outside this environment');
  });
});

describe('same-named links are separate links', () => {
  const MENU = [{ role: 'banner' }, { role: 'navigation', name: 'Main' }];
  const FOOT = [{ role: 'contentinfo' }];
  /** /pricing has "For members" in the menu and in the footer; they go to different pages. */
  const pages = {
    '/pricing': [{ name: 'For members', region: MENU, to: '/menu' }, { name: 'For members', region: FOOT, to: '/footer' }, { name: 'Edit', region: [], to: '/edit-1' }, { name: 'Edit', region: [], to: '/edit-2' }],
    '/menu': [], '/footer': [], '/edit-1': [], '/edit-2': [],
  };

  it('each is clicked, and says where it alone led', async () => {
    const r = await crawl(browser(pages), '/pricing');
    expect(r.links.map((l) => [l.to, l.element.region, l.element.ordinal])).toEqual([['/menu', MENU, undefined], ['/footer', FOOT, undefined], ['/edit-1', [], 1], ['/edit-2', [], 2]]);
    expect(r.pages).toEqual(['/pricing', '/menu', '/footer', '/edit-1', '/edit-2']);
  });

  it('one that is gone when the page is opened again is told of, not mis-clicked', async () => {
    let reads = 0;
    const b = browser(pages, { shows: (url, links) => (url === '/pricing' && reads++ > 0 ? links.filter((l) => l.region !== FOOT) : links) });
    const r = await crawl(b, '/pricing');
    expect(b.clicked).toEqual(['For members', 'Edit', 'Edit']);
    expect(r.links.map((l) => l.to)).toEqual(['/menu', '/edit-1', '/edit-2']);
    expect(r.skipped).toEqual([{ address: '/pricing', reason: 'drifted', link: 'For members' }]);
  });
});
