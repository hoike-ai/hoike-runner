// Measures an installed runner, and runs one job of every kind through it: a small sample app and a stand-in for Hoʻike, both on this computer, and a real Chrome.
//   node bench.mjs --runner <hoike-runner.js> [--path <folder with agent-browser in it>] [--runs 5] [--idle 30] [--rtt 60] [--mbps 20] [--only journey,crawl] [--json out.json] [--trace events.json]
// `--rtt` and `--mbps` are the network between a runner and Hoʻike: each answer is held for the one, and a picture takes as long as the other lets it. Exits 1 when a kind does not pass.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const arg = (name, otherwise) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? otherwise : process.argv[i + 1]; };
const runner = arg('runner');
if (!runner) { console.error('say which runner: --runner <path to hoike-runner.js>'); process.exit(2); }
const runs = Number(arg('runs', 5));
const idleSeconds = Number(arg('idle', 30));
const rtt = Number(arg('rtt', 60));
const mbps = Number(arg('mbps', 20));
const only = arg('only', 'journey,sweep,crawl,sign_in_check,session').split(',');
const CONTRACT = Number(arg('contract', 6));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length === 0 ? undefined : s[s.length >> 1]; };
const round = (n, d = 0) => (n === undefined ? undefined : Number(n.toFixed(d)));

