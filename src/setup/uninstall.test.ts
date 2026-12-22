import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCode } from './claude.js';
import { allProducts } from './files.js';
import type { Runner } from './process.js';
import { launchdServices, systemdServices, type Exec } from './service.js';
import { runUninstall, type UninstallDeps } from './uninstall.js';
import { writeJobs } from '../start/requests.js';

// Everything here is in a temporary HOME. `launchctl` and `systemctl` are fake calls; `security` and `claude` are stand-in scripts first on PATH.

const KEY = `hoike_rnk_${'uninstall'}Key0123456789`; // made up; built here so no key-shaped text is in the file
const TOKEN = `hoike_${'pat'}_${'U'.repeat(43)}`; // made up
const HOIKE = 'https://hoike.example.com';
const NAME = 'hoike.example.com--shop';

const FAKE_SECURITY = `#!/bin/sh
printf '%s\\n' "$*" >> "\${0%/*}/security.args"
[ -n "$FAKE_LOCKED" ] && exit 1
exit 0
`;
const FAKE_CLAUDE = `#!/bin/sh
dir="\${0%/*}"
printf '%s\\n' "$*" >> "$dir/claude.args"
if [ "$2" = "get" ]; then
  [ -f "$dir/entry" ] || { echo 'No MCP server named "hoike".'; exit 1; }
  echo "hoike:"; echo "  Scope: Local config"; echo "  URL: ${HOIKE}/mcp"; exit 0
fi
if [ "$2" = "remove" ]; then rm -f "$dir/entry"; exit 0; fi
exit 2
`;

let home: string;
let bin: string;
let config: string;
let project: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'uninstall-test-')));
  bin = join(home, 'fakebin');
  config = join(home, '.config', 'hoike-runner');
  project = join(home, 'project');
  mkdirSync(bin);
  mkdirSync(project);
  for (const [name, script] of [['security', FAKE_SECURITY], ['claude', FAKE_CLAUDE]] as const) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const put = (file: string, text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); };
const said = (name: string): string => { try { return readFileSync(join(bin, name), 'utf8'); } catch { return ''; } };
const plist = (): string => join(home, 'Library', 'LaunchAgents', `ai.hoike.runner.${NAME}.plist`);
const unit = (): string => join(home, '.config', 'systemd', 'user', `hoike-runner-${NAME}.service`);

