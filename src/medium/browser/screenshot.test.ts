import { describe, it, expect } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { AgentBrowserDriver, pngSize } from './agent-browser-driver.js';
import { withSemanticSig } from './semantic-sig.js';
import { withSettleOnNavigate } from './settle.js';
import { readFileSync } from 'node:fs';
import { withOriginGuard } from '../../screens/origin-guard.js';
import { FixtureDriver, FIXTURE_PNG } from '../../core/driver.js';
import type { BrowserDriver } from '../../core/driver.js';
import type { CliRunner } from './cli.js';

const spec = { start: 's', states: [{ sig: 's', url: 'http://x/', elements: [] }], transitions: [] };

describe('driver screenshots', () => {
  it('AgentBrowserDriver.screenshot invokes the agent-browser screenshot command and returns PNG bytes', async () => {
    const calls: string[][] = [];
    let writtenDir = '';
    const cli: CliRunner = {
      async run<T>(args: string[]): Promise<T> {
        calls.push(args);
        writtenDir = dirname(args[1]!);
        await writeFile(args[1]!, FIXTURE_PNG);
        return null as T;
      },
    };
    const img = await new AgentBrowserDriver({ cli }).screenshot();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('screenshot');
    expect(calls[0]).not.toContain('--full');
    expect(img.contentType).toBe('image/png');
    expect([...img.bytes]).toEqual([...FIXTURE_PNG]);
    expect(img).toMatchObject({ width: 1, height: 1 });
    expect(existsSync(writtenDir)).toBe(false); // temp dir cleaned up
  });

  it('pngSize reads IHDR and rejects non-PNG bytes', () => {
    expect(pngSize(FIXTURE_PNG)).toEqual({ width: 1, height: 1 });
    expect(pngSize(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  const base = (shot?: BrowserDriver['screenshot']): BrowserDriver => ({
    open: async () => undefined,
    applyAuth: async () => undefined,
    snapshot: async () => ({ url: 'http://x/', sig: 's', elements: [] }),
    dispatch: async () => undefined,
    close: async () => undefined,
    ...(shot ? { screenshot: shot } : {}),
  });

  it('withSemanticSig forwards screenshot', async () => {
    const d = withSemanticSig(new FixtureDriver(spec), { role: 'member' });
    expect((await d.screenshot!()).bytes).toBe(FIXTURE_PNG);
  });

  it('withSettleOnNavigate forwards screenshot', async () => {
    const d = withSettleOnNavigate(new FixtureDriver(spec));
    expect((await d.screenshot!()).bytes).toBe(FIXTURE_PNG);
  });

  it('wrappers leave screenshot absent when the inner driver has none', () => {
    expect(withSemanticSig(base(), { role: 'm' }).screenshot).toBeUndefined();
    expect(withSettleOnNavigate(base()).screenshot).toBeUndefined();
  });
});

describe('hrefOf', () => {
  it('AgentBrowserDriver.hrefOf reads the href attribute and resolves it against the page url', async () => {
    const calls: string[][] = [];
    const cli: CliRunner = {
      async run<T>(args: string[]): Promise<T> {
        calls.push(args);
        if (args[0] === 'get' && args[1] === 'attr') return { value: args[2] === '@e1' ? '/pricing' : null } as T;
        if (args[0] === 'get' && args[1] === 'url') return { url: 'https://staging.example.com/a/b' } as T;
        return null as T;
      },
    };
    const d = new AgentBrowserDriver({ cli });
    expect(await d.hrefOf('@e1')).toBe('https://staging.example.com/pricing');
    expect(calls[0]).toEqual(['get', 'attr', '@e1', 'href']);
    expect(await d.hrefOf('@e2')).toBeUndefined();
  });

  it('accepts a bare string result and keeps an absolute href', async () => {
    const cli: CliRunner = {
      async run<T>(args: string[]): Promise<T> {
        return (args[1] === 'attr' ? 'https://example.com/' : { url: 'https://staging.example.com/' }) as T;
      },
    };
    expect(await new AgentBrowserDriver({ cli }).hrefOf('@e1')).toBe('https://example.com/');
  });

  it('wrappers forward hrefOf, and leave it absent when the inner driver has none', async () => {
    const spec2 = { start: 's', states: [{ sig: 's', url: 'http://x/', elements: [{ ref: '@e1', role: 'link', name: 'A', href: 'http://x/a' }] }], transitions: [] };
    expect(await withSemanticSig(new FixtureDriver(spec2), { role: 'm' }).hrefOf!('@e1')).toBe('http://x/a');
    expect(await withSettleOnNavigate(new FixtureDriver(spec2)).hrefOf!('@e1')).toBe('http://x/a');
    const bare: BrowserDriver = { open: async () => undefined, applyAuth: async () => undefined, snapshot: async () => ({ url: 'u', sig: 's', elements: [] }), dispatch: async () => undefined, close: async () => undefined };
    expect(withSemanticSig(bare, { role: 'm' }).hrefOf).toBeUndefined();
    expect(withSettleOnNavigate(bare).hrefOf).toBeUndefined();
  });
});

describe('hrefOf output shapes', () => {
  const driverReturning = (attr: unknown) =>
    new AgentBrowserDriver({
      cli: { async run<T>(args: string[]): Promise<T> { return (args[1] === 'attr' ? attr : { url: 'https://staging.example.com/' }) as T; } },
    });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['a blank string', '   '],
    ['{ value: null }', { value: null }],
    ['{ value: "" }', { value: '' }],
    ['undefined', undefined],
  ])('an absent attribute (%s) means "no address", so the click may proceed', async (_n, attr) => {
    expect(await driverReturning(attr).hrefOf('@e1')).toBeUndefined();
  });

  it.each([
    ['an empty object', {}],
    ['an unknown key', { href: '/x', other: 1 }],
    ['a number', 42],
    ['an array', ['/x']],
    ['a non-string value', { value: 5 }],
    ['a boolean', true],
  ])('an unrecognised shape (%s) throws instead of reading as "no address"', async (_n, attr) => {
    await expect(driverReturning(attr).hrefOf('@e1')).rejects.toThrow(/unrecognised output/);
  });
});

describe('elementBoxes', () => {
  // Real `screenshot --annotate --json` output (agent-browser 0.27.0) for test/fixtures/unique-targets/pricing.html.
  const annotate = JSON.parse(readFileSync(new URL('./fixtures/annotate-pricing.json', import.meta.url), 'utf8')) as { annotations: unknown[] };

  it('reads every ref in one annotate call plus one eval, and deletes the image', async () => {
    const calls: string[][] = [];
    let dir = '';
    const cli: CliRunner = {
      async run<T>(args: string[]): Promise<T> {
        calls.push(args);
        if (args[0] === 'screenshot') { dir = dirname(args[2]!); await writeFile(args[2]!, FIXTURE_PNG); return annotate as T; }
        return { result: [1280, 633] } as T;
      },
    };
    const got = await new AgentBrowserDriver({ cli }).elementBoxes();
    expect(calls.map((c) => c.slice(0, 2))).toEqual([['screenshot', '--annotate'], ['eval', '[innerWidth, innerHeight]']]);
    expect(got.viewport).toEqual({ width: 1280, height: 633 });
    expect(Object.keys(got.byRef)).toHaveLength(11);
    expect(got.byRef['@e6']).toEqual({ role: 'link', name: 'For members', box: { x: 8, y: 8, width: 85, height: 18 } });
    expect(got.byRef['@e5']!.box.y).toBe(166);
    expect(existsSync(dir)).toBe(false);
  });

  it('asks the page, in the same eval, whether each element is shown where its box says, and marks the ones that are not', async () => {
    const reading = (result: unknown): { cli: CliRunner; scripts: string[] } => {
      const scripts: string[] = [];
      return { scripts, cli: { async run<T>(args: string[]): Promise<T> {
        if (args[0] === 'screenshot') { await writeFile(args[2]!, FIXTURE_PNG); return annotate as T; }
        scripts.push(args[1]!);
        return { result } as T;
      } } };
    };
    const shown = reading([1280, 633, annotate.annotations.map((_, i) => i !== 1)]);
    const got = await new AgentBrowserDriver({ cli: shown.cli, guardCli: shown.cli }).elementBoxes();
    expect(shown.scripts).toHaveLength(1);
    expect(shown.scripts[0]).toContain('elementFromPoint');
    expect(shown.scripts[0]).toContain('[8,8,85,18]');
    expect(Object.values(got.byRef).filter((b) => b.hidden === true)).toHaveLength(1);
    // A page that could not answer leaves every element unproven.
    const unable = reading([1280, 633, null]).cli;
    const failed = await new AgentBrowserDriver({ cli: unable, guardCli: unable }).elementBoxes();
    expect(Object.values(failed.byRef).every((b) => b.hidden === true)).toBe(true);
  });

  it('rejects an unrecognised shape so the caller treats it as "no boxes"', async () => {
    const bad: CliRunner = { async run<T>(): Promise<T> { return { nope: 1 } as T; } };
    await expect(new AgentBrowserDriver({ cli: bad }).elementBoxes()).rejects.toThrow(/unrecognised/);
  });

  it('wrappers forward elementBoxes and leave it absent when the inner driver has none', async () => {
    const spec2 = { start: 's', states: [{ sig: 's', url: 'http://x/', elements: [{ ref: '@e1', role: 'link', name: 'A', box: { x: 1, y: 2, width: 3, height: 4 } }] }], transitions: [] };
    const want = { viewport: { width: 1280, height: 800 }, byRef: { '@e1': { role: 'link', name: 'A', box: { x: 1, y: 2, width: 3, height: 4 } } } };
    expect(await withSemanticSig(new FixtureDriver(spec2), { role: 'm' }).elementBoxes!()).toEqual(want);
    expect(await withSettleOnNavigate(new FixtureDriver(spec2)).elementBoxes!()).toEqual(want);
    expect(await withOriginGuard(new FixtureDriver(spec2), ['http://x'], 'http://x').elementBoxes!()).toEqual(want);
    const bare: BrowserDriver = { open: async () => undefined, applyAuth: async () => undefined, snapshot: async () => ({ url: 'u', sig: 's', elements: [] }), dispatch: async () => undefined, close: async () => undefined };
    expect(withSemanticSig(bare, { role: 'm' }).elementBoxes).toBeUndefined();
    expect(withSettleOnNavigate(bare).elementBoxes).toBeUndefined();
    expect(withOriginGuard(bare, ['http://x'], 'http://x').elementBoxes).toBeUndefined();
  });
});
