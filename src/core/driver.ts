import type { EngineEvent } from './types.js';
import type { BrowserAuthState } from './auth.js';
import type { SavedState } from './browser-state.js';
import { scrubConsole, scrubConsoleInfo, scrubHar, type StepObservation } from '../replay/scrub.js';
import type { LookReport } from '../look/report.js';
import type { ReplayLogEntry } from '../replay/types.js';
import type { DeviceSpec, DialogAnswer, NativeDialogRecord } from '../control/types.js';
import type { BotCheckResult } from '../screens/bot-check.js';
import { NAMED_DEVICES } from '../control/devices.js';

/** How a snapshot may be read (see `BrowserDriver.snapshot`). */
export interface SnapshotOptions {
  maxAgeMs?: number;
}

/** One landmark ancestor of an element: its role and, when it has one, its accessible label. */
export interface Landmark {
  role: string;
  name?: string;
}

/** One option of a combobox or listbox, as the snapshot shows it. */
export interface ElementOption {
  label: string;
  selected: boolean;
}

/** Element states the snapshot can show. Open vocabulary: a driver may report others. */
export type ElementState = 'disabled' | 'checked' | 'expanded' | 'selected' | (string & {});

/** One piece of visible page text, with the landmark ancestors it sits in (outermost first, [] = in none). */
export interface TextLine {
  text: string;
  region: Landmark[];
}

/** One line the page announces: the text and links of an `alert` or `alertdialog`, or its own name. `ref`: the link, where the line is one link. */
export interface PageMessage {
  role: string;
  text: string;
  ref?: string;
}

export type DateFieldKind = 'date' | 'time' | 'datetime';
export type DateUnit = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'ampm';

/** One spinbutton segment of a composite date or time field. `value` is what it shows now ('' when empty). */
export interface DateSegment {
  ref: string;
  unit: DateUnit;
  value: string;
}

/** A native date, time or date-time field: a group with no ref of its own, and one ref per segment. */
export interface DateField {
  name: string;
  kind: DateFieldKind;
  region: Landmark[];
  segments: DateSegment[];
}

/** What `setDevice` reports: the viewport the page now has. */
export interface DeviceViewport {
  width: number;
  height: number;
  scale: number;
  mobile: boolean;
  /** Parts of the request the browser could not apply, in plain words. Absent when everything applied. */
  notes?: string[];
}

export interface SnapshotElement {
  ref: string;
  role: string;
  name?: string;
  /** The field's current value (text after the colon in the snapshot). Never part of identity or the signature. */
  value?: string;
  /** A combobox's or listbox's options, with the selected one(s) marked. */
  options?: ElementOption[];
  /** `disabled`, `checked`, `expanded`, `selected`. Never part of identity or the signature. */
  states?: ElementState[];
  /**
   * Landmark ancestors, outermost first. [] = in no landmark. undefined = the driver gave no ancestry.
   * Part of an element's identity (src/screens/identity.ts), never of the structural signature.
   */
  region?: Landmark[];
}

export interface A11ySnapshot {
  url: string;
  sig: string;
  /** In document order. */
  elements: SnapshotElement[];
  /**
   * Page text lines with their landmark region. Evidence for conditions only: never hashed
   * into `sig`, never stored in the screens library.
   */
  text?: TextLine[];
  /** The open `dialog` and `alertdialog` landmarks. */
  dialogs?: Landmark[];
  /** What the page announces, in document order. Data listed inside (options, cells), buttons and an alert that only repeats the page's title are not in it. Read by `ui/no-error-surface`; like `text`, never hashed or stored. */
  messages?: PageMessage[];
  /** Composite date and time fields with their segment refs. */
  dateFields?: DateField[];
  /** A modal dialog covers the page. `read`: what is behind it is in this snapshot too. `unread`: the browser does not show it (a `<dialog>` opened with `showModal`, or a page hidden behind an `aria-modal` box). */
  covered?: 'read' | 'unread';
}

// ---- Escape hatches and diagnostics (all optional driver capabilities) ----

/** A size-capped, secret-scrubbed result. `truncated` is true when it was cut to fit. */
export interface ScrubbedResult<T = unknown> {
  value: T;
  truncated: boolean;
}

/** What a `look`/`inspect` call can ask of one target (`@ref`, CSS selector, or `sel:<kind>:<value>`, see target-ref.ts). */
export type InspectWhat = 'value' | 'text' | 'html' | 'attr' | 'box' | 'styles' | 'count' | 'title' | 'url' | 'visible' | 'enabled' | 'checked';

export interface InspectQuery {
  what: InspectWhat;
  /** Required except for `title` and `url`. `count` takes a CSS selector. */
  target?: string;
  /** The attribute name (`attr`), or a comma-separated list of CSS properties (`styles`; default: a short common set). */
  name?: string;
}

/** One request the page made, from an allowlist of fields: no headers, no cookies. URLs are scrubbed. */
export interface NetworkEntry {
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
  /** Epoch ms the request started. */
  at?: number;
  /** Only with `bodies`: the request body, scrubbed and cut. */
  requestBody?: string;
  /** Only with `bodies` (first few entries only): the response body, scrubbed and cut. */
  responseBody?: string;
}

