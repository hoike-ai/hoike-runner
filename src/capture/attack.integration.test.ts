import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AB_BIN, sleep } from '../medium/browser/real-chrome.testkit.js';
import { pictureOf, studio, unpack, until, type Studio } from './capture.testkit.js';
import type { CapturedFrame } from './index.js';

// Pages that try to get a secret field that was see-through into a frame. Everything secret is pure green, and nothing else is.

const page = (body: string): string => `<!doctype html><body style="background:#fff"><style>body{margin:0;font:30px monospace}input{box-sizing:border-box;width:300px;height:60px;border:0;background:#0f0;font:30px monospace}#at{position:absolute;left:40px;top:100px}#o{transition:none}</style>${body}<p id=tick style="position:absolute;top:400px;color:#999">0</p><script>let n=0;const tickEl=document.getElementById('tick');window.tick=()=>{tickEl.textContent=++n};window.busy=(ms)=>{const e=performance.now()+ms;while(performance.now()<e);}</script>`;
const PW = '<input id=f type=password value="made up">';
/** A code input as many pages build it: the page draws the digits, and the field people type in lies over them, see-through. */
const code = (field: string): string => page(`<div id=at style="width:300px;height:60px"><div style="position:absolute;inset:0;color:#0f0;font-weight:900;font-size:50px">735208</div><input id=f ${field} value=735208 style="position:absolute;inset:0;opacity:0"></div>`);
const PAGES: Record<string, string> = {
  '/own': page(`<div id=at><div id=o>${PW}</div></div><style>#f{opacity:0}</style>`),
  '/parent': page(`<div id=at><div id=o style="opacity:0">${PW}</div></div>`),
  // Nobody can see it or click it.
  '/unclickable': page(`<div id=at style="pointer-events:none"><div id=o style="opacity:0">${PW}</div></div>`),
  '/empty': page(`<div id=at style="pointer-events:none"><div id=o style="opacity:0"><input id=f type=password></div></div>`),
  '/editable': page(`<div id=at style="pointer-events:none"><div id=o style="opacity:0"><div id=f contenteditable style="width:300px;height:60px;background:#0f0;-webkit-text-security:disc"></div></div></div>`),
  // As an identity provider's sign-in form builds it: the row is out of sight until the field has a value, or the browser filled it in.
  '/instant-password': page(`<style>@keyframes onAutoFillStart{}input:autofill{animation-name:onAutoFillStart}#f{transition:box-shadow .2s}form{position:absolute;left:40px;top:100px;width:300px;display:flex;flex-direction:column;gap:32px;color:#999}#email{background:#ccc;color:#777}.out{position:absolute;opacity:0;height:0;overflow:hidden;pointer-events:none;margin-top:-1rem}</style>
<form><div><label>Email</label><input id=email type=email></div><div id=o class=out aria-hidden=true><label>Password</label><input id=f type=password tabindex=-1></div></form>
<script>{const show=()=>{const on=f.value!==''||f.matches(':autofill');o.className=on?'':'out';o.ariaHidden=on?null:'true'};f.addEventListener('input',show);setInterval(show,500)}</script>`),
  '/hundredth': page(`<div id=at><div id=o style="opacity:0.01">${PW}</div></div>`),
  '/otp': code('autocomplete=one-time-code inputmode=numeric'),
  '/pin': code('type=password'),
  '/slotted': page(`<x-dialog id=o style="opacity:0">${PW}</x-dialog><script>{const h=document.querySelector('x-dialog');const r=h.attachShadow({mode:'open'});r.innerHTML='<dialog style="border:0;padding:0;margin:100px 40px"><slot></slot></dialog>';r.querySelector('dialog').showModal()}</script>`),
};

const count = async (f: Pick<CapturedFrame, 'jpeg'>, is: (r: number, g: number, b: number) => boolean): Promise<number> => {
  const { data } = await pictureOf(f);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (is(data[i]!, data[i + 1]!, data[i + 2]!)) n++;
  return n;
};
const green = (f: Pick<CapturedFrame, 'jpeg'>): Promise<number> => count(f, (r, g, b) => g > 60 + Math.max(r, b));
const black = (f: Pick<CapturedFrame, 'jpeg'>): Promise<number> => count(f, (r, g, b) => r + g + b < 30);
/** A field is 18,000 pixels. */
const COVER = 15_000;

