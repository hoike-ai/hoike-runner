import { RUNNER_LIMITS, acceptSessionAnswer, type FinishedEvent, type Job, type RunnerKeyType, type SessionAnswer } from '../contract/index.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { SessionEnd, SessionService } from '../session/service.js';
import type { JobRun } from './serve.js';

// A live session as a job: hold it in the session service, fetch its commands, send back each answer. The service decides everything about the session; this only carries.

/** Tells each held session's job that the service has ended it: the service has one `onEnd` for all of them. */
export interface SessionEnds { onEnd: (end: SessionEnd) => void; of: (leaseId: string) => Promise<SessionEnd> }
export function sessionEnds(): SessionEnds {
  const waiting = new Map<string, (end: SessionEnd) => void>();
  return {
    onEnd: (end) => { waiting.get(end.leaseId)?.(end); waiting.delete(end.leaseId); },
    of: (leaseId) => new Promise((resolve) => { waiting.set(leaseId, resolve); }),
  };
}

/** Why a session ended that Hoʻike did not close, for whoever is in it. */
const WHY = {
  lost: { error: 'session_lost', reason: 'The browser of this session went away.' },
  idle: { error: 'session_idle', reason: 'The runner ended this session after a long time without a command.' },
  time_up: { error: 'timed_out', reason: 'The runner ended this session: it had been open for as long as it may.' },
};
const STOPPED = { error: 'runner_stopped', reason: 'The runner was stopped.' };

/** A command that never answers (its browser is being killed) does not hold up the end of the job for longer than this. */
const LAST_ANSWERS_MS = 2_000;

/** One that Hoʻike would not take (too large, or off the contract) would never be answered at all: say so in its place. */
function sendable(answer: SessionAnswer): SessionAnswer {
  const read = acceptSessionAnswer(JSON.parse(JSON.stringify(answer)));
  if (read.ok) return read.answer;
  return { contract: CONTRACT_VERSION, jobId: answer.jobId, commandId: answer.commandId, at: Date.now(), ok: false, code: 'browser_error', message: `the answer could not be sent: ${read.message.slice(0, 300)}` };
}

export async function serveSession(job: Extract<Job, { kind: 'session' }>, run: JobRun, deps: { sessions: SessionService; ends: SessionEnds; version: string; where: RunnerKeyType }): Promise<void> {
  const { sessions } = deps;
  const finished = (status: FinishedEvent['status'], browserSeconds: number, why?: { error: string; reason: string }): FinishedEvent => ({
    contract: CONTRACT_VERSION, jobId: job.jobId, type: 'finished', at: Date.now(), status, summary: { steps: 0, ...why },
    usage: { browserSeconds, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 },
  });

  const held = await sessions.hold(job, run.mail);
  if (!held.ok) {
    await run.emit(finished('error', 0, { error: held.code, reason: held.message }));
    return;
  }
  const over = deps.ends.of(job.leaseId);
  const stopped = new AbortController(); // no more waiting for commands
  const drop = (): void => { void sessions.drop(job.jobId); };
  if (run.signal.aborted) drop(); else run.signal.addEventListener('abort', drop, { once: true });
  void over.then(() => stopped.abort());

  const inHand = new Map<string, Promise<void>>();
  const give = async (answer: Promise<SessionAnswer>, id: string): Promise<void> => {
    const a = sendable(await answer);
    if (!run.lost) await run.exchange({ have: [], answers: [a], waitMs: 0 });
    inHand.delete(id);
  };
  let end: SessionEnd;
  try {
    await run.emit({ contract: CONTRACT_VERSION, jobId: job.jobId, type: 'started', at: Date.now(), runner: { version: deps.version, where: deps.where }, browser: {} });
    while (!stopped.signal.aborted && !run.signal.aborted) {
      const asked = Date.now();
      const { commands } = await run.exchange({ have: [...inHand.keys()], answers: [], waitMs: RUNNER_LIMITS.commandWaitMs }, stopped.signal);
      // One that was answered while this request was open may be in its answer. The service would give the same answer again, and Hoʻike ignores it.
      for (const c of commands) if (!inHand.has(c.commandId)) inHand.set(c.commandId, give(sessions.handle(c), c.commandId).catch(() => undefined));
      // An empty answer that did not wait (Hoʻike is stopping) is not asked for again at once.
      if (commands.length === 0 && !stopped.signal.aborted && !run.signal.aborted && Date.now() - asked < 100) await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    // Whatever ended the loop, the browser goes.
    void sessions.drop(job.jobId);
    end = await over;
    run.signal.removeEventListener('abort', drop);
  }
  if (run.lost) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(inHand.values()), new Promise((r) => { timer = setTimeout(r, LAST_ANSWERS_MS); })]);
  clearTimeout(timer);
  const why = end.reason === 'closed' ? (run.signal.aborted ? STOPPED : undefined) : WHY[end.reason];
  await run.emit(why === undefined ? finished('passed', end.browserSeconds) : finished('error', end.browserSeconds, why));
}