export interface NetworkReadOptions {
  /** Forget what was read, so the next read returns only newer requests ("since the last step"). */
  clear?: boolean;
  /** Only requests whose URL contains this text. */
  filter?: string;
  method?: string;
  /** `200`, `2xx` or `400-499`. */
  status?: string;
  /** Include request (and, for a few, response) bodies, scrubbed. Off by default. */
  bodies?: boolean;
  /** Keep the newest N (default 100). */
  limit?: number;
  /** Also ask every other open tab what it wrote. The browser is on each for a moment, and then back. For a run that lists its writes. */
  everyTab?: boolean;
}

/**
 * What the in-page request guard enforces (`src/medium/browser/request-guard.ts`). It judges every call the page makes to the app's own
 * origins BEFORE it leaves the browser, so a read-only browser blocks changes sent by unsafe methods, and a call that emails people or pays for a model never goes out.
 */
export interface RequestGuardSpec {
  /** The app's own origins: only requests to these are judged. Everything else (the identity provider, analytics) is never touched. */
  origins: string[];
  /** Refuse every POST, PUT, PATCH and DELETE to the app's /api/ (a read-only browser), and the start of any service worker, whose calls the guard can't see. */
  blockUnsafe: boolean;
  /** With `blockUnsafe`: refuse them on every path of those origins, not only under /api/ (the generic web adapter, which cannot know which paths write). */
  blockEveryPath?: boolean;
  /** With `blockUnsafe`: still send a GraphQL call with queries only (`medium/browser/known-reads.ts`). */
  letReads?: boolean;
  /** With `blockUnsafe`: still send these. A person said that they only read. `path`: a regex source over the call's path. */
  readCalls?: Array<{ method: string; path: string }>;
  /** Regex sources over the path of a call that may write even then (none today). */
  allowUnsafePaths: string[];
  /** tRPC procedures that are never sent (a procedure anywhere in a batch counts), each with the reason, unless a step allows them. */
  deniedProcedures: Array<{ proc: string; why: string }>;
  /** Regex sources over the path of a call that is never sent, each with the reason, unless a step allows it. */
  deniedPaths: Array<{ pattern: string; why: string }>;
  /**
   * The origins of an identity provider's hosted pages. A document on one of them is judged strictly, whatever the rest says: every unsafe
   * request to ANY origin and every form submit is refused, so a hosted sign-in page can be read and typed into but never sent. Absent = none.
   */
  identityOrigins?: string[];
  /**
   * The sites a sign-in recipe goes to besides the app's own: the identity provider's. What is sent to them is not judged. One that is in
   * `origins` too is freed only for its own pages, never of the deny list, and only until the sign-in is over. A page of theirs writes to the app only as the sign-in,
   * counted by the runner (`release(key, n)`), and nowhere else. Absent = none.
   */
  signInOrigins?: string[];
  /**
   * Of `origins`, those that the environment lists besides its apps' own and that the job's sign-in recipe doesn't name. A sign-in provider's put there by mistake is held to the app's rules, so
   * a call stopped on one says its site. Absent = none.
   */
  otherOrigins?: string[];
  /** The calls to the app that a person said are part of signing in (`contract/sign-in-calls.ts`). They pass during the sign-in only, uncounted. Absent = none. */
  signInCalls?: Array<{ method: string; path: string }>;
}

/** A call the in-page guard stopped before it left the browser. */
export interface BlockedWrite {
  method: string;
  /** Origin-relative, no query. */
  path: string;
  /** `read-only`: the browser may not write at all. `denied`: this call is on the deny list (email, paid model or speech). */
  reason: 'read-only' | 'denied';
  why: string;
  /** The site it was for, when that is not one of the app's own: one that the recipe doesn't name, which a page of the sign-in sent it to, or one of `otherOrigins`. */
  site?: string;
  /** The page made this call when it opened, before any action on it (nothing had been clicked, typed or submitted since it opened or changed route). */
  onOpen?: true;
}

/** What a browser's network guard has let go and stopped since it started, while a recipe signs in. */
export interface SignInWrites { sent: number; stopped: BlockedWrite[] }

export interface ConsoleRead {
  messages: Array<{ level: string; text: string }>;
  errors: Array<{ text: string }>;
}

/** Page storage with auth secrets removed: values under secret-looking keys and every cookie value are `[redacted]`. */
export interface StorageRead {
  local: Record<string, string>;
  session: Record<string, string>;
  cookies: Array<{ name: string; domain?: string; path?: string; httpOnly?: boolean; secure?: boolean; value: '[redacted]' }>;
}

export interface EmulationSettings {
  colorScheme?: 'light' | 'dark';
  reducedMotion?: boolean;
  /** `null` is not supported by agent-browser (0.45.1 has no way to clear it), and is reported as unsupported. */
  geolocation?: { latitude: number; longitude: number } | null;
  offline?: boolean;
}

export interface EmulationResult {
  applied: string[];
  /** Settings the browser could not apply, in plain words. */
  unsupported: string[];
}

/** A raw agent-browser command result. */
export type RawResult = ScrubbedResult;

/** A bounding box in viewport CSS px. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the browser reports for each ref when boxes are read: enough to check it is still the same element. */
export interface RefBox {
  role: string;
  name?: string;
  box: Box;
  /** The page does not show the element where its box says: it is scrolled out of its own pane, or something covers it. */
  hidden?: true;
}

/** Boxes for the refs of the last snapshot, with the viewport they are relative to. */
export interface ElementBoxes {
  viewport: { width: number; height: number };
  byRef: Record<string, RefBox>;
}

/** One element a layout probe reads: its role and name as the snapshot shows them, and which of the same role and name it is (0-based, document order). */
export interface LayoutProbeTarget {
  role: string;
  name?: string;
  ordinal: number;
}

