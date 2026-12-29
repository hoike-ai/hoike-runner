// A DevTools connection of the runner's own to its browser, beside agent-browser's: what the network guard and the reader of a picture's text talk through.

export type CdpParams = Record<string, unknown>;
export interface CdpMessage { id?: number; method?: string; params?: CdpParams; result?: CdpParams; sessionId?: string; error?: { message?: string } }

export interface Cdp {
  /** Rejects when the browser refuses, does not answer in time, or the connection ends. */
  send(method: string, params?: CdpParams, sessionId?: string): Promise<CdpMessage>;
  /** Ends it on purpose: `lost` is not told. */
  end(): void;
  readonly over: boolean;
}

const ANSWER_MS = 10_000;
/** agent-browser's browser listens on this computer only. Anything else is not it. */
const LOCAL = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/devtools\/browser\/[\w-]+$/;

/**
 * `lost`: the connection ended and nobody here ended it. It is told at once, before any command that waits for an answer hears of it. `clean`: the browser took its leave, which one
 * that died can't.
 */
/** Brings a tab to the front of its window. */
export async function bringToFront(cdpUrl: string, targetId: string): Promise<void> {
  const cdp = await connectCdp(cdpUrl, { event: () => undefined });
  try { await cdp.send('Target.activateTarget', { targetId }); } finally { cdp.end(); }
}

export async function connectCdp(url: string, on: { event: (m: CdpMessage) => void; lost?: (clean: boolean) => void }): Promise<Cdp> {
  if (!LOCAL.test(url)) throw new Error('the browser gave no address on this computer to watch it by');
  const socket = new WebSocket(url);
  const answers = new Map<number, { yes: (m: CdpMessage) => void; no: (e: Error) => void }>();
  let nextId = 0;
  let over = false;

  const stop = (): void => {
    over = true;
    for (const a of answers.values()) a.no(new Error('the connection to the browser is over'));
    answers.clear();
  };

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('the browser did not take the connection')); socket.close(); }, ANSWER_MS);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('the browser did not take the connection')); });
  });
  socket.addEventListener('close', (e: { wasClean?: boolean }) => {
    if (over) return;
    over = true;
    on.lost?.(e.wasClean === true);
    stop();
  });
  socket.addEventListener('message', (e: { data: unknown }) => {
    let m: CdpMessage;
    try { m = JSON.parse(String(e.data)) as CdpMessage; } catch { return; }
    if (m.id === undefined) { if (!over) on.event(m); return; }
    const waiting = answers.get(m.id);
    answers.delete(m.id);
    waiting?.yes(m);
  });

  return {
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      if (over) { reject(new Error('the connection to the browser is over')); return; }
      const id = ++nextId;
      const timer = setTimeout(() => { answers.delete(id); reject(new Error(`the browser did not answer ${method}`)); }, ANSWER_MS);
      timer.unref();
      answers.set(id, {
        yes: (m) => { clearTimeout(timer); if (m.error !== undefined) reject(new Error(m.error.message ?? method)); else resolve(m); },
        no: (e) => { clearTimeout(timer); reject(e); },
      });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
    }),
    end: () => { stop(); socket.close(); },
    get over() { return over; },
  };
}
