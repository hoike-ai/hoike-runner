import type { A11ySnapshot } from '../../core/driver.js';
import { scrubUrl } from '../../replay/scrub.js';
import { identify } from '../../screens/identity.js';
import { plain } from '../../steps/util.js';

// The page as indented text, for a reviewer to read. It lives in the runner because a review capture's snapshot text is made where the page is, and scrubbed before it leaves.

/** The whole page state as indented lines: every element with its landmarks, value, options and states, then the text lines. Unbounded by design (`snapshot` is asked for). */
export function renderTree(snapshot: A11ySnapshot): string {
  const lines: string[] = [`url ${scrubUrl(snapshot.url, 2_000)}`];
  for (const d of snapshot.dialogs ?? []) lines.push(`dialog ${d.role}${d.name !== undefined ? ` "${plain(d.name, 120)}"` : ''}`);
  let last = '';
  for (const e of identify(snapshot.elements)) {
    const region = (e.region ?? []).map((r) => (r.name !== undefined ? `${r.role} "${plain(r.name, 80)}"` : r.role)).join(' > ');
    if (region !== last) {
      lines.push(region === '' ? '(no landmark)' : region);
      last = region;
    }
    let l = `  ${e.role}${e.name !== undefined ? ` "${plain(e.name, 200)}"` : ''} [${e.ref}]`;
    if (e.value !== undefined && e.value !== '') l += ` = "${plain(e.value, 200)}"`;
    if (e.states !== undefined && e.states.length > 0) l += ` {${e.states.join(', ')}}`;
    lines.push(l);
    for (const o of e.options ?? []) lines.push(`    option "${plain(o.label, 120)}"${o.selected ? ' (selected)' : ''}`);
  }
  if ((snapshot.text ?? []).length > 0) {
    lines.push('text');
    for (const t of snapshot.text ?? []) lines.push(`  ${t.region.map((r) => r.role).join(' > ') || '-'}: ${plain(t.text, 400)}`);
  }
  return lines.join('\n');
}
