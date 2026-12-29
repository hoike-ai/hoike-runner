import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { hostPortsOf, inContainer, startHostForwarder, type HostAccess } from '../net/host-forwarder.js';
import { ownBrowsers } from '../medium/browser/own-browsers.js';
import { createLocalServer } from './server.js';

// `hoike-runner mcp [--dir <folder>]`: Claude's tools over stdio. Standard output belongs to the protocol, so everything said goes to standard error.

export async function runMcp(argv: string[], version: string, log: (line: string) => void, build: string = version): Promise<number> {
  const at = argv.indexOf('--dir');
  const dir = resolve(at >= 0 && argv[at + 1] !== undefined ? argv[at + 1]! : process.env['HOIKE_DIR']?.trim() || '.hoike');
  let hostAccess: HostAccess | undefined;
  if (inContainer(process.env)) {
    try { hostAccess = await startHostForwarder({ ports: hostPortsOf(process.env), log }); } catch (err) { log(err instanceof Error ? err.message : 'the ports could not be opened'); return 78; }
  }
  const { server, shutdown } = createLocalServer({ dir, version, ...(hostAccess !== undefined ? { session: { hostAccess } } : {}) });
  const stop = (): void => { void shutdown().finally(() => browsers.end()).finally(() => process.exit(0)); };
  const browsers = await ownBrowsers({ env: process.env, stop, log });
  process.stdin.once('end', stop);
  await server.connect(new StdioServerTransport());
  log(`hoike-runner ${build} tools ready; journeys and results in ${dir}`);
  return await new Promise<number>(() => undefined);
}
