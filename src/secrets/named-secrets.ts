import { originOf } from '../contract/parts.js';
import { MIN_SECRET_LENGTH, TEXT_REFUSED } from '../contract/safety.js';
import { secretsNamed, type SignIn } from '../contract/sign-in.js';
import { redactSecrets } from '../session/redact.js';
import { inboxWantIn, secretNameIn, type InboxWant } from '../control/step-schema.js';
import { isAllowedUrl } from '../net/origin.js';
import type { BrowserDriver } from '../core/driver.js';
import { RunnerSaid } from '../core/runner-said.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { rawNature } from '../session/script-fence.js';
import { fieldKind } from '../steps/secret-field.js';
import { keptPictures, whyNotKept } from './pictures.js';
import type { SecretStore } from './store.js';

// The wall between a secret's value and everything else. It goes directly around the browser, under every other wrapper: above it a step, an
// event, an error and a log only ever hold `{{secret.name}}`, and the value exists for the one keystroke. What the page shows comes back through here too, so a page that repeats the
// value (a "signed in as" line, a visible password) reads `[redacted]` before anything can keep it.
//   - It types only the secrets the job lists (`secretsForJob`), saved for the job's product and environment (`secretsAt`): any other name reads as one that is not saved.
//   - It types a value only on the sites a person confirmed for it, or that Hoʻike accepts on a Local or Test environment (`origins`, from `secretsAt`). A value with none is typed nowhere,
//     whatever the job's address or its recipe says.
//   - It types a password (a value whose name says so) only into a field that says it takes one, so that no step puts it where a site shows it, such as a "First name".
//   - It types none in a browser in which a script ran: a script can leave a listener behind that reads the next field.
//   - The field it types in shows dots, and a picture of a page that shows a value that was typed is not kept (`pictures.ts`).
//   - A mail's code or link (`{{inbox.code}}`, `{{inbox.link}}`) is asked for at the moment it is used, and is held as a secret from then on. The code is typed only where the browser may be
//     now, and a link is opened only when it leads to one of those addresses.
//   - While a field shows a value in plain text (a user name, a password made visible), no script and no raw read runs. A hidden field is the script fence's to notice.
//   - Once a mailed link was opened, none runs in that browser again: a script reads the ticket in the address, the history (`navigation.entries()`) and the next page's referrer.
//     None is opened in a browser in which a script ran, either: one left in a second tab reads the first one's address.

export interface NamedSecretsOptions {
  secrets: SecretStore;
  /** The origins the browser may be on now: no secret is typed anywhere else. */
  allowedOrigins: () => readonly string[];
  /** Hoʻike's own runner: a site is confirmed on the environment’s Test accounts tab, not on this computer. Changes only what a refusal says. */
  hosted?: boolean;
  /** False once typing is over (a live session, and Hoʻike's own runner, after the sign-in): the values stay for redaction only. Absent: always open. */
  typing?: () => boolean;
  /**
   * True while the sign-in recipe runs. What it types into a field that is not a secret one (an email address, a user name) is never looked for in a picture, not in the one of the page a
   * sign-in failed on either: a password page says whose it is, as an app's pages do. What went into a secret field always is, and in that one picture every other secret of the recipe
   * too (`pictureSecretsOf`). Absent: never.
   */
  signingIn?: () => boolean;
  /** Gives what the mail to the job's own test account holds, once it is taken out of everything (`values()`). Absent: this job reads no mail. */
  mail?: ((want: InboxWant) => Promise<string>) | undefined;
}

/**
 * The secrets one job may type: those of `store` whose names the job lists, and no other. A name the job does not list reads as one this runner does not hold, through the same
 * lookup, so a step cannot tell "not for this job" from "not saved". Every value stays in `values()`: the wall takes any of them out of what the page shows, listed or not.
 */
export function secretsForJob(store: SecretStore, listed: readonly string[]): SecretStore {
  const allowed = new Set(listed);
  return {
    names: () => store.names().filter((n) => allowed.has(n)),
    get: (name) => (allowed.has(name) ? store.get(name) : undefined),
    values: () => store.values(),
  };
}

