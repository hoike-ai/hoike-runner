import { createReadStream } from 'node:fs';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';

/** What is sent: bytes, or a file, which is read as it goes and never held whole. */
export type PutBody = Uint8Array | { path: string; bytes: number };
const lengthOf = (body: PutBody): number => (body instanceof Uint8Array ? body.byteLength : body.bytes);
/** `failed`: the file could not be read. */
function write(req: ClientRequest, body: PutBody, failed: () => void): void {
  if (body instanceof Uint8Array) { req.end(body); return; }
  const file = createReadStream(body.path);
  file.once('error', () => { req.destroy(); failed(); });
  req.once('close', () => file.destroy());
  file.pipe(req);
}

/** One PUT of a file straight to its link. Node's `fetch` would send a stream without its length, which storage refuses. Gives the status; the link is in no error. */
export function sendFile(link: { url: string; method: string; headers: Record<string, string> }, body: { path: string; bytes: number }, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (): void => reject(new Error('upload failed'));
    const url = new URL(link.url);
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: link.method, signal, headers: { ...link.headers, 'content-length': String(body.bytes) } }, (answer) => {
      resolve(answer.statusCode ?? 0);
      answer.resume();
      // An answer that came before the end of the file is a refusal: the rest isn't sent.
      if (!req.writableFinished) req.destroy();
    });
    req.once('error', fail);
    req.once('close', fail);
    write(req, body, fail);
  });
}

/**
 * One PUT or POST of bytes to an https address through an HTTP proxy (CONNECT). Node's `fetch` goes through no proxy, and the hosted runner's only way out is
 * Hoʻike's egress proxy, which refuses private addresses on every connection. Gives the status; never the link, and never the proxy's address, in an error.
 */
export function sendThroughProxy(
  proxy: string, link: { url: string; method: string; headers: Record<string, string> }, body: PutBody, signal: AbortSignal,
  /** A seam for tests: the certificate authority to trust for the storage host. */
  opts: { ca?: string } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(link.url);
    if (target.protocol !== 'https:') return reject(new Error('only https storage links go through the proxy'));
    const via = new URL(proxy);
    const port = target.port === '' ? 443 : Number(target.port);
    let done = false;
    const fail = (): void => { if (!done) { done = true; reject(new Error('proxy upload failed')); } };
    const finish = (status: number): void => { if (!done) { done = true; resolve(status); } };
    const connectReq = httpRequest({ host: via.hostname, port: via.port === '' ? 80 : Number(via.port), method: 'CONNECT', path: `${target.hostname}:${String(port)}`, headers: { host: `${target.hostname}:${String(port)}` }, signal });
    connectReq.once('error', fail);
    connectReq.once('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(); }
      // The tunnel is the only connection: the request must use it, with no agent of its own (that would look the host up and dial it directly).
      const req = httpsRequest({
        host: target.hostname, port, path: `${target.pathname}${target.search}`, method: link.method, signal,
        // Host as the link's URL has it (`URL.host` leaves out a default port). With no agent Node would add ":443", and a presigned link, which signs the host, is then refused.
        headers: { ...link.headers, host: target.host, 'content-length': String(lengthOf(body)) },
        createConnection: () => tlsConnect({ socket, servername: target.hostname, ...(opts.ca !== undefined ? { ca: opts.ca } : {}) }),
      }, (answer) => {
        // The status is the answer as soon as it arrives, whatever becomes of the rest of the reply: finish first, then close the tunnel (the close events below
        // only fail an upload that has no answer yet).
        finish(answer.statusCode ?? 0);
        answer.resume();
        socket.destroy();
      });
      req.once('error', () => { socket.destroy(); fail(); });
      req.once('close', () => { socket.destroy(); fail(); });
      socket.once('close', fail);
      write(req, body, fail);
    });
    connectReq.end();
  });
}
