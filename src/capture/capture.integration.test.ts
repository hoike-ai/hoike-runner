import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AB_BIN, sleep } from '../medium/browser/real-chrome.testkit.js';
import { SECRET, pictureOf, studio, unpack, until, type Studio } from './capture.testkit.js';
import { OBSERVER_SCRIPT } from './observer-script.js';
import { HIDE_FOCUSED_SCRIPT } from '../secrets/pictures.js';
import type { FrontTab, WatchFront } from './index.js';
import type { CapturedFrame } from './index.js';

// What the capture films, and that nothing which goes wrong with it harms the browser it films.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> pnpm vitest run src/capture/capture.integration.test.ts --maxWorkers=1 --minWorkers=1

const colour = (c: string, more = ''): string => `<!doctype html><title>${c}</title><body style="background:${c}">${more}`;
/** A sign-in page that is longer than the screen. Its secret fields are the only pure green there is, so any green in a picture is a part of a field that the black missed. */
const FIELDS = `<style>body{margin:0;height:3000px}input{position:absolute;left:40px;width:400px;height:50px;border:0;background:#0f0;font:30px monospace}#dot{position:fixed;right:9px;top:9px;width:40px;height:40px;background:#00c;animation:dot 1s linear infinite}@keyframes dot{to{transform:rotate(360deg)}}iframe{position:absolute;left:40px;top:700px;width:500px;height:90px;border:0}</style>
<div id=form><input type=password value="made up" style="top:400px"><input autocomplete=one-time-code value=482913 style="top:500px"><input autocomplete=cc-number value=4242424242424242 style="top:600px"></div><div id=dot></div>`;
const SHAKE = `[{transform:'none'},{transform:'translateY(-70px)'},{transform:'none'}],{duration:150}`;
const PAGES = {
  '/form': colour('#fff', `${FIELDS}<div id=frame></div>`), '/form-2': colour('#fff', `${FIELDS}<style>#form{position:relative;top:-60px}</style>`),
  '/inner': colour('#fff', '<style>body{margin:0}input{width:400px;height:50px;border:0;background:#0f0}</style><input type=password value="made up">'),
  '/red': colour('#c00'), '/green': colour('#0a0'), '/blue': colour('#00c'),
  '/opens': colour('#c00', `<script>window.go=()=>{window.open('/green')}</script>`),
  '/sign-in': colour('#fff', '<style>body{margin:0}input{position:absolute;left:40px;width:400px;height:60px;border:0;background:#0f0;font:30px monospace}</style><input id=email type=email autocomplete=username style="top:40px"><input id=pw type=password style="top:160px"><input id=city style="top:280px">'),
  // As an identity provider's sign-in form: a password field nobody can see lies by the email field, for a browser that fills both in. It is shown once it was filled in.
  '/unseen': colour('#fff', `<style>body{margin:0;font:20px sans-serif}form{position:relative;margin:100px 40px;width:400px}form>div{display:flex;flex-direction:column}label{height:30px}input{box-sizing:border-box;height:50px;border:0;font:30px monospace}#email{width:400px;background:#ccc}#pw{width:220px;background:#0f0}.unseen{position:absolute;opacity:0;height:0;pointer-events:none;margin-top:-64px}</style>
<form><div><label>Email</label><input id=email type=email></div><div id=row class=unseen><label>Password</label><input id=pw type=password></div></form>`),
  // The page settles late: a font comes, its container grows, and the field with them.
  '/settles': colour('#fff', `<style>body{margin:0}#box{width:300px;margin:60px 40px;font:20px late,serif;transition:width .3s}#box.done{width:600px}input{box-sizing:border-box;width:100%;height:2.4em;border:0;background:#0f0;font:inherit}</style>
<div id=box><p>Sign in to go on to your books and your journeys</p><input type=password value="made up"></div><script>
setTimeout(()=>{const f=new FontFace('late','local("Courier New"), local("Liberation Mono")',{sizeAdjust:'150%'});document.fonts.add(f);f.load().catch(()=>{})},700);setTimeout(()=>box.classList.add('done'),1400);setTimeout(()=>{box.style.marginTop='160px'},2200)</script>`),
  '/busy': colour('#c00', '<p id=n></p><script>let i=0;const f=()=>{n.textContent=i++;requestAnimationFrame(f)};f()</script>'),
  '/boxes': colour('#0a0', '<style>button{display:block;width:300px;height:60px;margin:30px;border:0;background:#fff}</style><button id=b>One</button><button>Two</button><button>Three</button>'),
  '/secret': colour('#c00', `<h1 id=k></h1><script>window.show=(on)=>{k.textContent=on?'${SECRET}':'';document.body.style.background=on?'#00c':'#0a0'}</script>`),
};
/** How many pixels are the red of agent-browser's boxes, on a page that has none. */
const reds = async (f: Pick<CapturedFrame, 'jpeg'>): Promise<number> => {
  const { data } = await pictureOf(f);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i]! > 180 && data[i + 1]! < 110 && data[i + 2]! < 110) n++;
  return n;
};
const colourOf = async (f: CapturedFrame): Promise<string> => {
  const p = await pictureOf(f);
  const i = ((p.height - 20) * p.width + p.width - 20) * 4;
  return ['red', 'green', 'blue'][[0, 1, 2].reduce((a, b) => (p.data[i + b]! > p.data[i + a]! ? b : a))]!;
};

