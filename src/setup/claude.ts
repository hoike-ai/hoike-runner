import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';

// Claude Code's side of setup: Hoʻike's MCP server added for this folder only ("local" scope, kept in the user's own Claude Code settings, not in the project). Setup's own
// sign-in gives it an access token for the one product, sent as an Authorization header, so Claude Code never runs a sign-in of its own (whose answer would go to a port on
// this computer, out of reach when the browser is on another). Without that token it is added bare, and signs in over OAuth the first time it is used. Then Claude Code is
// started here with the first prompt.
//
// The token reaches Claude Code on its standard input (`claude mcp add-json hoike -`), so it is never in a process list or printed. Claude Code refuses standard input when
// it is itself the caller (setup run from inside a Claude Code session); then, and only then, the header goes as an argument, for the second or so the command runs. Any other
// failure stops setup, which writes the entry to a file only this user can read and says how to add it by hand.

export const MCP_NAME = 'hoike';

/** What Claude Code 2.1 says when it refuses `add-json -` because it is itself the caller: "Reading the JSON from stdin is refused inside a Claude Code session, …". */
const INSIDE_A_SESSION = /stdin is refused inside a Claude Code session/i;

/** The line a person runs, in the folder, from a terminal outside Claude Code, to add Hoʻike with the access kept in `file`. */
export const mcpAddByHandLine = (file: string): string => `claude mcp add-json ${MCP_NAME} - --scope local < '${file.replace(/'/g, "'\\''")}'`;

/** What `add-json` reads: the address, and the token as an Authorization header. */
export const mcpEntryJson = (url: string, token: string): string => JSON.stringify({ type: 'http', url, headers: { Authorization: `Bearer ${token}` } });

export const mcpAddLine =(mcpUrl: string): string => `claude mcp add --transport http --scope local ${MCP_NAME} ${mcpUrl}`;

export interface ClaudeCode {
  /** Where `claude` is, or undefined when it isn't installed. */
  find(): string | undefined;
  /** Adds the server, or replaces one of that name at local scope that points elsewhere. With `token`, it is sent as `Authorization: Bearer` and replaces any entry there. */
  addMcp(bin: string, url: string, cwd: string, token?: string): { ok: true; already: boolean } | { ok: false; said: string };
  /** Is Hoʻike there for this folder, at this address, with a token of its own that Hoʻike has not turned away? */
  hasToken?(bin: string, url: string, cwd: string): boolean;
  /** Runs Claude Code in the terminal, and resolves to its exit code. */
  launch(bin: string, prompt: string, cwd: string): Promise<number>;
}

/** What uninstalling everything needs of Claude Code. */
export interface ClaudeRemoval {
  find(): string | undefined;
  /** Hoʻike's entry at local scope for this folder, or undefined when there is none. */
  localEntry(bin: string, cwd: string): { url?: string } | undefined;
  removeMcp(bin: string, cwd: string): { ok: true } | { ok: false; said: string };
}

/**
 * The access token in Claude Code's own settings for this folder's Hoʻike entry, with where it is sent: `claude mcp get` redacts it, so it is
 * read from `.claude.json`. Claude Code files a local entry under the folder or its git root, so both are looked at, and nothing above.
 */
export function configuredToken(env: NodeJS.ProcessEnv, home: string, cwd: string): { url: string; token: string } | undefined {
  let projects: Record<string, { mcpServers?: Record<string, { url?: unknown; headers?: { Authorization?: unknown } }> }>;
  try {
    const file = join(env['CLAUDE_CONFIG_DIR']?.trim() || home, '.claude.json');
    projects = (JSON.parse(readFileSync(file, 'utf8')) as { projects?: typeof projects }).projects ?? {};
  } catch {
    return undefined;
  }
  let start = cwd;
  try { start = realpathSync(cwd); } catch { /* as given */ }
  for (const from of new Set([cwd, start])) {
    for (let dir = from; ; dir = dirname(dir)) {
      const entry = projects[dir]?.mcpServers?.[MCP_NAME];
      if (entry !== undefined) {
        const auth = entry.headers?.Authorization;
        const token = typeof auth === 'string' ? /^Bearer (hoike_pat_[A-Za-z0-9_-]{43})$/.exec(auth)?.[1] : undefined;
        return token !== undefined && typeof entry.url === 'string' ? { url: entry.url, token } : undefined;
      }
      if (existsSync(join(dir, '.git')) || dirname(dir) === dir) break;
    }
  }
  return undefined;
}

/**
 * What Claude Code inherits. Everything npx put there goes: `npm_config_yes`, for one, would make every `npx` Claude runs install without asking. The runner key is not there to
 * begin with, but is named here too.
 */
export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^npm_/i.test(k) || k === 'INIT_CWD' || k === 'NODE' || k.startsWith('HOIKE_RUNNER_KEY')) continue;
    out[k] = v;
  }
  // npx puts its own folders first on PATH. Claude Code works in the person's project and should see the project's tools, not the runner's.
  if (out['PATH'] !== undefined) out['PATH'] = out['PATH'].split(delimiter).filter((p) => !/[\\/]_npx[\\/]/.test(p) && !/[\\/]npm-cache[\\/]/.test(p)).join(delimiter);
  return out;
}

