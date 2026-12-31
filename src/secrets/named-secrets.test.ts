import { describe, expect, it } from 'vitest';
import { hasUnknownTemplateToken, journeyStepSchema } from '../control/step-schema.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { TEXT_REFUSED } from '../contract/safety.js';
import { redactSecrets } from '../session/redact.js';
import { engine, stepCtx } from '../steps/test-kit.js';
import { withNamedSecrets } from './named-secrets.js';
import { SecretsError, loadSecrets, secretStoreOf, withoutSecrets } from './store.js';

const PASSWORD = 'p&ss "word"/é1';
const SITE = 'https://books.test';

describe('reading secrets', () => {
  const message = (f: () => unknown): string => { try { f(); } catch (e) { expect(e).toBeInstanceOf(SecretsError); return (e as Error).message; } return ''; };

  it('takes them from a mounted file and from the environment, by name', () => {
    const s = loadSecrets({ HOIKE_SECRETS_FILE: '/run/s.json', HOIKE_SECRET_OWNER_PASSWORD: PASSWORD, OTHER: 'x' }, () => JSON.stringify({ owner_email: 'owner@books.test', pin_code: { value: '4711', origins: [SITE] } }));
    expect(s.names()).toEqual(['owner_email', 'owner_password', 'pin_code']);
    expect(s.get('owner_password')?.value).toBe(PASSWORD);
    expect(s.get('pin_code')?.origins).toEqual([SITE]);
    expect(loadSecrets({}).names()).toEqual([]);
  });

  it('says what is wrong by name, and never repeats a value', () => {
    const file = (text: string) => () => loadSecrets({ HOIKE_SECRETS_FILE: '/run/s.json' }, () => text);
    for (const [f, says] of [
      [file('{"owner_password": "hunter2-secret" oops}'), /not valid JSON/], [file('{"owner_password": {"value": "hunter2-secret", "site": "x"}}'), /not valid at owner_password/],
      [file('{"Owner-Password": "hunter2-secret"}'), /not a secret name/], [file('{"pin": "123"}'), /pin is shorter than 4/], [file('{"pin": "hunter2\\nsecret"}'), /pin has a line break/],
      [() => loadSecrets({ HOIKE_SECRETS_FILE: '/run/s.json' }, () => { throw new Error('hunter2'); }), /\/run\/s\.json could not be read/],
      [() => loadSecrets({ HOIKE_SECRETS_FILE: '/run/s.json', HOIKE_SECRET_PASS: 'hunter2-secret' }, () => '{"pass": "hunter2-other"}'), /both in the secrets file/],
    ] as const) {
      expect(message(f)).toMatch(says);
      expect(message(f)).not.toContain('hunter2');
    }
  });

  it('keeps them, and the runner\'s key, out of the environment of a browser', () => {
    expect(withoutSecrets({ HOIKE_SECRET_A: 'x', HOIKE_SECRETS_FILE: '/f', HOIKE_RUNNER_KEY: 'k', HOIKE_RUNNER_KEY_FILE: '/k', PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });
});

describe('taking a value out of text', () => {
  it('finds it however it is written', () => {
    const forms = [PASSWORD, encodeURIComponent(PASSWORD), new URLSearchParams({ p: PASSWORD }).toString(), JSON.stringify({ p: PASSWORD }), 'p&amp;ss &quot;word&quot;/é1', Buffer.from(PASSWORD).toString('base64')];
    const out = JSON.stringify(redactSecrets({ forms, [PASSWORD]: 1 }, { a: PASSWORD }));
    for (const f of [...forms.slice(0, 2), 'word', Buffer.from(PASSWORD).toString('base64')]) expect(out).not.toContain(f);
    const bytes = new Uint8Array([1, 2]);
    expect(redactSecrets({ bytes }, { a: PASSWORD }).bytes).toBe(bytes);
  });
});

describe('a secret in a step', () => {
  const step = (kind: string, payload: string) => ({ event: { kind, payload }, targetName: 'Password' });
  it('is the whole payload of a fill or type step, and nothing else', () => {
    expect(journeyStepSchema.safeParse(step('fill', '{{secret.owner_password}}')).success).toBe(true);
    expect(journeyStepSchema.safeParse(step('type', '{{secret.owner_password}}')).success).toBe(true);
    for (const bad of [step('fill', 'x{{secret.owner_password}}'), step('press', '{{secret.owner_password}}'), step('navigate', '/?p={{secret.owner_password}}'), step('script', '{{secret.owner_password}}'), { event: { kind: 'click' }, targetName: '{{secret.owner_password}}' }]) {
      expect(journeyStepSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(hasUnknownTemplateToken('{{secret.owner_password}}')).toBe(true);
  });
});

const page = (value?: string): FixtureSpec => ({
  start: 'in',
  states: [{
    sig: 'in', url: `${SITE}/sign-in`, text: [{ text: `Signed in with ${PASSWORD}`, region: [] }],
    elements: [{ ref: '@e1', role: 'textbox', name: 'Password', ...(value !== undefined ? { value } : {}) }, { ref: '@e2', role: 'textbox', name: 'Search' }],
  }],
  transitions: [], results: { 'attr @e1 type': 'password', 'document.title': `hi ${PASSWORD}` },
});

function wrapped(o: { value?: string; origins?: string[]; driver?: FixtureDriver } = {}) {
  const inner = o.driver ?? new FixtureDriver(page(o.value));
  const sent: EngineEvent[] = [];
  const real = inner.dispatch.bind(inner);
  inner.dispatch = async (e) => { sent.push(e); await real(e); };
  const driver = withNamedSecrets(inner, { secrets: secretStoreOf({ owner_password: { value: PASSWORD, origins: o.origins ?? [SITE] } }), allowedOrigins: () => [SITE] });
  return { inner, sent, driver };
}
const fill = { event: { kind: 'fill' as const, payload: '{{secret.owner_password}}' }, targetName: 'Password' };

describe('the wall around the browser', () => {
  it('types the value into a password field, and the step\'s outcome holds only the name', async () => {
    const { driver, sent } = wrapped();
    const o = await engine().execute(fill, stepCtx(driver));
    expect(o).toMatchObject({ status: 'pass', event: { payload: '{{secret.owner_password}}' }, recordable: { event: { payload: '{{secret.owner_password}}' } } });
    expect(sent.map((e) => e.payload)).toEqual([PASSWORD]);
    expect(JSON.stringify(o)).not.toContain('word\\"/é1');
    expect(JSON.stringify(o)).toContain('Signed in with [redacted]');
  });

  it('a password field takes text written in the step but never a saved value, and a browser without named secrets takes no name', async () => {
    const { driver, inner, sent } = wrapped();
    const saved = await engine().execute({ ...fill, event: { kind: 'fill', payload: PASSWORD } }, stepCtx(driver));
    expect(saved).toMatchObject({ status: 'fail', reason: expect.stringContaining(TEXT_REFUSED) });
    expect(JSON.stringify(saved)).not.toContain('owner_password');
    expect(await engine().execute(fill, stepCtx(inner))).toMatchObject({ status: 'fail', reason: expect.stringContaining('no named secrets are available here') });
    expect(sent).toEqual([]);
    expect(await engine().execute({ ...fill, event: { kind: 'fill', payload: 'hunter2' } }, stepCtx(driver))).toMatchObject({ status: 'pass' });
    expect(sent.map((e) => e.payload)).toEqual(['hunter2']);
  });

  it('types it only on its own sites, and says which name is missing', async () => {
    const away = wrapped({ origins: ['https://other.test'] });
    expect((await engine().execute(fill, stepCtx(away.driver))).reason).toMatch(/not typed on https:\/\/books\.test: nobody confirmed that site for it on this runner’s computer.*hoike-runner secrets confirm owner_password/);
    const none = await engine().execute({ ...fill, event: { kind: 'fill', payload: '{{secret.nobody}}' } }, stepCtx(away.driver));
    expect(none.reason).toMatch(/no secret named nobody/);
    expect(away.sent).toEqual([]);
  });

  it('types none after a script ran, and runs no script while a field shows one', async () => {
    const after = wrapped();
    expect((await after.driver.evalScript!('document.title')).value).toBe('hi [redacted]');
    expect((await engine().execute(fill, stepCtx(after.driver))).reason).toMatch(/could be listening/);
    const shown = wrapped({ value: PASSWORD });
    await shown.driver.dispatch({ ...fill.event, target: { ref: '@e1' } });
    await expect(shown.driver.evalScript!('document.title')).rejects.toThrow(/sensitive_field/);
    await expect(shown.driver.raw!(['snapshot'])).rejects.toThrow(/sensitive_field/);
    expect(shown.inner.scriptCalls).toEqual([]);
  });

  it('takes the value out of an error, and leaves its class', async () => {
    class Odd extends Error {}
    const driver = new FixtureDriver(page());
    driver.dispatch = async (e) => { throw new Odd(`cannot type ${String(e.payload)}`); };
    const w = wrapped({ driver }).driver;
    const err = await w.dispatch({ ...fill.event, target: { ref: '@e1' } }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Odd);
    expect((err as Error).message).toBe('cannot type [redacted]');
    expect((err as Error).stack).not.toContain(PASSWORD);
  });

  it('types a password only into a password field: not where a site would show it, nor where the field can’t be told', async () => {
    const filled = async (name: string, kind: 'password' | 'secret' | 'plain' | undefined, type?: string): Promise<boolean> => {
      const inner = new FixtureDriver({ ...page(), results: type === undefined ? {} : { 'attr @e2': type } });
      inner.hideTyping = async () => kind;
      const sent: EngineEvent[] = [];
      inner.dispatch = async (e) => { sent.push(e); };
      const w = withNamedSecrets(inner, { secrets: secretStoreOf({ [name]: { value: PASSWORD, origins: [SITE] } }), allowedOrigins: () => [SITE] });
      const err = await w.dispatch({ kind: 'fill', payload: `{{secret.${name}}}`, target: { ref: '@e2' } }).catch((e: unknown) => e as Error);
      if (err !== undefined) expect(err.message).toContain(`the secret ${name} was not typed: it is named as a password`);
      return sent.length === 1;
    };
    for (const name of ['owner_password', 'admin_pwd', 'pw', 'user_pass', 'db_passphrase', 'pass1', 'leader_pass2', 'leader_pw1', 'adminpass', 'admin_passcode', 'pass_admin']) {
      // `secret` is a field for a one-time code: no password goes there.
      expect([await filled(name, 'password'), await filled(name, 'secret'), await filled(name, 'plain'), await filled(name, undefined), await filled(name, undefined, 'password')], name).toEqual([true, false, false, false, true]);
    }
    for (const name of ['owner_email', 'owner_name', 'compass_id', 'bypass_code', 'passport_number', 'owner_passkey_name']) expect(await filled(name, 'plain'), name).toBe(true);
  });
});