// ---- the sample app: a shop with a list, a product, a form and a sign-in -------------------------------------------------------------------------
const css = `body{font:16px system-ui;margin:0;color:#1c2733;background:#f6f4ef}header{background:#0b4f5c;color:#fff;padding:16px 32px}nav a{color:#fff;margin-right:16px}main{padding:24px 32px;max-width:1080px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}.card{background:#fff;border-radius:10px;padding:16px;box-shadow:0 1px 4px #0002}.art{height:110px;border-radius:8px;margin-bottom:12px}button{background:#0b4f5c;color:#fff;border:0;border-radius:6px;padding:10px 18px;font-size:16px}input,select{font-size:16px;padding:8px;margin:4px 0 12px;display:block}`;
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${css}</style></head><body><header><nav aria-label="Main"><a href="/">Home</a><a href="/products">Products</a><a href="/contact">Contact</a><a href="/about">About</a></nav></header><main><h1>${title}</h1>${body}</main></body></html>`;
const PRODUCTS = ['Koa bowl', 'Lauhala mat', 'Sea salt', 'Coffee beans', 'Ti leaf lei', 'Canoe paddle', 'Surf wax', 'Guava jam', 'Macadamia nuts'];
const art = (i) => `linear-gradient(${String(i * 37)}deg,hsl(${String(i * 40)} 60% 70%),hsl(${String(i * 40 + 70)} 70% 45%),hsl(${String(i * 40 + 140)} 50% 60%))`;
const cards = (list) => `<div class="grid">${list.map((p) => { const i = PRODUCTS.indexOf(p); return `<div class="card"><div class="art" style="background:${art(i)}"></div><h2>${p}</h2><p>Made on the island in small batches, and sent in recycled paper. $${String(12 + i * 7)}.00</p><a href="/products/${String(i + 1)}">See ${p}</a></div>`; }).join('')}</div>`;
let signedIn = new Set();
const app = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const html = (body, status = 200, headers = {}) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);
  const who = /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const product = /^\/products\/(\d)$/.exec(pathname);
  if (req.method === 'POST' && pathname === '/sign-in') {
    let text = '';
    req.on('data', (d) => { text += d; }).on('end', () => {
      const form = new URLSearchParams(text);
      if (form.get('email') !== 'owner@example.com' || form.get('password') !== 'a-made-up-password') return html(page('Sign in', '<p role="alert">Wrong email or password</p>'), 401);
      const sid = randomUUID(); signedIn.add(sid);
      return res.writeHead(303, { location: '/account', 'set-cookie': `sid=${sid}; Path=/; HttpOnly` }).end();
    });
    return undefined;
  }
  if (pathname === '/') return html(page('Island goods', `<p>Welcome to the shop.</p>${cards(PRODUCTS.slice(0, 3))}`));
  if (pathname === '/products') return html(page('Products', cards(PRODUCTS)));
  if (product) { const p = PRODUCTS[Number(product[1]) - 1]; return html(page(p, `<div class="art" style="background:${art(Number(product[1]))}"></div><label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select><button onclick="document.getElementById('cart').textContent='1 in your cart'">Add to cart</button><p id="cart" role="status">Your cart is empty</p>`)); }
  if (pathname === '/contact') return html(page('Contact', `<label for="name">Your name</label><input id="name"><label for="note">Message</label><input id="note"><button onclick="document.getElementById('said').textContent='Thanks, '+document.getElementById('name').value">Check message</button><p id="said" role="status"></p>`));
  if (pathname === '/about') return html(page('About', '<p>A small shop on an island that does not exist.</p>'));
  if (pathname === '/sign-in') return html(page('Sign in', '<form method="post"><label for="e">Email</label><input id="e" name="email" type="email"><label for="p">Password</label><input id="p" name="password" type="password"><button>Sign in</button></form>'));
  if (pathname === '/account') return who !== undefined && signedIn.has(who) ? html(page('Your account', '<p>Signed in.</p>')) : res.writeHead(303, { location: '/sign-in' }).end();
  return html(page('Not found', ''), 404);
});

// ---- the stand-in for Hoʻike: one job at a time, its events, its pictures ------------------------------------------------------------------------
const calls = []; // { path, at }
const queue = [];
let waiting; // a held claim
let current;
let firstClaim;
const pictures = new Map();
const answer = (res, body, status = 200) => setTimeout(() => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)), rtt);
const hand = () => {
  if (waiting === undefined || queue.length === 0) return;
  const { res, timer } = waiting;
  waiting = undefined;
  clearTimeout(timer);
  current = queue.shift();
  current.handedAt = performance.now();
  answer(res, { status: 'job', job: current.job, heartbeatSeconds: 15, leaseExpiresAt: Date.now() + 60_000 });
};
const hoike = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d)).on('end', () => {
    const bytes = Buffer.concat(chunks);
    const path = new URL(req.url, 'http://x').pathname;
    calls.push({ path, at: performance.now() });
    if (req.method === 'PUT') {
      const kept = pictures.get(path);
      const good = kept !== undefined && bytes.length === kept.bytes && createHash('sha256').update(bytes).digest('hex') === kept.sha256;
      if (kept !== undefined) kept.stored = good;
      setTimeout(() => res.writeHead(good ? 200 : 400).end(), rtt + (bytes.length * 8) / (mbps * 1000));
      return;
    }
    const body = JSON.parse(bytes.toString());
    if (path === '/runner/v1/claim') {
      firstClaim ??= { at: performance.now(), body };
      waiting = { res, timer: setTimeout(() => { waiting = undefined; answer(res, { status: 'none' }); }, body.waitMs) };
      res.on('close', () => { if (waiting?.res === res) { clearTimeout(waiting.timer); waiting = undefined; } });
      hand();
    } else if (path === '/runner/v1/heartbeat') answer(res, { jobs: body.jobs.map((j) => ({ ...j, state: 'active' })) });
    else if (path === '/runner/v1/uploads') {
      answer(res, { uploads: body.files.map((f) => {
        const id = `pic_${randomUUID()}`;
        pictures.set(`/store/${id}`, { ...f, stored: false });
        return { ref: f.ref, pictureId: id, method: 'PUT', url: `${hoikeUrl}/store/${id}`, headers: { 'content-type': f.contentType }, expiresAt: Date.now() + 60_000 };
      }) });
    } else if (path === '/runner/v1/events') {
      for (const e of body.events) { current.events.push({ ...e, seen: performance.now() }); if (e.type === 'finished') current.done(); }
      answer(res, { accepted: body.events.length, repeated: 0, state: 'active' });
    } else if (path === '/runner/v1/session') {
      for (const a of body.answers) { const w = current.asked.get(a.commandId); current.asked.delete(a.commandId); w?.(a); }
      const send = () => {
        const commands = current.commands.filter((c) => current.asked.has(c.commandId) && !body.have.includes(c.commandId) && !body.answers.some((a) => a.commandId === c.commandId));
        if (commands.length === 0) return false;
        answer(res, { state: 'active', commands });
        return true;
      };
      if (send()) return;
      const until = performance.now() + body.waitMs;
      const look = setInterval(() => { if (res.destroyed) clearInterval(look); else if (send()) clearInterval(look); else if (performance.now() >= until) { clearInterval(look); answer(res, { state: 'active', commands: [] }); } }, 5);
    } else answer(res, { error: 'not_found' }, 404);
  });
});

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://localhost:${String(s.address().port)}`)));
app.keepAliveTimeout = 1000;
const site = await listen(app);
const hoikeUrl = await listen(hoike);

