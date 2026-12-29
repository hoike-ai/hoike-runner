import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { descendantsOf, listProcesses, processRunning, socketDirOf } from './session-kill.js';

// Helpers for the opt-in real-Chrome tests (HOIKE_AB_BIN=/path/to/agent-browser): a local HTTP server that serves probe pages and records every request it
// receives, and a socket directory of its own so a test never shares a daemon with anything else. Never touches a network outside 127.0.0.1.
//   AGENT_BROWSER_EXECUTABLE_PATH may name the Chrome to use (the pod sets CHROME_PATH instead; agent-browser finds an installed Chrome otherwise).

export const AB_BIN = process.env['HOIKE_AB_BIN'];

export interface ProbeServer {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** Every request received, as `METHOD /path`. */
  hits: string[];
  close(): Promise<void>;
}

/** Serves `pages` (path -> html) and `files`, and answers any /api/ request with `{"ok":true}`. */
export async function probeServer(pages: Record<string, string>, opts: { port?: number; files?: Record<string, { type: string; body: string }> } = {}): Promise<ProbeServer> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits.push(`${req.method ?? ''} ${url.split('?')[0]!}`);
    const page = pages[url.split('?')[0]!];
    if (page !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(page);
      return;
    }
    const file = opts.files?.[url.split('?')[0]!];
    if (file !== undefined) {
      res.writeHead(200, { 'content-type': file.type }).end(file.body);
      return;
    }
    res.writeHead(url.startsWith('/api/') ? 200 : 404, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    origin, hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A short, private socket directory (a Unix socket path may not exceed about 100 bytes) and the environment that uses it. */
export function privateAgentBrowserEnv(): { env: NodeJS.ProcessEnv; dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir().length < 30 ? tmpdir() : '/tmp', 'abt-'));
  return { env: { ...process.env, AGENT_BROWSER_SOCKET_DIR: dir }, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const pidAlive = processRunning; // not signal 0: a killed daemon that nobody collected is a zombie, and is gone

/**
 * Closes a test's browser, whatever state it is in, and does not return until its daemon and Chrome are gone. Every real-Chrome test calls it from `afterAll` or `finally`, so a
 * test that fails still leaves nothing running. `driver.close()` is tried first; but `close` answering is not the daemon leaving (while a native dialog holds the page it answers
 * `closed` and stays, measured on 0.27.0), so the daemon's process id, read BEFORE the close removes it, is checked afterwards and what is left of its tree is killed. Never throws.
 * `dir` is the socket directory the session used (default: agent-browser's own).
 */
export async function closeBrowser(driver: { close(): Promise<void> } | undefined, where: { session: string; dir?: string }): Promise<void> {
  const file = join(where.dir ?? socketDirOf(process.env), `${where.session}.pid`);
  let pid: number | undefined;
  try {
    const n = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
    pid = Number.isFinite(n) && n > 1 ? n : undefined;
  } catch {
    pid = undefined;
  }
  if (driver !== undefined) await Promise.race([driver.close().catch(() => undefined), sleep(20_000)]);
  if (pid === undefined) return;
  for (let i = 0; i < 30 && (await pidAlive(pid)); i++) await sleep(100);
  if (!(await pidAlive(pid))) return;
  try {
    for (const p of descendantsOf(pid, await listProcesses())) {
      try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  } catch { /* nothing more to do */ }
  for (let i = 0; i < 40 && (await pidAlive(pid)); i++) await sleep(100); // a killed process is gone once its parent has reaped it
}