/**
 * What the page says of one probed element. `box` is in document coordinates (CSS px, scroll added), so off-screen elements compare like the rest. `lines` is how many
 * lines its text wraps to. `found: false` means the page has no element the probe could tie to the snapshot's (its role and name did not match in the DOM).
 */
export interface LayoutFact {
  found: boolean;
  box?: Box;
  lines?: number;
  /** Why its place cannot be compared run to run (fixed, sticky or in a pane that scrolls on its own), in words. Its size is still good. */
  unstable?: string;
  /** Nobody can see it or click it: it, or what it is in, is fully transparent, and it lets every click through. */
  unseen?: true;
  /** Only with `unseen`: how many elements of its role and name the probe sees. It sees those of the page's own document, and none in a frame or a shadow root. */
  among?: number;
}

/** One viewport screenshot. */
export interface ScreenshotImage {
  bytes: Uint8Array;
  contentType: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
}

/** What a field says it is: a password field, one of another secret (a one-time code), or any other. */
export type FieldKind = 'password' | 'secret' | 'plain';

/** What the browser checks again in the same command as the typing of a secret. `password`: the value is a password; `seen`: a script saw that the field takes one, `asked`: the browser was asked, as no script sees the field. */
export interface TypingGuard { origins: readonly string[]; inFrame: boolean; password?: 'seen' | 'asked' }