// ---- the jobs ------------------------------------------------------------------------------------------------------------------------------------
const rules = { origins: [site], everyPath: true, ignoredPaths: [], readCalls: [], allowed: [], whyNot: 'only looks', denied: { procedures: [], paths: [] }, blockedRoutes: [], identityOrigins: [], refusedAddresses: [] };
const jobOf = (kind, capture, work, more = {}) => ({
  contract: CONTRACT, jobId: `job_${randomUUID()}`, leaseId: `lease_${randomUUID()}`, kind, capture, maxSeconds: 300,
  target: { product: { id: 'shop' }, environment: { id: 'shop-local', name: 'local', kind: 'tested' }, baseUrl: site, baseUrls: { web: site }, allowedOrigins: [site], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules }, browser: { device: 'Desktop' }, work, ...more,
});
const steps = [
  { event: { kind: 'navigate', payload: '/' }, checks: [{ kind: 'text', contains: 'Welcome to the shop' }] },
  { event: { kind: 'click' }, targetName: 'Products', locator: { role: 'link' }, checks: [{ kind: 'text', contains: 'Guava jam' }] },
  { event: { kind: 'click' }, targetName: 'See Koa bowl', locator: { role: 'link' }, checks: [{ kind: 'text', contains: 'Your cart is empty' }] },
  { event: { kind: 'select', payload: 'Large' }, targetName: 'Size' },
  { event: { kind: 'click' }, targetName: 'Add to cart', locator: { role: 'button' }, checks: [{ kind: 'text', contains: '1 in your cart' }] },
  { event: { kind: 'click' }, targetName: 'Contact', locator: { role: 'link' } },
  { event: { kind: 'fill', payload: 'Sam Example' }, targetName: 'Your name' },
  { event: { kind: 'click' }, targetName: 'Check message', locator: { role: 'button' }, checks: [{ kind: 'text', contains: 'Thanks, Sam Example' }] },
];
const journeyWork = () => ({ journeyId: 'buy', name: 'Buy a bowl', role: 'anonymous', steps, window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [] });
const owner = {
  how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Signed in.' }],
  steps: [
    { event: { kind: 'navigate', payload: '/sign-in' } },
    { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
    { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' },
    { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } },
  ],
};
const jobs = {
  journey: () => jobOf('journey', 'full', journeyWork()),
  sweep: () => jobOf('sweep', 'compare', journeyWork()),
  crawl: () => jobOf('crawl', 'full', { role: 'anonymous', startUrls: [`${site}/`], maxStates: 6, stopWhenFull: true, checks: [] }),
  sign_in_check: () => jobOf('sign_in_check', 'full', { role: 'owner', startPath: '/account' }, { signIn: owner }),
  session: () => jobOf('session', 'full', { role: 'anonymous', idleSeconds: 60 }),
};

const run = async (job, drive) => {
  const entry = { job, events: [], asked: new Map(), commands: [] };
  const finished = new Promise((r) => { entry.done = r; });
  queue.push(entry);
  hand();
  const from = calls.length;
  const asking = drive?.((command) => new Promise((r) => {
    const c = { contract: CONTRACT, jobId: job.jobId, leaseId: job.leaseId, commandId: `c_${randomUUID()}`, ...command };
    entry.asked.set(c.commandId, r);
    entry.commands.push(c);
  }));
  await Promise.race([finished, sleep(180_000).then(() => { throw new Error(`the ${job.kind} job did not end`); })]);
  entry.answers = await asking;
  entry.calls = calls.slice(from).map((c) => c.path);
  const done = entry.events.find((e) => e.type === 'finished');
  const each = entry.events.filter((e) => e.type === 'step');
  const started = entry.events.find((e) => e.type === 'started');
  const kept = entry.events.map((e) => (e.type === 'picture' || e.type === 'step' ? e.picture : undefined)).filter((p) => p?.kept === 'uploaded');
  return {
    entry, done, each,
    total: done.seen - entry.handedAt,
    opening: started === undefined ? undefined : started.seen - entry.handedAt,
    // From one step's event to the next: what a person waiting sees, pictures and all.
    perStep: each.length > 0 && started !== undefined ? (done.seen - started.seen) / each.length : undefined,
    pictureBytes: kept.map((p) => p.bytes), stored: kept.every((p) => pictures.get(`/store/${p.pictureId}`)?.stored === true), kept: kept.length,
  };
};

// ---- the processes -------------------------------------------------------------------------------------------------------------------------------
const seconds = (t) => t.split(/[-:]/).map(Number).reduce((a, b) => a * 60 + b, 0);
const treeOf = (root) => {
  const all = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { maxBuffer: 64e6 }).toString().split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    return m ? [{ pid: +m[1], ppid: +m[2], rss: +m[3] / 1024, cpu: seconds(m[4]), command: m[5] }] : [];
  });
  const mine = new Set([root]);
  // The browser's daemon is nobody's child: it is found by the socket folder only this bench uses, through its Chrome's profile folder.
  for (const p of all) if (p.command.includes(sandbox)) mine.add(p.pid);
  for (let more = true; more;) { more = false; for (const p of all) if (!mine.has(p.pid) && mine.has(p.ppid)) { mine.add(p.pid); more = true; } }
  return { root: all.find((p) => p.pid === root), all: all.filter((p) => mine.has(p.pid)) };
};

