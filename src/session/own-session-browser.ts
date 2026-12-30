import type { Job } from '../contract/job.js';
import { originOf } from '../contract/parts.js';
import { CannotCopyState, type SavedState } from '../core/browser-state.js';
import type { BrowserDriver } from '../core/driver.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { PageUnsettledError, withSettleOnNavigate } from '../medium/browser/settle.js';
import { OWN_SESSION, sessionKeyOf, stateForSites, type SavedSessions } from '../secrets/saved-sessions.js';
import { savedValuesOf, type SecretStore } from '../secrets/store.js';
import { abortableSleep } from '../steps/wait.js';
import { NotKept, OwnSessionExpired, SignInDidNotTake, marksOf, showsSignedIn, steadyLook, type PageLook, type SignedInMarks } from './own-session.js';
import { Unreachable, serverErrorOf } from './page-status.js';
import { sessionValuesIn, withoutSecretEntries } from './redact.js';
import { leavePages } from './sign-in.js';

// A session a person made, in the headless browser of a job: tried once right after they made it, then loaded, checked and saved again by each job of the role. It is never deleted here:
// nothing but the person can make another, and a page that was slow to show itself must not cost them that.

export interface OwnSessionDeps {
  /** The browser, with the wall that keeps values out of what it says. */
  driver: BrowserDriver;
  /** The same without it: a session is loaded and read there. */
  raw: BrowserDriver;
  sessions: SavedSessions;
  secrets: SecretStore;
  redactToo?: ((values: readonly string[]) => void) | undefined;
  log?: ((line: string) => void) | undefined;
  signal?: AbortSignal | undefined;
  /** How long a session has to show it is signed in, and the wait between two reads of a page. Seams for tests. */
  checkMs?: number | undefined;
  readMs?: number | undefined;
}

/** What a person made in their window, for the job that opened it. */
export interface MadeByPerson {
  state: SavedState;
  /** Asks Hoʻike before anything is written. Throws `NotKept` when it refuses. */
  mayKeep(): Promise<void>;
}

export interface OwnSession {
  /** Saves it again, as the browser holds it now. Never throws. */
  keep(): Promise<void>;
}

const CHECK_MS = 8_000;
/** Shorter values of a jar are an app's settings, such as a language. To take those out of a job's words would take out plain text. */
const TOKEN_LENGTH = 20;