/** A computer setup has been run on, with a Claude Code entry and a local journey in the project. */
function installed(): void {
  put(plist(), '<plist/>');
  put(join(config, 'keys', `${NAME}.key`), `${KEY}\n`);
  put(join(config, 'products', `${NAME}.json`), JSON.stringify({ hoike: HOIKE, product: 'shop', productName: 'Shop', app: 'http://localhost:3000', folder: project }));
  put(join(config, 'agents.json'), JSON.stringify({ [`${HOIKE} ${project}`]: 'shop' }));
  put(join(config, 'settings.json'), '{}');
  put(join(config, 'sessions', 'abc.json'), '{}');
  put(join(config, 'logs', `${NAME}.log`), 'ran\n');
  put(join(config, 'secrets.json'), JSON.stringify({ owner_password: { store: 'keychain' }, other: 'a-made-up-value' }));
  put(join(home, '.claude.json'), JSON.stringify({ projects: { [project]: { mcpServers: { hoike: { type: 'http', url: `${HOIKE}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } } } } } }));
  put(join(bin, 'entry'), 'there');
  put(join(project, '.hoike', 'journeys', 'a.json'), '{}');
}

function world(over: Partial<UninstallDeps> = {}, opts: { offline?: boolean; platform?: 'linux' } = {}) {
  const lines: string[] = [];
  const revoked: string[] = [];
  const commands: string[] = [];
  let loaded = true;
  const exec: Exec = (command, args) => {
    commands.push(`${command} ${args.join(' ')}`);
    if (command === 'launchctl') {
      if (args[0] === 'bootout') loaded = false;
      if (args[0] === 'print' && args[1]!.includes('ai.hoike.runner.')) return { code: loaded ? 0 : 113, out: '' };
    }
    return { code: 0, out: '' };
  };
  const managerDeps = { home, env: {}, exec, sleep: async () => undefined };
  const env = { HOME: home, PATH: `${bin}:/bin` };
  const runner = oneRunner();
  const deps: UninstallDeps = {
    argv: ['--yes'], env, cwd: project, home, version: '0.2.0', say: (l) => lines.push(l), interactive: false, confirm: async () => undefined,
    fetch: (async (url: URL | string, init?: RequestInit) => {
      if (opts.offline === true) throw new Error('ECONNREFUSED');
      if (String(url) === `${HOIKE}/runner/v1/release`) return Response.json({ update: { package: `https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${'c'.repeat(40)}`, source: 'd'.repeat(40) } });
      expect(String(url)).toBe(`${HOIKE}/device/revoke`);
      revoked.push(new Headers(init?.headers).get('authorization')!.replace('Bearer ', ''));
      return Response.json({ revoked: true });
    }) as typeof fetch,
    services: opts.platform === 'linux' ? systemdServices(managerDeps) : launchdServices({ ...managerDeps, uid: 501 }),
    runner: runner.runner, claude: claudeCode(env, home),
    ...over,
  };
  return { deps, lines, revoked, commands, runner, out: () => lines.join('\n') };
}

/** The one runner: what it served at each start. */
function oneRunner() {
  let pid: number | undefined = 1234;
  const starts: string[][] = [];
  const runner: Runner = {
    logFile: join(config, 'logs', 'runner.log'),
    running: () => pid,
    start: async () => { starts.push(allProducts(config).filter((p) => p.record.app !== undefined).map((p) => p.record.product)); pid = 1235; return { ok: true, pid }; },
    stop: async () => { const had = pid !== undefined; pid = undefined; return had; },
  };
  return { runner, starts, running: () => pid };
}

describe('the command uninstall prints to set up again', () => {
  const PREFIX = 'https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/';
  const CURRENT = `${PREFIX}${'c'.repeat(40)}`;
  const offer = (pkg: string): Response => Response.json({ update: { package: pkg, source: 'd'.repeat(40) } });

  /** A computer set up, with Hoʻike answering `release` as given. */
  function asked(release: () => Response, argv: string[] = ['--yes']) {
    installed();
    const calls: Array<{ path: string; body?: unknown }> = [];
    const w = world({ argv, fetch: (async (url: URL | string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}) });
      return path === '/device/revoke' ? Response.json({ revoked: true }) : release();
    }) as typeof fetch });
    return { ...w, calls };
  }
  const pointed = (out: string): void => {
    expect(out).not.toContain('tar.gz');
    expect(out).not.toContain('npx');
    expect(out).toContain(`Settings › Runners, at ${HOIKE}`);
  };

  it.each([['--yes'], ['--everything', '--yes']])('has the package Hoʻike runs now, asked for before the key is revoked (%s)', async (...argv) => {
    const w = asked(() => offer(CURRENT), argv);
    await runUninstall(w.deps);
    expect(w.out()).toContain(`-p ${CURRENT} \\`);
    expect(w.calls[0]!.path).toBe('/runner/v1/release');
    expect(w.calls.map((c) => c.path)).toContain('/device/revoke');
    // No source in the question: Hoʻike answers with its current release whichever one this is.
    expect((w.calls[0]!.body as { runner: Record<string, unknown> }).runner).not.toHaveProperty('source');
  });

  it('points to Settings, Runners, with no command, when Hoʻike can’t be reached', async () => {
    installed();
    const w = world({}, { offline: true });
    await runUninstall(w.deps);
    pointed(w.out());
    expect(w.out()).toContain('--runner-only');
  });

  it.each<[string, () => Response]>([
    ['has no release to give', () => Response.json({})],
    ['is from before the question', () => new Response('', { status: 404 })],
    ['names a package from somewhere else', () => offer(`https://codeload.github.com/someone/else/tar.gz/${'c'.repeat(40)}`)],
    ['puts more than a commit in the address', () => offer(`${CURRENT}; touch x`)],
  ])('prints no command when Hoʻike %s', async (_what, release) => {
    const w = asked(release);
    await runUninstall(w.deps);
    pointed(w.out());
  });
});

describe('hoike-runner uninstall --product', () => {
  const blog = 'localhost_8080--blog';
  const BLOG_KEY = `hoike_rnk_${'blog'}Key0123456789`; // made up

  /** A computer with one runner serving two products. */
  function two(): void {
    put(join(config, 'keys', `${NAME}.key`), `${KEY}\n`);
    put(join(config, 'keys', `${blog}.key`), `${BLOG_KEY}\n`);
    put(join(config, 'runner.json'), JSON.stringify({ products: [
      { place: NAME, record: { hoike: HOIKE, product: 'shop', productName: 'Shop', app: 'http://localhost:3000', folder: project } },
      { place: blog, record: { hoike: 'http://localhost:8080', product: 'blog', productName: 'Blog', app: 'http://localhost:4000', folder: project } },
    ] }));
    put(join(config, 'secrets.json'), JSON.stringify({ other: 'a-made-up-value' }));
  }

  it('takes that product out, revokes and deletes its key alone, and starts the runner again for the other', async () => {
    two();
    const w = world({ argv: ['--product', 'blog', '--yes'], fetch: (async (url: URL | string, init?: RequestInit) => {
      expect(String(url)).toBe('http://localhost:8080/device/revoke');
      w.revoked.push(new Headers(init?.headers).get('authorization')!.replace('Bearer ', ''));
      return Response.json({ revoked: true });
    }) as typeof fetch });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.revoked).toEqual([BLOG_KEY]);
    expect(existsSync(join(config, 'keys', `${blog}.key`))).toBe(false);
    expect(readFileSync(join(config, 'keys', `${NAME}.key`), 'utf8').trim()).toBe(KEY);
    expect(allProducts(config).map((p) => p.record.product)).toEqual(['shop']);
    expect(w.runner.starts).toEqual([['shop']]);
    expect(existsSync(join(config, 'secrets.json'))).toBe(true);
    expect(w.out()).toContain('The runner goes on for Shop.');
    expect(w.out()).not.toContain('hoike_rnk_');
  });

  it('a runner that takes requests is asked to serve the other alone, and the key is revoked once the job it holds for that product is over', async () => {
    two();
    const order: string[] = [];
    const w = world({ argv: ['--product', 'blog', '--yes'], fetch: (async () => { order.push('revoke'); return Response.json({ revoked: true }); }) as typeof fetch });
    w.deps.runner!.reload = async () => { order.push('reload'); return true; };
    // The runner says it holds a blog job, which is over after two looks.
    writeJobs(config, [{ product: 'blog', jobId: 'j1', kind: 'journey', since: '2026-12-20T10:00:00Z' }, { product: 'shop', jobId: 'j2', kind: 'journey', since: '2026-12-20T10:00:00Z' }]);
    let looks = 0;
    w.deps.sleep = async () => { order.push('wait'); if (++looks === 2) writeJobs(config, [{ product: 'shop', jobId: 'j2', kind: 'journey', since: '2026-12-20T10:00:00Z' }]); };
    expect(await runUninstall(w.deps)).toBe(0);
    expect(order).toEqual(['reload', 'wait', 'wait', 'revoke']);
    expect(w.runner.starts).toEqual([]);
    expect(w.out()).toContain('Waiting for the job the runner is running for blog to finish');
  });

  it('a reload the runner couldn’t do: it is started again instead, says why, and no job is waited for before the key is revoked', async () => {
    two();
    const order: string[] = [];
    const w = world({ argv: ['--product', 'blog', '--yes'], fetch: (async () => { order.push('revoke'); return Response.json({ revoked: true }); }) as typeof fetch });
    w.deps.runner!.reload = async (failed) => { order.push('reload'); failed?.('it couldn’t read its config again'); return false; };
    writeJobs(config, [{ product: 'blog', jobId: 'j1', kind: 'journey', since: '2026-12-20T10:00:00Z' }]);
    w.deps.sleep = async () => { order.push('wait'); };
    expect(await runUninstall(w.deps)).toBe(0);
    expect(order).toEqual(['reload', 'revoke']);
    expect(w.runner.starts).toHaveLength(1);
    expect(w.out()).toContain('The runner couldn’t serve what its config says now (it couldn’t read its config again): it starts again instead.');
  });

  it('“goes on for” names only products it still serves, not one stopped with --product', async () => {
    two();
    const runnerJson = join(config, 'runner.json');
    const j = JSON.parse(readFileSync(runnerJson, 'utf8')) as { products: Array<{ record: { paused?: boolean; product: string } }> };
    j.products.find((p) => p.record.product === 'shop')!.record.paused = true;
    put(runnerJson, JSON.stringify(j));
    const w = world({ argv: ['--product', 'blog', '--yes'], fetch: (async () => Response.json({ revoked: true })) as typeof fetch });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.out()).not.toContain('goes on for Shop');
    expect(w.out()).toContain('Stopped the runner and took its service away');
  });

  it('for the last product, stops the runner and takes its service away', async () => {
    two();
    const first = world({ argv: ['--product', 'blog', '--yes'], fetch: (async () => Response.json({ revoked: true })) as typeof fetch });
    await runUninstall(first.deps);
    const w = world({ argv: ['--product', 'shop', '--yes'] });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.runner.running()).toBeUndefined();
    expect(allProducts(config)).toEqual([]);
    expect(w.out()).toContain('Stopped the runner and took its service away');
  });

  it('for a product this computer isn’t set up for, removes nothing', async () => {
    two();
    const w = world({ argv: ['--product', 'nope', '--yes'] });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.out()).toBe('This computer isn’t set up for nope. Nothing was removed.');
    expect(allProducts(config)).toHaveLength(2);
  });
});

