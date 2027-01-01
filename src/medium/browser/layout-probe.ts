import type { LayoutFact, LayoutProbeTarget } from '../../core/driver.js';

// Layout checks, LC-1: ONE page program that answers, for every target a step's layout and size checks name, where it is and how many lines its text wraps to. It is a
// page program, not one agent-browser command per element: starting a process costs about 200 ms, and a screen's checks name four to six elements.
//
// The snapshot's refs cannot be resolved inside the page, so the program ties each target to a DOM element by role and accessible name (the way the snapshot reads them) and by
// its place among the same role and name in document order. Hoʻike wrote the program; it reads the page and never changes it.

/** The page program for these targets. It is an expression: `eval` returns its JSON value, an array with one `{ found, box?, lines? }` per target. */
export function layoutProbeScript(targets: readonly LayoutProbeTarget[]): string {
  const want = JSON.stringify(targets.map((t) => ({ role: t.role, name: t.name ?? '', ordinal: t.ordinal })));
  return `(() => {
  const WANT = ${want};
  const SEL = {
    button: 'button,[role=button],input[type=button],input[type=submit],input[type=reset],summary',
    link: 'a[href],[role=link]',
    textbox: 'input:not([type]),input[type=text],input[type=email],input[type=url],input[type=tel],input[type=number],input[type=password],textarea,[role=textbox]',
    searchbox: 'input[type=search],[role=searchbox]',
    combobox: 'select,[role=combobox],input[list]',
    checkbox: 'input[type=checkbox],[role=checkbox]',
    radio: 'input[type=radio],[role=radio]',
    switch: '[role=switch]',
    heading: 'h1,h2,h3,h4,h5,h6,[role=heading]',
    listitem: 'li,[role=listitem]',
    list: 'ul,ol,[role=list]',
    row: 'tr,[role=row]',
    img: 'img,[role=img]',
    image: 'img,[role=img]',
    option: 'option,[role=option]',
  };
  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().toLowerCase();
  const attr = (el, n) => (el.getAttribute ? el.getAttribute(n) : null);
  const hiddenEl = (el) => {
    if (attr(el, 'aria-hidden') === 'true' || attr(el, 'hidden') !== null) return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };
  // The text nodes a person reads inside el: not under aria-hidden, hidden or display:none descendants.
  const textNodes = (el) => {
    const out = [];
    const walk = (n) => {
      for (const c of Array.from(n.childNodes || [])) {
        if (c.nodeType === 3) { if (norm(c.textContent) !== '') out.push(c); }
        else if (c.nodeType === 1 && !hiddenEl(c)) walk(c);
      }
    };
    walk(el);
    return out;
  };
  const textOf = (el) => norm(textNodes(el).map((t) => t.textContent).join(' '));
  const names = new Map();
  const nameOf = (el) => {
    if (names.has(el)) return names.get(el);
    const v = computeName(el);
    names.set(el, v);
    return v;
  };
  const computeName = (el) => {
    const label = attr(el, 'aria-label');
    if (label && label.trim()) return norm(label);
    const by = attr(el, 'aria-labelledby');
    if (by) {
      const t = by.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? textOf(n) : ''; }).join(' ');
      if (norm(t)) return norm(t);
    }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map(textOf).join(' ');
      if (norm(t)) return norm(t);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'img') return norm(attr(el, 'alt'));
    if (tag === 'input') {
      const type = (attr(el, 'type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return norm(el.value || attr(el, 'value'));
      return norm(attr(el, 'placeholder') || attr(el, 'title'));
    }
    if (tag === 'textarea' || tag === 'select') return norm(attr(el, 'placeholder') || attr(el, 'title'));
    return textOf(el) || norm(attr(el, 'title'));
  };
  const shown = (el) => {
    if (el.closest('[hidden],[aria-hidden=true],[inert]')) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  };
  // The role the snapshot gives it: an explicit role wins over the tag's.
  const roleOk = (el, role) => {
    const r = attr(el, 'role');
    if (r && r.trim()) return r.trim().split(/\\s+/)[0] === role;
    if ((role === 'textbox' || role === 'searchbox') && attr(el, 'list') !== null) return false;
    return true;
  };
  // Rows of text: one rect per line box of each text node, merged where they share a line (an icon and a label on one line are one line).
  const linesOf = (el, r) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'img') return 1;
    const rects = [];
    for (const t of textNodes(el)) {
      const range = document.createRange();
      range.selectNodeContents(t);
      for (const x of Array.from(range.getClientRects())) if (x.width > 0 && x.height > 0) rects.push(x);
    }
    rects.sort((a, b) => a.top - b.top);
    const rows = [];
    for (const x of rects) {
      const mid = x.top + x.height / 2;
      const row = rows.find((y) => mid >= y.top && mid <= y.bottom);
      if (row) { row.top = Math.min(row.top, x.top); row.bottom = Math.max(row.bottom, x.bottom); } else rows.push({ top: x.top, bottom: x.bottom });
    }
    if (rows.length > 0) return rows.length;
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 16) * 1.2;
    const inner = r.height - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - (parseFloat(cs.borderTopWidth) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
    return Math.max(1, Math.round(inner / lh));
  };
  // Its position depends on the scroll: fixed or sticky itself or in an ancestor, or inside a pane that scrolls on its own.
  const unstableOf = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.position === 'fixed' || cs.position === 'sticky') return 'is fixed or sticky, so its place depends on the scroll';
      if (n !== el && (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && n.scrollHeight > n.clientHeight + 1 && n.tagName !== 'BODY' && n.tagName !== 'HTML') return 'sits in a pane that scrolls on its own, so its place depends on that scroll';
    }
    return undefined;
  };
  // Transparent alone is not enough: a field that fades in, or one drawn by what lies under it, still takes a click.
  const unseenOf = (el) => {
    if (getComputedStyle(el).pointerEvents !== 'none') return false;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (parseFloat(getComputedStyle(n).opacity) === 0) return true;
    return false;
  };
  // While a modal dialog is open, no page read lists what is outside it, so a field there is none of those a read lists.
  const openModals = () => {
    const out = [];
    const look = (root) => {
      for (const n of Array.from(root.querySelectorAll('*'))) {
        if (n.tagName === 'DIALOG' && n.matches(':modal')) out.push(n);
        if (n.shadowRoot) look(n.shadowRoot);
      }
    };
    look(document);
    return out;
  };
  const isUnseen = (el) => unseenOf(el) && openModals().every((m) => m.contains(el));
  const roleCache = new Map();
  const roleShown = (role) => {
    if (!roleCache.has(role)) {
      const sel = SEL[role] || '[role="' + role.replace(/"/g, '') + '"]';
      roleCache.set(role, Array.from(document.querySelectorAll(sel)).filter((el) => roleOk(el, role) && shown(el)));
    }
    return roleCache.get(role);
  };
  const poolCache = new Map();
  // Only an exact name ties a target to an element: a near name could be another element, and a wrong box with confident numbers is worse than none.
  const pool = (role, name) => {
    const key = role + '\\u0000' + name;
    if (!poolCache.has(key)) {
      const want = norm(name);
      poolCache.set(key, roleShown(role).filter((el) => want === '' || nameOf(el) === want));
    }
    return poolCache.get(key);
  };
  return WANT.map((t) => {
    const all = pool(t.role, t.name);
    const el = all[t.ordinal];
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    const unstable = unstableOf(el);
    return { found: true, box: { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height }, lines: linesOf(el, r), ...(unstable ? { unstable } : {}), ...(isUnseen(el) ? { unseen: true, among: all.length } : {}) };
  });
})()`;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The page program's answer as facts, one per target. Throws when the shape is not an array of that length (callers treat it as "no geometry"). */
export function readLayoutFacts(value: unknown, count: number): LayoutFact[] {
  if (!Array.isArray(value) || value.length !== count) throw new Error('unrecognised layout probe answer');
  return value.map((v): LayoutFact => {
    const o = (v ?? {}) as Record<string, unknown>;
    const b = o['box'] as Record<string, unknown> | undefined;
    if (o['found'] !== true || !b || !num(b['x']) || !num(b['y']) || !num(b['width']) || !num(b['height'])) return { found: false };
    return {
      found: true, box: { x: b['x'], y: b['y'], width: b['width'], height: b['height'] },
      ...(num(o['lines']) ? { lines: o['lines'] } : {}), ...(typeof o['unstable'] === 'string' ? { unstable: o['unstable'].slice(0, 200) } : {}),
      ...(o['unseen'] === true ? { unseen: true as const, ...(num(o['among']) ? { among: o['among'] } : {}) } : {}),
    };
  });
}
