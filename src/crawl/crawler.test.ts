import { describe, it, expect } from 'vitest';
import { crawl } from './crawler.js';
import type { BrowserDriver, A11ySnapshot } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';

/**
 * URL-addressable in-memory driver. `pages[url]` = { sig, links:[{name,target}] }.
 * open(url) sets current; snapshot() returns the page (refs synthesized per
 * snapshot as `${url}#${i}` to mimic agent-browser ref regeneration); a click on
 * a link ref navigates current to that link's target url.
 */
function mapDriver(pages: Record<string, { sig: string; links: { name: string; target: string }[] }>): BrowserDriver {
  let current = '';
  let refMap: Record<string, string> = {}; // ref -> target url, valid until next snapshot
  return {
    open: async (url: string) => { current = url; refMap = {}; },
    applyAuth: async () => {},
    close: async () => {},
    snapshot: async (): Promise<A11ySnapshot> => {
      const page = pages[current];
      if (!page) throw new Error(`mapDriver: no page for ${current}`);
      refMap = {};
      const elements = page.links.map((lnk, i) => {
        const ref = `${current}#${i}`;
        refMap[ref] = lnk.target;
        return { ref, role: 'link', name: lnk.name };
      });
      return { url: current, sig: page.sig, elements };
    },
    dispatch: async (event: EngineEvent) => {
      if (event.kind === 'click' && event.target) {
        const target = refMap[event.target.ref];
        if (target !== undefined) current = target;
      }
    },
  };
}

it('discovers all reachable states + edges via BFS over links', async () => {
  // a -> b, a -> c, b -> c (c is a leaf). sigs are 1:1 with urls here.
  const pages = {
    '/a': { sig: 'uss:a', links: [{ name: 'to B', target: '/b' }, { name: 'to C', target: '/c' }] },
    '/b': { sig: 'uss:b', links: [{ name: 'to C', target: '/c' }] },
    '/c': { sig: 'uss:c', links: [] },
  };
  const g = await crawl(mapDriver(pages), { startUrl: '/a' });
  expect([...g.nodes].sort()).toEqual(['uss:a', 'uss:b', 'uss:c']);
  // edges: a->b, a->c, b->c
  const norm = g.edges.map((e) => `${e.from}->${e.to}`).sort();
  expect(norm).toEqual(['uss:a->uss:b', 'uss:a->uss:c', 'uss:b->uss:c']);
});

it('respects maxStates (stops discovering new nodes past the cap)', async () => {
  const pages = {
    '/a': { sig: 'uss:a', links: [{ name: 'B', target: '/b' }] },
    '/b': { sig: 'uss:b', links: [{ name: 'C', target: '/c' }] },
    '/c': { sig: 'uss:c', links: [] },
  };
  const g = await crawl(mapDriver(pages), { startUrl: '/a', maxStates: 2 });
  expect(g.nodes.length).toBe(2);
});

it('respects maxDepth (does not expand past the depth limit)', async () => {
  const pages = {
    '/a': { sig: 'uss:a', links: [{ name: 'B', target: '/b' }] },
    '/b': { sig: 'uss:b', links: [{ name: 'C', target: '/c' }] },
    '/c': { sig: 'uss:c', links: [] },
  };
  // depth 0 = a; depth 1 = b. maxDepth 1 means b is recorded but not expanded, so c never found.
  const g = await crawl(mapDriver(pages), { startUrl: '/a', maxDepth: 1 });
  expect([...g.nodes].sort()).toEqual(['uss:a', 'uss:b']);
});

it('handles cycles without infinite looping', async () => {
  const pages = {
    '/a': { sig: 'uss:a', links: [{ name: 'B', target: '/b' }] },
    '/b': { sig: 'uss:b', links: [{ name: 'A', target: '/a' }] },
  };
  const g = await crawl(mapDriver(pages), { startUrl: '/a' });
  expect([...g.nodes].sort()).toEqual(['uss:a', 'uss:b']);
  expect(g.edges.map((e) => `${e.from}->${e.to}`).sort()).toEqual(['uss:a->uss:b', 'uss:b->uss:a']);
});

