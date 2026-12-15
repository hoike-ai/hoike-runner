/** App-agnostic identity + browser auth-state contracts (spec §3 adapter.auth). */

export type EnvName = string;

/**
 * A role's key: a product's own, as `product_roles.key` holds it (`^[a-z][a-z0-9_-]{0,31}$`), not a fixed list.
 * Every write of a role is checked against the product's roles (src/roles/keys.ts); an adapter refuses a role it cannot sign in as.
 */
export type Role = string;

/** The four roles of the env era: every product's roles while the `settings_db` flag is off, and what the roles backfill writes for Example App. */
export const LEGACY_ROLES: readonly string[] = ['anonymous', 'member', 'leader', 'admin'];

/** A cookie to install on the driver before navigation. Optional fields are
 *  omitted (never set to undefined) to satisfy exactOptionalPropertyTypes. */
export interface BrowserCookie {
  name: string;
  value: string;
  /** Origin the cookie applies to; the driver derives domain/path from it. */
  url?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  /** Expiry, unix seconds. */
  expires?: number;
}

export interface BrowserStorageItem {
  origin: string;
  key: string;
  value: string;
}

/** Everything needed to put an authenticated identity onto a browser. */
export interface BrowserAuthState {
  role: Role;
  cookies: BrowserCookie[];
  localStorage?: BrowserStorageItem[];
  headers?: Record<string, string>;
}

/**
 * Adapter capability: produce a *static* browser auth state (cookies/storage/
 * headers) for a role in an env, to be installed via `BrowserDriver.applyAuth`.
 *
 * NOTE: this covers credential-style auth (e.g. the member HMAC cookie). Some
 * identities authenticate *interactively* — they must drive the live browser to
 * establish a session and cannot be reduced to a static state ahead of time
 * (e.g. example an interactive login, which runs a IDP handshake via the
 * agent-browser CLI). Such roles
 * are not served by `signIn` and raise `UnsupportedRoleError` here; a future
 * runtime-integration phase decides whether to grow this contract with an
 * interactive variant.
 */
export interface AuthProvider {
  /** `subject` is the identity fixture's outputs for a role that signs in as data Hoʻike made (a member). Implementations that do not need it ignore it. */
  signIn(role: Role, env: EnvName, subject?: AuthSubject): Promise<BrowserAuthState>;
}

/** What an identity fixture produced, for the role that signs in as it. */
export interface AuthSubject {
  fixture: Record<string, string>;
}

/** Honest boundary for a role an adapter cannot (yet) authenticate on a medium. */
export class UnsupportedRoleError extends Error {
  constructor(role: Role, detail: string) {
    super(`auth: role '${role}' not supported: ${detail}`);
    this.name = 'UnsupportedRoleError';
  }
}

/** Minimum the live medium hands an interactive provider to drive a sign-in. */
export interface InteractiveAuthContext {
  /** App origin to drive (e.g. http://localhost:5040). */
  baseUrl: string;
  /** Medium session id (e.g. the agent-browser session) the provider attaches to. */
  sessionName: string;
}

/**
 * Adapter capability for identities that authenticate *interactively* — they
 * must drive the live medium and cannot be reduced to a static BrowserAuthState
 * (e.g. example an interactive login). Kept separate from AuthProvider so
 * the portable BrowserDriver abstraction never grows an eval escape hatch.
 */
export interface InteractiveAuthProvider {
  supports(role: Role): boolean;
  /** Drive the medium until a session for `role` is live; throw if unsupported. */
  establish(role: Role, env: EnvName, ctx: InteractiveAuthContext): Promise<void>;
}
