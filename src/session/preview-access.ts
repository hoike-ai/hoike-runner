import type { PreviewAccess } from '../contract/job.js';
import type { BrowserDriver, ScreenshotImage } from '../core/driver.js';
import { RunnerSaid } from '../core/runner-said.js';
import { DidNotOpenError, HeadersUnsupportedError } from '../medium/browser/direct.js';
import { isLoginWall } from '../net/login-wall.js';
import type { NamedSecret, SecretStore } from '../secrets/store.js';
import { redactSecrets } from './redact.js';

// Getting past the sign-in page a hosting service puts in front of a preview. The job names a header, a secret of this runner's and the preview's origin; the value is looked up
// here, given to the browser once, and from then on goes with the requests to that origin and no other. No step can read or type it through this: the job does not list it among
// the secrets its steps may type, unless a step names it itself.

/** The preview's sign-in page is still in the way. The message says what to do about it, and never holds the value. */
export class PreviewProtected extends Error {
  constructor(message: string) { super(message); this.name = 'PreviewProtected'; }
}

/** What a header can carry as it is. */
const HEADER_VALUE = /^[\x21-\x7e]+$/;

const mayGoTo = (secret: NamedSecret, origin: string): boolean => secret.origins === undefined || secret.origins.includes(origin);

/** Why this runner can't send the header, said before any browser opens, or undefined. Names only: a value is never in the answer. */
export function cannotOpenPreview(access: PreviewAccess | undefined, secrets: SecretStore | undefined): string | undefined {
  if (access === undefined) return undefined;
  const { origin, secret: name } = access;
  const secret = secrets?.get(name);
  if (secret === undefined) return `this preview is protected, and this runner has no secret named ${name} to open it with. On this runner’s computer, run hoike-runner secrets set ${name}, then run the check again`;
  if (!mayGoTo(secret, origin)) return `this preview is protected, and the secret ${name} is only for ${secret.origins!.join(', ')}. To allow this preview, run on this runner’s computer: hoike-runner secrets set ${name} --site ${origin}`;
  if (!HEADER_VALUE.test(secret.value)) return `this preview is protected, and the secret ${name} can’t be sent in a header: it has a space or a letter with an accent in it. Set it again: hoike-runner secrets set ${name}`;
  return undefined;
}

/**
 * What is sent. Vercel answers a second header with a cookie of the preview's own, which covers what a browser's added headers miss: the first request of a new tab, service workers
 * and web sockets.
 */
const headersOf = (access: PreviewAccess, value: string): Record<string, string> => ({
  [access.header]: value, ...(access.header === 'x-vercel-protection-bypass' ? { 'x-vercel-set-bypass-cookie': 'true' } : {}),
});

const STATUS = `(function () { var n = performance.getEntriesByType('navigation')[0]; return n && n.responseStatus ? n.responseStatus : 0; })()`;

/** Opens the preview with its header, on the browser itself and before anything else is opened there. Throws `PreviewProtected` when the sign-in page is still what answers. */
export async function openProtectedPreview(raw: BrowserDriver, access: PreviewAccess, secrets: SecretStore): Promise<void> {
  const unable = cannotOpenPreview(access, secrets);
  if (unable !== undefined) throw new PreviewProtected(sentence(unable));
  if (raw.openWithHeaders === undefined) throw new PreviewProtected('This preview is protected, and this browser can’t send the header that opens it.');
  try {
    await raw.openWithHeaders(`${access.origin}/`, headersOf(access, secrets.get(access.secret)!.value));
  } catch (err) {
    if (err instanceof HeadersUnsupportedError) throw new PreviewProtected(sentence(`this preview is protected, and ${err.message}`));
    throw err;
  }
  const { url } = await raw.snapshot();
  // The browser's own error page: the preview, or the sign-in page it sent the browser to, did not open.
  if (url.startsWith('chrome-error:')) throw new DidNotOpenError(undefined);
  const [status] = await raw.reviewBatch?.([{ kind: 'eval', script: STATUS }]).catch(() => []) ?? [];
  if (isLoginWall(url) || (status?.ok === true && status.value === 401)) {
    throw new PreviewProtected(`The preview still shows its sign-in page with the header ${access.header}. Check that the secret ${access.secret} on this runner’s computer is the project’s current one: hoike-runner secrets set ${access.secret}`);
  }
}

const PAGE_TEXT = `(function () { return document.documentElement ? document.documentElement.innerText : ''; })()`;

/**
 * No picture of a page that shows the value: a page can repeat the headers it was asked with, and nothing can be taken out of a picture. The page is read after the picture is
 * taken, and the value is looked for here, never in the page. A page that can't be read counts as showing it. `wall` is the browser as the job uses it: a batch still goes through
 * it, so what its programs answer is redacted as before, and only its pictures are held back here.
 */
export function withoutPicturesOf(raw: BrowserDriver, wall: BrowserDriver, value: string): Pick<BrowserDriver, 'screenshot' | 'reviewBatch'> {
  const holds = (v: unknown): boolean => { const text = JSON.stringify(v) ?? ''; return redactSecrets(text, { value }) !== text; };
  /** Why no picture of the page as it is now may be kept, or undefined. */
  const shown = async (): Promise<string | undefined> => {
    const seen: unknown[] = [await raw.snapshot()];
    if (raw.reviewBatch !== undefined) {
      const [text] = await raw.reviewBatch([{ kind: 'eval', script: PAGE_TEXT }]);
      if (text?.ok !== true) return 'no picture was kept: Hoʻike could not tell whether the page shows the secret that opens this preview';
      seen.push(text.value);
    }
    return seen.some(holds) ? 'no picture was kept: the page shows the secret that opens this preview' : undefined;
  };
  return {
    ...(raw.screenshot !== undefined ? {
      screenshot: async (): Promise<ScreenshotImage> => {
        const image = await raw.screenshot!();
        const why = await shown();
        if (why !== undefined) throw new RunnerSaid(why);
        return image;
      },
    } : {}),
    ...(wall.reviewBatch !== undefined ? {
      reviewBatch: async (commands, opts) => {
        const answers = await wall.reviewBatch!(commands, opts);
        if (!commands.some((c) => c.kind === 'screenshot')) return answers;
        const why = await shown();
        return why === undefined ? answers : answers.map((a, i) => (commands[i]?.kind === 'screenshot' ? { ok: false, error: why } : a));
      },
    } : {}),
  };
}

export const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