const sandbox = mkdtempSync(join(tmpdir().length < 60 ? tmpdir() : '/tmp', 'hkb-'));
const env = {
  ...process.env, HOME: sandbox, TMPDIR: sandbox, AGENT_BROWSER_SOCKET_DIR: join(sandbox, 's'), XDG_CONFIG_HOME: join(sandbox, 'c'),
  HOIKE_RUNNER_KEY: 'hoike_rnk_0123456789abcdef', HOIKE_SECRET_OWNER_EMAIL: 'owner@example.com', HOIKE_SECRET_OWNER_PASSWORD: 'a-made-up-password',
  ...(arg('path') ? { PATH: `${arg('path')}${delimiter}${process.env.PATH}` } : {}),
};
const launched = performance.now();
const child = spawn(process.execPath, [runner, 'start', '--hoike', hoikeUrl, '--app', site], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let said = '';
child.stderr.on('data', (d) => { said += d; });
const ended = new Promise((r) => child.once('close', r));
const out = { runner, node: process.version, rtt, mbps };
let failed = 0;
const check = (kind, ok, saw) => { if (!ok) failed++; console.error(`${ok ? 'ok   ' : 'FAIL '} ${kind}${ok ? '' : `: ${JSON.stringify(saw)?.slice(0, 900)}`}`); };
try {
  while (firstClaim === undefined) { if (child.exitCode !== null) throw new Error(`the runner stopped: ${said}`); await sleep(5); }
  out.readyMs = round(firstClaim.at - launched);
  out.version = firstClaim.body.runner.version;
  out.kinds = firstClaim.body.kinds;

  if (idleSeconds > 0) {
    await sleep(2_000);
    const a = treeOf(child.pid).root; const from = performance.now();
    await sleep(idleSeconds * 1000);
    const b = treeOf(child.pid).root; const took = (performance.now() - from) / 1000;
    out.idle = { memoryMb: round(b.rss), cpuPercent: round(((b.cpu - a.cpu) / took) * 100, 2), callsPerMinute: round((calls.filter((c) => c.at > from).length / took) * 60, 1) };
  }

  if (only.includes('journey')) {
    const all = []; let peak = 0; let peakNode = 0;
    const watch = setInterval(() => { const t = treeOf(child.pid); peak = Math.max(peak, t.all.reduce((n, p) => n + p.rss, 0)); peakNode = Math.max(peakNode, t.root?.rss ?? 0); }, 400);
    for (let i = 0; i < runs; i++) {
      const r = await run(jobs.journey());
      all.push(r);
      if (r.done.status !== 'passed' || r.kept !== steps.length || !r.stored) { check('journey', false, r.done.summary.failed ? r.each.filter((s) => s.status === 'fail').map((s) => [s.action, s.reason, s.diffs, s.checks.filter((c) => c.status === 'fail')]) : [r.done, r.kept, r.stored]); break; }
    }
    clearInterval(watch);
    if (all.every((r) => r.done.status === 'passed')) check('journey', true);
    if (arg('trace')) writeFileSync(arg('trace'), JSON.stringify(all.at(-1).entry.events, null, 1));
    const tail = all.length > 1 ? all.slice(1) : all; // the first run also starts Chrome cold
    out.journey = {
      steps: steps.length, firstRunMs: round(all[0].total), runMs: round(median(tail.map((r) => r.total))), openingMs: round(median(tail.map((r) => r.opening))), stepMs: round(median(tail.map((r) => r.perStep))),
      pictureKb: round(median(tail.flatMap((r) => r.pictureBytes)) / 1024, 1), uploadedKbPerRun: round(median(tail.map((r) => r.pictureBytes.reduce((a, b) => a + b, 0))) / 1024, 1),
      callsPerRun: median(tail.map((r) => r.entry.calls.length)), peakMemoryMb: round(peak), peakRunnerMemoryMb: round(peakNode),
      commandsPerStep: round(median(tail.flatMap((r) => r.each.map((s) => new Set((s.log ?? []).map((l, i) => (l.batch ? `${String(l.ms)}b` : String(i)))).size))), 1),
    };
  }
  if (only.includes('sweep')) { const r = await run(jobs.sweep()); out.sweepMs = round(r.total); check('sweep', r.done.status === 'passed' && r.kept > 0 && r.stored, r.done); }
  if (only.includes('crawl')) { const r = await run(jobs.crawl()); out.crawl = { screens: r.each.length, ms: round(r.total) }; check('crawl', r.done.status === 'passed' && r.each.length === 6 && r.kept === 6 && r.stored && r.done.graph?.nodes.length >= 6, r.done); }
  if (only.includes('sign_in_check')) { const r = await run(jobs.sign_in_check()); out.signInCheckMs = round(r.total); check('sign_in_check', r.done.status === 'passed' && r.each[0]?.after?.route === '/account' && !JSON.stringify(r.entry.events).includes('a-made-up-password'), [r.done, r.each]); }
  if (only.includes('session')) {
    const templates = { fixture: {}, tag: 'hk000002' };
    const took = [];
    const r = await run(jobs.session(), async (ask) => {
      const timed = async (c) => { const t = performance.now(); const a = await ask(c); took.push([c.kind, round(performance.now() - t)]); return a; };
      const opened = await timed({ kind: 'open' });
      const did = await timed({ kind: 'execute', templates, steps: [steps[1]], picture: 'always' });
      const saw = await timed({ kind: 'observe', picture: true });
      const asked = await timed({ kind: 'inspect', verb: 'text', target: { name: 'Products', role: 'heading' } });
      const closed = await timed({ kind: 'close' });
      return { opened, did, saw, asked, closed };
    });
    const { opened, did, saw, asked, closed } = r.entry.answers;
    out.session = Object.fromEntries(took);
    out.sessionPictureKb = round((saw.picture?.bytes ?? 0) / 1024, 1);
    check('session', opened.ok && did.ok && did.outcomes?.[0]?.status === 'pass' && saw.ok && saw.screen?.route === '/products' && saw.picture !== undefined && asked.ok && closed.ok && r.done.status === 'passed', [opened, did.ok, did.message, did.outcomes?.[0]?.reason, saw.ok, saw.pictureError, asked, closed, r.done]);
  }
  await sleep(500);
  const left = treeOf(child.pid).all.filter((p) => p.pid !== child.pid);
  out.leftRunning = left.length;
  check('nothing left running after the jobs', left.length === 0, left.map((p) => p.command.slice(0, 120)));
  if (said.includes('hoike_rnk_')) check('the key is not printed', false, said);
} catch (err) {
  check('the bench', false, `${err.message}\n${said}`);
} finally {
  child.kill('SIGTERM');
  await Promise.race([ended, sleep(10_000)]);
  for (const p of treeOf(child.pid).all) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const s of [app, hoike]) { s.closeAllConnections(); s.close(); }
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
}
console.log(JSON.stringify(out, null, 2));
if (arg('json')) writeFileSync(arg('json'), `${JSON.stringify(out, null, 2)}\n`);
process.exit(failed > 0 ? 1 : 0);