it('does not enqueue off-origin targets (same-origin bound)', async () => {
  // Start on http://localhost:5040/a. The page has a link to an external origin.
  // The external page stub exists in mapDriver so snapshot() can return after the
  // click navigates there, but the origin check prevents it from being enqueued.
  const pages: Record<string, { sig: string; links: { name: string; target: string }[] }> = {
    'http://localhost:5040/a': {
      sig: 'uss:a',
      links: [{ name: 'External', target: 'https://external.example/x' }],
    },
    // Stub for the external page: mapDriver navigates here on click so snapshot()
    // must not throw. The origin check prevents this node from being enqueued.
    'https://external.example/x': {
      sig: 'uss:external',
      links: [],
    },
  };
  const g = await crawl(mapDriver(pages), { startUrl: 'http://localhost:5040/a' });
  // The start node must be present.
  expect(g.nodes).toContain('uss:a');
  // The external sig must NOT be in nodes (off-origin; never enqueued).
  expect(g.nodes).not.toContain('uss:external');
  expect(g.nodes.length).toBe(1);
  // The edge to the external target IS recorded (informative), so edges is non-empty.
  expect(g.edges.length).toBe(1);
  expect(g.edges[0]?.from).toBe('uss:a');
});

describe('crawl never loads a page outside the allowed origins', () => {
  const STAGING = 'https://staging.example.com';
  function hrefDriver(pages: Record<string, { sig: string; links: { name: string; href: string }[] }>, withHref = true) {
    let current = '';
    let refMap: Record<string, string> = {};
    const clicked: string[] = [];
    const opened: string[] = [];
    const driver: BrowserDriver = {
      open: async (url: string) => { opened.push(url); current = url; refMap = {}; },
      applyAuth: async () => {},
      close: async () => {},
      snapshot: async (): Promise<A11ySnapshot> => {
        const page = pages[current];
        if (!page) throw new Error(`a page outside the fixture was loaded: ${current}`);
        refMap = {};
        const elements = page.links.map((l, i) => { refMap[`@e${String(i)}`] = l.href; return { ref: `@e${String(i)}`, role: 'link', name: l.name }; });
        return { url: current, sig: page.sig, elements };
      },
      dispatch: async (event: EngineEvent) => {
        if (event.kind === 'click' && event.target) {
          const target = refMap[event.target.ref]!;
          clicked.push(target);
          current = target;
        }
      },
      ...(withHref ? { hrefOf: async (ref: string) => refMap[ref] } : {}),
    };
    return { driver, clicked, opened };
  }

  const pages = {
    [`${STAGING}/`]: { sig: 'home', links: [{ name: 'Story', href: `${STAGING}/story` }, { name: 'Footer: example.com', href: 'https://example.com/' }, { name: 'Metadata', href: 'http://169.254.169.254/latest/' }] },
    [`${STAGING}/story`]: { sig: 'story', links: [] },
  };

  it('skips a footer link to production without clicking it, but follows internal links', async () => {
    const { driver, clicked } = hrefDriver(pages);
    const graph = await crawl(driver, { startUrl: `${STAGING}/`, allowedOrigins: [STAGING] });
    expect(clicked).toEqual([`${STAGING}/story`]);
    expect(graph.nodes.sort()).toEqual(['home', 'story']);
    expect(graph.edges).toHaveLength(1);
  });

  it('fails closed when an allowlist is set but the driver cannot read link addresses', async () => {
    const { driver, clicked } = hrefDriver(pages, false);
    const graph = await crawl(driver, { startUrl: `${STAGING}/`, allowedOrigins: [STAGING] });
    expect(clicked).toEqual([]);
    expect(graph.nodes).toEqual(['home']);
  });

  it('without an allowlist (fixture crawls) behaves as before', async () => {
    const { driver, clicked } = hrefDriver({ ...pages, 'https://example.com/': { sig: 'prod', links: [] }, 'http://169.254.169.254/latest/': { sig: 'meta', links: [] } });
    await crawl(driver, { startUrl: `${STAGING}/` });
    expect(clicked.length).toBe(3);
  });
});

