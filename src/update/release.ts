import { packageOf } from '../setup/app.js';

// Which runner release this is, and which ones it will install. The answer to "may I install this?" is decided here, on this computer, never by the server that offers an update:
// only the public repository's tarball of one full commit that the repository's own branch `release/<number>` is at, and only when what comes out of it says it is the release that
// was offered, by source and by number. The offer comes over the runner key's own connection to Hoʻike, and picks which release; what makes it a release is that branch, which only
// those who may write to the repository can make. So a false offer, from whoever could answer in Hoʻike's place, can name nothing but a release that was published there.

/** The public repository: GitHub serves a fork's commit under the parent's address too, so the commit is also checked to be one of this repository's releases. */
export const PUBLIC_REPO = 'hoike-ai/hoike-runner';
/** The only address a runner installs from, followed by exactly 40 lower-case hex characters. */
export const PACKAGE_PREFIX = `https://codeload.github.com/${PUBLIC_REPO}/tar.gz/`;

const COMMIT = /^[0-9a-f]{40}$/;
const PLAIN_VERSION = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

/** The commit a package address names, when it is the public repository's tarball of one full commit. Anything else: undefined. */
export function commitOf(url: string): string | undefined {
  if (!url.startsWith(PACKAGE_PREFIX)) return undefined;
  const rest = url.slice(PACKAGE_PREFIX.length);
  return COMMIT.test(rest) ? rest : undefined;
}

export const isCommit = (s: string): boolean => COMMIT.test(s);

/**
 * What the export writes into a release's package.json (`hoikeRunner`): the source commit it was made from, the agent-browser it is verified against, and its release number,
 * which only goes up from one export to the next (the time of the export). A release without one is number 0.
 */
export interface Release { source?: string; agentBrowser?: string; release?: number }

export function releaseOfManifest(text: string): Release {
  try {
    const r = (JSON.parse(text) as { hoikeRunner?: { source?: unknown; agentBrowser?: unknown; release?: unknown } }).hoikeRunner;
    return {
      ...(typeof r?.source === 'string' && COMMIT.test(r.source) ? { source: r.source } : {}),
      ...(typeof r?.agentBrowser === 'string' && PLAIN_VERSION.test(r.agentBrowser) ? { agentBrowser: r.agentBrowser } : {}),
      ...(typeof r?.release === 'number' && Number.isSafeInteger(r.release) && r.release > 0 ? { release: r.release } : {}),
    };
  } catch {
    return {};
  }
}

/** A release's number: 0 when it has none. */
export const numberOf = (r: Release): number => r.release ?? 0;

/** The release the package whose program `script` is says it is. Run from source, it says nothing. */
export function releaseOf(script: string): Release {
  const pkg = packageOf(script);
  return pkg === undefined ? {} : releaseOfManifest(pkg.manifest);
}

/** `limited`: GitHub answered that this computer asked too often; `until`, when it said until when. */
export type Published = { ok: true } | { ok: false; unreachable: boolean; why: string; limited?: { until?: number } };

/**
 * GitHub's rate limit, told apart from a refusal: 429 always; 403 when it says no requests are left, or when to try again. `until` is when, from `retry-after` (seconds) or
 * `x-ratelimit-reset` (epoch seconds). Undefined: not a rate limit.
 */
export function rateLimitOf(res: Pick<Response, 'status' | 'headers'>, now: number): { until?: number } | undefined {
  if (res.status !== 403 && res.status !== 429) return undefined;
  const after = Number(res.headers.get('retry-after') ?? '');
  const reset = Number(res.headers.get('x-ratelimit-reset') ?? '');
  const remaining = res.headers.get('x-ratelimit-remaining');
  const limited = res.status === 429 || remaining === '0' || res.headers.has('retry-after');
  if (!limited) return undefined;
  if (Number.isFinite(after) && after > 0) return { until: now + after * 1000 };
  if (Number.isFinite(reset) && reset * 1000 > now) return { until: reset * 1000 };
  return {};
}

/**
 * Whether `sha` is the public repository's release `number`: the commit its branch `release/<number>` is at, by GitHub's API, without a key. A fork has no branch there. Whether the
 * commit is on main doesn't matter: a release is published on its branch first, and main follows once Hoʻike offers it. GitHub that can't be reached, or that refuses to answer
 * now, is `unreachable`; one that says this computer asked too often is `limited` as well.
 */
export async function isPublished(sha: string, number: number, fetchFn: typeof fetch, now: () => number = Date.now): Promise<Published> {
  let res: Response;
  try {
    res = await fetchFn(`https://api.github.com/repos/${PUBLIC_REPO}/git/ref/heads/release/${String(number)}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'hoike-runner' }, signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    return { ok: false, unreachable: true, why: `GitHub can’t be reached (${err instanceof Error ? err.name : 'network error'})` };
  }
  const limited = rateLimitOf(res, now());
  if (limited !== undefined) return { ok: false, unreachable: true, why: 'GitHub is limiting how often this computer may ask it', limited };
  if (res.status === 403 || res.status === 429 || res.status >= 500) return { ok: false, unreachable: true, why: `GitHub didn’t answer (status ${String(res.status)})` };
  if (res.status === 404) return { ok: false, unreachable: false, why: `${PUBLIC_REPO} has no release ${String(number)}` };
  let body: { object?: { sha?: unknown } } | null;
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { ok: false, unreachable: true, why: 'GitHub’s answer couldn’t be read' };
  }
  if (res.status !== 200) return { ok: false, unreachable: true, why: `GitHub didn’t answer (status ${String(res.status)})` };
  if (body?.object?.sha === sha) return { ok: true };
  return { ok: false, unreachable: false, why: `commit ${sha} is not ${PUBLIC_REPO}’s release ${String(number)}` };
}
