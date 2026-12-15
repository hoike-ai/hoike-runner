import type { AppAdapter } from './adapter.js';
import type { BrowserDriver } from './driver.js';
import type { AuthSubject, Role, EnvName } from './auth.js';
import { UnsupportedRoleError } from './auth.js';

export interface SessionContext {
  role: Role;
  env: EnvName;
  baseUrl: string;
  sessionName: string;
  /** What an identity fixture produced, for a role that signs in as data Hoʻike made (a member). Passed to the adapter's `signIn`. */
  subject?: AuthSubject;
}

/**
 * Authenticate `ctx.role` against `ctx.env` and leave `driver` open at
 * `ctx.baseUrl`, authenticated. Tries static credential auth first (anonymous,
 * member); on UnsupportedRoleError falls back to the adapter's interactive
 * provider (an interactive login). Throws UnsupportedRoleError if neither serves.
 */
export async function establishAuthenticatedSession(
  adapter: AppAdapter,
  driver: BrowserDriver,
  ctx: SessionContext,
): Promise<void> {
  if (adapter.auth) {
    try {
      const state = await adapter.auth.signIn(ctx.role, ctx.env, ctx.subject);
      await driver.open(ctx.baseUrl);
      await driver.applyAuth(state);
      const hasCreds =
        state.cookies.length > 0 ||
        (state.headers !== undefined && Object.keys(state.headers).length > 0);
      if (hasCreds) await driver.open(ctx.baseUrl); // re-navigate so credentials apply
      return;
    } catch (err) {
      if (!(err instanceof UnsupportedRoleError)) throw err;
      // static can't serve this role — fall through to interactive
    }
  }
  if (adapter.interactiveAuth?.supports(ctx.role)) {
    await adapter.interactiveAuth.establish(ctx.role, ctx.env, {
      baseUrl: ctx.baseUrl,
      sessionName: ctx.sessionName,
    });
    return;
  }
  throw new UnsupportedRoleError(ctx.role, `no static or interactive auth for env '${ctx.env}'`);
}
