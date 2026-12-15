// What a replay found, as `result.json` (for programs) and `report.html` (for people). The page stands alone: it names its pictures by file name, in the same folder.

export interface RunStep {
  index: number;
  /** In words: "Click the Dune link". */
  action: string;
  status: 'pass' | 'fail' | 'skipped' | 'not_run';
  reason?: string;
  /** The address the step ended on. */
  url?: string;
  /** What the step's own checks said, failures only. */
  checks?: string[];
  /** Requests the guard refused while the step ran. */
  refused?: string[];
  /** The picture's file name inside the run's folder. */
  picture?: string;
  ms?: number;
}

/** A request that could have changed something, and that the app got. `step` is missing for one the page made outside any step. */
export interface RunWrite { step?: number; method: string; path: string; status?: number }

export interface RunResult {
  format: 'hoike-local-run/1';
  journey: string;
  baseUrl: string;
  startedAt: string;
  finishedAt: string;
  status: 'passed' | 'failed';
  summary: string;
  steps: RunStep[];
  story?: { narrative: string; done: boolean; unmet: string[] };
  /** Addresses the browser was not allowed to load during the replay. */
  refused: string[];
  /** Only for a run that was allowed to write: everything it sent that may have changed the app. Nothing of it was cleaned up. */
  writes?: RunWrite[];
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const WORDS: Record<RunStep['status'], string> = { pass: 'Passed', fail: 'Failed', skipped: 'Skipped', not_run: 'Not run' };

/** Failures come first, then everything in order. */
export function reportHtml(r: RunResult): string {
  const failed = r.steps.filter((s) => s.status === 'fail');
  const card = (s: RunStep): string => `
    <li class="step ${s.status}" id="step-${String(s.index + 1)}">
      <div class="head"><span class="n">Step ${String(s.index + 1)}</span> <span class="badge">${WORDS[s.status]}</span> <span class="action">${esc(s.action)}</span></div>
      ${s.reason !== undefined ? `<p class="reason">${esc(s.reason)}</p>` : ''}
      ${s.checks?.length ? `<ul class="checks">${s.checks.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
      ${s.refused?.length ? `<p class="refused">Refused: ${s.refused.map(esc).join(', ')}</p>` : ''}
      ${s.url !== undefined ? `<p class="url">${esc(s.url)}</p>` : ''}
      ${s.picture !== undefined ? `<a href="${esc(s.picture)}"><img src="${esc(s.picture)}" alt="The page after step ${String(s.index + 1)}" loading="lazy"></a>` : ''}
    </li>`;
  const story = r.story === undefined ? '' : `<section><h2>Done when</h2><p>${esc(r.story.narrative)}</p><p class="${r.story.done ? 'ok' : 'bad'}">${r.story.done ? 'Everything holds.' : `Not met: ${r.story.unmet.map(esc).join('; ')}`}</p></section>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(r.journey)}: ${r.status === 'passed' ? 'passed' : 'failed'}</title>
<style>
  :root { color-scheme: light dark; --ok: #1a7f37; --bad: #b3261e; --line: #8884; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 52rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { margin: 0 0 .25rem; font-size: 1.5rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  .status { display: inline-block; padding: .1rem .6rem; border-radius: 99px; color: #fff; font-weight: 600; background: var(--${r.status === 'passed' ? 'ok' : 'bad'}); }
  .meta, .url { color: #888; font-size: .85rem; margin: .25rem 0; word-break: break-all; }
  ol, ul { list-style: none; padding: 0; } .step { border: 1px solid var(--line); border-radius: .5rem; padding: .75rem 1rem; margin: .75rem 0; }
  .step.fail { border-color: var(--bad); border-width: 2px; } .badge { font-size: .8rem; font-weight: 600; } .fail .badge, .bad { color: var(--bad); } .pass .badge, .ok { color: var(--ok); }
  .n { color: #888; } .reason { margin: .4rem 0; } img { max-width: 100%; border: 1px solid var(--line); border-radius: .25rem; margin-top: .5rem; }
</style></head><body>
<h1>${esc(r.journey)}</h1>
<p><span class="status">${r.status === 'passed' ? 'Passed' : 'Failed'}</span> ${esc(r.summary)}</p>
<p class="meta">${esc(r.baseUrl)} &middot; ${esc(r.startedAt)}</p>
${failed.length > 0 ? `<section><h2>What failed</h2><ol>${failed.map(card).join('')}</ol></section>` : ''}
${story}
${r.refused.length > 0 ? `<section><h2>Refused by the runner</h2><ul>${r.refused.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></section>` : ''}
${r.writes !== undefined ? `<section><h2>What it changed</h2>${r.writes.length === 0 ? '<p>This run was allowed to write, and sent nothing that writes.</p>' : `<p>This run was allowed to write. These requests reached the app, and nothing was cleaned up.</p><ul>${r.writes.map((w) => `<li>${w.step !== undefined ? `Step ${String(w.step)}: ` : 'Outside a step: '}${esc(w.method)} ${esc(w.path)}${w.status !== undefined ? ` (${String(w.status)})` : ''}</li>`).join('')}</ul>`}</section>` : ''}
<section><h2>All steps</h2><ol>${r.steps.map(card).join('')}</ol></section>
</body></html>
`;
}