export interface BrowserDriver {
  open(url: string): Promise<void>;
  /** Install an authenticated identity (cookies/storage/headers) before navigation. */
  applyAuth(state: BrowserAuthState): Promise<void>;
  /**
   * The page now. With `maxAgeMs`, a snapshot taken that recently, after the last command that could change the page, may be
   * handed back instead of reading again: a step that has just read the page (a settle, the start of a step) does not pay for the
   * same read twice. Without it the page is always read. A wait that polls never passes it.
   */
  snapshot(opts?: SnapshotOptions): Promise<A11ySnapshot>;
  dispatch(event: EngineEvent): Promise<void>;
  close(): Promise<void>;
  /** A fill or type whose payload is `{{secret.name}}` types that secret (`src/secrets/named-secrets.ts`). Absent: such a step is refused. Every driver wrapper must forward it. */
  typesNamedSecrets?: true;
  /** A step may use a mail's code or link (`{{inbox.code}}`, `{{inbox.link}}`): the same wall asks for it and uses it. Absent: such a step is refused. Every driver wrapper must forward it. */
  readsMail?: true;
  /**
   * Optional capability: true when `text` written in a step may not go into the browser because it holds, in any form, the value of one of this runner's saved secrets; with `into`
   * (a field's ref, for a `type` that adds to it), also when it would make one together with what that field holds now. Yes or no only, never which secret: the step refuses
   * with `TEXT_REFUSED`. Every driver wrapper must forward it.
   */
  refusesText?(text: string, into?: string): Promise<boolean>;
  /**
   * Optional capability: `dispatch` for a fill or type whose payload is a secret's value. It is kept out of the command log and out of the process list. Only the named-secrets wall calls
   * it, on the browser itself, so a wrapper does NOT forward it. With `guard`, the browser checks again, in the same command as the typing, that the page (and with `inFrame`
   * every frame on it) is on one of `origins`, and with `password` that the field is still a password field. It types nothing otherwise.
   */
  typePrivately?(event: EngineEvent, guard?: TypingGuard): Promise<void>;
  /**
   * Optional capability: makes the field an event is about to type in show dots, whatever type of field it is, from before the first key and for as long as the page keeps it. Only the
   * named-secrets wall calls it, on the browser itself, so a wrapper does NOT forward it. A field it could not reach is left as it was: the wall looks again before a picture is kept.
   * Answers what the field says it is. Undefined: it could not be told.
   */
  hideTyping?(event: EngineEvent): Promise<FieldKind | undefined>;
  /**
   * Optional capability: `open`, with headers that every later request to the address's own origin carries, and no request to another. Their values are kept out of the command log
   * and out of the process list. Only the opening of a protected preview calls it, on the browser itself, so a wrapper does NOT forward it: no step can reach it.
   */
  openWithHeaders?(url: string, headers: Readonly<Record<string, string>>): Promise<void>;
  /**
   * Optional capability (PW1): a signed-in session copied out of this browser and into it, and emptied from it. None of the sites' own script runs meanwhile, and no request reaches them.
   * `saveState` answers every cookie, and the local storage and IndexedDB of `sites`; it throws `CannotCopyState` when a site keeps something that can't be copied. `clearState` drops the same.
   * Only the sign-in calls them, on the browser itself, so a wrapper does NOT forward them: no step can reach them.
   */
  saveState?(sites: readonly string[]): Promise<SavedState>;
  loadState?(state: SavedState): Promise<void>;
  clearState?(sites: readonly string[]): Promise<void>;
  /**
   * Optional capability: a viewport screenshot of the current page. Evidence only;
   * callers treat a missing method or a failure as "no screenshot", never as a verdict.
   * Every driver wrapper must forward it.
   */
  screenshot?(): Promise<ScreenshotImage>;
  /**
   * Optional capability: the resolved (absolute) address a link/target would navigate to, read
   * WITHOUT clicking it, or undefined when it has no href. Live runs use it to refuse a click that
   * would load a page outside the environment. Every driver wrapper must forward it.
   */
  hrefOf?(ref: string): Promise<string | undefined>;
  /**
   * Optional capability: the bounding box of every element in the last snapshot (viewport CSS px), one call.
   * Evidence for screenshots only, never identity or a verdict. Callers treat a missing method or a
   * failure as "no boxes". Every driver wrapper must forward it.
   */
  elementBoxes?(): Promise<ElementBoxes>;
  /** Optional capability: the viewport the browser reports now. Every driver wrapper must forward it. */
  viewport?(): Promise<{ width: number; height: number; deviceScaleFactor: number }>;
  /**
   * Optional capability: the browser commands run since the last call, scrubbed, oldest first. A journey run keeps them as
   * the step's raw log. Every driver wrapper must forward it.
   */
  takeCommandLog?(): ReplayLogEntry[];
  /**
   * Optional capability (layout checks, LC-1): the box and the line count of the named elements, in ONE page call, off-screen elements included. Evidence for `layout` and
   * `size` checks only. One fact per target, in order; a failed read throws. Every driver wrapper must forward it.
   */
  layoutFacts?(targets: readonly LayoutProbeTarget[]): Promise<LayoutFact[]>;
  /**
   * Optional capability: the visual faults that the page's styles and images prove (`look/report.ts`), in ONE page call. Evidence only; a failed read throws. Every driver wrapper
   * must forward it.
   */
  look?(): Promise<LookReport>;
  /**
   * Optional capability: start watching console, page errors and network for ONE recorded step. Evidence only; a
   * failure is never a verdict. Every driver wrapper must forward it. It may also read the page in the same browser command,
   * so the `snapshot({ maxAgeMs })` that follows costs nothing.
   */
  beginObservation?(): Promise<void>;
  /**
   * Optional capability: stop watching and return what the step saw, ALREADY scrubbed to the allowlist
   * (src/replay/scrub.ts): no headers, post data, cookies or bodies, secrets redacted. Never throws.
   */
  endObservation?(): Promise<StepObservation>;
  /**
   * Optional capability (live authoring): emulate a device or set a viewport, and report the resulting viewport.
   * Applied BEFORE sign-in so the whole session has the device's user agent. Every driver wrapper must forward it.
   */
  setDevice?(device: DeviceSpec): Promise<DeviceViewport>;
  /**
   * Optional capability: set a native date, time or date-time field by focusing each of its
   * segments (by ref) and pressing its digits. `value` is `YYYY-MM-DD`, `HH:MM` or `YYYY-MM-DDTHH:MM`. The caller
   * re-reads the segments from the next snapshot and checks them. Every driver wrapper must forward it.
   */
  setDateField?(field: DateField, value: string): Promise<void>;
  /**
   * Optional capability: abort requests to these URL globs for the rest of the session.
   * `applied` is false when glob matching is unverified or failed, so the caller can report it instead of relying on it.
   * Every driver wrapper must forward it.
   */
  blockRoutes?(globs: string[]): Promise<{ applied: boolean }>;
  /**
   * Optional capability: install the in-page request guard, which refuses writes before they leave the browser: for the rest of the
   * session, in every page. `applied` is false when it could not be installed, so the caller can refuse to go on instead of relying on it.
   * Every driver wrapper must forward it.
   */
  guardRequests?(spec: RequestGuardSpec): Promise<{ applied: boolean }>;
  /**
   * Optional capability: how many writes may reach the app while a recipe signs in, all told, whoever sends them. The calls that a person said are part of signing in are not among them.
   * Undefined: no recipe is signing in, and nothing may. Until it is first told, that is so. Answers how many did reach it, and each write that was stopped. Every driver wrapper must forward it.
   */
  limitSignIn?(most: number | undefined): Promise<SignInWrites>;
  /**
   * Optional capability: lets the guard's deny list through (true) or holds it again (false), for one step that is explicitly
   * allowed to make such a call (`guards: {"denied-write": "off"}`). It never lifts a read-only browser. Every driver wrapper must forward it.
   */
  setDeniedAllowed?(allowed: boolean): Promise<void>;
  /**
   * Optional capability: run page JavaScript and return its JSON result, scrubbed and size-capped. A page
   * exception rejects with a scrubbed message. Every driver wrapper must forward it.
   */
  evalScript?(js: string): Promise<ScrubbedResult>;
  /**
   * Optional capability: run any agent-browser command except the refused ones (chat, connect, close, and
   * commands that touch files, other sessions, the profile or the session's identity), and return its JSON, scrubbed.
   * `argv` is the command without `--json` and `--session`. Rejects with a refusal naming the verb or flag.
   */
  raw?(argv: string[]): Promise<RawResult>;
  /** Optional capability: read one fact about a target without acting. */
  inspect?(query: InspectQuery): Promise<ScrubbedResult>;
  /** Optional capability: the requests the page made, newest last. */
  readNetwork?(opts?: NetworkReadOptions): Promise<{ requests: NetworkEntry[]; total: number }>;
  /** Optional capability: console messages and uncaught page errors, scrubbed. */
  readConsole?(opts?: { clear?: boolean }): Promise<ConsoleRead>;
  /** Optional capability: local storage, session storage and cookie names; auth secrets removed. */
  readStorage?(): Promise<StorageRead>;
  /** Optional capability: colour scheme, reduced motion, geolocation and offline mode, changeable mid-session. */
  setEmulation?(settings: EmulationSettings): Promise<EmulationResult>;
  /**
   * Optional capability: every open tab with its real address (not scrubbed), so the origin guard can find a
   * page a script or raw command opened off the environment. Every driver wrapper must forward it.
   */
  tabs?(): Promise<BrowserTab[]>;
  /** Optional capability: close one tab by id. The browser refuses to close the last one. */
  closeTab?(id: string): Promise<void>;
  /**
   * Optional capability: how the page's native dialogs are answered from now on (the dialog shim's policy for the current document): `"accept"`
   * accepts a confirm and a prompt, `{ accept: true, text }` answers a prompt with the text, `"dismiss"` or `undefined` dismisses both. An alert is always accepted and
   * a beforeunload always left. Every driver wrapper must forward it.
   */
  setDialogPolicy?(answer: DialogAnswer | undefined): Promise<void>;
  /**
   * Optional capability: whether the init script this browser was started with ran in the current page. `applied` is false when the page
   * has none (a reused session, a document the script could not run in), so the caller can refuse to go on. Every driver wrapper must forward it.
   * `applied` needs the browser's script version and every REQUIRED part (the request guard, the dialog shim); `missing` names the required parts that did not run. A part that only
   * measures and did not run is in `skipped`, and does not make `applied` false: the browser opens without it.
   */
  verifyInitScript?(): Promise<{ applied: boolean; version?: string; parts?: string[]; missing?: string[]; skipped?: string[] }>;
  /**
   * Optional capability: close the browser from outside, whatever it is doing: abort the commands in flight, run `close`, and kill the
   * browser's process tree when `close` does not answer. Afterwards the driver runs no command. Every driver wrapper must forward it.
   */
  forceClose?(reason?: ClosedReason): Promise<{ how: 'closed' | 'killed' | 'gone' | 'not_killed'; detail?: string }>;
  /**
   * Optional capability: whether this browser was closed from outside (the watchdog's kill, or `close_session` pre-empting a call), why, and how it ended (`how` is absent
   * while the close still runs; `not_killed` means something of the browser is still running). The owner of the browser reads it: a browser that was lost is closed through the
   * lost-browser path and keeps its slot while it may still be running. Every driver wrapper must forward it.
   */
  closedReason?(): { reason: ClosedReason; how?: 'closed' | 'killed' | 'gone' | 'not_killed' } | undefined;
  /** Optional capability: whether the page shows a bot check (a challenge the person would have to solve). Reads only. */
  detectBotCheck?(): Promise<BotCheckResult>;
  /**
   * Optional capability (lane M): several of Hoʻike's own fixed commands in ONE browser command: page programs (the measurement
   * bundle, a scroll), pauses and viewport screenshots, in order, each answering on its own. Starting a browser command costs about 200 ms, so a review
   * capture asks for its scroll, wait and screenshot together. It never navigates and runs only text Hoʻike wrote, so it is not reachable from a step.
   * Every driver wrapper must forward it.
   */
  reviewBatch?(commands: readonly ReviewCommand[], opts?: ReviewBatchOptions): Promise<ReviewCommandResult[]>;
  /**
   * Optional capability: every text a picture of the page shows, as the browser draws it, in the order of the document. It may hold a secret, so only the check that keeps such a
   * picture (`secrets/pictures.ts`) reads it, on the browser itself: no driver wrapper forwards it. Rejects when it can't be read.
   */
  shownText?(): Promise<string[]>;
  /**
   * Optional capability: which tab the browser is on, by its DevTools id, and the address of the browser's DevTools connection. `heard` is told now and whenever either changes, the
   * browser having started again included; undefined: it can't be told. `again` asks anew. Whoever has the address can do anything with the browser, so only the capture
   * (`capture/index.ts`) asks, on the browser itself: no driver wrapper forwards it. `drawing(true)` is told before a command that draws something of its own over the page (numbered
   * boxes, an outline), and `drawing(false)` once that is gone.
   */
  watchFront?(heard: (tab: { cdpUrl: string; targetId: string } | undefined) => void, drawing?: (on: boolean) => void): { again(): void; stop(): void };
}