describe('same-named links are separate edges', () => {
  const MENU = [{ role: 'banner' }, { role: 'navigation', name: 'Main' }];
  const FOOT = [{ role: 'contentinfo' }];
  /** /pricing has "For members" in the menu and in the footer; they go to different pages. */
  function pricingDriver(clicks: string[]): BrowserDriver {
    let current = '/pricing';
    return {
      open: async (url: string) => { current = url; },
      applyAuth: async () => {},
      close: async () => {},
      snapshot: async (): Promise<A11ySnapshot> => current === '/pricing'
        ? { url: current, sig: 'pricing', elements: [
            { ref: '@e6', role: 'link', name: 'For members', region: MENU },
            { ref: '@e5', role: 'link', name: 'For members', region: FOOT },
            { ref: '@e7', role: 'link', name: 'Edit', region: [] },
            { ref: '@e8', role: 'link', name: 'Edit', region: [] },
          ] }
        : { url: current, sig: current, elements: [] },
      dispatch: async (event: EngineEvent) => {
        const ref = event.target?.ref ?? '';
        clicks.push(ref);
        current = ({ '@e6': '/menu', '@e5': '/footer', '@e7': '/edit-1', '@e8': '/edit-2' } as Record<string, string>)[ref] ?? current;
      },
    };
  }

  it('two same-named links in different regions are two edges, each clicking its own ref', async () => {
    const clicks: string[] = [];
    const g = await crawl(pricingDriver(clicks), { startUrl: '/pricing' });
    expect(clicks).toEqual(['@e6', '@e5', '@e7', '@e8']);
    expect(g.edges.map((e) => [e.to, e.via.region, e.via.ordinal])).toEqual([
      ['/menu', MENU, undefined], ['/footer', FOOT, undefined], ['/edit-1', [], 1], ['/edit-2', [], 2],
    ]);
    expect(g.nodes.sort()).toEqual(['/edit-1', '/edit-2', '/footer', '/menu', 'pricing']);
  });

  it('a link whose identity is gone from the fresh snapshot is skipped, not mis-clicked', async () => {
    const clicks: string[] = [];
    const base = pricingDriver(clicks);
    let snaps = 0;
    const flaky: BrowserDriver = {
      ...base, open: base.open.bind(base), applyAuth: base.applyAuth.bind(base), close: base.close.bind(base), dispatch: base.dispatch.bind(base),
      snapshot: async () => {
        const s = await base.snapshot();
        // after the first expansion snapshot, the footer link disappears while the sig stays the same
        return snaps++ >= 1 && s.url === '/pricing' ? { ...s, elements: s.elements.filter((e) => e.ref !== '@e5') } : s;
      },
    };
    const g = await crawl(flaky, { startUrl: '/pricing' });
    expect(clicks).not.toContain('@e5');
    expect(g.edges.some((e) => e.via.region?.[0]?.role === 'contentinfo')).toBe(false);
  });
});

describe('a capped crawl of a site of someone else', () => {
  const pages = {
    '/a': { sig: 'uss:a', links: [{ name: 'B', target: '/b' }, { name: 'A', target: '/a' }] },
    '/b': { sig: 'uss:b', links: [{ name: 'A', target: '/a' }] },
  };
  const opens = (driver: BrowserDriver): { driver: BrowserDriver; count: () => number } => {
    let n = 0;
    return { driver: { ...driver, open: async (url) => { n += 1; await driver.open(url); } }, count: () => n };
  };

  it('stops once it has maxStates, with stopWhenFull', async () => {
    const d = opens(mapDriver(pages));
    const g = await crawl(d.driver, { startUrl: '/a', maxStates: 2, stopWhenFull: true });
    expect(g.nodes).toEqual(['uss:a', 'uss:b']);
    expect(d.count()).toBe(3); // the start, the state again, the one link's click
  });

  it('tries no link after its deadline', async () => {
    const d = opens(mapDriver(pages));
    const g = await crawl(d.driver, { startUrl: '/a', deadline: Date.now() - 1 });
    expect(g.nodes).toEqual(['uss:a']);
    expect(d.count()).toBe(1);
  });
});
