import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCode } from './claude.js';
import type { Runners } from './process.js';
import { launchdServices, systemdServices, type Exec } from './service.js';
import { runUninstall, type UninstallDeps } from './uninstall.js';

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
  const detached: Runners = { running: () => undefined, start: async () => ({ ok: false, said: '' }), stop: async () => false };
  const deps: UninstallDeps = {
    argv: ['--yes'], env, cwd: project, home, say: (l) => lines.push(l), interactive: false, confirm: async () => undefined,
    fetch: (async (url: URL | string, init?: RequestInit) => {
      if (opts.offline === true) throw new Error('ECONNREFUSED');
      expect(String(url)).toBe(`${HOIKE}/device/revoke`);
      revoked.push(new Headers(init?.headers).get('authorization')!.replace('Bearer ', ''));
      return Response.json({ revoked: true });
    }) as typeof fetch,
    services: opts.platform === 'linux' ? systemdServices(managerDeps) : launchdServices({ ...managerDeps, uid: 501 }),
    detached, claude: claudeCode(env, home),
    ...over,
  };
  return { deps, lines, revoked, commands, out: () => lines.join('\n') };
}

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
    expect(w.commands).toContain(`systemctl --user disable --now hoike-runner-${NAME}.service`);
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
