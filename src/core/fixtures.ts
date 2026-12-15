import type { RequestGuardSpec } from './driver.js';
import type { EnvName } from './auth.js';
import type { RunMutationGuard } from '../run/mutation-fence.js';

// Fixtures and write policy. Interfaces only: the example
// adapter implements them. Hoʻike executes; it calls no model.

/** One parameter of a fixture, with its default. Values are always strings. */
export interface FixtureParamDef {
  name: string;
  description: string;
  default?: string;
}

/** One value a fixture produces, for example `group.id`. Described only: `list_fixtures` never shows values. */
export interface FixtureOutputDef {
  name: string;
  description: string;
}

/** One entry of the adapter's fixture catalogue (`list_fixtures`). */
export interface FixtureDef {
  name: string;
  description: string;
  /** Roles the fixture works for. An empty list means any role. */
  roles: string[];
  params: FixtureParamDef[];
  outputs: FixtureOutputDef[];
  /** The role whose browser sets up and removes the data. Default: the session's role. */
  actsAs?: string;
  /** This fixture creates the identity that role signs in as; its outputs are the sign-in subject (an identity fixture). */
  signsIn?: string;
}

export type LedgerSource = 'fixture' | 'observed' | 'uncontained';
/** How an item is cleaned: by the adapter's teardown, by deleting its container, or by a person. */
export type LedgerCleanup = 'adapter' | 'container' | 'manual';
export type LedgerStatus = 'pending' | 'present' | 'deleted' | 'gone' | 'failed' | 'skipped';

/** What a fixture, the write policy or the executor reports as created. `ref` holds ids and names only, never secrets. */
export interface LedgerItemInput {
  /** Adapter vocabulary: `group`, `meeting`, `study`, ... */
  kind: string;
  ref: { id?: string; name?: string; parentId?: string };
  source: LedgerSource;
  cleanup: LedgerCleanup;
  /** Method and scrubbed path, for `observed` and `uncontained` items. */
  detail?: string;
  /** Why a person should look at it, for a `manual` item (what could not be shown, or what Hoʻike will not delete). */
  error?: string;
}

/** A stored ledger row (table `write_ledger`). */
export interface LedgerItem extends LedgerItemInput {
  id: string;
  scopeId: string;
  seq: number;
  status: LedgerStatus;
  error?: string;
  createdAt: string;
  deletedAt?: string;
}

/** Values for the closed `{{gen.*}}` template vocabulary. */
export interface GenContext {
  /** The scope or session tag: `hk` + 6 hex. */
  tag: string;
  /** The clock `{{gen.date:+<n>d}}` counts from (UTC). Injected so tests are deterministic. */
  now(): Date;
}

