// The page program of the look check that every pictured page gets. It answers which styles the browser drops because of a CSS variable, and which images are broken or
// stretched. Hoʻike wrote it; it reads the page and never changes it, and it reads no field's value.
//
// A style is dropped when its `var()` has neither a value nor a fallback that has one, or when the value is of the wrong type for the property. It is reported only when it would
// have drawn something: its rule is in force (media, supports), the element is shown, and no other declaration wins over it. What can't be decided is left out: a rule that depends
// on a container or a scope is not reported, one that could win over a fault counts as winning, and a variable that `@property` declares without a value was left so on purpose.

/** What one look may tell, and how long the page may work on it. */
export const LOOK_LIMITS = { problems: 30, sheets: 20, images: 500, properties: 8, text: 300, name: 100, ms: 500, elements: 300 } as const;

/** An expression: `eval` returns its JSON value, which `readLook` reads. */
export const lookProbeScript = (): string => String.raw`(() => {
  const MAX = ${JSON.stringify(LOOK_LIMITS)};
  const start = performance.now();
  let capped = false;
  const late = () => { if (performance.now() - start > MAX.ms) capped = true; return capped; };
  const notReadable = new Set();

  // Splits at a character that is in no bracket and no string.
  const split = (text, at) => {
    const out = [];
    let depth = 0, quote = '', from = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') { i++; continue; }
      if (quote) { if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === at && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
    }
    out.push(text.slice(from));
    return out;
  };
  // Every var() of a value that is in no other var(): its name, and its fallback when it has one (an empty one counts).
  const refs = (value) => {
    const out = [];
    const find = /(^|[^\w-])var\(/gi;
    for (let m = find.exec(value); m; m = find.exec(value)) {
      const open = find.lastIndex;
      let depth = 1, i = open, quote = '';
      for (; i < value.length && depth > 0; i++) {
        const c = value[i];
        if (c === '\\') { i++; continue; }
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      const inner = value.slice(open, i - 1);
      const name = split(inner, ',')[0];
      out.push({ start: m.index + m[1].length, end: i, name: name.trim(), fallback: name.length < inner.length ? inner.slice(name.length + 1) : undefined });
      find.lastIndex = i;
    }
    return out;
  };

  // ---- the rules in force, in the order the browser takes them
  const layers = { kids: new Map() };
  const layerAt = (from, path) => {
    let node = from;
    for (const name of path) {
      if (!node.kids.has(name)) node.kids.set(name, { kids: new Map(), at: [...(node.at || []), node.kids.size] });
      node = node.kids.get(name);
    }
    return node;
  };
  let anonymous = 0;
  const layerOf = (from, name) => layerAt(from, name === '' ? [' ' + String(anonymous++)] : name.split('.'));
  const rules = [];
  const emptied = new Set();
  const declared = new Set();
  const media = (list) => !list || list.mediaText === '' || matchMedia(list.mediaText).matches;
  const keep = (style, selector, where) => { if (style && style.length > 0) rules.push({ style, selector, ...where, order: rules.length }); };
  const walk = (list, where) => {
    for (const rule of list) {
      if (late()) return;
      const type = rule.constructor.name;
      if (type === 'CSSStyleRule') {
        const selector = where.parent === undefined ? rule.selectorText : rule.selectorText.replace(/&/g, ':is(' + where.parent + ')');
        keep(rule.style, selector, where);
        if (rule.cssRules && rule.cssRules.length > 0) walk(rule.cssRules, { ...where, parent: selector });
      } else if (type === 'CSSPropertyRule') declared.add(rule.name);
      else if (type === 'CSSNestedDeclarations') { if (where.parent !== undefined) keep(rule.style, where.parent, where); }
      else if (type === 'CSSMediaRule') { if (media(rule.media)) walk(rule.cssRules, where); }
      else if (type === 'CSSSupportsRule') { if (CSS.supports(rule.conditionText)) walk(rule.cssRules, where); }
      else if (type === 'CSSLayerBlockRule') walk(rule.cssRules, { ...where, layer: layerOf(where.layer, rule.name) });
      else if (type === 'CSSLayerStatementRule') { for (const name of rule.nameList) layerOf(where.layer, name); }
      else if (type === 'CSSContainerRule' || type === 'CSSScopeRule') walk(rule.cssRules, { ...where, unsure: true });
      else if (type === 'CSSImportRule') {
        if (rule.styleSheet && media(rule.media) && (!rule.supportsText || CSS.supports(rule.supportsText))) {
          sheet(rule.styleSheet, rule.layerName === null || rule.layerName === undefined ? where : { ...where, layer: layerOf(where.layer, rule.layerName) });
        }
      }
    }
  };
  const sheet = (s, where) => {
    if (s.disabled || !media(s.media)) return;
    let list;
    try { list = s.cssRules; } catch { if (s.href) notReadable.add(s.href); return; }
    walk(list, { ...where, sheet: s.href || undefined });
  };
  const roots = [document];
  for (let i = 0; i < roots.length && !late(); i++) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  for (const root of roots) {
    for (const s of [...root.styleSheets, ...(root.adoptedStyleSheets || [])]) if (!late()) sheet(s, { root, layer: layers });
  }

  // ---- what each says of a property
  const declarations = (style) => split(style.cssText, ';').flatMap((d) => {
    const colon = d.indexOf(':');
    if (colon < 0) return [];
    const property = d.slice(0, colon).trim();
    const value = d.slice(colon + 1);
    return [{ property, value: value.replace(/\s*!important\s*$/i, ''), important: /!important\s*$/i.test(value) }];
  });
  const scratch = document.createElement('div').style;
  const parts = new Map();
  const longhands = (property) => {
    if (!parts.has(property)) {
      scratch.cssText = '';
      scratch.setProperty(property, 'inherit');
      parts.set(property, scratch.length > 0 ? Array.from(scratch) : [property]);
    }
    return parts.get(property);
  };
  const suspects = [];
  /** What the page says each variable is, in order. */
  const definitions = new Map();
  /** Variables that something below the root element sets, so that their value depends on where they are used. */
  const varies = new Set();
  const define = (d, by) => {
    if (d.value.trim() === '') emptied.add(d.property);
    if (!definitions.has(d.property)) definitions.set(d.property, []);
    definitions.get(d.property).push({ ...by, value: d.value });
    if (by.el !== undefined ? by.el !== document.documentElement : !/^\s*(:root|html)\s*$/i.test(by.selector)) varies.add(d.property);
  };
  for (const r of rules) {
    if (late()) break;
    const text = r.style.cssText;
    if (!/var\(|--/i.test(text)) continue;
    for (const d of declarations(r.style)) {
      if (d.property.startsWith('--')) define(d, { selector: r.selector }); else if (!r.unsure && /var\(/i.test(d.value)) suspects.push({ ...r, ...d });
    }
  }
  for (const root of roots) {
    for (const el of root.querySelectorAll('[style*="var("], [style*="--"]')) {
      for (const d of declarations(el.style)) {
        if (d.property.startsWith('--')) define(d, { el });
        else if (/var\(/i.test(d.value)) suspects.push({ el, root, style: el.style, ...d });
      }
    }
  }

  // ---- whether a variable has a value on an element
  const PSEUDO = /::?(before|after)\s*$/i;
  const matches = (el, selector) => { try { return el.matches(selector); } catch { return false; } };
  const known = new Map();
  // The map lists one that is set to nothing; the style gives the first value that @property states.
  const hasOn = (el, name) => el.computedStyleMap().has(name) || getComputedStyle(el).getPropertyValue(name) !== '';
  /** Set on the root element, so it has a value on every element. Otherwise what is known of each element. */
  const onRoot = (name) => {
    if (!known.has(name)) known.set(name, hasOn(document.documentElement, name) ? true : new WeakMap());
    return known.get(name);
  };
  const has = (el, name, pseudo) => {
    const by = onRoot(name);
    if (by === true) return true;
    if (!by.has(el)) by.set(el, hasOn(el, name));
    // A pseudo-element may have one of its own. Its style can't say that one is empty, so one that is empty anywhere counts.
    return by.get(el) || (pseudo !== '' && (emptied.has(name) || getComputedStyle(el, pseudo).getPropertyValue(name) !== ''));
  };
  /** The name that needs defining: for --a: var(--gone) it is --gone. */
  const origin = (name, el, pseudo, seen = []) => {
    if (seen.includes(name)) return name;
    const said = definitions.get(name) || [];
    for (let at = el; at; at = at.parentElement || (at.getRootNode() instanceof ShadowRoot ? at.getRootNode().host : null)) {
      const here = said.filter((d) => (d.el !== undefined ? d.el === at : at.matches && matches(at, d.selector.replace(PSEUDO, '')))).pop();
      if (here === undefined) continue;
      const below = missing(here.value, at, '', [...seen, name]);
      return below === undefined ? name : below;
    }
    return name;
  };
  /** The variable that leaves the value without one, if any. */
  const missing = (value, el, pseudo, seen = []) => {
    for (const r of refs(value)) {
      if (!r.name.startsWith('--') || has(el, r.name, pseudo)) continue;
      if (r.fallback === undefined) return origin(r.name, el, pseudo, seen);
      const below = missing(r.fallback, el, pseudo, seen);
      if (below !== undefined) return below;
    }
    return undefined;
  };
  /** The value with each var() replaced by what it stands for there. The comments keep two parts from becoming one. */
  const filled = (value, el, pseudo) => {
    let out = '', from = 0;
    for (const r of refs(value)) {
      out += value.slice(from, r.start) + '/**/' + (has(el, r.name, pseudo) ? getComputedStyle(el, pseudo || undefined).getPropertyValue(r.name) : filled(r.fallback || '', el, pseudo)) + '/**/';
      from = r.end;
    }
    return out + value.slice(from);
  };
  const taken = new Map();
  const takes = (property, value) => {
    // One that comes to nothing at all was left empty on purpose.
    if (value.replace(/\/\*\*\//g, '').trim() === '') return true;
    const key = property + ':' + value;
    if (!taken.has(key)) taken.set(key, CSS.supports(property, value));
    return taken.get(key);
  };

  // ---- which declaration wins
  const target = (selector) => {
    const m = PSEUDO.exec(selector);
    const pseudo = m ? '::' + m[1].toLowerCase() : '';
    let on = m ? selector.slice(0, m.index) : selector;
    if (on.trim() === '' || /[\s>+~]$/.test(on)) on += '*';
    return { on: on.trim(), pseudo };
  };
  const add = (a, b) => a.map((x, i) => x + b[i]);
  const compare = (a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (a[i] === undefined ? Infinity : a[i]) - (b[i] === undefined ? Infinity : b[i]);
      if (d > 0 || d < 0) return d;
    }
    return 0;
  };
  const weights = new Map();
  const weigh = (selector) => {
    if (weights.has(selector)) return weights.get(selector);
    let total = [0, 0, 0];
    let rest = selector.replace(/\\./g, 'x').replace(/\[[^\]]*\]/g, () => { total[1]++; return ' '; });
    const call = /:([\w-]+)\(/;
    for (let m = call.exec(rest); m; m = call.exec(rest)) {
      let depth = 1, i = m.index + m[0].length;
      const open = i;
      for (; i < rest.length && depth > 0; i++) { if (rest[i] === '(') depth++; else if (rest[i] === ')') depth--; }
      const inner = rest.slice(open, i - 1);
      const name = m[1].toLowerCase();
      const heaviest = (list) => split(list, ',').map(weigh).reduce((a, b) => (compare(a, b) >= 0 ? a : b), [0, 0, 0]);
      if (name === 'is' || name === 'not' || name === 'has' || name === 'matches') total = add(total, heaviest(inner));
      else if (name !== 'where') {
        total[1]++;
        const of = /\sof\s(.*)$/i.exec(inner);
        if (name.startsWith('nth-') && of) total = add(total, heaviest(of[1]));
      }
      rest = rest.slice(0, m.index) + ' ' + rest.slice(i);
    }
    rest = rest.replace(/::[\w-]+|:(before|after|first-line|first-letter)\b/gi, () => { total[2]++; return ' '; });
    rest = rest.replace(/#[\w-\u0080-\uffff]+/g, () => { total[0]++; return ' '; });
    rest = rest.replace(/[.:][\w-\u0080-\uffff]+/g, () => { total[1]++; return ' '; });
    total[2] += (rest.match(/[a-z\u0080-\uffff][\w-\u0080-\uffff]*/gi) || []).length;
    weights.set(selector, total);
    return total;
  };
  const branches = new Map();
  const branchesOf = (selector) => {
    if (!branches.has(selector)) branches.set(selector, split(selector, ',').map((s) => ({ ...target(s.trim()), weight: weigh(s.trim()) })));
    return branches.get(selector);
  };
  const weightOn = (selector, el, pseudo) => {
    let best;
    for (const b of branchesOf(selector)) if (b.pseudo === pseudo && (best === undefined || compare(b.weight, best) > 0) && matches(el, b.on)) best = b.weight;
    return best;
  };
  const wanted = new Set(suspects.flatMap((s) => longhands(s.property)));
  const rivals = new Map([...wanted].map((p) => [p, []]));
  for (const r of rules) {
    if (suspects.length === 0 || late()) break;
    for (let i = 0; i < r.style.length; i++) if (wanted.has(r.style[i])) rivals.get(r.style[i]).push(r);
  }
  /** Does the suspect decide this longhand of the element? */
  const decides = (s, longhand, el, pseudo) => {
    if (!Array.from(s.style).includes(longhand) || s.style.getPropertyValue(longhand) !== '' && !/var\(/i.test(s.style.getPropertyValue(longhand))) return false;
    if (s.el === undefined && pseudo === '' && el.style.getPropertyPriority(longhand) === 'important') return false;
    if (s.el === undefined && pseudo === '' && !s.important && Array.from(el.style).includes(longhand)) return false;
    const mine = s.el === undefined ? weightOn(s.selector, el, pseudo) : undefined;
    for (const r of rivals.get(longhand)) {
      if (r.style === s.style || r.root !== s.root) continue;
      const important = r.style.getPropertyPriority(longhand) === 'important';
      if (!important && (s.important || s.el !== undefined) || s.important && s.el !== undefined) continue;
      const theirs = weightOn(r.selector, el, pseudo);
      if (theirs === undefined) continue;
      if (r.unsure || important && !s.important || s.el !== undefined) return false;
      // A later layer wins, and styles in no layer win over all; among important ones it is the other way round.
      const layer = compare([...(r.layer.at || []), Infinity], [...(s.layer.at || []), Infinity]) * (important ? -1 : 1);
      if (layer > 0 || layer === 0 && (compare(theirs, mine) || r.order - s.order) > 0) return false;
    }
    return true;
  };

  // ---- the elements
  const shown = (el, pseudo) => {
    const style = getComputedStyle(el, pseudo || undefined);
    if (style.display === 'none' || style.visibility === 'hidden' || pseudo !== '' && (style.content === 'none' || style.content === 'normal')) return false;
    return el.getClientRects().length > 0 && !(el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  };
  const onPicture = (el) => {
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
    return w >= 1 && h >= 1 ? { x, y, w, h } : undefined;
  };
  const ROLES = { a: 'link', button: 'button', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', img: 'image', input: 'textbox', textarea: 'textbox', select: 'combobox', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo', ul: 'list', ol: 'list', li: 'listitem', table: 'table', form: 'form', dialog: 'dialog' };
  const INPUTS = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', search: 'searchbox' };
  const describe = (el, pseudo) => {
    const tag = el.localName;
    const role = (el.getAttribute('role') || '').trim().split(/\s+/)[0] || (tag === 'input' ? INPUTS[el.type] : undefined) || ROLES[tag];
    const label = el.getAttribute('aria-label') || el.getAttribute('alt') || (['button', 'link', 'heading'].includes(role) && tag !== 'input' ? el.textContent : '') || '';
    const name = label.replace(/\s+/g, ' ').trim().slice(0, MAX.name);
    const selector = tag + (el.id ? '#' + el.id : Array.from(el.classList).slice(0, 3).map((c) => '.' + c).join('')) + pseudo;
    return { selector, ...(role ? { role } : {}), ...(name ? { name } : {}) };
  };

  const found = new Map();
  const tell = (check, name, s, el, pseudo, value) => {
    const key = check + ' ' + name;
    if (!found.has(key)) found.set(key, { check, variable: name, properties: new Set(), rule: s.selector, sheet: s.sheet, value, elements: new Set(), first: undefined });
    const f = found.get(key);
    f.properties.add(s.property);
    f.elements.add(el);
    if (f.first === undefined || f.first.box === undefined) {
      const box = onPicture(el);
      if (f.first === undefined || box !== undefined) f.first = { element: describe(el, pseudo), box };
    }
  };
  for (const s of suspects) {
    if (late()) break;
    const names = refs(s.value).map((r) => r.name);
    // One value for the whole page: if the property takes it, no element can have the fault.
    if (names.every((n) => onRoot(n) === true && !varies.has(n)) && takes(s.property, filled(s.value, document.documentElement, ''))) continue;
    for (const b of s.el !== undefined ? [{ on: '', pseudo: '' }] : branchesOf(s.selector)) {
      let elements;
      try { elements = s.el !== undefined ? [s.el] : s.root.querySelectorAll(b.on); } catch { continue; }
      let looked = 0;
      for (const el of elements) {
        if (late()) break;
        const variable = missing(s.value, el, b.pseudo);
        const value = variable === undefined ? filled(s.value, el, b.pseudo) : undefined;
        if (value !== undefined && takes(s.property, value) || variable !== undefined && declared.has(variable)) continue;
        if (looked++ >= MAX.elements) { capped = true; break; }
        if (!shown(el, b.pseudo) || !longhands(s.property).some((l) => decides(s, l, el, b.pseudo))) continue;
        if (variable !== undefined) tell('hk:undefined-style', variable, s, el, b.pseudo);
        else tell('hk:style-type', names[0], s, el, b.pseudo, value.replace(/\/\*\*\//g, '').trim());
      }
    }
  }
  const styles = [...found.values()].map((f) => ({ check: f.check, variable: f.variable, properties: [...f.properties], rule: f.rule, sheet: f.sheet, value: f.value, element: f.first.element, box: f.first.box, count: f.elements.size }));

  // ---- the images
  const images = [];
  let examined = 0, unsureImages = 0, imagesCapped = false;
  const picture = (check, el, more) => images.push({ check, address: el.currentSrc || el.src, element: describe(el, ''), box: onPicture(el), count: 1, ...more });
  for (const el of roots.flatMap((r) => [...r.querySelectorAll('img')])) {
    const address = el.currentSrc || el.src;
    if (!address || !shown(el, '') || el.width < 2 || el.height < 2) continue;
    if (examined++ >= MAX.images) { imagesCapped = true; break; }
    // One that is still loading, or waits until it is scrolled to, is neither.
    if (!el.complete) { if (el.loading !== 'lazy' || onPicture(el)) unsureImages++; continue; }
    const drawn = /\.svg([?#]|$)|^data:image\/svg/i.test(address);
    if (el.naturalWidth === 0) { if (drawn) unsureImages++; else picture('hk:broken-image', el, {}); continue; }
    if (drawn || el.naturalWidth <= 5 || el.naturalHeight <= 5 || getComputedStyle(el).objectFit !== 'fill') continue;
    // Lighthouse's image-aspect-ratio: within 2 px of its own shape is its own shape.
    const ratio = el.naturalWidth / el.naturalHeight;
    if (Math.abs(el.height * ratio - el.width) >= 2 && Math.abs(el.width / ratio - el.height) >= 2) {
      picture('hk:stretched-image', el, { shown: { width: el.width, height: el.height }, natural: { width: el.naturalWidth, height: el.naturalHeight } });
    }
  }
  return {
    viewport: { width: innerWidth, height: innerHeight }, styles: { used: suspects.length, capped, notReadable: [...notReadable].slice(0, MAX.sheets), problems: styles.slice(0, MAX.problems) },
    images: { examined, unsure: unsureImages, capped: imagesCapped, problems: images.slice(0, MAX.problems) }, more: styles.length > MAX.problems || images.length > MAX.problems, ms: Math.round(performance.now() - start),
  };
})()`;