/** `made`: for the job that opened the window. Every other job loads the session that was kept. */
export async function useOwnSession(job: Job, made: MadeByPerson | undefined, deps: OwnSessionDeps): Promise<OwnSession> {
  const { signIn, target } = job;
  if (signIn.how !== 'own_session') throw new Error('this job does not sign in with a person’s own session');
  const { raw, sessions } = deps;
  const key = sessionKeyOf(job);
  if (key === undefined || raw.saveState === undefined || raw.loadState === undefined || raw.clearState === undefined) throw new Error('this browser cannot take a session from outside it');
  const sites = [...new Set([...target.allowedOrigins, ...signIn.origins])];

  const load = async (state: SavedState): Promise<void> => {
    deps.redactToo?.(sessionValuesIn(state).filter((v) => v.length >= TOKEN_LENGTH));
    await raw.loadState!(state);
  };
  /** What there is to keep, or undefined. */
  const held = async (): Promise<SavedState | undefined> => {
    // Nothing of the app runs from here on, so it can't use up the token that is saved.
    await leavePages(raw);
    const state = withoutSecretEntries(stateForSites(await raw.saveState!(sites), sites), savedValuesOf(deps.secrets.values()));
    return state.cookies.length > 0 || state.origins.length > 0 ? state : undefined;
  };
  const write = (marks: SignedInMarks, state: SavedState): void => sessions.write(key, { recipe: OWN_SESSION, names: [], own: { environment: target.environment.id, marks } }, state);

  let marks: SignedInMarks;
  if (made !== undefined) {
    if (job.kind !== 'own_sign_in') throw new Error('only the job that opened the window has a new session');
    const page = new URL(job.work.startPath, target.baseUrl).href;
    const signedOut = [await lookAt(page, deps), await lookAt(page, deps)] as const;
    await leavePages(raw);
    // What the app kept for a visitor goes first: a session is loaded only into a browser that knows none of its sites.
    await raw.clearState(sites);
    await load(made.state);
    const signedIn = [await lookAt(page, deps), await lookAt(page, deps)] as const;
    const told = signedIn.every((l) => target.allowedOrigins.includes(originOf(l.address) ?? '')) ? marksOf(page, signedOut, signedIn) : undefined;
    if (told === undefined) {
      throw new SignInDidNotTake(`The sign-in didn’t take: ${page.slice(0, 200)} looks the same with it as without it. Sign in again, and press “I’ve signed in” only when the app shows you signed in. If it did, give the role a start path that only a signed-in person sees.`);
    }
    marks = told;
    const state = await held();
    if (state === undefined) throw new NotKept('The app keeps nothing in the browser that says who is signed in, so there is nothing to keep, and a person can’t sign in here for the role.');
    await made.mayKeep();
    write(marks, state);
  } else {
    const kept = sessions.own(key);
    const state = sessions.read(key, OWN_SESSION, sites);
    if (kept === undefined || state === undefined) throw new OwnSessionExpired(signIn.role);
    marks = kept;
    await load(state);
    if (!await opensSignedIn(marks, deps)) throw new OwnSessionExpired(signIn.role);
  }
  await leavePages(raw);
  raw.takeCommandLog?.();

  return {
    async keep() {
      try {
        // A job may have signed out, or the app may have ended the session: that is no session to keep. Looked at whatever stopped the job, so without its signal.
        if (!await opensSignedIn(marks, { ...deps, signal: undefined })) {
          deps.log?.(`The job ended signed out, so the sign-in a person made for the role ${key.role} was not saved again. The one saved before stays.`);
          return;
        }
        const state = await held();
        // Deleted while the job ran (a person stopped using it, or cleared them all): it stays deleted.
        if (state !== undefined && sessions.has(key)) write(marks, state);
      } catch (err) {
        deps.log?.(`The sign-in a person made for the role ${key.role} could not be saved again this time${err instanceof CannotCopyState ? `: ${err.message}` : ''}. The one saved before stays.`);
      }
    },
  };
}

/** Does the browser show the app signed in? The page gets a while to: an app may show something else first. */
async function opensSignedIn(marks: SignedInMarks, deps: OwnSessionDeps): Promise<boolean> {
  const until = Date.now() + (deps.checkMs ?? CHECK_MS);
  let look = await lookAt(marks.page, deps);
  while (!showsSignedIn(look, marks)) {
    if (Date.now() >= until || deps.signal?.aborted === true) return false;
    await abortableSleep(deps.readMs ?? 400, deps.signal);
    look = await steadyLook(deps.driver, deps);
  }
  return true;
}

/** Opens a page and reads it once it is steady. An app that doesn't answer, or answers with an error, is said to: that is no sign of who is signed in. */
async function lookAt(page: string, deps: OwnSessionDeps): Promise<PageLook> {
  const driver = withSemanticSig(withSettleOnNavigate(deps.driver));
  await driver.open(page).catch((err: unknown) => { if (!(err instanceof PageUnsettledError)) throw err; });
  const look = await steadyLook(deps.driver, deps);
  const status = await serverErrorOf(deps.raw);
  const { origin } = new URL(page);
  if (status !== undefined) throw new Unreachable(`${origin} answered with an error (${String(status)}). Check that the app is running.`);
  if (look.address === '' || look.address.startsWith('about:') || look.address.startsWith('chrome-error:')) throw new Unreachable(`Nothing answered at ${origin}. Check that the app is running and that this address opens in a browser on the runner’s computer.`);
  return look;
}
