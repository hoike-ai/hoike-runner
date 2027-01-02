import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorker, magenta, SECRET, SOME, studio, until, type Studio } from '../capture/capture.testkit.js';
import { startCapture, type Capture } from '../capture/index.js';
import { decode } from '../capture/pixels.js';
import { AB_BIN, sleep } from '../medium/browser/real-chrome.testkit.js';
import { startFilm, type Film } from '../serve/film.js';
import { startWatch, type Watch } from './watch.js';

// A real browser, the real capture and the real page of `start --watch`: what a viewer receives of a page that shows a secret in magenta.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> pnpm vitest run src/local/watch.integration.test.ts --maxWorkers=1 --minWorkers=1

const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>secret</title><style>body{font:28px sans-serif}input,.s{font:28px monospace;color:#f0f;caret-color:#000}</style>
<input type=password size=20 value="${SECRET}"><p id=k></p><p id=t></p>
<script>let n=0;let timer=setInterval(()=>{t.textContent='tick '+n++;k.innerHTML=n%6<3?'Your key: <span class=s>${SECRET}</span>':'nothing here'},150);window.still=()=>{clearInterval(timer);k.textContent='still'}</script>`;

interface Viewer { pictures: Buffer[]; states: string[]; close(): void }

function watching(address: string): Promise<Viewer> {
  const viewer: Viewer = { pictures: [], states: [], close: () => undefined };
  return new Promise((resolve, reject) => {
    const req = http.get(`${address}/frames`, { agent: false }, (res) => {
      let buffer = '';
      res.setEncoding('utf8').on('data', (d: string) => {
        buffer += d;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const m = JSON.parse(buffer.slice('data: '.length, end)) as { jpeg?: string; state?: string };
          buffer = buffer.slice(end + 2);
          if (m.state !== undefined) viewer.states.push(m.state);
          if (m.jpeg !== undefined) viewer.pictures.push(Buffer.from(m.jpeg, 'base64'));
        }
      });
      resolve(viewer);
    });
    req.on('error', reject);
    viewer.close = () => req.destroy();
  });
}

describe.skipIf(!AB_BIN)('start --watch, a run that is not recorded', () => {
  let s: Studio;
  let watch: Watch;
  let film: Film;
  let capture: Capture;
  beforeAll(async () => {
    s = await studio({ '/': PAGE });
    watch = await startWatch();
    const worker = await buildWorker(s.dir);
    await s.driver.open(`${s.origin}/`);
    const job = { work: { steps: [] } } as unknown as Parameters<typeof startFilm>[0];
    film = await startFilm(job, { fps: 5, maxBytes: 0 }, {
      watchFront: (heard) => s.driver.watchFront!(heard), secrets: () => [SECRET], dir: s.dir, run: { signal: new AbortController().signal },
      watch: watch.run({ name: 'Watched', steps: 1 }), start: async (o) => (capture = await startCapture({ ...o, worker })),
    });
  }, 60_000);
  afterAll(async () => { await film.discard(); await watch.close(); await s.close(); }, 60_000);

  it('sends the page’s pictures, none with the secret, and keeps no recording', async () => {
    const viewer = await watching(watch.address);
    await until(() => viewer.pictures.length >= 5);
    await sleep(3_000);
    viewer.close();
    for (const p of viewer.pictures) expect(magenta(await decode(p))).toBeLessThanOrEqual(SOME);
  }, 60_000);

  it('gives one who joins while the page stands still a picture at once', async () => {
    await s.run('still()');
    await sleep(2_000);
    const began = Date.now();
    const viewer = await watching(watch.address);
    await until(() => viewer.pictures.length > 0, 2_000);
    expect(Date.now() - began).toBeLessThan(500);
    expect(magenta(await decode(viewer.pictures[0]!))).toBeLessThanOrEqual(SOME);
    viewer.close();
  }, 60_000);

  it('costs the run no more with 50 viewers than with 1, within noise', async () => {
    await s.run(`void setInterval(()=>{t.textContent='again '+Date.now()},100)`);
    const during = async (count: number): Promise<number> => {
      const viewers = await Promise.all(Array.from({ length: count }, () => watching(watch.address)));
      await sleep(500);
      const before = viewers[0]!.pictures.length;
      await sleep(5_000);
      const got = viewers[0]!.pictures.length - before;
      for (const v of viewers) v.close();
      return got;
    };
    const one = await during(1);
    const fifty = await during(50);
    console.log('pictures in 5 s', { one, fifty });
    expect(one).toBeGreaterThan(5);
    expect(fifty).toBeGreaterThanOrEqual(one * 0.7);
  }, 60_000);

  it('makes no recording', async () => {
    expect(await capture.stop()).toBeUndefined();
  });
});