describe('hoike-runner uninstall', () => {
  it('removes the service, key, files and secure-store items, leaves Claude Code and the project alone, and says how to set up elsewhere', async () => {
    installed();
    const w = world();
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.commands).toContain(`launchctl bootout gui/501/ai.hoike.runner.${NAME}`);
    expect(existsSync(plist())).toBe(false);
    expect(w.revoked).toEqual([KEY]);
    expect(existsSync(config)).toBe(false);
    expect(said('security.args')).toBe('delete-generic-password -a owner_password -s hoike-runner\n');
    expect(said('claude.args')).toBe('');
    expect(existsSync(join(project, '.hoike'))).toBe(true);
    expect(w.out()).toContain('Revoked and deleted the runner key for Shop');
    expect(w.out()).toContain(`--hoike '${HOIKE}' \\\n  --product 'shop' \\\n  --runner-only`);
    expect(w.out()).not.toContain(KEY);
  });

  it('--everything also revokes Claude Code’s token, removes its entry and ./.hoike/', async () => {
    installed();
    const w = world({ argv: ['--everything', '--yes'] });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.revoked).toEqual([KEY, TOKEN]);
    expect(said('claude.args')).toContain('mcp remove hoike --scope local');
    expect(existsSync(join(bin, 'entry'))).toBe(false);
    expect(existsSync(join(project, '.hoike'))).toBe(false);
    expect(w.lines.at(-1)).toContain('can delete the product in Settings, General');
    expect(w.out()).not.toContain('--runner-only');
    expect(w.out()).not.toContain(TOKEN);
  });

  it('--keep-secrets keeps the secrets file and the store’s items', async () => {
    installed();
    const w = world({ argv: ['--keep-secrets', '--yes'] });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(existsSync(join(config, 'secrets.json'))).toBe(true);
    expect(said('security.args')).toBe('');
    expect(existsSync(join(config, 'sessions'))).toBe(false);
    const again = world({ argv: ['--keep-secrets', '--yes'] });
    expect(await runUninstall(again.deps)).toBe(0);
    expect(again.lines[0]).toBe('Nothing to remove.');
  });

  it('with Hoʻike unreachable, deletes the key and token’s entry anyway and says they are still active and where to revoke them', async () => {
    installed();
    const w = world({ argv: ['--everything', '--yes'] }, { offline: true });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(existsSync(join(config, 'keys', `${NAME}.key`))).toBe(false);
    expect(w.out()).toContain(`still active: Hoʻike couldn’t be reached to revoke it. Revoke it in ${HOIKE}, Settings → Runners.`);
    expect(w.out()).toContain(`Revoke it in ${HOIKE}, Settings → Access tokens.`);
  });

  it('keeps the secrets file when the secure store won’t delete, and exits 1', async () => {
    installed();
    const w = world({ env: { HOME: home, PATH: `${bin}:/bin`, FAKE_LOCKED: '1' } });
    expect(await runUninstall(w.deps)).toBe(1);
    expect(existsSync(join(config, 'secrets.json'))).toBe(true);
    expect(w.out()).toContain('Couldn’t delete the password owner_password');
  });

  it('removes a systemd user unit on Linux, found by its file even when setup’s records are gone', async () => {
    put(unit(), '[Service]\n');
    const w = world({}, { platform: 'linux' });
    expect(await runUninstall(w.deps)).toBe(0);
    expect(w.commands).toContain(`systemctl --user disable hoike-runner-${NAME}.service`);
    expect(w.commands).toContain(`systemctl --user stop hoike-runner-${NAME}.service`);
    expect(existsSync(unit())).toBe(false);
  });

  it('with nothing installed, says so, in both modes', async () => {
    for (const argv of [[], ['--everything']]) {
      const w = world({ argv });
      expect(await runUninstall(w.deps)).toBe(0);
      expect(w.lines).toEqual(['Nothing to remove.']);
    }
  });

  it('with no terminal and no --yes, lists and refuses; with a terminal, only y goes ahead', async () => {
    installed();
    const none = world({ argv: [] });
    expect(await runUninstall(none.deps)).toBe(1);
    expect(none.out()).toContain('This will remove:');
    expect(none.out()).toContain('there is no terminal');
    const no = world({ argv: [], interactive: true, confirm: async () => '' });
    expect(await runUninstall(no.deps)).toBe(1);
    expect(existsSync(plist())).toBe(true);
    expect(none.revoked).toEqual([]);
    const yes = world({ argv: [], interactive: true, confirm: async () => 'y' });
    expect(await runUninstall(yes.deps)).toBe(0);
    expect(existsSync(plist())).toBe(false);
  });

  it('refuses an argument it does not know, removing nothing', async () => {
    installed();
    const w = world({ argv: ['--yes', '--all'] });
    expect(await runUninstall(w.deps)).toBe(2);
    expect(existsSync(plist())).toBe(true);
  });
});
