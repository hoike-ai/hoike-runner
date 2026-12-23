import { readFileSync } from 'node:fs';

// What `hoike-runner check` knows about the job it runs in: the pull request and its commit (from flags, else from the CI system's event file), the
// files it changes (from git), and how the job proves itself to Hoʻike.

export interface PullJob {
  repository?: string;
  number?: number;
  headSha?: string;
  baseSha?: string;
  title?: string;
  author?: string;
  draft?: boolean;
  /** From another repository: such a job is given no identity and no secrets. */
  fork?: boolean;
}

/** Runs git in the checkout and answers its output. Throws when it fails. */
export type Git = (args: string[]) => string;

const SHA = /^[0-9a-f]{40,64}$/;
const MAX_FILES = 3_000;

interface EventFile {
  pull_request?: {
    number?: number; title?: string; draft?: boolean; user?: { login?: string };
    head?: { sha?: string; repo?: { full_name?: string } | null }; base?: { sha?: string; repo?: { full_name?: string } };
  };
}

export function pullJobOf(env: NodeJS.ProcessEnv, flags: { repository?: string; number?: string; sha?: string; base?: string }, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): PullJob {
  let event: EventFile['pull_request'];
  const path = env['GITHUB_EVENT_PATH'];
  if (path !== undefined && path !== '') {
    try { event = (JSON.parse(read(path)) as EventFile).pull_request; } catch { /* the flags, then */ }
  }
  const number = flags.number !== undefined ? Number(flags.number) : event?.number;
  const repository = flags.repository ?? event?.base?.repo?.full_name ?? env['GITHUB_REPOSITORY'];
  const headSha = flags.sha ?? event?.head?.sha;
  const baseSha = flags.base ?? event?.base?.sha;
  const fork = event?.head !== undefined && event.head.repo?.full_name !== event.base?.repo?.full_name;
  return {
    ...(repository !== undefined && repository !== '' ? { repository } : {}),
    ...(number !== undefined && Number.isInteger(number) && number > 0 ? { number } : {}),
    ...(headSha !== undefined && SHA.test(headSha) ? { headSha } : {}),
    ...(baseSha !== undefined && SHA.test(baseSha) ? { baseSha } : {}),
    ...(event?.title !== undefined ? { title: event.title.slice(0, 500) } : {}),
    ...(event?.user?.login !== undefined ? { author: event.user.login.slice(0, 200) } : {}),
    ...(event?.draft === true ? { draft: true } : {}),
    ...(fork ? { fork: true } : {}),
  };
}

/**
 * The files the commit changes since it left the base. Undefined when that can't be known (a shallow checkout, say) or there are very many:
 * Hoʻike then takes every journey as affected.
 */
export function changedFiles(git: Git, baseSha: string | undefined, headSha: string): string[] | undefined {
  if (baseSha === undefined || !SHA.test(baseSha) || !SHA.test(headSha)) return undefined;
  try {
    const from = git(['merge-base', baseSha, headSha]).trim();
    if (!SHA.test(from)) return undefined;
    // Without renames, so that a moved file is listed under both its names.
    const files = git(['diff', '--name-only', '--no-renames', '-z', from, headSha]).split('\0').filter((f) => f !== '');
    return files.length > MAX_FILES || files.some((f) => f.length > 1_000) ? undefined : files;
  } catch {
    return undefined;
  }
}
