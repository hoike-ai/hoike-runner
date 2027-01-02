import { open, type FileHandle } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';

/** What is sent: bytes, or a file, which is read as it goes and never held whole. */
export type PutBody = Uint8Array | { path: string; bytes: number };
const lengthOf = (body: PutBody): number => (body instanceof Uint8Array ? body.byteLength : body.bytes);

/** What storage said. `code`: its own name for a refusal (`SlowDown`, `AccessDenied`), when it gave one. */
export interface PutAnswer { status: number; code?: string | undefined }

/** The bytes did not go, or nobody answered. `why` is in the runner's own words: never the link, the proxy's address, a file's path, or anything the other side wrote. */
export class PutFailed extends Error {
  constructor(message: string, readonly why: string, /** The connection broke: the same upload may work if it is tried again. */ readonly broke = false) { super(message); this.name = 'PutFailed'; }
}

const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^\w{1,60}$/.test(code) ? code : 'no code';
};
const BROKEN: ReadonlySet<string> = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);
type Fail = (why: string, broke?: boolean) => void;
const connectionFailed = (fail: Fail) => (err: unknown): void => { const code = codeOf(err); fail(`the connection failed (${code})`, BROKEN.has(code)); };
const closedEarly = (fail: Fail) => (): void => fail('the connection closed with no answer', true);

/** Opens the file and looks at its size before any connection is made: one that is gone, or is not whole, is never begun. */
async function opened(body: PutBody, message: string): Promise<{ body: PutBody; file?: FileHandle }> {
  if (body instanceof Uint8Array) return { body };
  let file: FileHandle | undefined;
  try {
    file = await open(body.path, 'r');
    const { size } = await file.stat();
    if (size !== body.bytes) throw new PutFailed(message, `its file has ${String(size)} bytes, and should have ${String(body.bytes)}`);
    return { body, file };
  } catch (err) {
    await file?.close().catch(() => undefined);
    throw err instanceof PutFailed ? err : new PutFailed(message, `its file could not be opened (${codeOf(err)})`);
  }
}

function write(req: ClientRequest, { body, file }: { body: PutBody; file?: FileHandle }, fail: Fail): void {
  if (body instanceof Uint8Array || file === undefined) { req.end(body); return; }
  const stream = file.createReadStream({ autoClose: false });
  let read = 0;
  stream.once('error', (err) => { fail(`its file could not be read (${codeOf(err)})`); req.destroy(); });
  // Storage would wait for the rest of it.
  stream.once('end', () => { if (read !== body.bytes) { fail(`its file ended after ${String(read)} bytes of ${String(body.bytes)}`); req.destroy(); } });
  req.once('close', () => stream.destroy());
  stream.on('data', (piece) => { read += piece.length; });
  stream.pipe(req);
}

const MOST_SAID = 4_096;
const SAID_MS = 1_000;
/** The answer: a refusal once storage has said its name for it, if it does so soon. Anything else at once. */
function hear(answer: IncomingMessage, give: (a: PutAnswer) => void): void {
  const status = answer.statusCode ?? 0;
  if (status < 300) { give({ status }); answer.resume(); return; }
  let said = '';
  const end = (): void => { clearTimeout(timer); give({ status, code: /<Code>(\w{1,60})<\/Code>/.exec(said)?.[1] }); };
  const timer = setTimeout(end, SAID_MS);
  answer.on('data', (piece: Buffer) => { said += piece.toString('latin1'); if (said.length > MOST_SAID) end(); });
  for (const over of ['end', 'error', 'close']) answer.once(over, end);
}

