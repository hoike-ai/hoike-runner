// Signs this computer in to Hoʻike the way command-line tools do (OAuth 2.0 Device Authorization Grant, RFC 8628): Hoʻike gives a short code, the person approves it in their
// browser, and this side, asking every few seconds, then gets a runner key for that product alone. Nobody copies a secret anywhere.

export const DEVICE_CLIENT = 'hoike-runner';
const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export class SetupProblem extends Error {}

export interface SignedIn {
  product: { id: string; key: string; name: string };
  /** Only for an app on a local or private address: the key for this product, and that address. */
  runner?: { key: string; appUrl: string };
  /** When Claude Code's access was asked for: an access token for this product alone, to go into Claude Code's settings; or why there is none. */
  agent?: { token: string } | { refused: string };
}

export interface DeviceDeps {
  hoike: URL;
  product?: string | undefined;
  /** Keys this computer already has for this Hoʻike, by their SHA-256. Only the hashes are sent. */
  heldKeys?: ReadonlyMap<string, string>;
  /** Ask for a runner key (default true) and for Claude Code's access (default false). */
  runner?: boolean;
  agent?: boolean;
  deviceName: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  say: (line: string) => void;
  openBrowser: (url: string) => void;
}

/** Text from the server, made safe to print: no control characters (a terminal would act on them). */
export const plain = (s: string): string => s.replace(/\p{C}+/gu, ' ').slice(0, 300);

/** An http or https address with no control character in it: `new URL` drops a line break, so the raw text could carry one into a service file. Keep `new URL(s).href` of it, never the raw text. */
const isWeb = (s: unknown): s is string => {
  // eslint-disable-next-line no-control-regex
  if (typeof s !== 'string' || /[\u0000-\u001f\u007f]/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
};

async function post(deps: DeviceDeps, path: string, fields: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> } | undefined> {
  try {
    const res = await deps.fetch(new URL(path, deps.hoike), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(fields).toString(),
    });
    let body: Record<string, unknown> = {};
    try { body = (await res.json()) as Record<string, unknown>; } catch { /* not JSON: judged by the status */ }
    return { status: res.status, body: body !== null && typeof body === 'object' ? body : {} };
  } catch {
    return undefined;
  }
}

/** Claude Code's access in Hoʻike's answer, when it was asked for. A Hoʻike that doesn't make it answers neither field. */
function agentOf(deps: DeviceDeps, a: Record<string, unknown>): Pick<SignedIn, 'agent'> {
  if (deps.agent !== true) return {};
  if (typeof a['mcp_token'] === 'string' && /^hoike_pat_[A-Za-z0-9_-]{43}$/.test(a['mcp_token'])) return { agent: { token: a['mcp_token'] } };
  if (typeof a['mcp_refused'] === 'string') return { agent: { refused: plain(a['mcp_refused']) } };
  return {};
}

