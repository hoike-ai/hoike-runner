import type { A11ySnapshot } from '../../core/driver.js';
import type { EventKind } from '../../core/types.js';

export interface CandidateEvent {
  ref: string;
  role: string;
  name?: string;
  kinds: EventKind[];
}

const ROLE_KINDS: Record<string, EventKind[]> = {
  button: ['click'],
  link: ['click'],
  menuitem: ['click'],
  tab: ['click'],
  checkbox: ['click'],
  radio: ['click'],
  option: ['click'],
  switch: ['click'],
  textbox: ['type', 'fill'],
  searchbox: ['type', 'fill'],
  combobox: ['click', 'select'],
  listbox: ['click', 'select'],
  slider: ['scroll'],
};

export function enumerateCandidates(snapshot: A11ySnapshot): CandidateEvent[] {
  const out: CandidateEvent[] = [];
  for (const el of snapshot.elements) {
    const kinds = ROLE_KINDS[el.role];
    if (!kinds || kinds.length === 0) continue;
    out.push(el.name === undefined ? { ref: el.ref, role: el.role, kinds } : { ref: el.ref, role: el.role, name: el.name, kinds });
  }
  return out;
}
