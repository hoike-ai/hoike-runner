import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CapturedFrame, CaptureState } from '../capture/index.js';

// `hoike-runner start --watch`: one page, on this computer only, that shows the runs in progress as the capture scrubbed them. No picture leaves the computer by it, and nothing can be
// done from it: it answers two GETs, the page and its stream of pictures, and reads no body. Modeled on the button page of a person's own sign-in (`session/own-window.ts`).

/** `none`: this run can't be filmed. */
export type WatchedState = CaptureState | 'none';

export interface WatchedRun {
  /** A step starts, counted from 0. */
  step(index: number): void;
  state(state: WatchedState): void;
  /** A scrubbed picture. */
  frame(frame: CapturedFrame): void;
  /** The run is over: it leaves the page. */
  end(): void;
}

export interface Watch {
  /** With the path nobody can guess. */
  readonly address: string;
  /** A run starts: its journey's name, how many steps it has, and what is shown until the film says. */
  run(run: { name: string; steps: number; state?: WatchedState | undefined }): WatchedRun;
  close(): Promise<void>;
}

interface Shown { name: string; steps: number; step?: number; state?: WatchedState; jpeg?: Uint8Array; seq: number; /** As it is sent: made once, for all who watch. */ message?: string }

/** One person watching. Of each run at most one message waits: the run's number, whose newest is sent when the connection takes more. */
interface Viewer { res: http.ServerResponse; waiting: Set<number>; full: boolean }

const STYLE = 'body{font:16px/1.5 system-ui,sans-serif;max-width:80rem;margin:0 auto;padding:1.5rem;color:#1b1b1b;background:#fff}h1{font-size:1.25rem;margin:0 0 1rem}h2{font-size:1rem;margin:0;overflow-wrap:anywhere}section{margin:0 0 2rem}p{margin:.25rem 0}img{display:block;max-width:100%;max-height:80vh;border:1px solid #ccc;margin-top:.5rem}[hidden]{display:none}';

const SCRIPT = `'use strict';
const list = document.getElementById('runs');
const note = document.getElementById('note');
const runs = new Map();
const words = { sign_in: 'Signing in…', held: 'Picture held while a secret is on the page', none: 'No picture of this run' };
const add = (tag) => document.createElement(tag);
const idle = () => { note.textContent = runs.size === 0 ? 'No run is in progress on this computer.' : ''; };
const source = new EventSource(location.pathname + '/frames');
source.onopen = () => { runs.clear(); list.replaceChildren(); idle(); };
source.onerror = () => { note.textContent = 'Not connected to the runner.'; };
source.onmessage = (e) => {
  const m = JSON.parse(e.data);
  let r = runs.get(m.id);
  if (m.gone) { if (r) r.box.remove(); runs.delete(m.id); idle(); return; }
  if (!r) {
    r = { box: add('section'), name: add('h2'), step: add('p'), word: add('p'), img: add('img') };
    r.img.hidden = true;
    r.box.append(r.name, r.step, r.word, r.img);
    list.append(r.box);
    runs.set(m.id, r);
  }
  r.name.textContent = m.name;
  r.img.alt = 'The page as ' + m.name + ' sees it';
  r.step.textContent = m.step ? 'Step ' + m.step + ' of ' + m.steps : '';
  r.word.textContent = words[m.state] || '';
  if (m.jpeg) { r.img.src = 'data:image/jpeg;base64,' + m.jpeg; r.img.hidden = false; } else { r.img.removeAttribute('src'); r.img.hidden = true; }
  idle();
};
`;

const PAGE = `<!doctype html><html lang="en-US"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Runs on this computer</title>
<style>${STYLE}</style><main><h1>Runs on this computer</h1><p id="note" role="status">Connecting…</p><div id="runs"></div></main><script>${SCRIPT}</script></html>`;

const HEADERS = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
  'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${createHash('sha256').update(SCRIPT).digest('base64')}'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
};

export async function startWatch(): Promise<Watch> {
  const path = `/${randomBytes(32).toString('base64url')}`;
  const runs = new Map<number, Shown>();
  const viewers = new Set<Viewer>();
  let ids = 0;
  let host = '';

  const messageOf = (id: number): string => {
    const run = runs.get(id);
    if (run === undefined) return `data: ${JSON.stringify({ id, gone: true })}\n\n`;
    return (run.message ??= `data: ${JSON.stringify({
      id, name: run.name, steps: run.steps, step: run.step === undefined ? undefined : run.step + 1, state: run.state,
      jpeg: run.jpeg === undefined ? undefined : Buffer.from(run.jpeg).toString('base64'),
    })}\n\n`);
  };
  const flush = (viewer: Viewer): void => {
    for (const id of viewer.waiting) {
      if (viewer.full) return;
      viewer.waiting.delete(id);
      viewer.full = !viewer.res.write(messageOf(id));
    }
  };
  const changed = (id: number): void => {
    const run = runs.get(id);
    if (run !== undefined) delete run.message;
    for (const viewer of viewers) { viewer.waiting.add(id); flush(viewer); }
  };

  const server = http.createServer((req, res) => {
    req.resume(); // no body is read
    const { origin } = req.headers;
    const ours = req.method === 'GET' && req.headers.host === host && (origin === undefined || origin === `http://${host}`);
    if (ours && req.url === path) { res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8' }).end(PAGE); return; }
    if (!ours || req.url !== `${path}/frames`) { res.writeHead(404, HEADERS).end(); return; }
    res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream' });
    res.flushHeaders();
    const viewer: Viewer = { res, waiting: new Set(runs.keys()), full: false };
    viewers.add(viewer);
    res.on('drain', () => { viewer.full = false; flush(viewer); });
    res.on('error', () => undefined);
    res.on('close', () => viewers.delete(viewer));
    flush(viewer);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  // The runner's work keeps its process alive, never this.
  server.unref();
  host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  return {
    address: `http://${host}${path}`,
    run({ name, steps, state }) {
      const id = ++ids;
      const run: Shown = { name, steps, seq: 0, ...(state !== undefined ? { state } : {}) };
      runs.set(id, run);
      changed(id);
      const here = (): boolean => runs.get(id) === run;
      return {
        step(index) { if (here() && run.step !== index) { run.step = index; changed(id); } },
        state(now) {
          if (!here() || run.state === now) return;
          run.state = now;
          // Nothing of the page is shown during a sign-in.
          if (now === 'sign_in') delete run.jpeg;
          changed(id);
        },
        frame({ seq, jpeg }) {
          if (!here() || seq <= run.seq || run.state === 'sign_in') return;
          run.seq = seq;
          run.jpeg = jpeg;
          changed(id);
        },
        end() { if (here()) { runs.delete(id); changed(id); } },
      };
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
