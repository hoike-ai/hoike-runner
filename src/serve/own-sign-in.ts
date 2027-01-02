import type { FinishedEvent, JobOf, OwnSignInResult, RunnerKeyType } from '../contract/index.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import { CannotCopyState } from '../core/browser-state.js';
import type { SessionBrowser } from '../session/browser.js';
import { NotKept, SignInDidNotTake } from '../session/own-session.js';
import type { MadeByPerson } from '../session/own-session-browser.js';
import { OwnWindowFailed, type OwnWindowRequest, type OwnWindowResult } from '../session/own-window.js';
import { Unreachable } from '../session/page-status.js';
import type { JobRun } from './serve.js';

// An `own_sign_in` job: a window opens on this computer, a person signs in, and the session is tried in a headless browser and, once Hoʻike says it may be, kept (`session/own-window.ts`,
// `session/own-session-browser.ts`). Hoʻike is told how it went and which sites it went through, and nothing of the session.

export type OwnSignInJob = JobOf<'own_sign_in'>;
export type OwnWindow = (o: OwnWindowRequest) => Promise<OwnWindowResult>;

export interface OwnSignInDeps {
  version: string;
  where: RunnerKeyType;
  /** The installed Chrome, or why there is none. */
  chrome: () => { ok: true; path: string } | { ok: false; problem: string };
  env: NodeJS.ProcessEnv;
  window: OwnWindow;
  /** Why this runner has no screen to open a window on. */
  noScreen?: string | undefined;
  /** Opens the job's headless browser, which tries the session and keeps it when it works. Waits until no job uses the session of before. */
  tryIt(job: OwnSignInJob, made: MadeByPerson): Promise<Pick<SessionBrowser, 'close'>>;
  /** Told the error itself, for this computer's log. */
  heard(err: unknown): void;
  /** The words for a browser that stopped. */
  stopped(err: unknown): string;
}

/** What the job leaves for the check, and for closing. The rest of its time is the person's. */
const CHECK_SECONDS = 120;

export async function runOwnSignInJob(job: OwnSignInJob, run: Pick<JobRun, 'emit' | 'mayKeep' | 'otherWindow' | 'signal' | 'lost'>, deps: OwnSignInDeps): Promise<void> {
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const beganAt = Date.now();
  let got: OwnWindowResult | undefined;
  const finish = async (ownSignIn: OwnSignInResult): Promise<void> => {
    if (run.lost) return;
    const at = Date.now();
    const event: FinishedEvent = {
      ...keyed, type: 'finished', at,
      ...(run.signal.aborted ? { status: 'error', summary: { steps: 0, cancelled: true } }
        : { status: ownSignIn.ok ? 'passed' : 'failed', summary: { steps: 0, ...(ownSignIn.reason !== undefined ? { reason: ownSignIn.reason } : {}) }, ownSignIn }),
      usage: { browserSeconds: (at - beganAt) / 1000, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 },
    };
    await run.emit(event);
  };
  const failed = (reason: string): Promise<void> => finish({ ok: false, reason: reason.slice(0, 500), followed: got?.followed ?? [], sites: [] });

  await run.emit({ ...keyed, type: 'started', at: beganAt, runner: { version: deps.version, where: deps.where }, browser: {} });
  if (deps.noScreen !== undefined) return failed(deps.noScreen);
  if (run.otherWindow !== undefined) return failed(`A sign-in window for ${run.otherWindow} is open on this computer already. Finish that sign-in or close its window, then try again.`);
  const chrome = deps.chrome();
  if (!chrome.ok) return failed(chrome.problem);
  try {
    got = await deps.window({
      chromePath: chrome.path, address: new URL(job.work.startPath, job.target.baseUrl).href, roleName: job.work.roleName, appOrigins: job.target.allowedOrigins, env: deps.env, signal: run.signal,
      waitMs: Math.max(30, job.maxSeconds - CHECK_SECONDS) * 1000,
    });
    const { state, followed, sites } = got;
    const browser = await deps.tryIt({ ...job, signIn: { ...job.signIn, how: 'own_session', origins: sites } }, {
      state,
      async mayKeep() {
        if (run.mayKeep === undefined) throw new Error('Hoʻike can’t be asked whether this session may be kept');
        const said = await run.mayKeep({ followed, sites });
        if (!said.ok) throw new NotKept(said.reason);
      },
    });
    await browser.close().catch(() => undefined);
  } catch (err) {
    if (run.lost) return;
    if (!run.signal.aborted) deps.heard(err);
    const known = err instanceof OwnWindowFailed || err instanceof SignInDidNotTake || err instanceof NotKept || err instanceof Unreachable;
    const left = err instanceof SignInDidNotTake ? got?.followed.filter((s) => !got!.sites.includes(s)) ?? [] : [];
    if (left.length > 0) return failed(`${(err as Error).message} Nothing was kept from ${left.slice(0, 3).join(', ')}: if the app needs a site to know who you are, tick it when the window asks.`);
    return failed(known ? err.message : err instanceof CannotCopyState ? `This sign-in can’t be kept: ${err.message}. So a person can’t sign in here for the role.` : deps.stopped(err));
  }
  return finish({ ok: true, followed: got.followed, sites: got.sites });
}
