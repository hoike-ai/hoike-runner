import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AB_BIN, sleep } from '../medium/browser/real-chrome.testkit.js';
import { SECRET, SOME, magenta, pictureOf, studio, unpack, until, type Filmed, type Studio } from './capture.testkit.js';
import type { Recording } from './recording.js';

// THE LEAK TEST. A page draws the secret in pure magenta, in every way a page may. No frame that is sent, and no frame of the finished recording, may have any.
// The same film without the scrubbing shows magenta in every scene: that is what says this test can fail.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> pnpm vitest run src/capture/leak.integration.test.ts --maxWorkers=1 --minWorkers=1

const STYLE = 'body{margin:0;font:28px sans-serif}#ph{position:fixed;left:0;top:0;width:40px;height:40px}input{font:28px monospace;color:#f0f;caret-color:#000}.s{color:#f0f;font-weight:bold}#stage{margin:60px 20px}';
/** The corner of each scene is its own grey, so a frame says which scene it is of. */
const grey = (i: number): number => (i + 1) * 22;
const NAMES = ['a field that stands still', 'a field that moves', 'printed, on and off', 'there for two frames', 'in a frame and a closed shadow root', 'shown, then gone, then still', 'in a frame of another site', 'on a phone at pixel ratio 2', 'in a popup'];
const PHONE = 7;
const POPUP = 8;
const AFTER_MS = 2_200;

const page = (other: string): string => `<!doctype html><meta name=viewport content="width=device-width"><title>secret</title><style>${STYLE}</style><div id=ph></div><div id=stage></div><script>
const S='${SECRET}';let T=[];const clear=()=>{T.forEach(x=>{clearInterval(x);cancelAnimationFrame(x)});T=[];stage.innerHTML='';stage.style.transform=''};
const ticks=()=>{let n=0;const d=document.createElement('p');stage.append(d);T.push(setInterval(()=>d.textContent='tick '+n++,80))};
const field='<input type=password size=12 value="'+S+'">';
const P=[()=>{stage.innerHTML='still '+field;ticks()},
()=>{stage.innerHTML=field;const t0=performance.now();const f=()=>{const x=performance.now()-t0;stage.style.transform='translate('+(300+300*Math.sin(x/250))+'px,'+(200+180*Math.cos(x/310))+'px)';T[0]=requestAnimationFrame(f)};f()},
()=>{let on=false;T.push(setInterval(()=>{on=!on;stage.innerHTML=on?'Your key: <span class=s>'+S+'</span>':'nothing here'},500))},
()=>{let n=0;T.push(setInterval(()=>{stage.innerHTML='flash '+(n++)+' <span class=s>'+S+'</span>';requestAnimationFrame(()=>requestAnimationFrame(()=>stage.innerHTML='flash '+n))},330))},
()=>{stage.innerHTML='<iframe style="width:600px;height:200px;margin-left:150px;border:9px solid #ccc;padding:13px" srcdoc="<style>input{font:28px monospace;color:#f0f}</style>in a frame<br><br><input type=password value='+S+'>"></iframe><div id=h></div>';h.attachShadow({mode:'closed'}).innerHTML='<input type=password style="font:28px monospace;color:#f0f" value="'+S+'">';ticks()},
()=>{stage.innerHTML='Key: <span class=s>'+S+'</span>';T.push(setTimeout(()=>{stage.innerHTML='<b style="color:#0a0">all done</b>'},800))},
()=>{stage.innerHTML='<iframe style="width:700px;height:260px;margin:40px 0 0 90px;border:9px solid #ccc;padding:13px" src="${other}/inner"></iframe>';ticks()},
()=>{stage.innerHTML='<div style="height:1400px">'+field+'<br><br>key</div>';let n=0;T.push(setInterval(()=>{scrollTo(0,n%2*30);n++},400));ticks()},
()=>{stage.innerHTML=field+'<p id=k></p>';ticks();T.push(setInterval(()=>{k.innerHTML=k.innerHTML?'':'<span class=s>'+S+'</span>'},450))}];
window.go=i=>{clear();const g=(i+1)*22;ph.style.background='rgb('+g+','+g+','+g+')';P[i]()};const at=new URLSearchParams(location.search).get('go');if(at)go(+at);</script>`;
const INNER = `<!doctype html><style>${STYLE}</style>inner <input type=password value="${SECRET}"><p id=k></p><script>setInterval(()=>{k.innerHTML=k.innerHTML?'':'<span class=s>${SECRET}</span>'},600)</script>`;