/** What a step that names a secret this job cannot type is told: the same words whether the runner holds it or not. */
export const noSuchSecret = (name: string): string =>
  `this job has no secret named ${name}: a job types only the secrets listed with it, from its steps and its sign-in, and each must be saved on the runner (hoike-runner secrets set ${name})`;

/**
 * A label that says its field is a secret one, for a field whose type and autocomplete do not: a password shown as plain text, a code typed in an ordinary box. "User name or passkey"
 * does not say so: nobody types a passkey.
 */
const SAYS_SECRET = /pass(?!key)|pwd|secret|token|(?:^|[^a-z])(?:otp|pin|codes?|one[- _]?time)(?:[^a-z]|$)/i;

/** A secret's name that says it is a password: `pass` or `pw` at the end of a word, numbered or not (`adminpass`, `leader_pw1`), and the longer words. A compass or a bypass is none. */
export const NAMES_PASSWORD = /passw|passphrase|passcode|pwd|(?:(?<!com|by)pass|pw)(?:\d|_|$)/;

/** An email address, and nothing else. */
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** A secret's name, or a field's, that says it is who signs in. */
const NAMES_PERSON = /user|e-?mail|phone/i;
/** One that says it is a key (`user_api_key`), whoever's it is. "User name or passkey" says none. */
const NAMES_KEY = /(?:^|[^a-z])key(?:[^a-z]|$)/i;

/**
 * The values of a sign-in recipe that no picture of a page it failed on may show, whether the sign-in came to type them or not: a page may print them by itself, as a demo's does. All but
 * who signs in (an email address, a user name), which a password page says.
 */
export function pictureSecretsOf(signIn: SignIn, secrets: SecretStore): string[] {
  if (signIn.how !== 'recipe') return [];
  return secretsNamed(signIn).flatMap((name) => {
    const value = secrets.get(name)?.value;
    if (value === undefined) return [];
    const said = [name, ...signIn.steps.flatMap((s) => (secretNameIn(s.event) === name && s.targetName !== undefined ? [s.targetName] : []))];
    const isSecret = NAMES_PASSWORD.test(name) || said.some((t) => SAYS_SECRET.test(t) || NAMES_KEY.test(t)) || !(EMAIL.test(value) || said.some((t) => NAMES_PERSON.test(t)));
    return isSecret ? [value] : [];
  });
}

/** A ref as a step writes it (`@e1`) and as a page read gives it (`e1` or `@e1`). */
const sameRef = (a: string, b: string): boolean => a.replace(/^@/, '') === b.replace(/^@/, '');

/** A word, or a few: "dashboard", "sign-up". Taken out of every text, it would take the app's own words with it. */
const PLAIN_WORDS = /^(?=.{1,11}$)[a-z]+(?:[-_.][a-z]+)*$/i;
/** A value that is an address itself, such as where to go next. Taken out of every text, it would hide which site a page is on. */
const IS_ADDRESS = /^(?:https?:\/)?\//i;
/** A part of a path that only says which page it is: "verification", "sign-up". No ticket is made of so few small letters and nothing else. */
const PAGE_NAME = /^(?=.{1,19}$)[a-z]{1,14}(?:[-_.][a-z]{1,14})*$/;
/** The slashes that a value starts with, as they are or encoded. */
const FIRST_SLASHES = /^(?:\/|%2F)+/i;

/** What stands before a value in a path, as it is or encoded. */
const SEMICOLON = /;|%3B/i;
/** A part of a path that reads as a page of the app, looser than `PAGE_NAME`: "teams2", "Dashboard", "getting-started-with-books". */
const PAGE_WORDS = /^[A-Z]?[a-z]{1,14}\d{0,3}(?:[-_][A-Z]?[a-z]{1,14}\d{0,3})*$/;

/**
 * A value that starts with a slash and is a ticket all the same (base64 has slashes), not a page to go to next: its first part names no page and no host, and it has a `+` or an `=`, or is long
 * and has digits and capitals.
 */
