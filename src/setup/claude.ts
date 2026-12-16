import { accessSync, constants, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';

// Claude Code's side of setup: Hoʻike's MCP server added for this folder only ("local" scope, kept in the user's own Claude Code settings, not in the project), with no token in
// it: Claude Code signs in over OAuth the first time it uses it. Then Claude Code is started here with the first prompt.

export const MCP_NAME = 'hoike';

export const mcpAddLine = (mcpUrl: string): string => `claude mcp add --transport http --scope local ${MCP_NAME} ${mcpUrl}`;

export interface ClaudeCode {
  /** Where `claude` is, or undefined when it isn't installed. */
  find(): string | undefined;
  /** Adds the server, or replaces one of that name at local scope that points elsewhere. */
  addMcp(bin: string, url: string, cwd: string): { ok: true; already: boolean } | { ok: false; said: string };
  /** Runs Claude Code in the terminal, and resolves to its exit code. */
  launch(bin: string, prompt: string, cwd: string): Promise<number>;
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

export function claudeCode(env: NodeJS.ProcessEnv, home: string): ClaudeCode {
  const childEnv = claudeEnv(env);
  const run = (bin: string, args: string[], cwd: string): { status: number | null; out: string } => {
    const r = spawnSync(bin, args, { cwd, env: childEnv, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  return {
    find() {
      const onPath = (childEnv['PATH'] ?? '').split(delimiter).filter(Boolean).map((d) => join(d, 'claude'));
      return [...onPath, join(home, '.local', 'bin', 'claude'), join(home, '.claude', 'local', 'claude')].find(isProgram);
    },

    addMcp(bin, url, cwd) {
      const added = run(bin, ['mcp', 'add', '--transport', 'http', '--scope', 'local', MCP_NAME, url], cwd);
      if (added.status === 0) return { ok: true, already: false };
      if (!/already exists/i.test(added.out)) return { ok: false, said: added.out.trim().split('\n').slice(-2).join(' ') };
      // One of that name is there already, in this folder's local settings. Same address: nothing to do. Another (an older setup, another Hoʻike): replaced.
      const got = run(bin, ['mcp', 'get', MCP_NAME], cwd);
      const at = /^\s*URL:\s*(\S+)/m.exec(got.out)?.[1];
      if (at === url && /Scope:\s*Local/i.test(got.out)) return { ok: true, already: true };
      const removed = run(bin, ['mcp', 'remove', MCP_NAME, '--scope', 'local'], cwd);
      if (removed.status !== 0) return { ok: false, said: removed.out.trim().split('\n').slice(-2).join(' ') };
      const again = run(bin, ['mcp', 'add', '--transport', 'http', '--scope', 'local', MCP_NAME, url], cwd);
      return again.status === 0 ? { ok: true, already: false } : { ok: false, said: again.out.trim().split('\n').slice(-2).join(' ') };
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
