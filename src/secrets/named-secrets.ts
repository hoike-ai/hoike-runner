import { originOf } from '../contract/parts.js';
import { redactSecrets } from '../session/redact.js';
import { secretNameIn } from '../control/step-schema.js';
import type { BrowserDriver } from '../core/driver.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { rawNature } from '../session/script-fence.js';
import type { SecretStore } from './store.js';

// The wall between a secret's value and everything else. It goes directly around the browser, under every other wrapper: above it a step, an
// event, an error and a log only ever hold `{{secret.name}}`, and the value exists for the one keystroke. What the page shows comes back through here too, so a page that repeats the
// value (a "signed in as" line, a visible password) reads `[redacted]` before anything can keep it.
//   - It types a value only where its owner said it may be typed: the secret's own sites, or else the app's sites (`siteless`) and the sites allowed on this computer.
//   - It types none in a browser in which a script ran: a script can leave a listener behind that reads the next field.
//   - While a field shows a value in plain text (a user name, a password made visible), no script and no raw read runs. A hidden field is the script fence's to notice.

export interface NamedSecretsOptions {
  secrets: SecretStore;
  /** The origins the browser may be on now: no secret is typed anywhere else. */
  allowedOrigins: () => readonly string[];
  /**
   * Where a secret without `origins` of its own may be typed, besides its `sites`. On a customer's runner, the target's allowed origins: never a site a recipe adds, which is
   * Hoʻike's to say and not the customer's. On Hoʻike's own runner, where the values and the recipe both come from Hoʻike, the recipe's sites too (approved in person, Q7).
   */
  siteless: () => readonly string[];
  /** False once typing is over (Hoʻike's own runner, after the sign-in): the values stay for redaction only. Absent: always open. */
  typing?: () => boolean;
}

export function withNamedSecrets(inner: BrowserDriver, { secrets, allowedOrigins, siteless, typing }: NamedSecretsOptions): BrowserDriver {
  const values = secrets.values();
  const clean = <T>(v: T): T => redactSecrets(v, values);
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
  let programRan = false;

  const type = async (event: Parameters<BrowserDriver['dispatch']>[0], name: string): Promise<void> => {
    if (typing !== undefined && !typing()) throw new Error(`the secret ${name} was not typed: on Hoʻike's own runner a secret is typed only by the sign-in, and the sign-in is over`);
    const secret = secrets.get(name);
    if (secret === undefined) throw new Error(`this runner has no secret named ${name}: add it to the secrets file (HOIKE_SECRETS_FILE) or set HOIKE_SECRET_${name.toUpperCase()}`);
    if (programRan) throw new Error(`the secret ${name} was not typed: a script or a raw command ran in this browser, and could be listening. Close it, open it again, and type the secret first`);
    const origin = originOf((await inner.snapshot({ maxAgeMs: 2000 })).url) ?? 'this page';
    const its = secret.origins ?? [...siteless(), ...(secret.sites ?? [])];
    if (!its.includes(origin) || !allowedOrigins().includes(origin)) {
      throw new Error(`the secret ${name} is not typed on ${origin}${secret.origins !== undefined ? `: it is only for ${secret.origins.join(', ')}` : `. If that site is yours to sign in on, allow it on this computer: hoike-runner secrets set ${name} --site ${origin}`}`);
    }
    typed = true;
    const real = { ...event, payload: secret.value };
    await (inner.typePrivately !== undefined ? inner.typePrivately(real) : inner.dispatch(real));
  };
  /** A script or a raw read must not meet a value that stands in the page. */
  const notInView = async (): Promise<void> => {
    if (!typed) return;
    const snap = await inner.snapshot();
    const shown = snap.elements.some((e) => e.value !== undefined && clean(e.value) !== e.value);
    if (shown) throw new Error('sensitive_field: a field on this page shows a named secret, so no script and no raw read runs on it. Finish or leave the form first');
  };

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
    typesNamedSecrets: true,
    savedSecretNamed: (text: string) => (text === '' ? undefined : Object.entries(values).find(([, v]) => v === text)?.[0]),
    open: (url) => guarded(() => inner.open(url)),
    applyAuth: (state) => guarded(() => inner.applyAuth(state)),
    snapshot: (o) => guarded(() => inner.snapshot(o)),
    close: () => inner.close(),
    dispatch: (event) => guarded(async () => {
      const name = secretNameIn(event);
      await (name === undefined ? inner.dispatch(event) : type(event, name));
    }),
    ...(inner.evalScript !== undefined ? { evalScript: (js: string) => guarded(async () => { await notInView(); programRan = true; return inner.evalScript!(js); }) } : {}),
    ...(inner.raw !== undefined ? {
      raw: (argv: string[]) => guarded(async () => {
        const nature = rawNature(argv);
        if (nature !== 'hand') await notInView();
        if (nature === 'program') programRan = true;
        return inner.raw!(argv);
      }),
    } : {}),
  };
}