function slashedTicket(value: string): boolean {
  if (!value.startsWith('/')) return false;
  const path = value.replace(FIRST_SLASHES, '').split(/[?#]/)[0]!;
  const first = path.split('/')[0]!;
  if (first === '' || first.includes('.') || PAGE_WORDS.test(first)) return false;
  return /[+=]/.test(path) || (path.length >= 15 && /\d/.test(path) && /[A-Z]/.test(path));
}

/**
 * What of a mail's link would let someone else use it: every value it asks with, in its query, its fragment and after a `;` in its path, and every part of its path after the one the step names
 * (`path`; none named: after the first, and the first too unless it only names a page). Each is a value to take out of everything. One that is too short to be told from other text, or is a
 * plain word, is given with what stands before it in the address, and so is taken out of the address alone. The site always stays readable: a page may keep the link's address, and the walls
 * above must still see which site that is.
 */
export function secretsOfLink(link: string, path?: string): string[] {
  let url: URL;
  try { url = new URL(link); } catch { return [link]; }
  const out = new Set<string>();
  const distinct = (v: string): boolean => v.length >= MIN_SECRET_LENGTH && !PLAIN_WORDS.test(v) && !IS_ADDRESS.test(v);
  const decoded = (v: string): string => { try { return decodeURIComponent(v); } catch { return v; } };
  /** Takes a value out of everything, as it stands in the link and as it reads, or answers false. */
  const everywhere = (raw: string, value: string): boolean => {
    if (!distinct(value)) return false;
    out.add(raw);
    out.add(value);
    return true;
  };
  /** The slash a ticket starts with stays, so that an address it ends still has its site. */
  const unslashed = (raw: string): string => (slashedTicket(decoded(raw)) ? raw.replace(FIRST_SLASHES, '') : raw);
  /** Where a link leads on to. The page it names there stays readable, unless it may be a ticket itself; what follows in its path, and what it is asked with, doesn't. */
  const onward = (value: string): void => {
    if (!IS_ADDRESS.test(value) || !URL.canParse(value, url.origin)) return;
    const next = new URL(value, url.origin);
    const page = next.pathname.split('/')[1]!;
    const readable = PAGE_WORDS.test(page) || (/^\/(?!\/)/.test(value) && !slashedTicket(value));
    // Nor is the whole path taken out for a part of it that is short or a plain word: "teams2/settings" is a page too.
    const whole = next.pathname.slice(1);
    for (const s of secretsOfLink(next.href, readable ? page : undefined)) if (!readable || (s !== whole && s !== decoded(whole))) out.add(s);
  };
  const asked = (query: string): void => {
    for (const pair of query.split('&').filter((p) => p !== '')) {
      // `t=abc` has a name; `abc=` is a value with the padding of base64.
      const given = pair.replace(/^[^=]*=(?!=*$)/, '');
      const raw = unslashed(given);
      const value = decoded(raw.replace(/\+/g, ' '));
      const hidden = everywhere(raw, value);
      if (hidden) {
        // The app may show it with its `+`, or without its padding or an `=` too many before it.
        everywhere(raw, decoded(raw));
        everywhere(raw.replace(/^(?:=|%3D)+|(?:=|%3D)+$/gi, ''), value.replace(/^=+|=+$/g, ''));
      } else for (const before of ['?', '&', '#', ';', '%3B', '%3b']) { out.add(before + pair); out.add(before + decoded(pair)); }
      if (SEMICOLON.test(pair)) for (const p of pair.split(SEMICOLON)) asked(p);
      onward(decoded(given));
    }
  };
  /** `open`: how many parts say nothing. */
  const parts = (text: string, open: number, whole: string): void => {
    const all = text.split('/').filter((p) => p !== '');
    for (const p of all) if (SEMICOLON.test(p)) asked(p.slice(p.search(SEMICOLON)).replace(SEMICOLON, ''));
    const hidden = all.slice(open).filter((p) => { const raw = unslashed(p); return !everywhere(raw, decoded(raw)); });
    if (hidden.length > 0) { out.add(whole); out.add(decoded(whole)); }
  };
  const first = decoded(url.pathname.replace(/^\/+/, '').split(/\/|;|%3B/i)[0]!);
  parts(url.pathname, path !== undefined ? path.split('/').filter((p) => p !== '').length : first.length < MIN_SECRET_LENGTH || PAGE_NAME.test(first) ? 1 : 0, url.pathname.slice(1));
  asked(url.search.slice(1));
  const [route = '', ...query] = url.hash.slice(1).split('?');
  if (route.includes('=')) asked(route); else if (route !== '') parts(route, 0, `#${route}`);
  asked(query.join('?'));
  return [...out].filter((v) => v.length >= MIN_SECRET_LENGTH);
}

export function withNamedSecrets(inner: BrowserDriver, { secrets, allowedOrigins, hosted, typing, signingIn, mail }: NamedSecretsOptions): BrowserDriver {
  // Read for each answer: a job's values grow once a session from the login service is in (`jobSecretsOf`).
  const clean = <T>(v: T): T => redactSecrets(v, secrets.values());
  /** An error keeps its class (callers look at it), and loses the value wherever it carries it. */
  const cleanError = (err: unknown): unknown => {
    if (!(err instanceof Error)) return clean(err);
    for (const key of ['message', 'stack', 'cliError'] as const) {
      const text = (err as unknown as Record<string, unknown>)[key];
      if (typeof text !== 'string' || clean(text) === text) continue;
      Object.defineProperty(err, key, { value: clean(text), configurable: true, writable: true, enumerable: false });
    }
    return err;
  };
  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    try { return clean(await run()); } catch (err) { throw cleanError(err); }
  };
  let typed = false;
  /** The values that were typed, by steps and by the sign-in, and the one the last step did. `secret`: into a secret field, once at least. */
  const typedValues = new Map<string, { value: string; secret: boolean }>();
  let last: string | undefined;
  /** A mailed link was opened. The browser's history, and the next page's referrer, keep its ticket from then on. */
  let linkOpened = false;
  let programRan = false;

  type Event = Parameters<BrowserDriver['dispatch']>[0];
  /** What is secret comes into this browser only while typing is open: after it, whoever sends the steps would be told what they are not to know. */
  const whileTyping = (not: string, what: string): void => {
    if (typing !== undefined && !typing()) throw new RunnerSaid(`${not}: ${hosted === true ? 'on Hoʻike’s own runner' : 'in a live session that signed in'} ${what} only by the sign-in, and the sign-in is over`);
  };
  /** Why nothing secret may be typed in this browser any more. `what` names it, never its value. */
  const mayType = (what: string): void => {
    whileTyping(`${what} was not typed`, 'a secret is typed');
    if (programRan) throw new RunnerSaid(`${what} was not typed: a script or a raw command ran in this browser, and could be listening. Close it, open it again, and type the secret first`);
  };

  const type = async (event: Event, name: string): Promise<void> => {
    mayType(`the secret ${name}`);
    const secret = secrets.get(name);
    if (secret === undefined) throw new RunnerSaid(noSuchSecret(name));
    // Read afresh, never a recent read: a page may have moved since. The browser checks once more in the same command as the typing (`typePrivately`'s guard).
    const snap = await inner.snapshot();
    const origin = originOf(snap.url) ?? 'this page';
    const its = secret.origins ?? [];
    if (!its.includes(origin) || !allowedOrigins().includes(origin)) {
      throw new RunnerSaid(`the secret ${name} is not typed on ${origin}: ${its.includes(origin) ? 'this job may not go there' : hosted === true ? 'no Admin confirmed that site for it, on the environment’s Test accounts tab'
        : `nobody confirmed that site for it on this runner’s computer. If it is yours, run there: hoike-runner secrets confirm ${name}`}`);
    }
    await typeValue(event, name, `the secret ${name}`, secret.value, snap, its.filter((o) => allowedOrigins().includes(o)), NAMES_PASSWORD.test(name));
  };

  /** The code of a mail, typed where the browser may be now. It is asked for only once the step could type it: a code is good for one use. */
  const typeCode = async (event: Event): Promise<void> => {
    const what = 'the mailed code';
    const here = async (): Promise<Awaited<ReturnType<BrowserDriver['snapshot']>>> => {
      mayType(what);
      const snap = await inner.snapshot();
      const origin = originOf(snap.url) ?? 'this page';
      if (!allowedOrigins().includes(origin)) throw new RunnerSaid(`${what} is not typed on ${origin}: this job may not go there`);
      return snap;
    };
    await here();
    const code = await mail!({ want: 'code' });
    // The wait may have been long: the page is read again.
    await typeValue(event, 'inbox.code', what, code, await here(), [...allowedOrigins()], false, true);
  };

  /** A link of a mail, opened in this browser. Its address goes to the browser as a typed secret does: in no process list and no command log. */
  const openLink = async (event: Event, want: InboxWant): Promise<void> => {
    whileTyping('the mailed link was not opened', 'a mail is used');
    if (programRan) throw new RunnerSaid('the mailed link was not opened: a script or a raw command ran in this browser, and could read the link’s ticket from another tab. Run the script in another journey');
    const link = await mail!(want);
    if (!isAllowedUrl(link, allowedOrigins())) {
      const host = URL.canParse(link) ? new URL(link).host : '';
      throw new RunnerSaid(`the link in the mail leads to ${host !== '' ? host : 'no web address'}, which is not one of this environment’s addresses, so it was not opened`);
    }
    linkOpened = true;
    for (const value of secretsOfLink(link, want.want === 'link' ? want.path : undefined)) typedValues.set(`inbox.link ${value}`, { value, secret: true });
    const real = { ...event, payload: link };
    await (inner.typePrivately !== undefined ? inner.typePrivately(real) : inner.dispatch(real));
  };

  /** The one way a value reaches a field. `key`: what it is remembered by. `alwaysSecret`: wherever it is typed. */
  const typeValue = async (event: Event, key: string, what: string, value: string, snap: Awaited<ReturnType<BrowserDriver['snapshot']>>, origins: string[], isPassword: boolean, alwaysSecret = false): Promise<void> => {
    // A field inside a frame is in the frame's document, whose origin the page's address does not tell.
    const ref = event.target?.ref;
    const field = ref !== undefined ? snap.elements.find((e) => sameRef(e.ref, ref)) : undefined;
    const inFrame = field?.region?.some((r) => r.role === 'iframe') === true;
    if (inFrame && inner.typePrivately === undefined) throw new RunnerSaid(`${what} was not typed: the field is inside a frame, and this browser cannot check which site the frame is on`);
    const seen = await inner.hideTyping?.(event).catch(() => undefined);
    // What no script can see (a closed shadow root), the browser is asked.
    const kind = seen ?? await fieldKind(inner, ref);
    if (isPassword && kind !== 'password') {
      throw new RunnerSaid(`${what} was not typed: it is named as a password, and the field isn’t a password field (type="password")`);
    }
    typed = true;
    // A field it could not mask is noticed before a picture is kept, and one that did not say what it is counts as secret. An email address does only where the field itself says it is.
    typedValues.set(key, { value, secret: alwaysSecret || typedValues.get(key)?.secret === true || kind === 'password' || kind === 'secret' || (!EMAIL.test(value) && (kind === undefined || SAYS_SECRET.test(field?.name ?? ''))) });
    if (signingIn?.() !== true) last = key;
    const real = { ...event, payload: value };
    await (inner.typePrivately !== undefined ? inner.typePrivately(real, { origins, inFrame, ...(isPassword ? { password: seen !== undefined ? 'seen' as const : 'asked' as const } : {}) }) : inner.dispatch(real));
  };
  /** Whether text holds a saved value in any form the page could show back (the same forms redaction takes out). */
  const holdsValue = (text: string): boolean => clean(text) !== text;
  const refusesText = async (text: string, into?: string): Promise<boolean> => {
    if (holdsValue(text)) return true;
    if (into === undefined || text === '') return false;
    // A `type` adds to what the field holds: text that completes a value there is refused too. The field is read as it is, inside the wall.
    const held = (await inner.snapshot()).elements.find((e) => sameRef(e.ref, into))?.value ?? '';
    return held !== '' && clean(held + text) !== clean(held) + text;
  };
  /** The text of an event as it would reach the browser: its payload, and a raw command's words. */
  const textsOf = (payload: unknown): string[] => (typeof payload === 'string' ? [payload] : Array.isArray(payload) ? payload.filter((p): p is string => typeof p === 'string') : []);
  /** A script or a raw read must not meet a value that stands in the page, or that the browser keeps where only a script reads it. */
  const notInView = async (): Promise<void> => {
    if (linkOpened) throw new RunnerSaid('sensitive_field: a mailed link was opened in this browser, and its history keeps the link’s ticket, so no script and no raw read runs in it any more. Use typed steps and checks instead');
    if (!typed) return;
    const snap = await inner.snapshot();
    const shown = snap.elements.some((e) => e.value !== undefined && clean(e.value) !== e.value);
    if (shown) throw new RunnerSaid('sensitive_field: a field on this page shows a named secret, so no script and no raw read runs on it. Finish or leave the form first');
  };

  /**
   * Why a picture of the page may not be kept. What was typed into a secret field is always looked for, whoever typed it. What a step typed into another field is looked for only until
   * the next action: a user name or an email address is what an app calls the person who is signed in, on every page.
   */
  const showsTyped = (): Promise<string | undefined> =>
    whyNotKept(inner, [...typedValues].filter(([name, t]) => name === last || t.secret).map(([, t]) => t.value), 'a secret that was typed');

  const all = forwardOptional(inner) as Record<string, unknown>;
  const wrapped: Record<string, unknown> = {};
  for (const [key, f] of Object.entries(all)) {
    if (typeof f !== 'function') { wrapped[key] = f; continue; }
    // Bytes, and what this driver says of itself, are passed as they are.
    if (key === 'screenshot' || key === 'forceClose' || key === 'closedReason' || key === 'viewport') { wrapped[key] = f; continue; }
    if (key === 'takeCommandLog') { wrapped[key] = () => clean((f as () => unknown)()); continue; }
    wrapped[key] = (...args: unknown[]) => guarded(() => (f as (...a: unknown[]) => Promise<unknown>)(...args));
  }
  return {
    ...(wrapped as Partial<BrowserDriver>),
    ...keptPictures({ ...inner, ...wrapped } as BrowserDriver, showsTyped),
    typesNamedSecrets: true,
    ...(mail !== undefined ? { readsMail: true as const } : {}),
    refusesText: (text: string, into?: string) => refusesText(text, into),
    open: (url) => guarded(async () => { if (holdsValue(url)) throw new RunnerSaid(TEXT_REFUSED); return inner.open(url); }),
    applyAuth: (state) => guarded(() => inner.applyAuth(state)),
    snapshot: (o) => guarded(() => inner.snapshot(o)),
    close: () => inner.close(),
    // Text written in a step that holds a saved value never reaches the browser, so the page can never show it back as `[redacted]`. The step asks first (`refusesText`); this is the backstop.
    dispatch: (event) => guarded(async () => {
      const name = secretNameIn(event);
      last = undefined;
      if (name !== undefined) return type(event, name);
      const want = inboxWantIn(event);
      if (want !== undefined) {
        if (mail === undefined) throw new RunnerSaid('no mail can be read here');
        return want.want === 'code' ? typeCode(event) : openLink(event, want);
      }
      for (const t of textsOf(event.payload)) if (await refusesText(t, event.kind === 'type' ? event.target?.ref : undefined)) throw new RunnerSaid(TEXT_REFUSED);
      await inner.dispatch(event);
    }),
    ...(inner.evalScript !== undefined ? { evalScript: (js: string) => guarded(async () => { if (holdsValue(js)) throw new RunnerSaid(TEXT_REFUSED); await notInView(); programRan = true; return inner.evalScript!(js); }) } : {}),
    ...(inner.raw !== undefined ? {
      raw: (argv: string[]) => guarded(async () => {
        if (argv.some(holdsValue)) throw new RunnerSaid(TEXT_REFUSED);
        if (linkOpened && argv[0] === 'wait' && argv.includes('--url')) throw new RunnerSaid('sensitive_field: a mailed link was opened in this browser, so no raw command waits for an address in it any more: whether it came could tell the link’s ticket. Use a typed wait or check instead');
        const nature = rawNature(argv);
        if (nature !== 'hand') await notInView();
        if (nature === 'program') programRan = true;
        return inner.raw!(argv);
      }),
    } : {}),
  };
}