/**
 * Why a browser was closed from outside: `close_session` pre-empted a call, or the watchdog gave up on a page that did not answer. `native_dialog_unhandled` is said only of a page
 * the runner saw a dialog of. `guard_lost`: the connection that watches what the browser sends ended (`medium/browser/network-guard.ts`), the browser's own end included.
 */
export type ClosedReason = 'cancelled_by_close' | 'native_dialog_unhandled' | 'page_not_answering' | 'guard_lost';

/** One command of a review batch. `eval` runs a page program and answers its JSON result (up to what the program itself bounds: the bundle's 256 KiB). */
export type ReviewCommand =
  /** `budgetMs`: the longest the program may take (the bundle's own time box and a margin); it sizes the batch's watchdog budget. A small program leaves it out. */
  | { kind: 'eval'; script: string; budgetMs?: number }
  | { kind: 'wait'; ms: number }
  | { kind: 'screenshot' };

export type ReviewCommandResult = { ok: true; value?: unknown; image?: ScreenshotImage } | { ok: false; error: string };

/**
 * What the capture may say about how long its batch may take. By default the stall allowance is the watchdog's own plus what the batch's commands
 * are for (`batchAllowanceMs`: its pauses, a screenshot each, a page program each), and the command's time limit is that plus the grace and a margin; the capture (lane M) owns the
 * number it wants and passes it here. `stallMs: 0` is "this batch is not watched" (an ordinary time limit still applies).
 */