/** Everything a fixture call needs. The provider builds its own CliRunner on `sessionName` . */
export interface FixtureCtx {
  /** The agent-browser session the fixture's in-page calls run in. */
  sessionName: string;
  baseUrl: string;
  allowedOrigins: string[];
  role: string;
  envName: EnvName;
  tag: string;
  gen: GenContext;
  /** Every Hoʻike-initiated write calls `guard.assertCanMutate()` first. */
  guard: RunMutationGuard;
  /** Called BEFORE a create call with a `pending` item carrying the deterministic name. */
  onIntent(item: LedgerItemInput): void | Promise<void>;
  /**
   * When the scope being torn down was opened (set by the teardown, never by a caller). An `observed` item is deleted only when
   * the app shows it was created after this moment: Hoʻike never deletes data that was there before the scope existed.
   */
  scopeStartedAt?: Date;
  /**
   * The run's cancel, for a setup that has several stages: a fixture that makes more than one thing checks it between them and stops, so a
   * cancelled run does not go on to join and approve a member for a run that is over. What it made so far is removed with the scope.
   */
  signal?: AbortSignal;
  /**
   * Runs `fn` while holding a helper-browser lease, for a fixture that briefly needs a second Chrome. Absent means no browser budget:
   * a caller then just runs its own browser.
   */
  helperBrowser?<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * `failed` is retried. `refused` is not a failure of the call: the adapter could not show that Hoʻike created the item, so
 * it did NOT delete it, and a person should look (the ledger marks it `skipped` with the reason and the scope needs attention).
 */
export type TeardownResult = 'deleted' | 'gone' | { failed: string } | { refused: string };

export interface FixtureProvider {
  catalogue(): FixtureDef[];
  /** Creates the fixture. `outputs` feed the `{{fixture.<output>}}` templates; `created` are the ledger items. */
  setup(name: string, params: Record<string, string>, ctx: FixtureCtx): Promise<{ outputs: Record<string, string>; created: LedgerItemInput[] }>;
  teardown(item: LedgerItem, ctx: FixtureCtx): Promise<TeardownResult>;
  /** Finds leftovers by the adapter's naming pattern that are older than `olderThan` (the janitor's tag sweep). */
  sweep(ctx: FixtureCtx, olderThan: Date): Promise<LedgerItemInput[]>;
  /**
   * Optional: after a step that made an allowed write which creates data the page does not name in its address (a group made through
   * the app's UI, whose modal stays open), the ledger items for what it created, or none when that cannot be shown. `since` and `until` bound the step (and the
   * time since the scope's last step), `known` is every group the ledgers of ALL live scopes hold (this scope's and the others'), and `tag` is this scope's. It never
   * throws: what it cannot check or prove it returns as a `manual` row for a person.
   */
  claimCreated?(input: { writes: ClassifiedRequest[]; since: Date; until: Date; known: LedgerItem[]; tag: string; scopeStartedAt: Date }): Promise<LedgerItemInput[]>;
}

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
  /** Set when the in-page guard stopped it for being on the deny list (a call that emails people or pays for a model), as opposed to the browser being read-only. */
  denied?: true;
  /**
   * The page made this write when it opened, before any action on it (an unsafe request between the start of a navigation and the first action on
   * the page). The in-page guard says so itself; for a browser with no guard it is read from the step's network record (the write came after the request that opened the
   * page the step ended on). The measurement `hk:write-on-open` is built from it.
   */
  onOpen?: true;
}

export type WriteAllowance = { ok: true } | { ok: false; why: string };

/** The adapter's definition of a write, an allowed write and the items a step's URL attributes to the scope. */
export interface WritePolicy {
  classify(method: string, url: string): RequestClass;
  /** Scoped mode only: is this write on the allowlist? */
  allowed(req: WriteRequestRef): WriteAllowance;
  /** Turns new ids in the post-step address into `observed` ledger items (`/groups/:id`, `?meeting=:id`, ...). */
  /** `ctx.actor` is the role whose browser made the writes: for a member unit that is the member, whose scope is the leader's. */
  attribute(urlAfter: string, writes: ClassifiedRequest[], ctx?: { actor: string }): LedgerItemInput[];
  /**
   * An allowed write that is only contained when the scope holds a ledger item of some kind that the cleanup deletes (the study editor's
   * saves are removed with the study, which the adapter deletes itself): the kind it needs, or undefined when the write stands alone. The
   * scope flags such a write as uncontained when no item of that kind was seen, so anything that cannot be cleaned stays visible.
   */
  containedBy?(write: ClassifiedRequest, ctx?: { urlAfter: string; actor: string }): string | undefined;
  /** URL globs aborted in every live context (billing, outbound invitations and email). */
  blockedRoutes: string[];
  /**
   * What the in-page request guard enforces in a browser of this role and write mode, or undefined for none. A role that is given one
   * (a member's) is refused a browser that cannot hold it. Read-only means every write to the app is refused in the page before it is sent.
   */
  requestGuard?(input: { role: string; writes: 'none' | 'scoped' }): RequestGuardSpec | undefined;
  /**
   * An address that no browser of this adapter may load: the reason, or undefined when it may. The example one refuses an address that names a
   * protected account id, so an admin session never opens the app. Applied to every navigation, link click, raw address and page the browser
   * has moved to.
   */
  refusedAddress?(url: string): string | undefined;
}
