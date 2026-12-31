import type { RequestGuardSpec } from './driver.js';

// What counts as a write, and which writes a browser may make. Interfaces only: an adapter, or a job's rules (`contract/safety.ts`), implement them.

/** A request class: `read`, `write` or `ignore` (other origins, telemetry, the identity provider). */
export type RequestClass = 'read' | 'write' | 'ignore';

/** What `WritePolicy.allowed` looks at. */
export interface WriteRequestRef {
  method: string;
  /** Origin-relative, query scrubbed. */
  path: string;
  /** tRPC procedure names or a REST route pattern, when the policy could name it. */
  operation?: string;
}

/** A write the step made, after classification. `in-scope` is on the allowlist; the others fail the step. */
export interface ClassifiedRequest {
  method: string;
  /** Scrubbed. */
  path: string;
  status?: number;
  class: 'in-scope' | 'not-allowed' | 'unscoped';
  operation?: string;
  /** Hoʻike itself aborts this request (the policy's blocked routes: billing, invitations, broadcasts, or the in-page request guard), so it never gets a response. */
  blocked?: boolean;
  /** Why Hoʻike stopped it, when it was the in-page request guard: `this browser is read-only`, or the deny list's reason. */
  why?: string;
  /** The site it was for, when that is one the environment lists besides its apps' own, in a job that signs in with a recipe that doesn't name it. */
  site?: string;
  /** Set when the in-page guard stopped it for being on the deny list (a call that emails people or pays for a model), as opposed to the browser being read-only. */
  denied?: true;
  /**
   * The page made this write when it opened, before any action on it (an unsafe request between the start of a navigation and the first action on the page). The in-page
   * guard says so itself; for a browser with no guard it is read from the step's network record (the write came after the request that opened the page the step ended on).
   * The measurement `hk:write-on-open` is built from it.
   */
  onOpen?: true;
}

export type WriteAllowance = { ok: true } | { ok: false; why: string };

/** The definition of a write and of an allowed write. */
export interface WritePolicy {
  classify(method: string, url: string): RequestClass;
  /** Asked only of a browser that may write: is this write on the allowlist? */
  allowed(req: WriteRequestRef): WriteAllowance;
  /** URL globs aborted in every live context (billing, outbound invitations and email). */
  blockedRoutes: string[];
  /**
   * What the in-page request guard enforces in a browser of this role, or undefined for none. A role that is given one is refused a browser that cannot hold it. Read-only
   * means every write to the app is refused in the page before it is sent.
   */
  requestGuard?(input: { role: string }): RequestGuardSpec | undefined;
  /**
   * An address that no browser may load: the reason, or undefined when it may (one the adapter's rules refuse). Applied to every navigation, link click,
   * raw address and page the browser has moved to. A product's protected accounts are not among these rules: that list only tells agents what to stay out of.
   */
  refusedAddress?(url: string): string | undefined;
}
