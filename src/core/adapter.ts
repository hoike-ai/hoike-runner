import type { AuthProvider, InteractiveAuthProvider } from './auth.js';
import type { WritePolicy } from './write-policy.js';

/** What Hoʻike knows of an app beyond its environment rows: how to sign in, and what may be written. */
export interface AppAdapter {
  id: string;
  auth?: AuthProvider;
  interactiveAuth?: InteractiveAuthProvider;
  /** What counts as a write, and which writes are allowed. */
  writePolicy?: WritePolicy;
  /**
   * The app (a key of the environment's `baseUrls`) the adapter's browsers open by default. Absent: the product's first `ui` app
   * (`defaultAppUrl`, src/server/live-run.ts).
   */
  defaultApp?: string;
  /**
   * The app (a key of the environment's `baseUrls`) a role signs in to, when it is not the default app: an admin role may work in
   * an admin app at its own address. Undefined = the default app. A role whose app the environment does not list is refused.
   */
  appForRole?(role: string): string | undefined;
  /**
   * The origins of the identity provider's hosted pages (the account portal and the Frontend API of the app's sign-in service). A browser may navigate
   * to one of them after sign-in, and an anonymous one may, but only with the in-page request guard blocking every unsafe request to any origin from that page, so the page
   * can be read and typed into and never submitted. Absent or empty: no such allowance. Listed in `get_status`.
   */
  identityOrigins?: readonly string[];
}
