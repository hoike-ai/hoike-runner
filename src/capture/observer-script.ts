import { SECRET_AUTOCOMPLETE, SECRET_CARD } from './secret-says.js';

/** The isolated world it runs in: the page's own scripts can't see it, and it changes nothing of the page. */
export const WORLD = 'hoike-capture';

/** The most text kept between two reads. Past it nobody knows what else there was, and the read says so. */
const MOST = 400_000;
/** Three: the first is drawn with what was there when it was asked for, and it has left the page's hands by the time the third begins. */
const FRAMES = 3;
/** The browser keeps the page before up for half a second at most. An empty page never says that it was painted. */
const PAINTED_MS = 1_500;
const UNSEEN_MS = 300;

/**
 * Keeps the text that changed in a document since it was last asked. `hoikeChanged()` answers `{ texts, over }` and starts again. It is told no secret: what it gives is matched in
 * the runner. It hears added and changed text, in open shadow roots too, what is typed, and a field that stops hiding its text. It does not hear text that a style alone uncovers, nor
 * anything in a closed shadow root: those are seen only by the reads themselves.
 *
 * `hoikeWatch(...elements)`: looks at where these are each time the page is about to be drawn. `moved` in the next answer: one was somewhere else for a moment, though it may be back,
 * one that nobody could see showed (or the other way round), or a secret field came. `drawing`: the browser shows pictures of the page (a view transition), and not where its
 * fields are now.
 *
 * `hoikeSeen()`: for each of the watched elements, in their order, false if it is safe to leave it without a cover (`unseen` below).
 *
 * `hoikeDrawn(tab)`: answers once what the document holds now has gone to the screen. Until then the browser may still show what was there before: while the page is busy, while a
 * view transition is being made ready, and after a navigation, when it keeps the old page up until the new one has something to show. False: it is not known.
 */