export interface ReviewBatchOptions {
  /** How long the batch may be silent before the watchdog's out-of-band dismiss, in place of the default. 0 = never watched. */
  stallMs?: number;
  /** The command's time limit, in place of the default. */
  timeoutMs?: number;
}

/** One open browser tab. */
export interface BrowserTab {
  id: string;
  url: string;
  active: boolean;
}

/** A valid 1x1 PNG the FixtureDriver returns, so the whole screenshot pipeline is testable offline. */
export const FIXTURE_PNG: Uint8Array = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==',
    'base64',
  ),
);

export interface FixtureState {
  sig: string;
  url: string;
  /** `href` is what hrefOf() reports for the element; it is not part of the snapshot. */
  elements: Array<{
    ref: string;
    role: string;
    name?: string;
    href?: string;
    region?: Landmark[];
    box?: Box;
    value?: string;
    options?: ElementOption[];
    states?: ElementState[];
    /** How many lines its text wraps to, for layoutFacts (default 1). */
    lines?: number;
  }>;
  /** Live-authoring snapshot fields, passed through by FixtureDriver.snapshot(). */
  text?: TextLine[];
  dialogs?: Landmark[];
  messages?: PageMessage[];
  dateFields?: DateField[];
  /** The viewport elementBoxes() reports (default 1280x800). */
  viewport?: { width: number; height: number };
  /** Scripted observation for the step that ENDS in this state. Raw (HAR-shaped network entries may carry headers and postData: the scrubber must drop them). */
  console?: Array<{ type: string; text: string }>;
  pageErrors?: Array<{ text: string }>;
  network?: unknown[];
  /** Calls the in-page request guard refused on the way into this state, as the real driver reports them. */
  blockedWrites?: BlockedWrite[];
  /** Native dialogs the page raised on the way into this state and how the shim answered them, as the real driver reports them. */
  nativeDialogs?: NativeDialogRecord[];
  /** What look() answers. Absent: it fails, as on a page that could not be checked. */
  look?: LookReport;
}

export interface FixtureTransition {
  fromSig: string;
  eventKind: EngineEvent['kind'];
  targetRef?: string;
  toSig: string;
  onEnter?: () => void;
}

