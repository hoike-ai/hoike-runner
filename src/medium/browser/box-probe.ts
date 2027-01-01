// The page program that reads the viewport element boxes are relative to and, in the same call, says for each box whether the page really
// shows its element there. `screenshot --annotate` reports a box for an element scrolled out of its own pane, or under an overlay, and an
// outline drawn there would be around something else. Hoʻike wrote the program; it reads the page and never changes it.

/** The most boxes one call tests: the program travels on a command line. The rest are left unproven. */
export const MAX_TESTED_BOXES = 2000;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * `[innerWidth, innerHeight, shown]`: `shown[i]` is true when the element of annotation `i` is what the page shows at the middle of its box
 * and a quarter in from each corner (of the part inside the viewport). `shown` is null when the page could not answer.
 *
 * The box is the element's own rectangle, so whatever is hit there, or one of its ancestors, has that rectangle when the element is shown.
 */
export function viewportScript(data: { annotations?: unknown } | null | undefined): string {
  const list = Array.isArray(data?.annotations) ? (data.annotations as Array<{ box?: Record<string, unknown> } | null>) : [];
  const boxes = list.slice(0, MAX_TESTED_BOXES).map((a) => {
    const b = a?.box;
    return b !== undefined && num(b['x']) && num(b['y']) && num(b['width']) && num(b['height']) ? [b['x'], b['y'], b['width'], b['height']] : null;
  });
  return `(() => {
  const BOXES = ${JSON.stringify(boxes)};
  const near = (a, b) => Math.abs(a - b) <= 2;
  const hit = (x, y) => {
    let at = document.elementFromPoint(x, y);
    while (at && at.shadowRoot) {
      const inner = at.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === at) break;
      at = inner;
    }
    return at;
  };
  const shownAt = (x, y, box) => {
    for (let n = hit(x, y); n; n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null) {
      const r = n.getBoundingClientRect();
      if (near(r.left, box[0]) && near(r.top, box[1]) && near(r.width, box[2]) && near(r.height, box[3])) return true;
    }
    return false;
  };
  const shown = (box) => {
    if (!box) return false;
    const left = Math.max(box[0], 0);
    const top = Math.max(box[1], 0);
    const w = Math.min(box[0] + box[2], innerWidth) - left;
    const h = Math.min(box[1] + box[3], innerHeight) - top;
    if (w <= 0 || h <= 0) return false;
    return [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].every(([fx, fy]) => shownAt(left + w * fx, top + h * fy, box));
  };
  let answers = null;
  try { answers = BOXES.map(shown); } catch (e) { answers = null; }
  // A hit test skips what has \`pointer-events: none\`, as many disabled buttons do, and those are still drawn. So what was not found is
  // looked for again with everything hit-testable: a stylesheet that is not in the DOM, gone again before anything is painted.
  if (answers && answers.includes(false)) {
    // \`adoptedStyleSheets\` is one live list, so a saved reference is no copy of what was there: ours is taken out by identity.
    let all = null;
    try {
      all = new CSSStyleSheet();
      all.replaceSync('*, *::before, *::after { pointer-events: auto !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, all];
      answers = answers.map((ok, i) => ok || shown(BOXES[i]));
    } catch (e) {
      // The first answers stand.
    } finally {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter((s) => s !== all);
    }
  }
  return [innerWidth, innerHeight, answers];
})()`;
}