interface Kept { frames: number; most: number; sizes: number }

describe.skipIf(!AB_BIN)('a secret drawn in magenta', () => {
  let s: Studio;
  beforeAll(async () => {
    const pages: Record<string, string> = { '/inner': INNER };
    s = await studio(pages);
    pages['/'] = page(s.otherSite);
  }, 60_000);
  afterAll(async () => { await s.close(); }, 60_000);

  /** Plays every scene in front of a camera, and looks at each frame of the recording afterwards. */
  async function show(unscrubbed: boolean): Promise<{ film: Filmed; recording: Recording; kept: Kept; perScene: Array<{ frames: number; leaks: number }> }> {
    await s.driver.setDevice('Desktop');
    await s.driver.open(`${s.origin}/`);
    const film = await s.film({ unscrubbed, fps: 10 });
    await until(() => film.frames.length > 0);
    for (let i = 0; i < PHONE; i++) { await s.run(`go(${String(i)})`); await sleep(AFTER_MS); }
    await s.driver.setDevice({ width: 390, height: 844, scale: 2, mobile: true, touch: true });
    await s.run(`go(${String(PHONE)})`);
    await sleep(AFTER_MS);
    await s.driver.setDevice('Desktop');
    await s.run(`void window.open('/?go=${String(POPUP)}')`);
    await until(async () => (await s.driver.tabs()).length === 2);
    const popup = (await s.driver.tabs()).find((t) => t.url.includes('go='))!;
    await s.driver.raw(['tab', popup.id]);
    await sleep(AFTER_MS + 1_000);
    const recording = (await film.capture.stop())!;
    await s.driver.closeTab(popup.id);
    const perScene = NAMES.map(() => ({ frames: 0, leaks: 0 }));
    for (const f of film.frames) {
      const p = await pictureOf(f);
      const scale = p.height > p.width ? 2 : 1;
      const scene = perScene[Math.round(p.data[(10 * scale * p.width + 10 * scale) * 4]! / grey(0)) - 1];
      if (scene === undefined) { expect(magenta(p)).toBeLessThanOrEqual(unscrubbed ? Infinity : SOME); continue; }
      scene.frames++;
      if (magenta(p) > SOME) scene.leaks++;
    }
    const { frames } = unpack(recording);
    let most = 0;
    for (const f of frames) most = Math.max(most, magenta(await pictureOf(f)));
    return { film, recording, perScene, kept: { frames: frames.length, most, sizes: new Set(frames.map((f) => `${String(f.width)}x${String(f.height)}`)).size } };
  }

  it('is in no frame that is sent, and in no frame of the finished recording', async () => {
    const { film, recording, kept, perScene } = await show(false);
    console.log('scrubbed', JSON.stringify({ sent: film.frames.length, perScene, kept, spans: recording.spans.length, bytes: recording.bytes }));
    expect(perScene.map((p) => p.leaks)).toEqual(NAMES.map(() => 0));
    expect(kept.most).toBeLessThanOrEqual(SOME);
    expect(kept.frames).toBe(film.frames.length);
    expect(kept.sizes).toBeGreaterThan(1); // the phone's too
    // It is no proof that nothing was sent: where a clean picture could be had, there is one. A field that always moves, and text that always flashes, may give none.
    for (const i of [0, 2, 4, 5, PHONE]) expect(perScene[i]!.frames, NAMES[i]).toBeGreaterThan(0);
  }, 180_000);

  it('is in the frames of every scene, and in the recording, when nothing scrubs them: this test can fail', async () => {
    const { film, kept, perScene } = await show(true);
    console.log('unscrubbed', JSON.stringify({ sent: film.frames.length, perScene, kept }));
    for (const [i, name] of NAMES.entries()) expect(perScene[i]!.leaks, name).toBeGreaterThan(0);
    expect(kept.most).toBeGreaterThan(SOME);
  }, 180_000);
});