describe.skipIf(!AB_BIN)('the capture', () => {
  let s: Studio;
  const set = async (path: string, opts?: { guarded: boolean }): Promise<Studio> => { s = await studio(PAGES, opts); await s.driver.open(`${s.origin}${path}`); return s; };
  const shows = async (film: { frames: CapturedFrame[] }, want: string): Promise<void> => until(async () => film.frames.length > 0 && await colourOf(film.frames.at(-1)!) === want);
  afterEach(async () => { await s.close(); }, 60_000);

  it('follows the tab the browser is on: one a page opens, one that is chosen, and back when it is closed', async () => {
    await set('/opens');
    const film = await s.film();
    await shows(film, 'red');
    await s.run('go()');
    await shows(film, 'green');
    const [first, second] = await s.driver.tabs();
    await s.driver.raw(['tab', first!.id]);
    await shows(film, 'red');
    await s.driver.raw(['tab', second!.id]);
    await shows(film, 'green');
    await s.driver.closeTab(second!.id);
    await shows(film, 'red');
  }, 60_000);

  it('takes five a second from a page that never stops', async () => {
    await set('/busy');
    const film = await s.film();
    await until(() => film.frames.length > 0);
    const before = film.frames.length;
    await sleep(4_000);
    const rate = (film.frames.length - before) / 4;
    expect(rate).toBeLessThanOrEqual(5.3);
    expect(rate).toBeGreaterThan(3.5);
  }, 60_000);

  it('has its newest frame for one who joins while the page stands still', async () => {
    await set('/red');
    const film = await s.film();
    film.capture.live(false);
    await until(async () => await film.capture.newest() !== undefined);
    await sleep(2_000); // nothing changes, and nobody watches
    const [sent, from] = [film.frames.length, Date.now()];
    const newest = await film.capture.newest();
    expect(await colourOf(newest!)).toBe('red');
    expect(Date.now() - from).toBeLessThan(1_000);
    expect(film.frames.length).toBe(sent);
  }, 60_000);

  it('holds the last clean frame while a secret is on the page, says so, and goes on after it', async () => {
    await set('/secret');
    const film = await s.film();
    await shows(film, 'red');
    await s.run('show(true)');
    await until(() => film.capture.state === 'held');
    expect(await colourOf((await film.capture.newest())!)).toBe('red');
    await s.run('show(false)');
    await shows(film, 'green');
    expect(film.states).toEqual(['held', 'shown']);
    const recording = (await film.capture.stop())!;
    expect(recording.spans).toEqual([{ kind: 'held', from: expect.any(Number) as number, to: expect.any(Number) as number }]);
    for (const f of film.frames) expect(await colourOf(f)).not.toBe('blue');
    // What is recorded is what was sent, each at its own time.
    const { index, frames } = unpack(recording);
    expect(frames.map((f) => Buffer.from(f.jpeg).toString('base64'))).toEqual(film.frames.map((f) => Buffer.from(f.jpeg).toString('base64')));
    expect(frames.slice(1).map((f, i) => f.at - frames[i]!.at)).toEqual(film.frames.slice(1).map((f, i) => expect.closeTo(f.at - film.frames[i]!.at, -1) as number));
    expect(index.ms).toBe(recording.ms);
  }, 60_000);

  it('covers the same fields live and in the recording: one rule, for a field Hoʻike types a secret in, empty or filled, and any password field', async () => {
    await set('/sign-in');
    const film = await s.film();
    /** Which of the three fields are black, near the right end, where no text reaches. */
    const covered = async (f: Pick<CapturedFrame, 'jpeg'>): Promise<string> => {
      const p = await pictureOf(f);
      return ['email', 'pw', 'city'].filter((_, i) => { const at = ((70 + i * 120) * p.width + 420) * 4; return p.data[at]! + p.data[at + 1]! + p.data[at + 2]! < 60; }).join(' ');
    };
    const live = async (want: string): Promise<void> => until(async () => film.frames.length > 0 && await covered(film.frames.at(-1)!) === want);
    await live('pw');
    await s.run(`city.value='Hilo'`);
    // As the driver does before it types a saved secret. The field is empty still.
    await s.run('email.focus()');
    await s.run(HIDE_FOCUSED_SCRIPT);
    await s.run(`document.body.style.background='#eee'`);
    await live('email pw');
    await s.run(`email.value='someone@books.test';pw.value='made up';document.body.style.background='#ddd'`);
    await sleep(1_500);
    expect(await covered(film.frames.at(-1)!)).toBe('email pw');
    const { frames } = unpack((await film.capture.stop())!);
    expect(await covered(frames.at(-1)!)).toBe('email pw');
    expect(await Promise.all(frames.map(covered))).toEqual(await Promise.all(film.frames.map(covered)));
    expect(frames.map((f) => Buffer.from(f.jpeg).toString('base64'))).toEqual(film.frames.map((f) => Buffer.from(f.jpeg).toString('base64')));
  }, 60_000);

  /** How many pixels of a picture are a secret field that shows. JPEG carries a little colour over an edge. */
  const showing = async (f: Pick<CapturedFrame, 'jpeg'>): Promise<number> => {
    const { data } = await pictureOf(f);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 1]! > 150 && data[i]! < 110 && data[i + 2]! < 110) n++;
    return n;
  };
  /** How many lines of a picture are black where the fields are: that they are covered, and not just gone. */
  const black = async (f: CapturedFrame): Promise<number> => {
    const { data, width, height } = await pictureOf(f);
    let n = 0;
    for (let y = 0; y < height; y++) { const at = (y * width + Math.round(width * 200 / 1280)) * 4; if (data[at]! + data[at + 1]! + data[at + 2]! < 30) n++; }
    return n;
  };
  const moves: Array<[string, string, number]> = [
    ['scrolled', `scrollTo(0, scrollY ? 0 : 150)`, 2],
    // The document has its new layout while the browser still shows the one before, and then a picture of both.
    ['changed in a view transition', `void document.startViewTransition(async () => { form.style.cssText = form.style.cssText ? '' : 'position:relative;top:-60px'; await new Promise((r) => setTimeout(r, 500)); })`, 3],
    ['shaken, and back where they were', `void form.animate(${SHAKE})`, 8],
    ['in a frame of another site that is shaken', `void document.querySelector('iframe').animate(${SHAKE})`, 8],
    ['on the next page', `void (location.href = location.pathname === '/form' ? '/form-2' : '/form')`, 3],
  ];
  it.each([1, 2])('covers the whole of every password, one-time-code and card field in each frame, at pixel ratio %i: still, scrolled and moving', async (scale) => {
    await set('/red');
    await s.driver.setDevice({ width: 1280, height: 800, scale });
    for (const [what, js, times] of moves) {
      await s.driver.open(`${s.origin}/form`);
      if (what.includes('frame of another')) await s.run(`frame.innerHTML='<iframe src="${s.otherSite}/inner"></iframe>'`);
      const film = await s.film({ fps: 10 });
      await until(async () => film.frames.length > 0 && await black(film.frames.at(-1)!) > 150);
      for (let i = 0; i < times; i++) { await s.run(js); await sleep(700); }
      const before = film.frames.length;
      await until(async () => film.frames.length > before && await black(film.frames.at(-1)!) > 150); // the film goes on
      const { frames } = unpack((await film.capture.stop())!);
      expect(Math.max(...await Promise.all([...film.frames, ...frames].map(showing))), what).toBeLessThanOrEqual(5);
    }
  }, 120_000);

  /** What is black in a picture: the corners of all of it, and how many pixels. */
  const blackArea = async (f: Pick<CapturedFrame, 'jpeg'>): Promise<{ left: number; top: number; right: number; bottom: number; n: number }> => {
    const { data, width } = await pictureOf(f);
    const a = { left: Infinity, top: Infinity, right: -1, bottom: -1, n: 0 };
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! + data[i + 1]! + data[i + 2]! > 30) continue;
      const [x, y] = [(i / 4) % width, Math.floor(i / 4 / width)];
      a.left = Math.min(a.left, x); a.top = Math.min(a.top, y); a.right = Math.max(a.right, x + 1); a.bottom = Math.max(a.bottom, y + 1); a.n++;
    }
    return a;
  };
  /** One cover, and it lies on this element: no more than the few pixels the black goes past a field. */
  const coversOnly = async (f: Pick<CapturedFrame, 'jpeg'>, id: string): Promise<boolean> => {
    const r = JSON.parse(String(await s.run(`JSON.stringify(${id}.getBoundingClientRect())`))) as { left: number; top: number; right: number; bottom: number };
    const a = await blackArea(f);
    const near = (is: number, field: number): boolean => is >= field - 1 && is <= field + 8;
    return near(-a.left, -r.left) && near(-a.top, -r.top) && near(a.right, r.right) && near(a.bottom, r.bottom) && a.n > 0.95 * (a.right - a.left) * (a.bottom - a.top);
  };

  it('puts no cover where a password field is that nobody can see, one on the email field once a secret goes in, and one on the password field as soon as it shows', async () => {
    await set('/unseen');
    const film = await s.film({ fps: 10 });
    await until(() => film.frames.length > 0);
    await s.run(`document.body.style.background='#eee'`);
    await until(() => film.frames.length > 1);
    // The letters of the labels are black too, and small.
    for (const f of film.frames) expect((await blackArea(f)).n).toBeLessThan(600);
    await s.run('document.querySelectorAll("label").forEach((l) => { l.style.color="#999"; })');
    await s.run('email.focus()');
    await s.run(HIDE_FOCUSED_SCRIPT);
    await s.run(`email.value='someone@books.test'`);
    await until(async () => coversOnly(film.frames.at(-1)!, 'email'));
    await s.run(`row.className='';email.value='';email.style.webkitTextSecurity='none'`);
    await until(async () => coversOnly(film.frames.at(-1)!, 'pw'));
    const { frames } = unpack((await film.capture.stop())!);
    expect(Math.max(...await Promise.all([...film.frames, ...frames].map(showing)))).toBeLessThanOrEqual(5);
  }, 60_000);

  it('hears of a field that nobody could see and that showed for a moment between two reads, by itself or by what it is in', async () => {
    await set('/unseen');
    const heard = (js: string): Promise<unknown> => s.run(`(async () => { ${js}; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); row.style.opacity = ''; pw.style.opacity = ''; return hoikeChanged().moved; })()`);
    await s.run(OBSERVER_SCRIPT);
    await s.run('hoikeWatch(pw); hoikeChanged(); 1');
    expect(await heard('')).toBe(false);
    expect(await heard(`row.style.opacity = '0.5'`)).toBe(true);
    expect(await heard(`pw.style.opacity = '0'`)).toBe(false); // still unseen
    await s.run(`row.className = ''; pw.className = 'unseen'; hoikeChanged(); 1`);
    expect(await heard(`pw.style.opacity = '1'`)).toBe(true);
  }, 60_000);

  it('covers a password field that shows though what it is in does not: a dialog is drawn over the page, whatever it stands in', async () => {
    await set('/unseen');
    await s.run(`document.querySelectorAll('label').forEach((l) => { l.style.color='#999'; }); const d = document.createElement('dialog'); d.style.cssText='border:0;padding:0;margin:300px 40px'; row.append(d); d.append(pw); d.showModal()`);
    const film = await s.film();
    await until(async () => film.frames.length > 0 && coversOnly(film.frames.at(-1)!, 'pw'));
    expect(Math.max(...await Promise.all(film.frames.map(showing)))).toBeLessThanOrEqual(5);
  }, 60_000);

  it('keeps one cover on a field while the page settles: a font that comes late, a container that grows, a field that moves', async () => {
    await set('/red');
    const film = await s.film({ fps: 10 });
    await s.driver.open(`${s.origin}/settles`);
    await sleep(3_000);
    await s.run(`document.querySelector('input').id='field'`);
    await s.run('document.querySelector("p").style.color="#999"');
    await until(async () => coversOnly(film.frames.at(-1)!, 'field'));
    const { frames } = unpack((await film.capture.stop())!);
    expect(Math.max(...await Promise.all([...film.frames, ...frames].map(showing)))).toBeLessThanOrEqual(5);
  }, 60_000);

  it('takes nothing while a sign-in goes on, and notes when that was', async () => {
    await set('/red');
    const film = await s.film({ signingIn: true });
    await sleep(700);
    expect([film.frames.length, film.capture.state, await film.capture.newest()]).toEqual([0, 'sign_in', undefined]);
    film.capture.signIn(false);
    film.capture.mark(1);
    await shows(film, 'red');
    film.capture.signIn(true);
    const sent = film.frames.length;
    await s.driver.open(`${s.origin}/blue`);
    await sleep(700);
    expect([film.frames.length, await film.capture.newest()]).toEqual([sent, undefined]);
    await s.driver.open(`${s.origin}/green`);
    film.capture.signIn(false);
    await shows(film, 'green');
    film.capture.mark(2);
    const recording = (await film.capture.stop())!;
    expect(film.states).toEqual(['shown', 'sign_in', 'shown']);
    expect(recording.spans.filter((x) => x.kind === 'sign_in')).toHaveLength(1);
    expect(recording.markers.map((m) => m.step)).toEqual([1, 2]);
    expect(recording.markers[0]!.at).toBeLessThan(50); // the recording starts where the first sign-in ends
    expect(existsSync(recording.path)).toBe(true);
    await film.capture.discard();
    expect(readdirSync(s.dir).filter((f) => f.startsWith('recording-'))).toEqual([]);
  }, 60_000);

  it('goes on in the Chrome that takes a dead one\'s place', async () => {
    await set('/red', { guarded: true });
    const film = await s.film();
    await shows(film, 'red');
    const daemon = readFileSync(`${s.daemon.dir}/${s.daemon.session}.pid`, 'utf8').trim();
    for (const p of execFileSync('pgrep', ['-P', daemon], { encoding: 'utf8' }).trim().split('\n')) process.kill(Number(p), 'SIGKILL');
    await sleep(700);
    await s.driver.dispatch({ kind: 'navigate', payload: `${s.origin}/green` });
    await shows(film, 'green');
    const recording = (await film.capture.stop())!;
    expect(recording.partial).toBe(false);
    expect(recording.spans.map((x) => x.kind)).toEqual(['held']);
  }, 60_000);

  it('ends as a part when its connection drops, and the browser goes on', async () => {
    await set('/red');
    let real = '';
    const sockets: net.Socket[] = [];
    const between = net.createServer((c) => {
      const up = net.connect(Number(new URL(real).port), '127.0.0.1');
      sockets.push(c, up);
      for (const x of [c, up]) x.on('error', () => undefined);
      c.pipe(up).pipe(c);
    });
    await new Promise<void>((r) => { between.listen(0, '127.0.0.1', r); });
    const watchFront: WatchFront = (heard) => s.driver.watchFront!((tab: FrontTab | undefined) => {
      if (tab === undefined) { heard(undefined); return; }
      real = tab.cdpUrl;
      const url = new URL(tab.cdpUrl);
      url.port = String((between.address() as AddressInfo).port);
      heard({ ...tab, cdpUrl: url.href });
    });
    const film = await s.film({ watchFront });
    await shows(film, 'red');
    await sleep(800);
    for (const x of sockets) x.destroy();
    await sleep(1_500);
    await s.driver.open(`${s.origin}/green`);
    expect((await s.driver.tabs())[0]?.url).toContain('/green');
    const recording = (await film.capture.stop())!;
    between.close();
    expect(recording.partial).toBe(true);
    expect(recording.ms).toBeGreaterThan(500);
    expect(recording.ms).toBeLessThan(2_500);
    expect(await colourOf(film.frames.at(-1)!)).toBe('red');
  }, 60_000);

  it('never shows the numbered boxes that agent-browser draws to measure the page, and says nothing of a secret', async () => {
    await set('/boxes');
    const film = await s.film({ fps: 30 });
    await shows(film, 'green');
    await s.driver.snapshot();
    for (let i = 0; i < 12; i++) {
      expect(Object.keys((await s.driver.elementBoxes()).byRef).length).toBeGreaterThanOrEqual(3);
      await sleep(i * 20);
    }
    // And the film goes on after them.
    await s.run(`document.body.style.background='#00c'`);
    await shows(film, 'blue');
    const recording = (await film.capture.stop())!;
    const { frames } = unpack(recording);
    expect(await Promise.all(film.frames.map(reds))).toEqual(film.frames.map(() => 0));
    expect(await Promise.all(frames.map(reds))).toEqual(frames.map(() => 0));
    expect([film.states, recording.spans]).toEqual([[], []]);
  }, 60_000);

  it('never shows the outline of `highlight`, which stays for three seconds after the command', async () => {
    await set('/boxes');
    const film = await s.film();
    await shows(film, 'green');
    await s.driver.raw(['highlight', '#b']);
    await sleep(500);
    await s.run(`document.body.style.background='#00c'`);
    await shows(film, 'blue');
    const { frames } = unpack((await film.capture.stop())!);
    expect(await Promise.all([...film.frames, ...frames].map(reds))).toEqual([...film.frames, ...frames].map(() => 0));
  }, 60_000);
});
