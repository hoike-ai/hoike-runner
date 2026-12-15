// A throwaway server for the opt-in real-browser test: serves index.html, answers POST /api/save with 500 and a Set-Cookie,
// GET /api/ok with 200, and anything else under /missing* with 404. Not used by the product.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const page = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)));

export function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'POST' && url.startsWith('/api/save')) { res.writeHead(500, { 'set-cookie': 'sid=SECRET123', 'content-type': 'application/json' }).end('{}'); return; }
    if (url.startsWith('/api/ok')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
    if (url === '/' || url.startsWith('/index.html')) { res.writeHead(200, { 'content-type': 'text/html' }).end(page); return; }
    res.writeHead(404).end('nope');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}
