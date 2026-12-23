// The pull request's one comment, written with the job's own token when nothing else writes it. It is found again by a hidden first line, so a later
// push changes the same comment.

export interface CommentJob {
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  repository: string;
  number: number;
  /** Which of the pull request's comments this is: one for each product. */
  product: string;
  body: string;
}

const MAX_PAGES = 10;

export async function writeComment(job: CommentJob): Promise<{ ok: true } | { ok: false; why: string }> {
  const token = job.env['GITHUB_TOKEN']?.trim();
  if (token === undefined || token === '') return { ok: false, why: 'no GITHUB_TOKEN was given to this step' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(job.repository)) return { ok: false, why: 'the repository’s name isn’t owner/name' };
  const api = `${(job.env['GITHUB_API_URL']?.trim() || 'https://api.github.com').replace(/\/+$/, '')}/repos/${job.repository}`;
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'hoike-runner' };
  const call = (url: string, method: string, body?: unknown): Promise<Response> =>
    job.fetch(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(15_000), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const marker = `<!-- hoike-check:${job.product.replace(/[^\w.-]/g, '')} -->`;
  try {
    let existing: number | undefined;
    for (let page = 1; page <= MAX_PAGES && existing === undefined; page++) {
      const res = await call(`${api}/issues/${String(job.number)}/comments?per_page=100&page=${String(page)}`, 'GET');
      if (!res.ok) return { ok: false, why: `GitHub answered ${String(res.status)}` };
      const list = (await res.json()) as Array<{ id: number; body?: string; user?: { type?: string } }>;
      // A person can type the marker too: only a comment a bot wrote is taken for ours.
      existing = list.find((c) => c.user?.type === 'Bot' && c.body?.startsWith(marker) === true)?.id;
      if (list.length < 100) break;
    }
    const body = { body: `${marker}\n${job.body}` };
    const res = existing === undefined
      ? await call(`${api}/issues/${String(job.number)}/comments`, 'POST', body)
      : await call(`${api}/issues/comments/${String(existing)}`, 'PATCH', body);
    return res.ok ? { ok: true } : { ok: false, why: `GitHub answered ${String(res.status)}${res.status === 403 ? ': the job needs `pull-requests: write`' : ''}` };
  } catch (err) {
    return { ok: false, why: err instanceof Error ? err.message : 'GitHub could not be reached' };
  }
}