export interface FixtureSpec {
  start: string;
  states: FixtureState[];
  transitions: FixtureTransition[];
  /** Seeds `FixtureDriver.scripted`: canned answers for `evalScript` (key: the script) and `raw` (key: the argv joined by a space). */
  results?: Record<string, unknown>;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The segment values a date, time or date-time field shows for `value`: `YYYY-MM-DD`, `HH:MM`
 * (24-hour, converted to 12-hour when the field has an AM/PM segment) or `YYYY-MM-DDTHH:MM`. Throws on a malformed
 * value or one that does not fit the field's kind. Units the field does not show are left out.
 */
export function dateSegmentValues(field: Pick<DateField, 'kind' | 'segments'>, value: string): Partial<Record<DateUnit, string>> {
  const [datePart, timePart] = field.kind === 'datetime' ? value.split('T') : field.kind === 'date' ? [value, undefined] : [undefined, value];
  const out: Partial<Record<DateUnit, string>> = {};
  if (field.kind !== 'time') {
    const m = DATE_RE.exec(datePart ?? '');
    if (!m) throw new Error(`setDateField: '${value}' is not a ${field.kind === 'date' ? 'YYYY-MM-DD' : 'YYYY-MM-DDTHH:MM'} value`);
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const probe = new Date(Date.UTC(y, mo - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) throw new Error(`setDateField: '${datePart}' is not a real date`);
    out.year = m[1]!;
    out.month = m[2]!;
    out.day = m[3]!;
  }
  if (field.kind !== 'date') {
    const m = TIME_RE.exec(timePart ?? '');
    if (!m) throw new Error(`setDateField: '${value}' is not a ${field.kind === 'time' ? 'HH:MM' : 'YYYY-MM-DDTHH:MM'} value`);
    const hour = Number(m[1]);
    const twelve = field.segments.some((s) => s.unit === 'ampm');
    out.hour = twelve ? String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0') : m[1]!;
    out.minute = m[2]!;
    if (twelve) out.ampm = hour >= 12 ? 'PM' : 'AM';
  }
  return out;
}

export class FixtureDriver implements BrowserDriver {
  private currentSig: string;
  private readonly bySig: Map<string, FixtureState>;
  /** Working copy of each state's date fields, so setDateField never mutates the shared spec. */
  private readonly dateFieldsBySig = new Map<string, DateField[]>();
  /** Every device passed to setDevice, in order. A test reads it. */
  readonly deviceCalls: DeviceSpec[] = [];
  /** Every glob list passed to blockRoutes, in order. */
  readonly blockedRouteCalls: string[][] = [];
  private deviceViewport: DeviceViewport | undefined;

  constructor(private readonly spec: FixtureSpec) {
    this.currentSig = spec.start;
    this.bySig = new Map(spec.states.map((s) => [s.sig, s]));
    for (const st of spec.states) if (st.dateFields) this.dateFieldsBySig.set(st.sig, structuredClone(st.dateFields));
    for (const [k, v] of Object.entries(spec.results ?? {})) this.scripted.set(k, v);
  }

  /**
   * Opens the state whose address is `url` (the whole address, else its path and query), as a browser would, and the start
   * state when none matches. Save-point and resume tests rely on it: opening an address lands on that screen.
   */
  async open(url: string): Promise<void> {
    const pathOf = (u: string): string => {
      try {
        const p = new URL(u, 'http://fixture.invalid');
        return `${p.pathname}${p.search}`;
      } catch {
        return u;
      }
    };
    const exact = this.spec.states.find((s) => s.url === url);
    const wanted = pathOf(url);
    const byPath = exact ?? this.spec.states.find((s) => pathOf(s.url) === wanted);
    this.currentSig = byPath?.sig ?? this.spec.start;
  }

  async applyAuth(_state: BrowserAuthState): Promise<void> {
    /* in-memory driver has no cookie jar; auth is modeled via fixture states */
  }

  async snapshot(): Promise<A11ySnapshot> {
    const state = this.bySig.get(this.currentSig);
    if (!state) throw new Error(`FixtureDriver: unknown state '${this.currentSig}'`);
    const dateFields = this.dateFieldsBySig.get(state.sig);
    return {
      url: state.url,
      sig: state.sig,
      elements: state.elements.map(({ ref, role, name, region, value, options, states }) => ({
        ref,
        role,
        ...(name !== undefined ? { name } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(options !== undefined ? { options: options.map((o) => ({ ...o })) } : {}),
        ...(states !== undefined ? { states: [...states] } : {}),
      })),
      ...(state.text !== undefined ? { text: state.text.map((t) => ({ text: t.text, region: t.region.map((l) => ({ ...l })) })) } : {}),
      ...(state.dialogs !== undefined ? { dialogs: state.dialogs.map((l) => ({ ...l })) } : {}),
      ...(state.messages !== undefined ? { messages: state.messages.map((m) => ({ ...m })) } : {}),
      ...(dateFields !== undefined ? { dateFields: structuredClone(dateFields) } : {}),
    };
  }

  /** A field named for a password is a password field here. Of any other it can't tell. */
  async hideTyping(event: EngineEvent): Promise<FieldKind | undefined> {
    const field = (await this.snapshot()).elements.find((e) => e.ref === event.target?.ref);
    return /password/i.test(field?.name ?? '') ? 'password' : undefined;
  }

  async shownText(): Promise<string[]> {
    const { elements, text = [] } = await this.snapshot();
    return [...elements.flatMap((e) => [e.name ?? '', e.value ?? '']), ...text.map((t) => t.text)];
  }

  async setDevice(device: DeviceSpec): Promise<DeviceViewport> {
    this.deviceCalls.push(device);
    const named = typeof device === 'string' ? (NAMED_DEVICES as Record<string, (typeof NAMED_DEVICES)[keyof typeof NAMED_DEVICES] | undefined>)[device] : undefined;
    this.deviceViewport =
      typeof device === 'string'
        ? named
          ? { width: named.width, height: named.height, scale: named.scale, mobile: named.mobile }
          : { width: 390, height: 844, scale: 3, mobile: true } // any other device name: a phone-sized stand-in
        : { width: device.width, height: device.height, scale: device.scale ?? 1, mobile: device.mobile ?? false };
    return { ...this.deviceViewport };
  }

  async setDateField(field: DateField, value: string): Promise<void> {
    const fields = this.dateFieldsBySig.get(this.currentSig) ?? [];
    const first = field.segments[0]?.ref;
    const live = fields.find((f) => f.segments[0]?.ref === first) ?? fields.find((f) => f.name === field.name);
    if (!live) throw new Error(`FixtureDriver: no date field '${field.name}' in state '${this.currentSig}'`);
    const values = dateSegmentValues(live, value);
    for (const seg of live.segments) {
      const v = values[seg.unit];
      if (v !== undefined) seg.value = v;
    }
  }

  async blockRoutes(globs: string[]): Promise<{ applied: boolean }> {
    this.blockedRouteCalls.push([...globs]);
    return { applied: true };
  }

  /** Every spec passed to guardRequests, in order, and every setDeniedAllowed call. A test reads them. */
  readonly guardCalls: RequestGuardSpec[] = [];
  readonly deniedAllowedCalls: boolean[] = [];
  async guardRequests(spec: RequestGuardSpec): Promise<{ applied: boolean }> {
    this.guardCalls.push(structuredClone(spec));
    return { applied: true };
  }
  /** Every limit a sign-in set, in order. */
  readonly signInLimits: Array<number | undefined> = [];
  async limitSignIn(most: number | undefined): Promise<SignInWrites> {
    this.signInLimits.push(most);
    return { sent: 0, stopped: [] };
  }
  async setDeniedAllowed(allowed: boolean): Promise<void> {
    this.deniedAllowedCalls.push(allowed);
  }
  /** Every answer passed to setDialogPolicy, in order. A test reads it. */
  readonly dialogPolicyCalls: Array<DialogAnswer | undefined> = [];
  async setDialogPolicy(answer: DialogAnswer | undefined): Promise<void> {
    this.dialogPolicyCalls.push(answer === undefined || typeof answer === 'string' ? answer : { ...answer });
  }

  // ---- Test seams: record the call, answer from `scripted` (by script text, or command joined by a space), else null. ----
  readonly scriptCalls: string[] = [];
  readonly rawCalls: string[][] = [];
  /** Other open tabs a test wants the driver to report; the current page is always the active first tab. */
  readonly extraTabs: BrowserTab[] = [];
  readonly closedTabs: string[] = [];
  readonly inspectCalls: InspectQuery[] = [];
  readonly emulationCalls: EmulationSettings[] = [];
  /** Canned results for evalScript (key: the script) and raw (key: the argv joined by a space). */
  readonly scripted = new Map<string, unknown>();

  async evalScript(js: string): Promise<ScrubbedResult> {
    this.scriptCalls.push(js);
    return { value: this.scripted.get(js) ?? null, truncated: false };
  }

  async tabs(): Promise<BrowserTab[]> {
    return [{ id: 't1', url: (await this.snapshot()).url, active: true }, ...this.extraTabs.filter((t) => !this.closedTabs.includes(t.id))];
  }

  async closeTab(id: string): Promise<void> {
    this.closedTabs.push(id);
  }

  async raw(argv: string[]): Promise<RawResult> {
    this.rawCalls.push([...argv]);
    return { value: this.scripted.get(argv.join(' ')) ?? null, truncated: false };
  }

  async inspect(query: InspectQuery): Promise<ScrubbedResult> {
    this.inspectCalls.push({ ...query });
    return { value: this.scripted.get(`${query.what} ${query.target ?? ''}`.trim()) ?? null, truncated: false };
  }

  async readNetwork(_opts?: NetworkReadOptions): Promise<{ requests: NetworkEntry[]; total: number }> {
    const state = this.bySig.get(this.currentSig);
    const requests = scrubHar({ log: { entries: state?.network ?? [] } }, 0).map((r) => ({ method: r.method, url: r.url, ...(r.status !== undefined ? { status: r.status } : {}) }));
    return { requests, total: requests.length };
  }

  async readConsole(_opts?: { clear?: boolean }): Promise<ConsoleRead> {
    const state = this.bySig.get(this.currentSig);
    return {
      messages: scrubConsole(state?.console, undefined).map((c) => ({ level: c.level, text: c.text })),
      errors: (state?.pageErrors ?? []).map((e) => ({ text: e.text })),
    };
  }

  async readStorage(): Promise<StorageRead> {
    return { local: {}, session: {}, cookies: [] };
  }

  async setEmulation(settings: EmulationSettings): Promise<EmulationResult> {
    this.emulationCalls.push(structuredClone(settings));
    return { applied: Object.keys(settings), unsupported: [] };
  }

  async dispatch(event: EngineEvent): Promise<void> {
    const t = this.spec.transitions.find(
      (tr) =>
        tr.fromSig === this.currentSig &&
        tr.eventKind === event.kind &&
        (tr.targetRef === undefined || tr.targetRef === event.target?.ref),
    );
    if (!t) return; // no-op; runtime surfaces this as a ui-mismatch against the expected nextSig
    this.currentSig = t.toSig;
    t.onEnter?.();
  }

  async close(): Promise<void> {
    /* nothing to release for the in-memory driver */
  }

  async hrefOf(ref: string): Promise<string | undefined> {
    return this.bySig.get(this.currentSig)?.elements.find((e) => e.ref === ref)?.href;
  }

  private observeStart = Date.now();

  async beginObservation(): Promise<void> {
    this.observeStart = Date.now();
  }

  async viewport(): Promise<{ width: number; height: number; deviceScaleFactor: number }> {
    const state = this.bySig.get(this.currentSig)?.viewport;
    return { width: state?.width ?? this.deviceViewport?.width ?? 1280, height: state?.height ?? this.deviceViewport?.height ?? 800, deviceScaleFactor: this.deviceViewport?.scale ?? 1 };
  }

  async endObservation(): Promise<StepObservation> {
    const state = this.bySig.get(this.currentSig);
    const info = scrubConsoleInfo(state?.console);
    return {
      console: scrubConsole(state?.console, state?.pageErrors), network: scrubHar({ log: { entries: state?.network ?? [] } }, this.observeStart),
      ...(info.length > 0 ? { info } : {}),
      ...(state?.blockedWrites !== undefined && state.blockedWrites.length > 0 ? { blockedWrites: structuredClone(state.blockedWrites) } : {}),
      ...(state?.nativeDialogs !== undefined ? { dialogs: structuredClone(state.nativeDialogs) } : {}),
    };
  }

  async elementBoxes(): Promise<ElementBoxes> {
    const state = this.bySig.get(this.currentSig);
    const byRef: ElementBoxes['byRef'] = {};
    for (const e of state?.elements ?? []) {
      if (e.box) byRef[e.ref] = { role: e.role, ...(e.name !== undefined ? { name: e.name } : {}), box: e.box };
    }
    return { viewport: state?.viewport ?? (this.deviceViewport ? { width: this.deviceViewport.width, height: this.deviceViewport.height } : { width: 1280, height: 800 }), byRef };
  }

  async layoutFacts(targets: readonly LayoutProbeTarget[]): Promise<LayoutFact[]> {
    const els = this.bySig.get(this.currentSig)?.elements ?? [];
    return targets.map((t) => {
      const e = els.filter((x) => x.role === t.role && (x.name ?? '') === (t.name ?? ''))[t.ordinal];
      return e?.box ? { found: true, box: { ...e.box }, lines: e.lines ?? 1 } : { found: false };
    });
  }

  async look(): Promise<LookReport> {
    const look = this.bySig.get(this.currentSig)?.look;
    if (look === undefined) throw new Error('nothing is known of how this page looks');
    return structuredClone(look);
  }

  async screenshot(): Promise<ScreenshotImage> {
    return { bytes: FIXTURE_PNG, contentType: 'image/png', width: 1, height: 1 };
  }
}
