import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { ownBrowsers } from './own-browsers.js';

// A runner in small, for `own-browsers.integration.test.ts`: it opens one browser, says so, and at a signal winds down (or, told to, never does). Not a test file itself.
const [mode, binary, session] = process.argv.slice(2) as [string, string, string];
let stop: () => void = () => undefined;
const stopped = new Promise<void>((r) => { stop = r; });
const browsers = await ownBrowsers({ env: process.env, stop: () => { console.log('asked'); if (mode === 'orderly') stop(); }, log: (l) => { console.log(l); } });
const alive = setInterval(() => undefined, 1000);
await createAgentBrowserDriver(session, { binary, env: process.env }).open('about:blank');
console.log(`ready ${process.env['AGENT_BROWSER_SOCKET_DIR'] ?? ''}`);
if (mode === 'exits') process.exit(3);
await stopped;
await browsers.end();
clearInterval(alive);
