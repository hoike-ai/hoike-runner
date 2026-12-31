import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { harmless } from '../core/printable.js';

// What the command a pipeline runs is built on: its flags, Hoʻike's address, how the job proves itself, and where the result is written.

export const DEFAULT_HOIKE = 'https://app.hoike.ai';
export const POLL_MS = 5_000;
/** How often a request Hoʻike does not answer is sent before it counts as unreachable. */
export const START_ATTEMPTS = 4;

/** Something in the setup to fix: nothing was started. */
export class Setup extends Error {}
/** Hoʻike could not be reached, or could not finish. */
export class Unavailable extends Error {}

/**
 * Text that somebody else wrote (a journey's name, an environment's, an answer's words), on one line and without control characters. In a job's log a line of its own could pass for
 * ours, and an escape sequence could redraw what is there.
 */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029\s]+/gu, ' ').trim();

/** `--name value`, `--name=value` and bare switches. `filters`: flags that narrow what runs, so an empty one is kept for the caller to refuse. Answers what is wrong with them as text. */
export function flagsOf(argv: readonly string[], known: { valued: readonly string[]; switches: readonly string[]; filters?: readonly string[] }): { values: Record<string, string>; on: Set<string> } | string {
  const values: Record<string, string> = {};
  const on = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const [, name, joined] = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]!) ?? [];
    if (name !== undefined && known.switches.includes(name) && joined === undefined) { on.add(name); continue; }
    if (name === undefined || !known.valued.includes(name)) return `I don’t know the option ${oneLine(argv[i]!)}.`;
    const value = joined ?? argv[++i];
    if (value === undefined) return `--${name} needs a value.`;
    // A CI step passes an empty value for an input it left out. Of a filter that would run everything.
    if (value !== '' || known.filters?.includes(name) === true) values[name] = value;
  }
  return { values, on };
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

export function hoikeAddress(typed: string | undefined, env: NodeJS.ProcessEnv): string {
  const said = typed ?? (env['HOIKE_URL']?.trim() || DEFAULT_HOIKE);
  let url: URL;
  try { url = new URL(said); } catch { throw new Setup(`${oneLine(said)} is not an address.`); }
  // The job's identity goes to this address: over plain http only to this computer.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) throw new Setup('The Hoʻike address must start with https://.');
  return url.origin;
}

/** How a job proves itself: the CI system's signed identity for it, else a signature with the product's CI signing secret. */
export interface Proof {
  /** The headers for one request, made afresh each time: a signed one is taken once. */
  headers(body: string): Promise<Record<string, string>>;
}

/** Undefined: the job has neither. */
export function proofOf(env: NodeJS.ProcessEnv, deps: { hoike: string; fetch: typeof fetch; now: () => number }): Proof | undefined {
  const identityUrl = env['ACTIONS_ID_TOKEN_REQUEST_URL'];
  const identityToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
  if (identityUrl !== undefined && identityUrl !== '' && identityToken !== undefined && identityToken !== '') {
    return {
      async headers() {
        const url = new URL(identityUrl);
        url.searchParams.set('audience', deps.hoike);
        const res = await deps.fetch(url, { headers: { authorization: `Bearer ${identityToken}` }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
        const value = res?.ok === true ? ((await res.json()) as { value?: string }).value : undefined;
        if (value === undefined) throw new Unavailable('The CI system did not give this job its identity.');
        return { authorization: `Bearer ${value}` };
      },
    };
  }
  const secret = env['HOIKE_CI_SECRET']?.trim();
  if (secret === undefined || secret === '') return undefined;
  return {
    async headers(body) {
      const sentAt = String(Math.floor(deps.now() / 1000));
      const delivery = randomUUID();
      const mac = createHmac('sha256', secret).update(`${sentAt}.${delivery}.`).update(body).digest('hex');
      return { 'x-hoike-timestamp': sentAt, 'x-hoike-delivery': delivery, 'x-hoike-signature': `sha256=${mac}` };
    },
  };
}

export const NO_PROOF = 'This job can’t prove itself to Hoʻike. In GitHub Actions add `permissions: id-token: write`; elsewhere set HOIKE_CI_SECRET.';

/** Said in the log, and on the job's own page where the CI system has one. */
export function report(summary: string, env: NodeJS.ProcessEnv, say: (line: string) => void): void {
  const file = env['GITHUB_STEP_SUMMARY'];
  if (file !== undefined && file !== '') appendFileSync(file, `${harmless(summary)}\n`);
  say(summary);
}
