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
   * The origins of the identity provider's hosted pages (the account portal and the Frontend API of the app's sign-in service). A browser may navigate
   * to one of them after sign-in, and an anonymous one may, but only with the in-page request guard blocking every unsafe request to any origin from that page, so the page
   * can be read and typed into and never submitted. Absent or empty: no such allowance. Listed in `get_status`.
   */
  identityOrigins?: readonly string[];
}
