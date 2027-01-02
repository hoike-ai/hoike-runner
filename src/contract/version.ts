// The contract between Hoʻike and a runner has one whole-number version. Every object in it is strict: a field the other side does not
// know is refused, never dropped, because an unknown field may be a safety rule. So ANY change of shape, an added optional field included, is a new version.

/** The version this package writes and reads. 2 added a live session's commands and answers (`session.ts`). 3 added the picture mode to a journey's work. 4 lets a journey's write mode be `open`. 5 names the host of a write to another origin;
 * a runner from before it also lets a writing journey's page reach a site marked live, so none is given work. 6 says what a writing journey's pages asked for and were refused.
 * 7 lists the secrets a job may type, for every kind (it was a journey's alone): a runner from before it would type any secret it holds, so none is given work.
 * 8 lets a journey name the secret that gets it past a protected preview's sign-in page (`previewAccess`): a runner from before it can't read such a job, so none is given work.
 * 9 adds the compare capture (`compare.ts`): a page held still, its layout list, and up to 20 screenshots of it.
 * 10 lets a job open any of a product's environments, whatever its kind.
 * 11 names an environment's secret path segments (`target.secretPathSegments`), and calls the hosts a job never opens `refusedHosts` and that refusal `env_refused`.
 * 12 brings the product's map: a job carries it (`map`), checks a screen by its id, says which screen a step should land on (`work.expects`), and may only try to open an
 * environment (`reach`); steps and session answers carry the pages visited (`visits`), a crawl the places it skipped, and a sign-in name its environment. An environment's kind,
 * checks by address, a crawl's graph and the templates' `fixture` are gone. A runner from before it says no pages it visited, so none is given work.
 * 13 says each stage a journey's step reaches, while it runs (`stage`). A journey's step is sent as soon as it ends, with its picture `pending`, and what became of the picture
 * follows (`picture`). There is no picture mode any more: a journey keeps the pictures that matter.
 * 14 keeps every picture: a job no longer carries the last ones to compare with, an upload request says when each was taken, and its answer says which of them Hoʻike has already,
 * byte for byte (`have`). A runner from before it may say that a screen is the same as an earlier one when it only looks alike, so none is given work.
 * 15 says which visual faults a pictured page proves (`look`), on a visit and in a session's answer. It also names the calls that only read by method and path (`rules.readCalls`, in place of `readPaths`,
 * which let any method through). And it ties each secret's value to the sites a person confirmed for it: a hosted job's values come with theirs (`secrets`), and the names a role needs come with
 * the app's addresses (which is which, and who added it) and the sign-in's sites. A sign-in also carries the calls a person said are part of it (`calls`). A runner from before it can't read such
 * rules, and types a value on whatever address the job names, so none is given work.
 * 16 lets a person sign in themselves on the runner's computer: a job that opens a browser window for it (`own_sign_in`, answered in `finished.ownSignIn`), and jobs that use the session
 * that runner kept (`signIn.how` `own_session`). The runner asks before it keeps one, and the account says which it still has to keep. A runner from before it can't read either, so none is given work.
 * 17 names the sites of a Local or Test environment that need no person's yes on the runner's computer (`target.accepted`, and `accepted` with the names a role needs), and says of
 * each of those names' environments whether it is Production, and whether agents' changes wait for an Admin. A runner from before it can't read such a job, so none is given work.
 * 18 makes test accounts by journeys: a job may be one stage of making one (`making`), whose values the runner keeps as pending until the account signs in; a step or a sign-in may use a mail's
 * code or link (`{{inbox.code}}`, `{{inbox.link}}`), which the runner asks for with its lease (`inbox`); and the runner says which accounts it signs in with (`inUse`), and the
 * account which of them are made and which unwanted (`testAccounts`). A runner from before it can't read such a job, and would never delete an unwanted account's values, so none is given work.
 * 19 says what the page showed when a sign-in failed (`finished.signInPage`): its address, title, text and alerts, and a picture of it. Every message is read in one version, so a runner from before it is given no work.
 * 20 records a journey: the job says so (`recording`), the runner uploads one archive of scrubbed pictures at the end (`recordingRequest`) and says what became of it (`recording`, and
 * `usage.bytesRecorded`), from which Hoʻike makes the video. It also has the two messages of watching a run live (`liveRequest`, and the frames' own path, whose state is `none` when there is no picture to show). A runner from before it can't
 * read such a job, so none is given work. */
export const CONTRACT_VERSION = 20;
/** The oldest version Hoʻike still takes from a runner. Every message is read in the current version only, so it is that one. A plain number: `scripts/check-runner-pin.sh` reads it. */
export const MIN_CONTRACT_VERSION = 20;

export interface RunnerVersion {
  /** The contract version the runner speaks. */
  contract: number;
  /** The runner package's own version (`1.4.0`). */
  version: string;
}

export interface VersionPolicy {
  minContract?: number;
  contract?: number;
  /** The oldest runner release allowed, for a fix that did not change the contract. */
  minRunner?: string;
}

export type VersionVerdict = { ok: true } | { ok: false; code: 'runner_too_old' | 'runner_too_new'; message: string };

const HOW_TO_UPDATE = 'Update it: get the newest runner release and start it again. Its settings and key stay as they are.';

/** Hoʻike's check of a runner that asks for work: refused below the minimum, with how to update. */
export function checkRunnerVersion(runner: RunnerVersion, policy: VersionPolicy = {}): VersionVerdict {
  const min = policy.minContract ?? MIN_CONTRACT_VERSION;
  const current = policy.contract ?? CONTRACT_VERSION;
  if (runner.contract > current) {
    return { ok: false, code: 'runner_too_new', message: `This runner (${runner.version}) speaks contract version ${String(runner.contract)}, and this Hoʻike speaks up to ${String(current)}. Use an older runner release, or update Hoʻike.` };
  }
  if (runner.contract < min) {
    return { ok: false, code: 'runner_too_old', message: `This runner (${runner.version}) speaks contract version ${String(runner.contract)}, and Hoʻike needs at least ${String(min)}. ${HOW_TO_UPDATE}` };
  }
  if (policy.minRunner !== undefined && olderThan(runner.version, policy.minRunner)) {
    return { ok: false, code: 'runner_too_old', message: `This runner is ${runner.version}, and Hoʻike needs at least ${policy.minRunner}. ${HOW_TO_UPDATE}` };
  }
  return { ok: true };
}

const release = (v: string): { n: number[]; pre: boolean } | undefined => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  return m ? { n: m.slice(1, 4).map(Number), pre: m[4] !== undefined } : undefined;
};

/** A version that cannot be read counts as older, and a pre-release as older than its release. */
function olderThan(version: string, min: string): boolean {
  const a = release(version);
  const b = release(min);
  if (a === undefined || b === undefined) return true;
  for (let i = 0; i < 3; i++) if (a.n[i] !== b.n[i]) return a.n[i]! < b.n[i]!;
  return a.pre && !b.pre;
}
