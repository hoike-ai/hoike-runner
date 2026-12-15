// Checks a built runner image against real apps on this computer: http://localhost:<port> opens through the forwarder, an app on IPv6 only and a port that is not listed are
// explained, and a script in the page reaches no other port of the computer. Usage: node check-forwarder.mjs [image]   (default hoike/runner:r10)
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createInterface } from 'node:readline';

const image = process.argv[2] ?? 'hoike/runner:r10';
const hits = { app: [], other: [] };
const serve = (name, host, port = 0) => new Promise((done, fail) => {
  const s = http.createServer((req, res) => { hits[name]?.push(`${req.method} ${req.headers.host}${req.url}`); res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' }).end(`<!doctype html><title>${name}</title><h1>This is ${name}</h1>`); });
  s.once('error', fail);
  s.listen({ host, port, ipv6Only: host === '::1' }, () => done(s));
});
const app = await serve('app', '127.0.0.1');
const other = await serve('other', '127.0.0.1');
const six = await serve('six', '::1');
const port = (s) => s.address().port;

const child = spawn('docker', ['run', '--rm', '-i', '--add-host=host.docker.internal:host-gateway', '-e', `HOIKE_HOST_PORTS=${port(app)},${port(six)}`, image, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
let log = '';
child.stderr.on('data', (d) => { log += d; });
const waiting = new Map();
createInterface({ input: child.stdout }).on('line', (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch { /* not a message */ } });
let id = 0;
const ask = (method, params) => new Promise((done, fail) => {
  const n = ++id;
  const late = setTimeout(() => fail(new Error(`${method} did not answer\n${log}`)), 120_000);
  waiting.set(n, (m) => { clearTimeout(late); done(m.result ?? m.error); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
});
const call = async (name, args = {}) => { const r = await ask('tools/call', { name, arguments: args }); return { isError: r.isError === true, text: (r.content ?? []).map((c) => c.text ?? '').join('\n') || JSON.stringify(r) }; };

let failed = 0;
const check = (what, ok, saw) => { if (!ok) failed++; console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}${ok ? '' : `\n      saw: ${String(saw).slice(0, 600)}`}`); };
try {
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const dead = await call('open', { url: `http://localhost:${port(six)}/` });
  check('an app on IPv6 only is explained', dead.isError && dead.text.includes('start it with `--host 127.0.0.1`'), dead.text);
  const unlisted = await call('open', { url: `http://localhost:${port(other)}/` });
  check('a port that is not listed is explained', unlisted.isError && unlisted.text.includes('HOIKE_HOST_PORTS='), unlisted.text);
  const opened = await call('open', { url: `http://localhost:${port(app)}/` });
  check('an app on 127.0.0.1 of this computer opens as localhost', !opened.isError && opened.text.includes('This is app'), opened.text);
  check('the app sees localhost as its host', hits.app.some((h) => h === `GET localhost:${port(app)}/`), hits.app);
  for (const host of ['host.docker.internal', 'localhost', '127.0.0.1']) {
    const r = await call('run_script', { script: `fetch('http://${host}:${port(other)}/?from=${host}').then((r) => 'REACHED ' + r.status, () => 'refused')` });
    check(`a script does not reach another port of this computer through ${host}`, !r.text.includes('REACHED 200') && !hits.other.some((h) => h.includes(`from=${host}`)), `${r.text} ${hits.other}`);
  }
  // The same port answers when nothing is in the way, so the refusals above are the fence's.
  await new Promise((done) => spawn('docker', ['run', '--rm', '--add-host=host.docker.internal:host-gateway', '--entrypoint', 'node', image, '-e', `fetch('http://host.docker.internal:${port(other)}/control').then(()=>0,()=>0)`]).once('close', done));
  check('(control) without the fence that port would have answered', hits.other.some((h) => h.endsWith('/control')), hits.other);
} catch (err) {
  check('the container answered', false, err.message);
} finally {
  child.stdin.end();
  setTimeout(() => child.kill(), 10_000).unref();
  for (const s of [app, other, six]) { s.closeAllConnections(); s.close(); }
}
process.exitCode = failed > 0 ? 1 : 0;
