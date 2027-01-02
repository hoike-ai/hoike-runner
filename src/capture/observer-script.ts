/** The isolated world it runs in: the page's own scripts can't see it, and it changes nothing of the page. */
export const WORLD = 'hoike-capture';

/** The most text kept between two reads. Past it nobody knows what else there was, and the read says so. */
const MOST = 400_000;

/**
 * Keeps the text that changed in a document since it was last asked. `hoikeChanged()` answers `{ texts, over }` and starts again. It is told no secret: what it gives is matched in
 * the runner. It hears added and changed text, in open shadow roots too, what is typed, and a field that stops hiding its text. It does not hear text that a style alone uncovers, nor
 * anything in a closed shadow root: those are seen only by the reads themselves.
 */
export const OBSERVER_SCRIPT = `(() => {
  if (globalThis.hoikeChanged) return;
  let texts = [], size = 0, over = false;
  const put = (t) => { if (!t) return; if (size + t.length > ${String(MOST)}) { over = true; return; } texts.push(t); size += t.length; };
  const field = (el) => {
    if (!el || typeof el.value !== 'string' || el.type === 'password' || el.type === 'hidden') return;
    const dots = getComputedStyle(el).webkitTextSecurity;
    if (!dots || dots === 'none') put(el.value);
  };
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
        for (const el of [n, ...n.querySelectorAll('input,textarea')]) { field(el); if (el.placeholder) put(el.placeholder); }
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
    const answer = { texts, over };
    texts = []; size = 0; over = false;
    return answer;
  };
})()`;

/** Null: the script has not run there. */
export const ASK_OBSERVER = 'globalThis.hoikeChanged ? globalThis.hoikeChanged() : null';