const isProgram = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export function claudeCode(env: NodeJS.ProcessEnv, home: string): ClaudeCode & ClaudeRemoval {
  const childEnv = claudeEnv(env);
  const run = (bin: string, args: string[], cwd: string, input?: string): { status: number | null; out: string } => {
    const r = spawnSync(bin, args, { cwd, env: childEnv, encoding: 'utf8', timeout: 60_000, stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], ...(input !== undefined ? { input } : {}) });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  /** What Claude Code said, without anything that looks like a token: it is shown to the person. */
  const said = (out: string): string => out.replace(/hoike_[a-z]{3}_[A-Za-z0-9_-]+/g, '[token]').trim().split('\n').slice(-2).join(' ');
  const get = (bin: string, cwd: string): { url?: string; local: boolean; header: boolean; refused: boolean } => {
    const got = run(bin, ['mcp', 'get', MCP_NAME], cwd).out;
    const url = /^\s*URL:\s*(\S+)/m.exec(got)?.[1];
    return {
      ...(url !== undefined ? { url } : {}), local: /Scope:\s*Local/i.test(got), header: /^\s*Authorization:/im.test(got),
      // A revoked or expired token: "Status: ✘ Failed to connect" with "Issue: Server rejected the configured Authorization header (HTTP 401)…". An address that doesn't
      // answer says ECONNREFUSED or "Unable to connect", and keeps the token.
      refused: /^\s*(Status|Issue):.*(auth|\b401\b|\b403\b|unauthori|forbidden|rejected)/im.test(got),
    };
  };
  const addWithToken = (bin: string, url: string, cwd: string, token: string): { status: number | null; out: string } => {
    const json = mcpEntryJson(url, token);
    const piped = run(bin, ['mcp', 'add-json', MCP_NAME, '-', '--scope', 'local'], cwd, json);
    // Only Claude Code's own refusal of standard input inside a session sends the header as an argument. Any other failure stops here: setup says how to add it by hand.
    if (!INSIDE_A_SESSION.test(piped.out)) return piped;
    return run(bin, ['mcp', 'add', '--transport', 'http', '--scope', 'local', MCP_NAME, url, '--header', `Authorization: Bearer ${token}`], cwd);
  };
  return {
    find() {
      const onPath = (childEnv['PATH'] ?? '').split(delimiter).filter(Boolean).map((d) => join(d, 'claude'));
      return [...onPath, join(home, '.local', 'bin', 'claude'), join(home, '.claude', 'local', 'claude')].find(isProgram);
    },

    addMcp(bin, url, cwd, token) {
      const add = (): { status: number | null; out: string } => (token !== undefined ? addWithToken(bin, url, cwd, token)
        : run(bin, ['mcp', 'add', '--transport', 'http', '--scope', 'local', MCP_NAME, url], cwd));
      const added = add();
      if (added.status === 0) return { ok: true, already: false };
      if (!/already exists/i.test(added.out)) return { ok: false, said: said(added.out) };
      // One of that name is there already, in this folder's local settings. Same address and no new token: nothing to do. Otherwise (an older setup, another Hoʻike, a
      // new token): replaced.
      const got = get(bin, cwd);
      if (token === undefined && got.url === url && got.local) return { ok: true, already: true };
      const removed = run(bin, ['mcp', 'remove', MCP_NAME, '--scope', 'local'], cwd);
      if (removed.status !== 0) return { ok: false, said: said(removed.out) };
      const again = add();
      return again.status === 0 ? { ok: true, already: false } : { ok: false, said: said(again.out) };
    },

    localEntry(bin, cwd) {
      const got = get(bin, cwd);
      return got.local ? { ...(got.url !== undefined ? { url: got.url } : {}) } : undefined;
    },

    removeMcp(bin, cwd) {
      const removed = run(bin, ['mcp', 'remove', MCP_NAME, '--scope', 'local'], cwd);
      return removed.status === 0 ? { ok: true } : { ok: false, said: said(removed.out) };
    },

    hasToken(bin, url, cwd) {
      const got = get(bin, cwd);
      return got.url === url && got.local && got.header && !got.refused;
    },

    launch(bin, prompt, cwd) {
      return new Promise((resolve) => {
        const child = spawn(bin, [prompt], { cwd, env: childEnv, stdio: 'inherit' });
        // Ctrl+C belongs to Claude Code now; this process only waits for it.
        const ignore = (): void => undefined;
        process.on('SIGINT', ignore);
        const done = (code: number): void => { process.off('SIGINT', ignore); resolve(code); };
        child.once('error', () => { done(1); });
        child.once('exit', (code, signal) => { done(code ?? (signal !== null ? 1 : 0)); });
      });
    },
  };
}