export const OBSERVER_SCRIPT = `(() => {
  if (globalThis.hoikeChanged) return;
  let texts = [], size = 0, over = false, moved = false;
  const born = performance.now();
  const put = (t) => { if (!t) return; if (size + t.length > ${String(MOST)}) { over = true; return; } texts.push(t); size += t.length; };
  const field = (el) => {
    if (!el || typeof el.value !== 'string' || el.type === 'password' || el.type === 'hidden') return;
    const dots = getComputedStyle(el).webkitTextSecurity;
    if (!dots || dots === 'none') put(el.value);
  };
  const secret = (el) => {
    if (el.localName !== 'input' && el.localName !== 'textarea') return false;
    const says = el.getAttribute('autocomplete') || '';
    return el.type === 'password' || ${String(SECRET_AUTOCOMPLETE)}.test(says) || ${String(SECRET_CARD)}.test(says);
  };
  let watched = [], was = '', looking = false;
  const around = (e) => e.assignedSlot || e.parentElement || e.getRootNode().host;
  // Wholly see-through, itself or by what it is in, up to the top layer: an open dialog is drawn over the page whatever it stands in.
  const clear = (el) => {
    for (let e = el; e; e = around(e)) {
      const s = getComputedStyle(e);
      if (s.opacity === '0' && s.display !== 'contents') return true;
      if (s.overlay === 'auto') return false;
    }
    return false;
  };
  const animated = (el) => { for (let e = el; e; e = around(e)) if (e.getAnimations({ subtree: false }).length > 0) return true; return false; };
  // Nothing typed, nothing the browser filled in or offers to (its value is not told then), and nothing typed that it could not read as a number.
  const empty = (el) => (el.localName === 'input' || el.localName === 'textarea' ? el.value === '' && !el.matches(':autofill') && !el.validity.badInput : el.textContent === '');
  // An empty field nobody can see, and that is safe to leave without a cover. One that can be clicked may be a code input, over digits that the page draws itself. One with an animation or a
  // transition, on it or on what it is in, may show and hide again while the page is too busy to be asked. A script can do that within one frame, with nothing to tell of it: so one
  // that holds anything keeps its cover.
  const unseen = (el) => getComputedStyle(el).pointerEvents === 'none' && empty(el) && clear(el) && !animated(el);
  const places = () => {
    const v = visualViewport;
    return [v.offsetLeft, v.offsetTop, v.scale * 1000, ...watched.flatMap((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height, unseen(el) ? 1 : 0]; })].map((n) => Math.round(n * 10)).join();
  };
  const look = () => { if (watched.length === 0) return; const now = places(); if (now !== was) { moved = true; was = now; } };
  const each = () => { look(); looking = watched.length > 0; if (looking) requestAnimationFrame(each); };
  globalThis.hoikeWatch = (...els) => {
    look();
    watched = els;
    was = places();
    if (!looking && els.length > 0) { looking = true; requestAnimationFrame(each); }
  };
  globalThis.hoikeSeen = () => watched.map((el) => !unseen(el));
  const inTransition = () => { try { return document.documentElement.matches(':active-view-transition'); } catch { return false; } };
  const painted = () => performance.getEntriesByType('paint').length > 0 || performance.now() - born > ${String(PAINTED_MS)};
  globalThis.hoikeDrawn = (tab) => new Promise((resolve) => {
    let frames = 0, any = false;
    const end = () => resolve(!inTransition());
    const step = () => {
      any = true;
      if (!painted()) frames = 0; else frames++;
      if (frames < ${String(FRAMES)}) requestAnimationFrame(step); else end();
    };
    requestAnimationFrame(step);
    // A frame of another site that is out of sight is never drawn, so none of it is on the screen.
    if (!tab) setTimeout(() => setTimeout(() => { if (!any) end(); }, 50), ${String(UNSEEN_MS)});
  });
  const roots = new WeakSet();
  const inside = (node) => {
    if (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9) return;
    if (node.shadowRoot) watch(node.shadowRoot);
    for (const el of node.querySelectorAll('*')) if (el.shadowRoot) watch(el.shadowRoot);
  };
  const eat = (records) => {
    const whole = new Set();
    for (const r of records) {
      if (r.type === 'characterData') { put(r.target.data); if (r.target.parentNode) whole.add(r.target.parentNode); continue; }
      if (r.type === 'attributes') { put(r.target.getAttribute(r.attributeName)); field(r.target); continue; }
      for (const n of r.addedNodes) {
        put(n.nodeType === 3 ? n.data : n.nodeType === 1 ? n.textContent : '');
        if (n.nodeType !== 1) continue;
        for (const el of [n, ...n.querySelectorAll('input,textarea')]) { field(el); if (el.placeholder) put(el.placeholder); if (secret(el)) moved = true; }
        inside(n);
      }
      whole.add(r.target);
    }
    // A value may be put together from pieces that were each there before.
    for (const t of whole) { const all = t.textContent || ''; if (all.length <= 20000) put(all); }
  };
  const observer = new MutationObserver(eat);
  const watch = (root) => {
    if (roots.has(root)) return;
    roots.add(root);
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['type', 'value', 'placeholder', 'alt', 'label'] });
    root.addEventListener('input', (e) => field(e.composedPath()[0]), { capture: true, passive: true });
    put(root.textContent); // nothing yet in a new document; all there is in one that was there before
    inside(root);
  };
  watch(document);
  globalThis.hoikeChanged = () => {
    eat(observer.takeRecords());
    inside(document);
    look();
    const answer = { texts, over, moved, drawing: inTransition() };
    texts = []; size = 0; over = false; moved = false;
    return answer;
  };
})()`;

/** Null: the script has not run there. */
export const ASK_OBSERVER = 'globalThis.hoikeChanged ? globalThis.hoikeChanged() : null';

export const ASK_DRAWN = (tab: boolean): string => `globalThis.hoikeDrawn ? globalThis.hoikeDrawn(${String(tab)}) : false`;
export const ASK_SEEN = 'globalThis.hoikeSeen ? globalThis.hoikeSeen() : null';
/** Called on the observer's world, with the elements as arguments. */
export const WATCH_FIELDS = 'function (...els) { globalThis.hoikeWatch(...els); }';
