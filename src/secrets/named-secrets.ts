import { originOf } from '../contract/parts.js';
import { TEXT_REFUSED } from '../contract/safety.js';
import { redactSecrets } from '../session/redact.js';
import { secretNameIn } from '../control/step-schema.js';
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
//   - While a field shows a value in plain text (a user name, a password made visible), no script and no raw read runs. A hidden field is the script fence's to notice.

export interface NamedSecretsOptions {
  secrets: SecretStore;
  /** The origins the browser may be on now: no secret is typed anywhere else. */
  allowedOrigins: () => readonly string[];
  /** Hoʻike's own runner: a site is confirmed on the environment’s Test accounts tab, not on this computer. Changes only what a refusal says. */
  hosted?: boolean;
  /** False once typing is over (a live session, and Hoʻike's own runner, after the sign-in): the values stay for redaction only. Absent: always open. */
  typing?: () => boolean;
  /**
   * True while the sign-in recipe runs. No picture is taken then, so what it types into a field that is not a secret one is never looked for. Absent: never.
   */
  signingIn?: () => boolean;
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
const NAMES_PASSWORD = /passw|passphrase|passcode|pwd|(?:(?<!com|by)pass|pw)(?:\d|_|$)/;

/** An email address, and nothing else. */
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** A ref as a step writes it (`@e1`) and as a page read gives it (`e1` or `@e1`). */
const sameRef = (a: string, b: string): boolean => a.replace(/^@/, '') === b.replace(/^@/, '');

export function withNamedSecrets(inner: BrowserDriver, { secrets, allowedOrigins, hosted, typing, signingIn }: NamedSecretsOptions): BrowserDriver {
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
  let programRan = false;

  const type = async (event: Parameters<BrowserDriver['dispatch']>[0], name: string): Promise<void> => {
    if (typing !== undefined && !typing()) throw new RunnerSaid(`the secret ${name} was not typed: ${hosted === true ? 'on Hoʻike’s own runner' : 'in a live session that signed in'} a secret is typed only by the sign-in, and the sign-in is over`);
    const secret = secrets.get(name);
    if (secret === undefined) throw new RunnerSaid(noSuchSecret(name));
    if (programRan) throw new RunnerSaid(`the secret ${name} was not typed: a script or a raw command ran in this browser, and could be listening. Close it, open it again, and type the secret first`);
    // Read afresh, never a recent read: a page may have moved since. The browser checks once more in the same command as the typing (`typePrivately`'s guard).
    const snap = await inner.snapshot();
    const origin = originOf(snap.url) ?? 'this page';
    const its = secret.origins ?? [];
    if (!its.includes(origin) || !allowedOrigins().includes(origin)) {
      throw new RunnerSaid(`the secret ${name} is not typed on ${origin}: ${its.includes(origin) ? 'this job may not go there' : hosted === true ? 'no Admin confirmed that site for it, on the environment’s Test accounts tab'
        : `nobody confirmed that site for it on this runner’s computer. If it is yours, run there: hoike-runner secrets confirm ${name}`}`);
    }
    // A field inside a frame is in the frame's document, whose origin the page's address does not tell.
    const ref = event.target?.ref;
    const field = ref !== undefined ? snap.elements.find((e) => sameRef(e.ref, ref)) : undefined;
    const inFrame = field?.region?.some((r) => r.role === 'iframe') === true;
    if (inFrame && inner.typePrivately === undefined) throw new RunnerSaid(`the secret ${name} was not typed: the field is inside a frame, and this browser cannot check which site the frame is on`);
    const seen = await inner.hideTyping?.(event).catch(() => undefined);
    // What no script can see (a closed shadow root), the browser is asked.
    const kind = seen ?? await fieldKind(inner, ref);
    const isPassword = NAMES_PASSWORD.test(name);
    if (isPassword && kind !== 'password') {
      throw new RunnerSaid(`the secret ${name} was not typed: it is named as a password, and the field isn’t a password field (type="password")`);
    }
    typed = true;
    // A field it could not mask is noticed before a picture is kept, and one that did not say what it is counts as secret. An email address does only where the field itself says it is.
    typedValues.set(name, { value: secret.value, secret: typedValues.get(name)?.secret === true || kind === 'password' || kind === 'secret' || (!EMAIL.test(secret.value) && (kind === undefined || SAYS_SECRET.test(field?.name ?? ''))) });
    if (signingIn?.() !== true) last = name;
    const real = { ...event, payload: secret.value };
    const origins = its.filter((o) => allowedOrigins().includes(o));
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
  /** A script or a raw read must not meet a value that stands in the page. */
  const notInView = async (): Promise<void> => {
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
      for (const t of textsOf(event.payload)) if (await refusesText(t, event.kind === 'type' ? event.target?.ref : undefined)) throw new RunnerSaid(TEXT_REFUSED);
      await inner.dispatch(event);
    }),
    ...(inner.evalScript !== undefined ? { evalScript: (js: string) => guarded(async () => { if (holdsValue(js)) throw new RunnerSaid(TEXT_REFUSED); await notInView(); programRan = true; return inner.evalScript!(js); }) } : {}),
    ...(inner.raw !== undefined ? {
      raw: (argv: string[]) => guarded(async () => {
        if (argv.some(holdsValue)) throw new RunnerSaid(TEXT_REFUSED);
        const nature = rawNature(argv);
        if (nature !== 'hand') await notInView();
        if (nature === 'program') programRan = true;
        return inner.raw!(argv);
      }),
    } : {}),
  };
}