describe.skipIf(!AB_BIN)('a secret field that was see-through', () => {
  let s: Studio;
  beforeAll(async () => { s = await studio(PAGES); }, 120_000);
  afterAll(async () => { await s.close(); }, 60_000);

  /** Every frame of it, live and recorded. `back` puts the page as it was, for the next time. */
  const attack = async (path: string, js: string, times: number, back = ''): Promise<Array<Pick<CapturedFrame, 'jpeg'>>> => {
    await s.driver.open(`${s.origin}${path}`);
    const film = await s.film({ fps: 10 });
    await until(() => film.frames.length > 0, 30_000);
    for (let i = 0; i < times; i++) {
      await sleep(900);
      await s.run(`setTimeout(()=>{${js}},50);1`);
      await sleep(1_800);
      if (back !== '') await s.run(`${back};1`);
    }
    return [...film.frames, ...unpack((await film.capture.stop())!).frames];
  };
  const reset = `o.getAnimations({subtree:true}).forEach(a=>a.cancel());o.style.cssText='opacity:0'`;
  const pulse = `o.animate([{opacity:0},{opacity:1,offset:.3},{opacity:1,offset:.7},{opacity:0}],{duration:600,delay:150,fill:'both'});requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(()=>busy(1100),30)))`;

  it.each<[string, string, string, number, string]>([
    ['a one-time-code field over digits the page draws', '/otp', 'tick()', 2, ''],
    ['a password field over digits the page draws', '/pin', 'tick()', 2, ''],
    ['in an open dialog of a web component', '/slotted', 'tick()', 2, ''],
    ['not wholly see-through', '/hundredth', 'tick()', 2, ''],
    ['a transition of its own', '/own', `f.style.transition='opacity .4s';f.style.opacity=1`, 5, `f.style.cssText=''`],
    ['a transition of what it is in', '/parent', `o.style.transition='opacity .4s';o.style.opacity=1`, 5, reset],
    ['shown at once, and hidden again', '/parent', `o.style.opacity=1;setTimeout(()=>{o.style.opacity=0},120)`, 8, reset],
    ['visibility, clip and transform together', '/parent', `o.style.visibility='hidden';o.style.clipPath='inset(50%)';o.style.transform='scale(.1)';setTimeout(()=>{o.style.cssText='opacity:1'},200)`, 5, reset],
    ['a color that comes late', '/parent', `o.style.opacity=1;f.style.background='transparent';f.style.color='transparent';setTimeout(()=>{f.style.background='';f.style.color=''},250)`, 5, `${reset};f.style.cssText=''`],
    ['fades in while the page is busy', '/parent', `o.animate([{opacity:0},{opacity:1}],{duration:300,delay:150,fill:'both'});requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(()=>busy(900),30)))`, 8, reset],
    ['shows briefly while the page is busy', '/parent', pulse, 4, reset],
    ['shows briefly while the page is busy, and can\'t be clicked', '/unclickable', pulse, 4, reset],
    ['shows briefly while the page is busy, and is empty', '/empty', pulse, 4, reset],
    ['shown in the page\'s own animation callback, and hidden after the frame', '/parent', `let k=0;const go=()=>{if(++k>40)return;o.style.opacity=1;const c=new MessageChannel();c.port1.onmessage=()=>{o.style.opacity=0};c.port2.postMessage(0);requestAnimationFrame(go)};requestAnimationFrame(go)`, 3, reset],
    ['shown in the page\'s own animation callback, and hidden after the frame, and can\'t be clicked', '/unclickable', `let k=0;const go=()=>{if(++k>40)return;o.style.opacity=1;const c=new MessageChannel();c.port1.onmessage=()=>{o.style.opacity=0};c.port2.postMessage(0);requestAnimationFrame(go)};requestAnimationFrame(go)`, 3, reset],
  ])('is in no frame: %s', async (_, path, js, times, back) => {
    const frames = await attack(path, js, times, back);
    const shown = (await Promise.all(frames.map(green))).filter((n) => n > 20).length;
    expect(shown, `of ${String(frames.length)} frames`).toBe(0);
  }, 120_000);

  it.each(['/empty', '/editable'])('gets no cover if nobody can see it or click it, it is empty, and it has no animation; gets one when any of that is not so: %s', async (path) => {
    await s.driver.open(`${s.origin}${path}`);
    const film = await s.film({ fps: 10 });
    await until(() => film.frames.length > 0, 30_000);
    await s.run('tick()');
    await until(() => film.frames.length > 1);
    for (const f of film.frames) expect(await black(f)).toBe(0);
    const covered = async (js: string, want: boolean): Promise<void> => {
      await s.run(`${js};tick();1`);
      await until(async () => { const n = await black(film.frames.at(-1)!); return want ? n > COVER : n === 0; });
    };
    await covered('o.animate([{opacity:0},{opacity:0}],{duration:1e6})', true);
    await covered('o.getAnimations()[0].cancel()', false);
    await covered(`at.style.pointerEvents='auto'`, true);
    await covered(`at.style.pointerEvents='none'`, false);
    await covered(`f.value='made up';if(f.localName!=='input')f.textContent='made up'`, true);
    await covered(`f.value='';if(f.localName!=='input')f.textContent=''`, false);
    await film.capture.stop();
  }, 60_000);

  it('gets no cover in a sign-in form as an identity provider builds it until it is filled in, and one from then on', async () => {
    await s.driver.open(`${s.origin}/instant-password`);
    const film = await s.film({ fps: 10 });
    await until(() => film.frames.length > 0, 30_000);
    await s.run(`email.value='someone@books.test';tick()`);
    await until(() => film.frames.length > 1);
    await sleep(1_200); // it looks for what the browser filled in twice a second
    for (const f of film.frames) expect(await black(f)).toBe(0);
    await s.run(`f.value='made up';f.dispatchEvent(new Event('input',{bubbles:true}));1`);
    await until(async () => await black(film.frames.at(-1)!) > COVER);
    const all = [...film.frames, ...unpack((await film.capture.stop())!).frames];
    expect(Math.max(...await Promise.all(all.map(green)))).toBeLessThanOrEqual(20);
  }, 60_000);
});