/** One PUT of a file straight to its link. Node's `fetch` would send a stream without its length, which storage refuses. Gives what storage said; the link is in no error. */
export async function sendFile(link: { url: string; method: string; headers: Record<string, string> }, body: { path: string; bytes: number }, signal: AbortSignal): Promise<PutAnswer> {
  const ready = await opened(body, 'upload failed');
  try {
    return await new Promise((resolve, reject) => {
      const fail: Fail = (why, broke) => reject(new PutFailed('upload failed', why, broke));
      const url = new URL(link.url);
      let answered = false;
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: link.method, signal, headers: { ...link.headers, 'content-length': String(body.bytes) } }, (answer) => {
        answered = true;
        // An answer that came before the end of the file is a refusal: the rest isn't sent.
        hear(answer, (said) => { resolve(said); if (!req.writableFinished) req.destroy(); });
      });
      req.once('error', (err) => { if (!answered) connectionFailed(fail)(err); });
      req.once('close', () => { if (!answered) closedEarly(fail)(); });
      write(req, ready, fail);
    });
  } finally { await ready.file?.close().catch(() => undefined); }
}

/**
 * One PUT or POST of bytes to an https address through an HTTP proxy (CONNECT). Node's `fetch` goes through no proxy, and the hosted runner's only way out is
 * Hoʻike's egress proxy, which refuses private addresses on every connection. Gives what storage said; never the link, and never the proxy's address, in an error.
 */
export async function sendThroughProxy(
  proxy: string, link: { url: string; method: string; headers: Record<string, string> }, body: PutBody, signal: AbortSignal,
  /** A seam for tests: the certificate authority to trust for the storage host. */
  opts: { ca?: string } = {},
): Promise<PutAnswer> {
  const target = new URL(link.url);
  if (target.protocol !== 'https:') throw new Error('only https storage links go through the proxy');
  const ready = await opened(body, 'proxy upload failed');
  try {
    return await new Promise((resolve, reject) => {
      const via = new URL(proxy);
      const port = target.port === '' ? 443 : Number(target.port);
      // Only the first thing that happened counts: what comes after it is its echo.
      const fail: Fail = (why, broke) => reject(new PutFailed('proxy upload failed', why, broke));
      const connectReq = httpRequest({ host: via.hostname, port: via.port === '' ? 80 : Number(via.port), method: 'CONNECT', path: `${target.hostname}:${String(port)}`, headers: { host: `${target.hostname}:${String(port)}` }, signal });
      connectReq.once('error', (err) => fail(`the egress proxy could not be reached (${codeOf(err)})`, BROKEN.has(codeOf(err))));
      connectReq.once('connect', (res, socket) => {
        if (res.statusCode !== 200) { socket.destroy(); return fail(`the egress proxy refused the connection (${String(res.statusCode)})`, (res.statusCode ?? 0) >= 500); }
        let answered = false;
        // The tunnel is the only connection: the request must use it, with no agent of its own (that would look the host up and dial it directly).
        const req = httpsRequest({
          host: target.hostname, port, path: `${target.pathname}${target.search}`, method: link.method, signal,
          // Host as the link's URL has it (`URL.host` leaves out a default port). With no agent Node would add ":443", and a presigned link, which signs the host, is then refused.
          headers: { ...link.headers, host: target.host, 'content-length': String(lengthOf(body)) },
          createConnection: () => tlsConnect({ socket, servername: target.hostname, ...(opts.ca !== undefined ? { ca: opts.ca } : {}) }),
        }, (answer) => {
          answered = true;
          // The status is the answer as soon as it is known, whatever becomes of the rest of the reply. Then the tunnel is closed (the close events below only fail an upload that
          // has no answer yet).
          hear(answer, (said) => { resolve(said); socket.destroy(); });
        });
        const closed = (): void => { if (!answered) closedEarly(fail)(); };
        req.once('error', (err) => { if (!answered) connectionFailed(fail)(err); socket.destroy(); });
        req.once('close', () => { socket.destroy(); closed(); });
        // After the request's own error, which says more.
        socket.once('close', () => setImmediate(closed));
        write(req, ready, fail);
      });
      connectReq.end();
    });
  } finally { await ready.file?.close().catch(() => undefined); }
}
