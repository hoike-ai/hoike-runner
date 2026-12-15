import type { TransitionExpectation } from './types.js';
import type { FixtureSpec } from './driver.js';
import type { MemoryRowStore, RowStore } from './oracle.js';
import type { AuthProvider, InteractiveAuthProvider } from './auth.js';
import type { FenceProvider, MutationProfile } from './fence.js';
import type { TestHooks } from './hooks.js';
import type { FixtureProvider, WritePolicy } from './fixtures.js';

/**
 * Adapter surface, grown incrementally. `auth`, `fence`, and `hooks` (spec §3)
 * are wired as of Phase 3b; the remaining spec §3 members (oracle.connect,
 * inventory, repo, seeds, invariants, verbs) are added in later phases. We only
 * declare members we can actually exercise (no mocks-that-throw).
 */
export interface AppOracle {
  rowStore(): RowStore;
  readonly allowlist: ReadonlySet<string>;
  close(): Promise<void>;
}

export interface AppAdapter {
  id: string;
  environments: Record<
    string,
    { mutationProfile: MutationProfile; baseUrls?: Record<string, string> }
  >;
  expectations(): TransitionExpectation[];
  oracle?: AppOracle;
  auth?: AuthProvider;
  interactiveAuth?: InteractiveAuthProvider;
  fence?: FenceProvider;
  hooks?: TestHooks;
  /** Live authoring: the fixture catalogue and its setup/teardown. Absent => `writes: scoped` is refused (`writes_not_supported`). */
  fixtures?: FixtureProvider;
  /** Live authoring: what counts as a write, which writes are allowed, and what to attribute to a scope. */
  writePolicy?: WritePolicy;
  /**
   * The app (a key of the environment's `baseUrls`) the adapter's browsers open by default. Absent: the product's first `ui` app
   * (`defaultAppUrl`, src/server/live-run.ts).
   */
  defaultApp?: string;
  /**
   * The app (a key of the environment's `baseUrls`) a role signs in to, when it is not the default `groups` app: the example admin role works in
   * admin-web, at its own address. Undefined = the default app. A role whose app the environment does not list is refused.
   */
  appForRole?(role: string): string | undefined;
  /**
   * The origins of the identity provider's hosted pages (the account portal and the Frontend API of the app's sign-in service). A browser may navigate
   * to one of them after sign-in, and an anonymous one may, but only with the in-page request guard blocking every unsafe request to any origin from that page, so the page
   * can be read and typed into and never submitted. Absent or empty: no such allowance. Listed in `get_status`.
   */
  identityOrigins?: readonly string[];
}

export interface FixtureApp {
  spec: FixtureSpec;
  seed(store: MemoryRowStore): void;
}

export function makeFixtureAdapter(app: FixtureApp, expectations: TransitionExpectation[]): AppAdapter {
  return {
    id: 'fixture',
    environments: { fixture: { mutationProfile: 'full' } },
    expectations: () => expectations,
  };
}