export async function deviceSignIn(deps: DeviceDeps): Promise<SignedIn> {
  const where = deps.hoike.origin;
  const started = await post(deps, '/device/code', {
    client_id: DEVICE_CLIENT, device_name: deps.deviceName, ...(deps.product !== undefined ? { product: deps.product } : {}),
    ...(deps.runner === false ? { runner: '0' } : {}), ...(deps.agent === true ? { agent: '1' } : {}),
  });
  if (started === undefined) throw new SetupProblem(`Can’t reach Hoʻike at ${where}. Check your internet connection and the address, then run this again.`);
  if (started.status === 404) throw new SetupProblem(`Hoʻike at ${where} doesn’t sign computers in. Check the address; on Hoʻike’s side, runners may be turned off.`);
  if (started.status === 429 || started.status === 503) throw new SetupProblem('Hoʻike is busy with sign-ins right now. Wait a minute, then run this again.');
  const b = started.body;
  if (started.status !== 200 || typeof b['device_code'] !== 'string' || typeof b['user_code'] !== 'string' || !isWeb(b['verification_uri'])) {
    throw new SetupProblem(`Hoʻike at ${where} didn’t start a sign-in (HTTP ${String(started.status)}). Check the address, then run this again.`);
  }
  const deviceCode = b['device_code'];
  const userCode = plain(b['user_code']);
  const page = new URL(isWeb(b['verification_uri_complete']) ? b['verification_uri_complete'] : b['verification_uri']).href;
  const enterAt = new URL(b['verification_uri']).href;
  let interval = Math.max(1, typeof b['interval'] === 'number' ? b['interval'] : 5);
  const deadline = deps.now() + Math.max(30, typeof b['expires_in'] === 'number' ? b['expires_in'] : 600) * 1000;

  // Said in full before any browser is tried: this computer may have none (a server, or a Mac reached over SSH), and any other will do.
  deps.say(`Your code: ${userCode}`);
  deps.say(`To approve this computer, go to ${enterAt} on any computer or phone where you're signed in to Hoʻike, and enter the code.`);
  deps.say('Opening it in this computer’s browser too, if it has one.');
  deps.openBrowser(page);
  deps.say('Waiting for you to approve it…');

  let offline = false;
  for (;;) {
    await deps.sleep(interval * 1000);
    if (deps.now() >= deadline) throw new SetupProblem('The code ran out (it lasts 10 minutes) before it was approved. Run this again for a new one.');
    const polled = await post(deps, '/device/token', { client_id: DEVICE_CLIENT, grant_type: GRANT, device_code: deviceCode,
      ...(deps.heldKeys !== undefined && deps.heldKeys.size > 0 ? { held: [...deps.heldKeys.keys()].join(' ') } : {}),
    });
    if (polled === undefined) {
      if (!offline) deps.say('Can’t reach Hoʻike just now; still trying.');
      offline = true;
      continue;
    }
    offline = false;
    const a = polled.body;
    if (polled.status === 200) {
      const product = a['product'] as SignedIn['product'] | undefined;
      if (product === undefined || typeof product.key !== 'string' || typeof product.name !== 'string' || typeof product.id !== 'string') {
        throw new SetupProblem('Hoʻike approved this computer but its answer was not understood. Run this again.');
      }
      const got = { product: { id: product.id, key: product.key, name: product.name }, ...agentOf(deps, a) };
      // Hoʻike made no new key: one this computer already has is for this product.
      const kept = typeof a['held_key'] === 'string' ? deps.heldKeys?.get(a['held_key']) : undefined;
      if (kept !== undefined && isWeb(a['app_url'])) return { ...got, runner: { key: kept, appUrl: new URL(a['app_url']).href } };
      if ((a['access_token'] === undefined && a['held_key'] === undefined) || deps.runner === false) return got;
      if (typeof a['access_token'] !== 'string' || !/^hoike_rnk_[A-Za-z0-9_-]{10,}$/.test(a['access_token']) || !isWeb(a['app_url'])) {
        throw new SetupProblem('Hoʻike approved this computer but its answer was not understood. Run this again.');
      }
      return { ...got, runner: { key: a['access_token'], appUrl: new URL(a['app_url']).href } };
    }
    if (polled.status === 429) { interval += 5; continue; }
    switch (a['error']) {
      case 'authorization_pending': continue;
      case 'slow_down': interval = typeof a['interval'] === 'number' && a['interval'] > interval ? a['interval'] : interval + 5; continue;
      case 'access_denied': throw new SetupProblem(`Not approved: ${typeof a['error_description'] === 'string' ? plain(a['error_description']) : 'the request was turned down in Hoʻike.'}`);
      case 'expired_token': throw new SetupProblem('The code ran out (it lasts 10 minutes) before it was approved. Run this again for a new one.');
      // Hoʻike's words say what became of the key it gave out (S1 N4), and to run setup again.
      case 'invalid_grant': throw new SetupProblem(typeof a['error_description'] === 'string' ? `The sign-in stopped: ${plain(a['error_description'])}` : 'The sign-in stopped. Run this again.');
      default: throw new SetupProblem(`The sign-in stopped${typeof a['error_description'] === 'string' ? `: ${plain(a['error_description'])}` : '.'} Run this again.`);
    }
  }
}
