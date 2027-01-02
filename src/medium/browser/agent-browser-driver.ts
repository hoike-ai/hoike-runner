import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dateSegmentValues,
  type BrowserDriver, type A11ySnapshot, type Box, type ConsoleRead, type DateField, type DeviceViewport, type ElementBoxes, type LayoutFact, type LayoutProbeTarget, type EmulationResult,
  type BrowserTab, type EmulationSettings, type InspectQuery, type NetworkEntry, type NetworkReadOptions, type RawResult, type ScreenshotImage,
  type BlockedWrite, type RequestGuardSpec, type ReviewCommand, type ReviewCommandResult, type ScrubbedResult, type SnapshotOptions, type StorageRead,
} from '../../core/driver.js';
import type { DeviceSpec, DialogAnswer, NativeDialogRecord } from '../../control/types.js';
import { CUSTOM_DEVICE_LIMITS, NAMED_DEVICES } from '../../control/devices.js';
import type { EngineEvent } from '../../core/types.js';
import type { InitScriptEvent } from './init-script-part.js';
import type { BrowserAuthState } from '../../core/auth.js';
import { NoElementError, RunnerSaid } from '../../core/runner-said.js';
import type { ClosedReason, FieldKind, SignInWrites, TypingGuard } from '../../core/driver.js';
import { loadNow, type Load } from '../../core/load.js';
import { AgentBrowserCli, AgentBrowserError, AgentBrowserRefusedError, AgentBrowserTimeoutError, BrowserClosedError, DEFAULT_COMMAND_TIMEOUT_MS, SessionControl, StreamNotClosedError,VIEWPORT_PROBE, browserWords, originProbe,WATCHED_VERBS, assertRawAllowed, registerSessionControl, releaseSessionControl, type BatchItem, type CliRunner, type ReviewBatchOptions, type Watchdog } from './cli.js';
import { closeAndKill, runningDaemon, type CloseAndKillResult } from './session-kill.js';
import { BOT_CHECK_SCRIPT, parseBotCheck, type BotCheckResult } from '../../screens/bot-check.js';
import { viewportScript } from './box-probe.js';
import { isSafeMethod } from '../../contract/safety.js';
import { assembleInitScript, builtinInitParts, initSentinelScript, readSentinel, splitInitScriptLines, type AssembledInitScript, type ConsoleLine } from './init-script.js';
import { directExec, nativeAgentBrowser, openWithHeaders } from './direct.js';
import { dialogPolicyScript } from './dialog-shim.js';
import { parseTarget, selectorExpression } from './target-ref.js';
import { REDACTED, scrubKeyed, scrubMessage, scrubValue } from './scrub-output.js';
import { MODAL_BOX_SCRIPT, coveredBy, hasAlert, lonelyDialogs, parseSnapshot, type AgentSnapshotData } from './snapshot.js';
import { startNetworkGuard, type NetworkGuard } from './network-guard.js';
import type { SavedState } from '../../core/browser-state.js';
import { bringToFront } from './cdp.js';
import { clearState, readState, writeState } from './storage-state.js';
import { WHICH_PAGE, readShownText } from './shown-text.js';
import { allowDeniedScript, blockedKey, parseSentWrites, requestGuardScript, sentWritesScript, type KnownReadLine, type SentWrite } from './request-guard.js';
import type { ReplayRequest } from '../../replay/types.js';
import { PASSWORD_PROBES } from './focused-field.js';
import { HIDE_FOCUSED_SCRIPT } from '../../secrets/pictures.js';
import { eventToArgv, focusArgv } from './event-vocabulary.js';
import { runReviewBatch } from './review-batch.js';
import { layoutProbeScript, readLayoutFacts } from './layout-probe.js';
import { lookProbeScript } from '../../look/probe.js';
import { readLook, type LookReport } from '../../look/report.js';
import { cookieSetArgs, headersArgs } from './auth-apply.js';
import { harClient, redactText, scrubCommand, scrubConsole, scrubConsoleInfo, scrubHar, scrubUrl, type StepObservation } from '../../replay/scrub.js';
import type { ReplayLogEntry } from '../../replay/types.js';

/**
 * Drives Chrome through the agent-browser CLI. NOTE: ref-targeted dispatch
 * (click/type/hover/...) requires a prior snapshot() in the same session —
 * agent-browser only knows a ref after it has emitted it from a snapshot. The
 * engine runtime snapshots pre-state before dispatch, so this composes.
 */
/** How many commands are kept between two reads, so a session that never reads them stays bounded. */
const COMMAND_LOG_ENTRIES = 400;

/** Selects all the text of the focused field, through open shadow roots and same-site frames. `empty`: there is none. `no`: it is not a field whose text can be selected from here. */
const SELECT_ALL_SCRIPT = `(function () {
  var el = document.activeElement;
  try {
    for (;;) {
      if (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      else if (el && el.tagName === 'IFRAME' && el.contentDocument && el.contentDocument.activeElement) el = el.contentDocument.activeElement;
      else break;
    }
    if (!el) return 'no';
    if (el.isContentEditable) {
      if (el.textContent === '') return 'empty';
      el.ownerDocument.defaultView.getSelection().selectAllChildren(el);
      return 'selected';
    }
    if ((el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') || el.readOnly || el.disabled) return 'no';
    if (el.tagName === 'INPUT' && !/^(text|search|email|url|tel|password|number)$/.test(el.type)) return 'no';
    if (el.value === '' && !(el.validity && el.validity.badInput)) return 'empty';
    el.select();
    return 'selected';
  } catch (e) { return 'no'; }
})()`;

/** What a script's or a raw command's failure is told as: without secrets, and still of its type when its words are the runner's own. The words are read out of the JSON first: hiding a secret in it could break it, or join two lines. */
const scrubbed = (err: unknown): Error => (err instanceof AgentBrowserTimeoutError || err instanceof BrowserClosedError ? err : new Error(scrubMessage(browserWords(err instanceof Error ? err.message : String(err)))));

/** Every agent-browser command of this driver, scrubbed as it is noted: the raw step log of a journey run. */
class CommandLog {
  private entries: ReplayLogEntry[] = [];

  private add(args: readonly string[], exit: number, ms: number, batch: number): void {
    this.entries.push({ args: scrubCommand(args), exit, ms: Math.max(0, ms), ...(batch > 1 ? { batch } : {}) });
    if (this.entries.length > COMMAND_LOG_ENTRIES) this.entries.splice(0, this.entries.length - COMMAND_LOG_ENTRIES);
  }

  take(): ReplayLogEntry[] {
    const out = this.entries;
    this.entries = [];
    return out;
  }

  /** The same command line, noting what it sends. A command its policy refused was never sent, so it is not noted. */
  wrap(cli: CliRunner): CliRunner {
    const exitOf = (err: unknown): number => (err instanceof AgentBrowserTimeoutError || err instanceof BrowserClosedError ? -1 : 1);
    const many = (send: (commands: string[][]) => Promise<BatchItem[]>) => async (commands: string[][]): Promise<BatchItem[]> => {
      const at = Date.now();
      try {
        const items = await send(commands);
        const ms = Date.now() - at;
        items.forEach((item, i) => this.add(commands[i]!, item.ok ? 0 : 1, ms, commands.length));
        return items;
      } catch (err) {
        if (!(err instanceof AgentBrowserRefusedError)) for (const c of commands) this.add(c, exitOf(err), Date.now() - at, commands.length);
        throw err;
      }
    };
    const run = async <T>(args: string[]): Promise<T> => {
      const at = Date.now();
      try {
        const out = await cli.run<T>(args);
        this.add(args, 0, Date.now() - at, 1);
        return out;
      } catch (err) {
        if (!(err instanceof AgentBrowserRefusedError)) this.add(args, exitOf(err), Date.now() - at, 1);
        throw err;
      }
    };
    const batch = cli.batch ? (commands: string[][], opts?: { bail?: boolean }) => many((c) => cli.batch!(c, opts))(commands) : undefined;
    const reviewBatch = cli.reviewBatch ? (commands: string[][], opts?: ReviewBatchOptions) => many((c) => cli.reviewBatch!(c, opts))(commands) : undefined;
    // A proxy, not a new object: the command line keeps everything else it has, and has `batch` only when it had one.
    return new Proxy(cli, {
      get(target, prop): unknown {
        if (prop === 'run') return run;
        if (prop === 'batch') return batch;
        if (prop === 'reviewBatch') return reviewBatch;
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }
}

/** Whether the browser can be on another tab after this command, or be another browser: `open` starts one where there is none. */
const movesTab = (args: readonly string[]): boolean => (args[0] === 'tab' && args.length > 1) || args[0] === 'window' || args[0] === 'open' || args.includes('--new-tab');

/** How long the outline of `highlight` stays after the command has answered (agent-browser 0.45.1). */
const HIGHLIGHT_MS = 3_000;
/**
 * Whether agent-browser draws something of its own over the page for this command, and how long that stays once it has answered. Undefined: it draws nothing. The numbered boxes of
 * `screenshot --annotate` are gone by its answer.
 */
const drawsFor = (args: readonly string[]): number | undefined => (args[0] === 'highlight' ? HIGHLIGHT_MS : args[0] === 'screenshot' && args.includes('--annotate') ? 0 : undefined);

export class AgentBrowserDriver implements BrowserDriver {
  private readonly commands = new CommandLog();
  /** The typed command line without the log, for `typePrivately`. */
  private readonly unlogged: CliRunner;
  private readonly cli: CliRunner;
  /** Runs the escape hatch (page script, raw commands): a CLI with the `raw` policy, or `cli` itself in tests. */
  private readonly rawCli: CliRunner;
  /** The one command line that may install the in-page request guard (`addinitscript`); a typed step and a raw command cannot reach it. */
  private readonly guardCli: CliRunner | undefined;
  /** The colour scheme and reduced-motion flag last set: `set media` replaces both together. */
  private media: { scheme?: 'light' | 'dark'; reducedMotion: boolean } = { reducedMotion: false };
  /**
   * The last page read, and how many commands that could change the page had run by then. `snapshot({ maxAgeMs })` hands it back
   * while that count is the same and it is young enough. A page that changes by itself is covered by the age alone.
   */
  private changes = 0;
  /** `changes` when a step's end last read a native dialog of the page. */
  private dialogAt: number | undefined;
  private lastRead: { snap: A11ySnapshot; at: number; changes: number } | undefined;

  /** Runs after the browser closes: removes the init script's file. */
  private readonly onClosed: (() => Promise<void>) | undefined;
  /** The init script this browser was started with: its version, the parts in it and the console markers they write with. Absent: only the default markers are read. */
  private readonly init: AssembledInitScript | undefined;
  /** The console markers read back from the page's console: the init script's, else the built-in parts'. */
  private readonly lines: readonly ConsoleLine[];
  /** Shared by this driver's command lines: set once the browser was closed on purpose, after which no command runs. */
  private readonly control: SessionControl | undefined;
  /** Closes the browser from outside: `close`, then a kill of its process tree. Absent: `forceClose` is not offered. */
  private readonly killer: ((reason: ClosedReason, atOnce?: boolean) => Promise<CloseAndKillResult>) | undefined;
  private forced: Promise<CloseAndKillResult> | undefined;
  /** How the last forced close ended, once it has: the owner reads it through `closedReason`. */
  private forcedHow: CloseAndKillResult['how'] | undefined;

  private readonly connectWall: (() => Promise<NetworkGuard>) | undefined;
  private wall: Promise<NetworkGuard | undefined> | undefined;
  /** The same, once it is there. */
  private wallNow: NetworkGuard | undefined;

  /** The wall, connected the first time it is asked for. Undefined: it could not be, and `guardRequests` then refuses the browser. */
  private theWall(): Promise<NetworkGuard | undefined> {
    return this.wall ??= this.raiseWall().catch(() => undefined);
  }

  private async raiseWall(): Promise<NetworkGuard> {
    // Read before the wall is connected: a daemon that dies meanwhile is then found to be another one.
    const daemon = await this.daemonNow?.();
    if (this.daemonNow !== undefined && daemon === undefined) throw new Error('the process of agent-browser could not be found');
    const wall = await this.connectWall!();
    this.daemon = daemon;
    return this.wallNow = wall;
  }

  /** The process id of agent-browser's daemon, asked before each command. Absent: a unit test's driver. */
  private readonly daemonNow: (() => Promise<number | undefined>) | undefined;
  /** The daemon whose Chrome the wall is at. */
  private daemon: number | undefined;
  /** The end of a Chrome that outlived its daemon. */
  private orphan: Promise<boolean> | undefined;

  /**
   * A daemon that died alone leaves its Chrome, which still answers the wall, and the next command gets a new daemon with a new Chrome: no wall there, and the stream port open. So the old
   * Chrome is ended and the browser is lost, as when Chrome itself dies.
   */
  private async checkDaemon(): Promise<void> {
    const wall = this.wallNow;
    if (this.daemonNow === undefined || wall === undefined) return;
    const now = await this.daemonNow();
    if (now === this.daemon || this.wallNow !== wall) return; // another command may have found it meanwhile
    this.orphan = wall.end();
    this.wallLost(true);
  }

  /** The wall is up, so no command may start a browser by itself. */
  get walled(): boolean { return this.wallNow !== undefined; }

  /** How many commands are on their way to the browser, or in it. */
  private running = 0;
  /**
   * Whether a command could still give this read-only browser a new Chrome as it is closed. agent-browser starts one for any command that finds none, and that one has no wall: a page it opens writes.
   * So then the daemon goes first and its Chrome with it, and the wall stands until both are gone.
   */
  private mustEndAtOnce(): boolean { return this.running > 0 && this.wallNow?.armed === true; }

  /** The browser died, and with it the wall. Kept until the wall is up again. */
  private lost = false;
  private raising: Promise<void> | undefined;
  private streamClosed = false;
  /** What the browser was last held to, and the addresses that were blocked in it. */
  private heldTo: RequestGuardSpec | undefined;
  private readonly routed = new Set<string>();

  /**
   * The wall's connection ended, and the browser's process with it. The session is over, unless the browser had died by itself: that took its pages with it, and the wall goes up
   * again before the next command.
   */
  wallLost(died: boolean): void {
    this.wall = undefined;
    this.wallNow = undefined;
    if (died) this.lost = true;
    else void this.forceClose?.('guard_lost');
  }

  /**
   * One command, behind the wall. agent-browser starts a new Chrome by itself when the one it had is gone, whatever the command, and that one has no wall. So before each command the
   * wall is asked for an answer, which a browser that died a moment ago does not give, and is put up again first where it is lost.
   */
  private async through<T>(send: () => Promise<T>): Promise<T> {
    this.running++;
    try { return await this.held(send); } finally { this.running--; }
  }

  private async held<T>(send: () => Promise<T>): Promise<T> {
    if (this.control?.closed === undefined) {
      await this.wallNow?.answers();
      await this.checkDaemon();
      await this.raiseIfLost();
    }
    const wall = this.wallNow;
    const sent = send();
    if (wall !== undefined) {
      const failed = await sent.then(() => false, () => true);
      if (await this.replacedSince(wall) && !failed) throw new AgentBrowserError('the browser went away while this command ran, and another took its place');
    }
    return sent;
  }

  /** A command that comes while the wall goes up waits for it too. */
  private async raiseIfLost(): Promise<void> {
    if (this.lost || this.raising !== undefined) await (this.raising ??= this.wallAgain().finally(() => { this.raising = undefined; }));
  }

  /**
   * Whether the browser was replaced while a command ran. It may be: the daemon can die between the look at it and the command, and the command line then starts another, with a Chrome that
   * has no wall. That one may be left alone for long after this command, so the wall goes up in it now. What the command did was done with none of the session's pages.
   */
  private async replacedSince(wall: NetworkGuard): Promise<boolean> {
    if (this.control?.closed !== undefined) return false;
    if (this.wallNow === wall) {
      if (this.daemonNow === undefined || await this.daemonNow() === undefined) return false; // none runs, so none is without a wall: the next command sees to it
      await this.checkDaemon();
      if (this.wallNow === wall) return false;
    }
    await this.raiseIfLost();
    return true;
  }

  /** The same command line, each command of it by `through`. */
  private behindWall(cli: CliRunner): CliRunner {
    if (this.connectWall === undefined && this.watchFront === undefined) return cli;
    return new Proxy(cli, {
      get: (target, prop): unknown => {
        const value = Reflect.get(target, prop) as unknown;
        if (typeof value !== 'function') return value;
        const call = (value as (...a: unknown[]) => Promise<unknown>).bind(target);
        if (prop === 'run') return (args: string[]) => (args[0] === 'close' ? call(args) : this.through(() => this.drawn([args], () => call(args))).finally(() => { if (movesTab(args)) this.tellFront?.(); }));
        return prop === 'batch' || prop === 'reviewBatch'
          ? (...a: unknown[]) => this.through(() => this.drawn(a[0] as string[][], () => call(...a))).finally(() => { if ((a[0] as string[][]).some(movesTab)) this.tellFront?.(); })
          : call;
      },
    });
  }

  /** How many commands have something drawn over the page now. */
  private drawings = 0;
  /** Tells whoever films the page that something of ours is drawn over it, or no longer. Absent: nobody does. */
  private tellDrawing: ((on: boolean) => void) | undefined;

  /** Sends commands, and says so for as long as what they draw over the page is there. */
  private async drawn<T>(commands: readonly string[][], send: () => Promise<T>): Promise<T> {
    const stays = commands.map(drawsFor).filter((ms) => ms !== undefined);
    if (stays.length === 0) return send();
    if (++this.drawings === 1) this.tellDrawing?.(true);
    const gone = (): void => { if (--this.drawings === 0) this.tellDrawing?.(false); };
    try { return await send(); } finally {
      const ms = Math.max(...stays);
      if (ms === 0) gone();
      else setTimeout(gone, ms).unref();
    }
  }

  /** After the browser died: the one that takes its place is held as the last one was, before it opens anything of the app's. */
  private async wallAgain(): Promise<void> {
    const { cli, guardCli } = this.bare;
    this.lost = false; // it can be lost again meanwhile
    let port: StreamNotClosedError | undefined;
    const { orphan } = this;
    this.orphan = undefined;
    const held = async (): Promise<boolean> => {
      if (orphan !== undefined && !await orphan) return false;
      await cli.run(['open', 'about:blank']);
      // The new Chrome may have a new daemon, which has its stream port open again.
      await cli.closeStream?.();
      const wall = await this.theWall();
      if (wall === undefined) return false;
      if (this.heldTo !== undefined) {
        const page = await guardCli?.run<{ result?: unknown } | null>(['eval', requestGuardScript(this.heldTo)]);
        if (page?.result !== 'updated' || !await wall.arm(this.heldTo)) return false;
      }
      for (const pattern of this.routed) await cli.run(['network', 'route', pattern, '--abort']);
      return true;
    };
    const up = await held().catch((err: unknown) => { if (err instanceof StreamNotClosedError) port = err; return false; });
    if (!up || this.lost) {
      await this.forceClose?.('guard_lost');
      throw port ?? new BrowserClosedError('guard_lost');
    }
    this.tellFront?.();
  }

  /** The command lines as they were given: only what puts the wall up goes by them. */
  private readonly bare: { cli: CliRunner; guardCli: CliRunner | undefined };

  constructor(opts: {
    cli: CliRunner; rawCli?: CliRunner; guardCli?: CliRunner; onClosed?: () => Promise<void>;
    initScript?: AssembledInitScript; control?: SessionControl; killer?: (reason: ClosedReason, atOnce?: boolean) => Promise<CloseAndKillResult>;
    /** Opens an address with headers, past the command line and so past its log and the process list. */
    headerOpener?: (url: string, headers: Readonly<Record<string, string>>) => Promise<void>;
    /** Connects the wall at the browser's network layer (`network-guard.ts`), once the browser runs. Absent: there is only the in-page guard (a unit test's driver). */
    networkGuard?: () => Promise<NetworkGuard>;
    /** The process id of the running daemon (`runningDaemon`), or undefined when there is none. */
    daemon?: () => Promise<number | undefined>;
    /** Every text a picture of the page shows (`shown-text.ts`), read past the command line and so past its log. */
    textReader?: () => Promise<string[]>;
    /** Brings a tab to the front (`cdp.ts`). */
    toFront?: (targetId: string) => Promise<void>;
    /** The address of the browser's DevTools connection. */
    cdpUrl?: () => Promise<string>;
    /** Copies a signed-in session (`storage-state.ts`), past the command line and so past its log and the process list. */
    state?: { read(sites: readonly string[]): Promise<SavedState>; write(state: SavedState): Promise<void>; clear(sites: readonly string[]): Promise<void> };
  }) {
    this.toFront = opts.toFront;
    const { cdpUrl } = opts;
    if (cdpUrl !== undefined) this.watchFront = (heard, drawing) => this.watch(cdpUrl, heard, drawing);
    this.connectWall = opts.networkGuard;
    this.daemonNow = opts.daemon;
    if (opts.networkGuard !== undefined) {
      this.limitSignIn = (most) => this.through(async () => {
        const wall = await this.theWall();
        if (wall === undefined) throw new Error('what the browser sends could not be watched');
        return wall.limitSignIn(most);
      });
    }
    this.control = opts.control;
    this.bare = { cli: opts.cli, guardCli: opts.guardCli };
    const { textReader } = opts;
    if (textReader !== undefined) this.shownText = () => this.through(textReader);
    const { state } = opts;
    if (state !== undefined) {
      const changing = async (send: () => Promise<void>): Promise<void> => {
        this.pageMayHaveChanged();
        try { await this.through(send); } finally { this.pageMayHaveChanged(); }
      };
      this.saveState = (sites) => this.through(() => state.read(sites));
      this.loadState = (saved) => changing(() => state.write(saved));
      this.clearState = (sites) => changing(() => state.clear(sites));
    }
    const { headerOpener } = opts;
    if (headerOpener !== undefined) {
      this.openWithHeaders = async (url, headers) => {
        this.pageMayHaveChanged();
        try { await this.through(() => headerOpener(url, headers)); } finally { this.pageMayHaveChanged(); }
      };
    }
    this.unlogged = this.behindWall(opts.cli);
    this.cli = this.commands.wrap(this.unlogged);
    this.rawCli = opts.rawCli !== undefined ? this.commands.wrap(this.behindWall(opts.rawCli)) : this.cli;
    this.guardCli = opts.guardCli !== undefined ? this.commands.wrap(this.behindWall(opts.guardCli)) : undefined;
    this.onClosed = opts.onClosed;
    this.init = opts.initScript;
    this.lines = opts.initScript?.lines ?? DEFAULT_LINES;
    this.killer = opts.killer;
    if (opts.killer !== undefined) this.forceClose = (reason = 'cancelled_by_close') => this.forceCloseNow(reason);
  }

  private readonly toFront: ((targetId: string) => Promise<void>) | undefined;

  /**
   * Before a picture. A tab that a page opened stands in front of the one the browser is on, and Chrome draws nothing new for a page that is behind: a picture of it is waited for
   * until the time is up (0.45.1). Not by agent-browser's own `tab t1`, which forgets every ref. A tab that can't be brought there is left to the picture to tell of.
   */
  private async inFront(): Promise<void> {
    if (this.toFront === undefined) return;
    const tabs = (await this.unlogged.run<{ tabs?: Array<{ active?: unknown; targetId?: unknown }> } | null>(['tab']).catch(() => null))?.tabs;
    if (!Array.isArray(tabs) || tabs.length < 2) return;
    const here = tabs.find((t) => t.active === true)?.targetId;
    if (typeof here === 'string') await this.toFront(here).catch(() => undefined);
  }

  /** Present only when the driver knows its browser's address (`createAgentBrowserDriver`). See BrowserDriver.watchFront. */
  watchFront?: (heard: (tab: { cdpUrl: string; targetId: string } | undefined) => void, drawing?: (on: boolean) => void) => { again(): void; stop(): void };
  /** Asks which tab is in front and tells whoever watches. Absent: nobody does, and no command costs more for it. */
  private tellFront: (() => void) | undefined;

  private watch(cdpUrl: () => Promise<string>, heard: (tab: { cdpUrl: string; targetId: string } | undefined) => void, drawing?: (on: boolean) => void): { again(): void; stop(): void } {
    let asked = 0;
    const again = (): void => {
      const ask = ++asked;
      // Not by `unlogged`, which would tell again of this very command.
      const now = this.through(async () => {
        const tabs = (await this.bare.cli.run<{ tabs?: unknown } | null>(['tab']))?.tabs;
        const targetId = Array.isArray(tabs) ? (tabs as Array<{ active?: unknown; targetId?: unknown }>).find((t) => t.active === true)?.targetId : undefined;
        return typeof targetId === 'string' ? { cdpUrl: await cdpUrl(), targetId } : undefined;
      });
      // Only the newest answer counts.
      void now.catch(() => undefined).then((tab) => { if (ask === asked && this.tellFront === again) heard(tab); });
    };
    this.tellFront = again;
    this.tellDrawing = drawing;
    if (this.drawings > 0) drawing?.(true);
    again();
    return { again, stop: () => { if (this.tellFront === again) { this.tellFront = undefined; this.tellDrawing = undefined; } } };
  }

  /** Present only when the driver can reach its browser beside the command line (`createAgentBrowserDriver`). See BrowserDriver.shownText. */
  shownText?: () => Promise<string[]>;
  limitSignIn?: (most: number | undefined) => Promise<SignInWrites>;

  /** Present only when the driver was given a way to kill its browser (`createAgentBrowserDriver` gives one). See BrowserDriver.forceClose. */
  forceClose?: (reason?: ClosedReason) => Promise<{ how: 'closed' | 'killed' | 'gone' | 'not_killed'; detail?: string }>;

  private forceCloseNow(reason: ClosedReason): Promise<CloseAndKillResult> {
    // Once, whoever asks first: the watchdog and `close_session` can both want it. A close that left something running (`not_killed`) is tried again when asked again.
    if (this.forced !== undefined && this.forcedHow !== 'not_killed') return this.forced;
    this.forcedHow = undefined;
    const attempt = (async (): Promise<CloseAndKillResult> => {
      this.pageMayHaveChanged();
      const atOnce = this.mustEndAtOnce();
      this.control?.shutDown(reason);
      const wall = this.wallNow;
      if (wall !== undefined && !atOnce) await wall.ending();
      let result: CloseAndKillResult;
      try {
        result = await this.killer!(reason, atOnce);
      } catch (err) {
        result = { how: 'not_killed', killed: [], detail: err instanceof Error ? err.message : String(err) };
      }
      wall?.release(); // only now: a page writes until its browser has ended
      this.forcedHow = result.how;
      await this.onClosed?.().catch(() => undefined);
      return result;
    })();
    this.forced = attempt;
    return attempt;
  }

  /**
   * Whether this browser was closed from outside (the watchdog's kill, or `close_session` pre-empting a call), and why. The owner reads it to learn that the browser is gone
   * without having been told by a call: the session is then closed with nothing run in it, and its slot is kept while `how` is `not_killed`.
   * `how` is absent while the close is still running.
   */
  closedReason(): { reason: ClosedReason; how?: CloseAndKillResult['how'] } | undefined {
    const closed = this.control?.closed;
    if (closed === undefined) return undefined;
    return { reason: closed.reason, ...(this.forcedHow !== undefined ? { how: this.forcedHow } : {}) };
  }

  /** Whether the shim reported a native dialog of the page as it is now: nothing has changed the page since the report was read. */
  sawDialog(): boolean {
    return this.dialogAt === this.changes;
  }

  /** A command that can change the page has run: no earlier read may be reused. */
  private pageMayHaveChanged(): void {
    this.changes++;
  }

  /**
   * Several commands in one agent-browser process when the CLI can (about 220 ms for the process and a few ms per command),
   * else one after the other. Each command answers on its own; `bail` stops at the first failure.
   */
  private async runMany(commands: string[][], opts: { bail?: boolean } = {}): Promise<BatchItem[]> {
    if (this.cli.batch) return this.cli.batch(commands, opts);
    const out: BatchItem[] = [];
    for (const c of commands) {
      try {
        out.push({ ok: true, data: await this.cli.run(c) });
      } catch (err) {
        out.push({ ok: false, error: err instanceof Error ? err.message : String(err) });
        if (opts.bail === true) break;
      }
    }
    return out;
  }

  async open(url: string): Promise<void> {
    this.pageMayHaveChanged();
    try {
      await this.cli.run(['open', url]);
      // The first open starts Chrome, and agent-browser opens its stream port with it (`StreamNotClosedError`). Here, so no caller of `open` can forget.
      if (!this.streamClosed) {
        await this.bare.cli.closeStream?.();
        this.streamClosed = true;
      }
      // The first page is the blank one: every tab, frame and worker after it is met before it runs.
      if (this.connectWall !== undefined) await this.theWall();
    } finally {
      this.pageMayHaveChanged();
    }
  }

  /** Present only when the driver can reach its browser without the command line (`createAgentBrowserDriver`). See BrowserDriver.openWithHeaders. */
  openWithHeaders?: (url: string, headers: Readonly<Record<string, string>>) => Promise<void>;

  /** These three are present only when the driver can reach its browser beside the command line (`createAgentBrowserDriver`). See BrowserDriver.saveState and `storage-state.ts`. */
  saveState?: (sites: readonly string[]) => Promise<SavedState>;
  loadState?: (state: SavedState) => Promise<void>;
  clearState?: (sites: readonly string[]) => Promise<void>;

  async applyAuth(state: BrowserAuthState): Promise<void> {
    this.pageMayHaveChanged();
    for (const cookie of state.cookies) {
      await this.cli.run(cookieSetArgs(cookie));
    }
    if (state.headers && Object.keys(state.headers).length > 0) {
      await this.cli.run(headersArgs(state.headers));
    }
  }

  /** The page's address: the snapshot's own `origin` (it is the whole current address, hash and pushState included), else `get url`. */
  private async addressOf(origin: unknown): Promise<string> {
    const own = absoluteAddress(origin);
    if (own !== undefined) return own;
    return (await this.cli.run<{ url: string }>(['get', 'url'])).url;
  }

  /**
   * The page as `data` has it. Where that is a dialog alone, the whole page is read again and taken in its place: agent-browser (0.45.1) leaves out what is behind an `aria-modal` box unless
   * it is asked for by a selector, and a check that a text is there, or is not, is about the page.
   */
  private async read(first: AgentSnapshotData): Promise<A11ySnapshot> {
    const changes = this.changes;
    let data = first;
    let covered: A11ySnapshot['covered'];
    const before = typeof first?.snapshot === 'string' ? lonelyDialogs(first.snapshot) : 0;
    if (before > 0) {
      const whole = await this.cli.run<AgentSnapshotData>(['snapshot', '-s', 'html']);
      const after = lonelyDialogs(whole.snapshot);
      const modal = after === 0 ? undefined : (await (this.guardCli ?? this.rawCli).run<{ result?: unknown } | null>(['eval', MODAL_BOX_SCRIPT]).catch(() => null))?.result;
      covered = coveredBy(before, after, modal);
      data = { ...whole, origin: whole.origin ?? first.origin };
    }
    const address = await this.addressOf((data as { origin?: unknown } | null)?.origin);
    // An alert may only announce the title of the page that was opened. Without the title it is read as any other.
    const title = typeof data?.snapshot === 'string' && hasAlert(data.snapshot) ? (await this.cli.run<{ title?: unknown } | null>(['get', 'title']).catch(() => null))?.title : undefined;
    const snap: A11ySnapshot = { ...parseSnapshot(data, address, typeof title === 'string' ? title : ''), ...(covered !== undefined ? { covered } : {}) };
    this.lastRead = { snap, at: Date.now(), changes };
    return snap;
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<A11ySnapshot> {
    const last = this.lastRead;
    if (opts.maxAgeMs !== undefined && last !== undefined && last.changes === this.changes && Date.now() - last.at <= opts.maxAgeMs) return last.snap;
    // A plain `snapshot`, not `-c`: the plain tree is the one with everything (see parseSnapshot). The refs map is the same.
    // A page that moves on by itself while it is read is an error (0.45.1): the one it moved to is read then.
    for (let again = 0; ; again++) {
      try { return await this.read(await this.cli.run<AgentSnapshotData>(['snapshot'])); } catch (err) {
        if (again >= 5 || !(err instanceof Error) || !/The document changed while the snapshot was being captured/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  async dispatch(event: EngineEvent): Promise<void> {
    this.pageMayHaveChanged();
    try {
      if (event.kind === 'fill' && String(event.payload ?? '') === '' && await this.clearByKey(event)) return;
      await this.cli.run(eventToArgv(event));
    } finally {
      this.pageMayHaveChanged();
    }
  }

  /**
   * Empties a field as a person does: focus, select all, Backspace. agent-browser's own `fill` with nothing to type (0.45.1) only sets the value by script, and an app that
   * keeps the value itself (React) then sees no change. False where the text could not be selected (a field in another site's frame): the caller fills as before.
   */
  private async clearByKey(event: EngineEvent): Promise<boolean> {
    if (this.guardCli === undefined) return false;
    await this.cli.run(focusArgv(event));
    const answer = (await this.guardCli.run<{ result?: unknown } | null>(['eval', SELECT_ALL_SCRIPT]))?.result;
    if (answer === 'selected') await this.cli.run(['press', 'Backspace']);
    return answer === 'selected' || answer === 'empty';
  }

  /** A command's arguments are in the machine's process list for anyone to read. A batch takes its commands on standard input, so a secret goes that way, and not into the log. */
  /**
   * With `guard`, the origin check (`originProbe`) runs first in the same batch, which stops at a failure: the page cannot move between the check and the typing by more than that. For a
   * password, so does the check that the field takes one (`PASSWORD_PROBES`), on the field that is typed in: it gets the focus again first.
   */
  async typePrivately(event: EngineEvent, guard?: TypingGuard): Promise<void> {
    this.pageMayHaveChanged();
    try {
      const argv = eventToArgv(event);
      if (this.unlogged.batch === undefined) throw new RunnerSaid('this browser cannot type a secret');
      if (guard !== undefined) {
        const field = guard.password === undefined ? [] : [...(event.target !== undefined ? [focusArgv(event)] : []), ['eval', PASSWORD_PROBES[guard.password]]];
        const answers = await this.unlogged.batch([['eval', originProbe(guard.origins, guard.inFrame)], ...field, argv], { bail: true });
        const [check, answer] = [answers[0], answers[field.length + 1]];
        if (check?.ok === true && field.length > 0 && answers[field.length]?.ok !== true) throw new RunnerSaid('the secret was not typed: it is named as a password, and the field isn’t a password field any more');
        if (check?.ok !== true) throw new RunnerSaid(`the secret was not typed: the page moved to a site it is not for${guard.inFrame ? ', or the field is in a frame on another site' : ''}`);
        if (answer?.ok !== true) throw new AgentBrowserError(answer?.ok === false ? answer.error : 'no answer');
        return;
      }
      const [answer] = await this.unlogged.batch([argv]);
      if (answer?.ok !== true) throw new AgentBrowserError(answer?.error ?? 'no answer');
    } finally {
      this.pageMayHaveChanged();
    }
  }

  async hideTyping(event: EngineEvent): Promise<FieldKind | undefined> {
    if (this.guardCli === undefined) return undefined;
    this.pageMayHaveChanged();
    if (event.target !== undefined) await this.cli.run(focusArgv(event)); // typing puts the focus there anyway
    const said = (await this.guardCli.run<{ result?: unknown } | null>(['eval', HIDE_FOCUSED_SCRIPT]))?.result;
    return said === 'password' || said === 'secret' || said === 'plain' ? said : undefined;
  }

  async close(): Promise<void> {
    this.pageMayHaveChanged();
    // A browser that was closed on purpose has no daemon: `close` would start one just to close it.
    if (this.control?.closed !== undefined) {
      await this.forced?.catch(() => undefined);
      await this.onClosed?.().catch(() => undefined);
      return;
    }
    if (this.forceClose !== undefined && this.mustEndAtOnce()) { await this.forceClose('cancelled_by_close'); return; }
    const wall = this.wallNow;
    if (wall !== undefined) await wall.ending();
    try {
      await this.cli.run(['close']);
    } finally {
      wall?.release(); // only now: a page writes until its browser has ended
      await this.onClosed?.().catch(() => undefined);
    }
  }

  /**
   * Emulate a device: any agent-browser device name (`set device "iPhone 15"`: viewport, scale, mobile flag, user
   * agent and touch: it is that phone's size in Chrome, with touch, and never the phone's own browser), or a plain viewport (`set viewport w h scale`, also used for Desktop and custom sizes). Call it BEFORE
   * sign-in so the whole session has the device's user agent; it may also be called again mid-session. An unknown name
   * is refused by agent-browser, with the list of supported names in its message. A custom size's `mobile`, `touch`
   * and `userAgent` cannot be set on 0.45.1 (a named device carries all three): `userAgent` is applied as a request
   * header, and whatever could not be applied is listed in `notes`. Returns the viewport the browser reports.
   */
  async setDevice(device: DeviceSpec): Promise<DeviceViewport> {
    let want: DeviceViewport | undefined;
    let argv: string[];
    const notes: string[] = [];
    let userAgent: string | undefined;
    if (typeof device === 'string') {
      if (device.trim() === '' || device.startsWith('-')) throw new Error(`setDevice: '${device}' is not a device name`);
      const profile = (NAMED_DEVICES as Record<string, (typeof NAMED_DEVICES)[keyof typeof NAMED_DEVICES] | undefined>)[device];
      if (profile) want = { width: profile.width, height: profile.height, scale: profile.scale, mobile: profile.mobile };
      argv = profile && !profile.emulated ? ['set', 'viewport', String(profile.width), String(profile.height), String(profile.scale)] : ['set', 'device', device];
    } else {
      const { width: w, height: h, scale: sc } = CUSTOM_DEVICE_LIMITS;
      const scale = device.scale ?? 1;
      const ok = (v: number, r: { min: number; max: number }): boolean => Number.isFinite(v) && v >= r.min && v <= r.max;
      if (!ok(device.width, w) || !ok(device.height, h) || !ok(scale, sc)) throw new Error('setDevice: the viewport is outside the allowed limits');
      want = { width: Math.round(device.width), height: Math.round(device.height), scale, mobile: false };
      argv = ['set', 'viewport', String(want.width), String(want.height), String(want.scale)];
      if (device.mobile === true) notes.push("mobile emulation is not available for a custom size; use a named device such as 'iPhone 15'");
      if (device.touch === true) notes.push("touch is not available for a custom size; use a named device such as 'iPhone 15', which is that phone's size in Chrome, with touch");
      userAgent = device.userAgent;
    }
    this.pageMayHaveChanged();
    const data = await this.cli.run<Record<string, unknown> | null>(argv);
    const n = (k: string): number | undefined => (typeof data?.[k] === 'number' && Number.isFinite(data[k]) ? (data[k] as number) : undefined);
    const width = n('width') ?? want?.width;
    const height = n('height') ?? want?.height;
    if (width === undefined || height === undefined) throw new Error(`setDevice: unrecognised reply from agent-browser for '${argv.slice(1).join(' ')}'`);
    if (userAgent !== undefined) {
      await this.cli.run(['set', 'headers', JSON.stringify({ 'User-Agent': userAgent })]);
      notes.push('userAgent was applied as a request header only: navigator.userAgent is unchanged, and any other extra headers were replaced');
    }
    return {
      width,
      height,
      scale: n('deviceScaleFactor') ?? want?.scale ?? 1,
      mobile: typeof data?.['mobile'] === 'boolean' ? data['mobile'] : want?.mobile ?? false,
      ...(notes.length > 0 ? { notes } : {}),
    };
  }

  /**
   * Colour scheme, reduced motion, geolocation and offline mode, changeable at any time.
   * `set media` replaces the scheme and the reduced-motion flag together, so both are sent each time; asking for
   * reduced motion off without a scheme resets the scheme to light. Geolocation cannot be cleared (0.45.1).
   */
  async setEmulation(settings: EmulationSettings): Promise<EmulationResult> {
    this.pageMayHaveChanged();
    const applied: string[] = [];
    const unsupported: string[] = [];
    if (settings.colorScheme !== undefined || settings.reducedMotion !== undefined) {
      const scheme = settings.colorScheme ?? this.media.scheme;
      const reducedMotion = settings.reducedMotion ?? this.media.reducedMotion;
      await this.cli.run(['set', 'media', scheme ?? 'light', ...(reducedMotion ? ['reduced-motion'] : [])]);
      this.media = { ...(scheme !== undefined ? { scheme } : {}), reducedMotion };
      if (settings.colorScheme !== undefined) applied.push(`colorScheme=${settings.colorScheme}`);
      if (settings.reducedMotion !== undefined) applied.push(`reducedMotion=${String(settings.reducedMotion)}`);
      if (settings.colorScheme === undefined && scheme === undefined) unsupported.push('colorScheme was not set before, so reduced motion was applied with the light scheme');
    }
    if (settings.geolocation === null) unsupported.push('geolocation cannot be cleared once it is set');
    else if (settings.geolocation !== undefined) {
      const { latitude, longitude } = settings.geolocation;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('setEmulation: geolocation is out of range');
      await this.cli.run(['set', 'geo', String(latitude), String(longitude)]);
      applied.push(`geolocation=${String(latitude)},${String(longitude)}`);
    }
    if (settings.offline !== undefined) {
      await this.cli.run(['set', 'offline', settings.offline ? 'on' : 'off']);
      applied.push(`offline=${String(settings.offline)}`);
    }
    return { applied, unsupported };
  }

  /**
   * Set a native date, time or date-time field. `fill`, `type` and `keyboard type` all leave these
   * fields empty on 0.27.0 (0.45.1's `fill` sets them by script, past the keys an app may listen for), so each segment is focused by its ref and its digits are pressed one key at a
   * time (`A` or `P` for AM/PM). The refs must come from the latest snapshot. The caller re-reads the segments from
   * the next snapshot; this method does not verify them.
   */
  async setDateField(field: DateField, value: string): Promise<void> {
    const values = dateSegmentValues(field, value);
    // Every focus and key press in one process (a date was 10 to 14 of them), stopping at the first that fails.
    const commands: string[][] = [];
    for (const seg of field.segments) {
      const v = values[seg.unit];
      if (v === undefined) continue;
      commands.push(['focus', seg.ref]);
      const keys = seg.unit === 'ampm' ? [v.charAt(0)] : v.split('');
      for (const key of keys) commands.push(['press', key]);
    }
    this.pageMayHaveChanged();
    try {
      const failed = (await this.runMany(commands, { bail: true })).find((r) => !r.ok);
      if (failed && !failed.ok) throw new AgentBrowserError(failed.error);
    } finally {
      this.pageMayHaveChanged();
    }
  }

  /**
   * The selector (or ref) a target resolves to, for reading it without acting. A semantic locator is written out as a
   * selector (see selectorExpression); a role target is resolved to a ref from a fresh snapshot (first match in document
   * order, by name substring unless exact).
   */
  private async selectorFor(target: string): Promise<string> {
    const t = parseTarget(target);
    const sel = selectorExpression(t);
    if (sel !== undefined) return sel;
    const snap = await this.snapshot();
    const want = (t.name ?? '').toLowerCase();
    const hit = snap.elements.find((e) => e.role === t.value && (want === '' || (t.exact === true ? (e.name ?? '').toLowerCase() === want : (e.name ?? '').toLowerCase().includes(want))));
    if (!hit) throw new NoElementError(`no ${t.value}${t.name !== undefined ? ` named "${t.name}"` : ''} on the page`);
    return hit.ref;
  }

  /**
   * Run page JavaScript (`eval`) and return its JSON result, secret-scrubbed and cut to 20 000 characters
   *. A page exception rejects with a scrubbed message.
   */
  async evalScript(js: string): Promise<ScrubbedResult> {
    if (js.trim() === '') throw new RunnerSaid('evalScript: the script is empty');
    if (js.length > 100_000) throw new RunnerSaid('evalScript: the script is longer than 100 000 characters');
    this.pageMayHaveChanged();
    try {
      const data = await this.rawCli.run<{ result?: unknown } | null>(['eval', js]);
      return scrubValue(data?.result);
    } catch (err) {
      throw scrubbed(err);
    }
  }

  /**
   * Any agent-browser command except the refused ones (see assertRawAllowed), returning its JSON data, scrubbed and cut
   *. `argv` is the command without `--json` and `--session`.
   */
  async raw(argv: string[]): Promise<RawResult> {
    assertRawAllowed(argv);
    if (!READ_ONLY_VERBS.has(argv[0] ?? '')) this.pageMayHaveChanged();
    try {
      return scrubValue(await this.rawCli.run<unknown>(argv));
    } catch (err) {
      throw scrubbed(err);
    } finally {
      if (!READ_ONLY_VERBS.has(argv[0] ?? '')) this.pageMayHaveChanged();
    }
  }

  /**
   * Hoʻike's own page programs, pauses and screenshots in one agent-browser process (`review-batch.ts`). It goes through the
   * CLI that may `eval` and only ever runs text Hoʻike wrote.
   */
  async reviewBatch(commands: readonly ReviewCommand[], opts?: ReviewBatchOptions): Promise<ReviewCommandResult[]> {
    this.pageMayHaveChanged();
    try {
      return await runReviewBatch(this.guardCli ?? this.rawCli, commands, opts);
    } finally {
      this.pageMayHaveChanged();
    }
  }

  /**
   * Every open tab with its real address (`tab`), for the origin guard. Not scrubbed: the guard compares origins, and a
   * scrubbed address would look like a stranger. The result never leaves the guard.
   */
  async tabs(): Promise<BrowserTab[]> {
    const d = await this.cli.run<{ tabs?: unknown } | null>(['tab']);
    const list = Array.isArray(d?.tabs) ? (d.tabs as Array<Record<string, unknown>>) : [];
    return list.flatMap((t) => (typeof t['tabId'] === 'string' && typeof t['url'] === 'string' ? [{ id: t['tabId'], url: t['url'], active: t['active'] === true }] : []));
  }

  /** Close one tab by its id (`tab close t3`). agent-browser refuses to close the last tab. */
  async closeTab(id: string): Promise<void> {
    if (!/^t\d{1,6}$/.test(id)) throw new Error(`closeTab: '${id.slice(0, 20)}' is not a tab id`);
    this.pageMayHaveChanged(); // the page the browser is on can be another one afterwards: no earlier read still holds
    await this.cli.run(['tab', 'close', id]);
    this.pageMayHaveChanged();
  }

  /** One fact about a target, read without acting: `get <value|text|html|attr|box|styles|count|title|url>` or `is <visible|enabled|checked>`. */
  async inspect(q: InspectQuery): Promise<ScrubbedResult> {
    const need = (): string => {
      if (q.target === undefined || q.target === '') throw new Error(`inspect: '${q.what}' needs a target`);
      return q.target;
    };
    let value: unknown;
    switch (q.what) {
      case 'title':
      case 'url': {
        const d = await this.cli.run<Record<string, unknown> | null>(['get', q.what]);
        value = d?.[q.what];
        break;
      }
      case 'count': {
        const t = parseTarget(need());
        if (t.kind !== 'css') throw new Error('inspect: count takes a CSS selector');
        value = (await this.cli.run<{ count?: unknown } | null>(['get', 'count', t.value]))?.count;
        break;
      }
      case 'value':
      case 'text':
      case 'html': {
        const sel = await this.selectorFor(need());
        if (q.what === 'value') {
          // A password field's value is never returned.
          const type = await this.cli.run<{ value?: unknown } | null>(['get', 'attr', sel, 'type']).then((d) => d?.value).catch(() => undefined);
          if (type === 'password') return { value: '[hidden]', truncated: false };
        }
        value = (await this.cli.run<Record<string, unknown> | null>(['get', q.what, sel]))?.[q.what];
        break;
      }
      case 'attr': {
        if (q.name === undefined || q.name === '') throw new Error('inspect: attr needs a name');
        const sel = await this.selectorFor(need());
        // A React-controlled password input keeps its value in the `value` attribute too.
        if (q.name.trim().toLowerCase() === 'value') {
          const type = await this.cli.run<{ value?: unknown } | null>(['get', 'attr', sel, 'type']).then((d) => d?.value).catch(() => undefined);
          if (type === 'password') return { value: '[hidden]', truncated: false };
        }
        value = (await this.cli.run<{ value?: unknown } | null>(['get', 'attr', sel, q.name]))?.value;
        break;
      }
      case 'box': {
        const d = await this.cli.run<Record<string, unknown> | null>(['get', 'box', await this.selectorFor(need())]);
        value = d === null ? null : { x: d['x'], y: d['y'], width: d['width'], height: d['height'] };
        break;
      }
      case 'styles': {
        const d = await this.cli.run<{ styles?: Record<string, unknown> } | null>(['get', 'styles', await this.selectorFor(need())]);
        const want = (q.name ?? DEFAULT_STYLE_PROPS).split(',').map((p) => p.trim()).filter((p) => p !== '');
        value = Object.fromEntries(want.map((p) => [p, d?.styles?.[p]]));
        break;
      }
      case 'visible':
      case 'enabled':
      case 'checked': {
        value = (await this.cli.run<Record<string, unknown> | null>(['is', q.what, await this.selectorFor(need())]))?.[q.what];
        break;
      }
      default:
        throw new Error(`inspect: unknown query '${String((q as { what: unknown }).what)}'`);
    }
    return scrubValue(value);
  }

  /**
   * The requests the page made (`network requests`), from an allowlist of fields: method, scrubbed URL, status,
   * resource type, start time. Headers and cookies are never read. With `bodies`, request bodies and the response
   * bodies of the newest few text responses are included, scrubbed. With `clear`, the log is emptied after reading.
   */
  async readNetwork(opts: NetworkReadOptions = {}): Promise<{ requests: NetworkEntry[]; total: number }> {
    const args = ['network', 'requests', ...(opts.filter ? ['--filter', opts.filter] : []), ...(opts.method ? ['--method', opts.method] : []), ...(opts.status ? ['--status', opts.status] : [])];
    const data = await this.cli.run<{ requests?: unknown } | null>(args);
    const list = Array.isArray(data?.requests) ? [...(data.requests as Array<Record<string, unknown>>)] : [];
    if (opts.clear === true) await this.cli.run(['network', 'requests', '--clear']).catch(() => undefined);
    this.noteNewTabForms((await this.cli.run<{ messages?: unknown } | null>(['console']).catch(() => null))?.messages);
    const forms = this.newTabFormsBeside(list, opts);
    if (opts.everyTab === true) list.push(...await this.sentByOtherTabs(list));
    list.push(...forms);
    const keep = list.slice(-Math.max(1, Math.min(opts.limit ?? 100, 500)));
    const textual = /json|text|xml|javascript|html|form/i;
    let bodiesLeft = 5;
    const requests: NetworkEntry[] = [];
    for (const r of keep.reverse()) {
      const entry: NetworkEntry = {
        method: typeof r['method'] === 'string' ? r['method'] : 'GET',
        url: scrubUrl(typeof r['url'] === 'string' ? r['url'] : '', 500),
        ...(typeof r['status'] === 'number' ? { status: r['status'] } : {}),
        ...(typeof r['resourceType'] === 'string' ? { resourceType: r['resourceType'] } : {}),
        ...(typeof r['timestamp'] === 'number' ? { at: Math.round(r['timestamp']) } : {}),
      };
      if (opts.bodies === true) {
        if (typeof r['postData'] === 'string') entry.requestBody = redactText(r['postData'], 2_000);
        if (bodiesLeft > 0 && typeof r['requestId'] === 'string' && typeof r['mimeType'] === 'string' && textual.test(r['mimeType'])) {
          bodiesLeft--;
          const full = await this.cli.run<{ responseBody?: unknown } | null>(['network', 'request', r['requestId']]).catch(() => null);
          if (typeof full?.responseBody === 'string') entry.responseBody = redactText(full.responseBody, 4_000);
        }
      }
      requests.push(entry);
    }
    return { requests: requests.reverse(), total: list.length };
  }

  /** Forms that posted into a new tab, whose request the browser's own log misses (`request-guard.ts`), since the log was last cleared. */
  private newTabForms: SentWrite[] = [];

  private noteNewTabForms(messages: unknown): void {
    for (const e of splitInitScriptLines(messages, this.lines).events) this.noteNewTabForm(e);
  }

  /** True when the event was about one. */
  private noteNewTabForm(e: InitScriptEvent): boolean {
    if (e.kind === 'new-tab-form-canceled') this.newTabForms = this.newTabForms.filter((f) => f.id !== e.data);
    else if (e.kind !== 'new-tab-form') return false;
    else if (!this.sentSeen.has((e.data as SentWrite).id)) {
      this.sentSeen.add((e.data as SentWrite).id);
      this.newTabForms.push(e.data as SentWrite);
    }
    return true;
  }

  /** The writes of the log, for a document's own list to be matched with, and the ids of those, and of the forms above, that were looked at. */
  private logged: Array<{ key: string; at: number }> = [];
  private readonly sentSeen = new Set<string>();

  /**
   * What the tabs the browser is not on have sent that its log does not have: once a new tab is open, 0.45.1 no longer hears the one before (`request-guard.ts`). Each is gone to,
   * asked, and left again. A write of both the log and the list is one write when it has the same method, address and (nearly) time.
   */
  private async sentByOtherTabs(list: ReadonlyArray<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    for (const r of list) {
      if (!isSafeMethod(String(r['method']))) this.logged.push({ key: requestKey(r['method'], r['url']), at: Number(r['timestamp']) });
    }
    this.logged = this.logged.slice(-2_000);
    const tabs = this.guardCli === undefined ? [] : await this.tabs().catch(() => []);
    const here = tabs.find((t) => t.active);
    if (here === undefined || tabs.length < 2) return [];
    const found: SentWrite[] = [];
    this.pageMayHaveChanged();
    try {
      for (const t of tabs) {
        if (t.active) continue;
        try {
          await this.cli.run(['tab', t.id]);
          found.push(...parseSentWrites((await this.guardCli!.run<{ result?: unknown } | null>(['eval', sentWritesScript()]))?.result));
        } catch { /* a tab that closed meanwhile */ }
      }
    } finally {
      await this.cli.run(['tab', here.id]).catch(() => undefined);
      this.pageMayHaveChanged();
    }
    return found.flatMap((w) => {
      if (this.sentSeen.has(w.id)) return [];
      this.sentSeen.add(w.id);
      const at = this.logged.findIndex((l) => l.key === requestKey(w.method, w.url) && !(Math.abs(l.at - (w.at ?? l.at)) > SAME_REQUEST_MS));
      if (at >= 0) {
        this.logged.splice(at, 1);
        return [];
      }
      return [{ method: w.method, url: w.url, ...(w.at !== undefined ? { timestamp: w.at } : {}) }];
    });
  }

  /** Those forms as requests, without any the log has after all. How they were answered is not known. */
  private newTabFormsBeside(list: ReadonlyArray<Record<string, unknown>>, opts: NetworkReadOptions): Array<Record<string, unknown>> {
    const logged = list.map((r) => requestKey(r['method'], r['url']));
    const left = this.newTabForms.filter((f) => {
      const at = logged.indexOf(requestKey(f.method, f.url));
      if (at >= 0) logged.splice(at, 1);
      return at < 0;
    });
    if (opts.clear === true) this.newTabForms = [];
    return left
      .filter((f) => opts.status === undefined && (opts.filter === undefined || f.url.includes(opts.filter)) && (opts.method === undefined || f.method === opts.method.toUpperCase()))
      .map((f) => ({ method: f.method, url: f.url, resourceType: 'Document', ...(f.at !== undefined ? { timestamp: f.at } : {}) }));
  }

  /** Console messages and uncaught page errors, scrubbed (`console`, `errors`). `clear` empties both afterwards. */
  async readConsole(opts: { clear?: boolean } = {}): Promise<ConsoleRead> {
    const c = await this.cli.run<{ messages?: unknown } | null>(['console']).catch(() => null);
    const e = await this.cli.run<{ errors?: unknown } | null>(['errors']).catch(() => null);
    this.noteNewTabForms(c?.messages);
    if (opts.clear === true) await this.runMany([['console', '--clear'], ['errors', '--clear']]).catch(() => undefined);
    // The init script's own lines are Hoʻike's report, not the app's console.
    const own = splitInitScriptLines(c?.messages, this.lines).rest;
    const messages = (Array.isArray(own) ? (own as Array<Record<string, unknown>>) : []).slice(-200).map((m) => ({
      level: typeof m['type'] === 'string' ? m['type'] : 'log',
      text: redactText(typeof m['text'] === 'string' ? m['text'] : '', 500),
    }));
    const errors = (Array.isArray(e?.errors) ? (e.errors as Array<Record<string, unknown>>) : []).slice(-50).map((x) => ({ text: redactText(typeof x['text'] === 'string' ? x['text'] : '', 500) }));
    return { messages, errors };
  }

  /** Local and session storage and the cookie names, with auth secrets removed: every cookie value, and any value under a secret-looking key or that looks like a token, is `[redacted]`. */
  async readStorage(): Promise<StorageRead> {
    const area = async (which: 'local' | 'session'): Promise<Record<string, string>> => {
      const d = await this.cli.run<{ data?: unknown } | null>(['storage', which]).catch(() => null);
      const out: Record<string, string> = {};
      const entries = d?.data !== null && typeof d?.data === 'object' ? Object.entries(d.data as Record<string, unknown>) : [];
      for (const [k, v] of entries.slice(0, 200)) {
        const text = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
        out[k.slice(0, 200)] = scrubKeyed(k, text);
      }
      return out;
    };
    const jar = await this.cli.run<{ cookies?: unknown } | null>(['cookies', 'get']).catch(() => null);
    const cookies = (Array.isArray(jar?.cookies) ? (jar.cookies as Array<Record<string, unknown>>) : []).slice(0, 100).map((c) => ({
      name: String(c['name'] ?? '').slice(0, 200),
      ...(typeof c['domain'] === 'string' ? { domain: c['domain'] } : {}),
      ...(typeof c['path'] === 'string' ? { path: c['path'] } : {}),
      ...(typeof c['httpOnly'] === 'boolean' ? { httpOnly: c['httpOnly'] } : {}),
      ...(typeof c['secure'] === 'boolean' ? { secure: c['secure'] } : {}),
      value: REDACTED as typeof REDACTED,
    }));
    return { local: await area('local'), session: await area('session'), cookies };
  }

  /**
   * Abort every request to these URLs for the rest of the session (`network route <url> --abort`). agent-browser
   * matches a route against the FULL request URL, by prefix when the pattern ends in `*`
   * (verified against real Chrome), and one with no wildcard matches any address that has it in it. So an
   * origin-relative glob (`/api/billing/*`, or the same with a leading any-origin `**` before the slash) is turned
   * into a prefix of the current page's origin, and a glob with a wildcard anywhere but the end is NOT applied. `applied` is true only when every glob
   * was translated and routed; otherwise the ones that could be are still applied and the caller reports it.
   */
  async blockRoutes(globs: string[]): Promise<{ applied: boolean }> {
    if (globs.length === 0) return { applied: true };
    let origin: string | undefined;
    try {
      const { url } = await this.cli.run<{ url: string }>(['get', 'url']);
      const o = new URL(url).origin;
      origin = o === 'null' ? undefined : o;
    } catch {
      origin = undefined;
    }
    let applied = true;
    for (const glob of globs) {
      const pattern = routePattern(glob, origin);
      if (pattern === undefined) {
        applied = false;
        continue;
      }
      try {
        await this.cli.run(['network', 'route', pattern, '--abort']);
        this.routed.add(pattern);
      } catch {
        applied = false;
      }
    }
    return { applied };
  }

  /**
   * Check and update the in-page request guard (`request-guard.ts`). The guard itself is registered when the browser starts: agent-browser
   * has no `addinitscript` command, only the `--init-script` flag of the first command of a session, which `createAgentBrowserDriver` passes
   * (through `AGENT_BROWSER_INIT_SCRIPTS`) so the script runs in every document of the session before any page script. This call runs the same script in the
   * current page: it answers `updated` when the init script was already there, and that is the proof the guard is live for the pages to come. `installed`
   * means this document had no guard, so the browser was started without one (a reused session): `applied` is false and the caller refuses the browser.
   */
  async guardRequests(spec: RequestGuardSpec): Promise<{ applied: boolean }> {
    if (this.guardCli === undefined) return { applied: false };
    try {
      const data = await this.guardCli.run<{ result?: unknown } | null>(['eval', requestGuardScript(spec)]);
      if (data?.result !== 'updated') return { applied: false };
      this.heldTo = spec;
      return { applied: this.connectWall === undefined || (await (await this.theWall())?.arm(spec)) === true };
    } catch {
      return { applied: false };
    }
  }

  /** Let the guard's deny list through for the document the step starts on (true), or hold it again (false). Never lifts a read-only browser. */
  async setDeniedAllowed(allowed: boolean): Promise<void> {
    if (this.guardCli === undefined) return;
    await this.guardCli.run(['eval', allowDeniedScript(allowed)]);
  }

  /** The dialog shim's policy for the current document. Runs one fixed script; a document with no shim answers `no shim`, which is not an error. */
  async setDialogPolicy(answer: DialogAnswer | undefined): Promise<void> {
    if (this.guardCli === undefined) return;
    await this.guardCli.run(['eval', dialogPolicyScript(answer)]);
  }

  /**
   * Whether the init script this driver was given ran in the current page: the page's sentinel names the script's version, and it must be the one this
   * browser was started with. A driver given no init script has nothing to verify and says so.
   */
  async verifyInitScript(): Promise<{ applied: boolean; version?: string; parts?: string[]; missing?: string[]; skipped?: string[] }> {
    if (this.guardCli === undefined || this.init === undefined) return { applied: false };
    try {
      const data = await this.guardCli.run<{ result?: unknown } | null>(['eval', initSentinelScript()]);
      const seen = readSentinel(data?.result);
      if (seen === undefined) return { applied: false };
      // The sentinel lists the parts that ran to their end (a part that threw is not in it), so the script is applied only when this browser's version is there AND every REQUIRED
      // part of it is. A part that only measures and did not run is reported as skipped: the browser opens without it.
      const absent = (required: boolean): string[] => this.init!.parts.filter((p) => p.required === required).map((p) => `${p.name}@${p.version}`).filter((w) => !seen.parts.includes(w));
      const missing = absent(true);
      const skipped = absent(false);
      return {
        applied: seen.version === this.init!.version && missing.length === 0,
        version: seen.version, parts: seen.parts,
        ...(missing.length > 0 ? { missing } : {}),
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    } catch {
      return { applied: false };
    }
  }

  /** Whether the current page shows a bot check. One fixed, read-only script. A page that cannot be read says none was found. */
  async detectBotCheck(): Promise<BotCheckResult> {
    if (this.guardCli === undefined) return { found: false };
    try {
      const data = await this.guardCli.run<{ result?: unknown } | null>(['eval', BOT_CHECK_SCRIPT]);
      return parseBotCheck(data?.result);
    } catch {
      return { found: false };
    }
  }

  /**
   * The address a link would go to, read via `agent-browser get attr <ref> href` without clicking, and
   * resolved against the current page URL (hrefs are often relative).
   *
   * The CLI's JSON shape for `get attr` is NOT pinned (the README and skill docs show the command
   * but no output), so this fails closed:
   *  - a genuinely absent attribute (null, undefined, "" / blank, `{ value: null }`) returns undefined
   *    ("no address", e.g. a button), and the click may proceed;
   *  - a string, or an object whose `value` / `attr` / `result` is a string, is the address;
   *  - ANY other shape throws, which callers treat as "cannot read the address" and block the click.
   */
  async hrefOf(ref: string): Promise<string | undefined> {
    const data = await this.cli.run<unknown>(['get', 'attr', await this.selectorFor(ref), 'href']);
    const raw = readAttribute(data);
    if (raw === undefined) return undefined;
    // `get attr` answers with the page's address as `origin`; only when it does not is the address asked for.
    const url = await this.addressOf((data as { origin?: unknown } | null)?.origin);
    try {
      return new URL(raw, url).toString();
    } catch {
      return raw; // unparseable: hand it back as-is so the origin check rejects it
    }
  }

  /**
   * Viewport PNG via `agent-browser screenshot <path>` (viewport by default; `--full` is not used).
   * Written to a private temp dir and read back, so we depend on the file, not the CLI's JSON shape.
   */
  async screenshot(): Promise<ScreenshotImage> {
    const dir = await mkdtemp(join(tmpdir(), 'hoike-shot-'));
    try {
      const path = join(dir, 'shot.png');
      await this.inFront();
      await this.cli.run(['screenshot', path]);
      const bytes = new Uint8Array(await readFile(path));
      const dims = pngSize(bytes);
      return { bytes, contentType: 'image/png', ...(dims ?? {}) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  takeCommandLog(): ReplayLogEntry[] {
    return this.commands.take();
  }

  /** The viewport as the page reports it now: one fixed script, on the command line that only ever runs Hoʻike's own. */
  async viewport(): Promise<{ width: number; height: number; deviceScaleFactor: number }> {
    const data = await (this.guardCli ?? this.rawCli).run<{ result?: unknown } | null>(['eval', '[innerWidth, innerHeight, devicePixelRatio]']);
    const [width, height, scale] = Array.isArray(data?.result) ? (data.result as unknown[]) : [];
    if (typeof width !== 'number' || typeof height !== 'number') throw new Error('unrecognised viewport from agent-browser eval');
    return { width, height, deviceScaleFactor: typeof scale === 'number' ? scale : 1 };
  }

  private obs: { dir: string; startMs: number } | undefined;

  /**
   * Start watching one recorded step: drain whatever the last step left in the console and error buffers, then
   * start a HAR (the only source with per-request timing; `network requests` also carries request headers and bodies).
   * The HAR goes to a private (0700) temp dir that endObservation always deletes. It is ONE browser command, which also reads the
   * page, so the `snapshot({ maxAgeMs })` the step starts with finds it already read.
   */
  async beginObservation(): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'hoike-har-'));
    try {
      const [page, , , har] = await this.runMany([['snapshot'], ['console', '--clear'], ['errors', '--clear'], ['network', 'har', 'start']]);
      if (page?.ok) await this.read(page.data as AgentSnapshotData).catch(() => undefined);
      if (!har?.ok) throw new Error(har?.error ?? 'the network record did not start');
      this.obs = { dir, startMs: Date.now() };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      this.obs = undefined;
      throw err;
    }
  }

  /**
   * Stop and read: HAR -> allowlisted requests, console (warnings and errors), uncaught errors, all in one browser command.
   * Every piece is independent and best effort; whatever fails is left out. The HAR directory is deleted in `finally`.
   */
  async endObservation(): Promise<StepObservation> {
    const obs = this.obs;
    this.obs = undefined;
    const startMs = obs?.startMs ?? Date.now();
    let har: unknown;
    let messages: unknown;
    let errors: unknown;
    // A HAR that could not be read leaves an empty network list, which is NOT "no requests": say so, so a guard never trusts it.
    let harRead = false;
    try {
      const harPath = obs ? join(obs.dir, 'step.har') : undefined;
      const answers = await this.runMany([...(harPath !== undefined ? [['network', 'har', 'stop', harPath]] : []), ['console'], ['errors'], ['console', '--clear'], ['errors', '--clear']]).catch((): BatchItem[] => []);
      let at = 0;
      if (harPath !== undefined && answers[at++]?.ok === true) {
        try {
          har = JSON.parse(await readFile(harPath, 'utf8'));
          harRead = true;
        } catch { /* no network evidence */ }
      }
      const c = answers[at++];
      if (c?.ok) messages = (c.data as { messages?: unknown } | null)?.messages;
      const e = answers[at++];
      if (e?.ok) errors = (e.data as { errors?: unknown } | null)?.errors;
    } finally {
      if (obs) await rm(obs.dir, { recursive: true, force: true });
    }
    // The init script's own lines (the guard's refusals, the dialog shim's answers, the observers' reports) are Hoʻike's report, not the app's console.
    const { rest, events } = splitInitScriptLines(messages, this.lines);
    const blocked: BlockedWrite[] = [];
    const seenBlocked = new Set<string>();
    const dialogs: NativeDialogRecord[] = [];
    const other: InitScriptEvent[] = [];
    const knownReads: KnownReadLine[] = [];
    for (const e of events) {
      if (e.part === 'request-guard' && e.kind === 'blocked') {
        const b = e.data as BlockedWrite;
        const key = blockedKey(b);
        if (seenBlocked.has(key)) continue; // a retrying page reports the same call more than once
        seenBlocked.add(key);
        blocked.push(b);
      } else if (e.part === 'request-guard' && e.kind === 'known-read') {
        knownReads.push(e.data as KnownReadLine);
      } else if (e.part === 'dialog-shim' && e.kind === 'dialog') {
        if (dialogs.length < 50) dialogs.push(e.data as NativeDialogRecord);
      } else if (!this.noteNewTabForm(e)) {
        other.push(e);
      }
    }
    // What the wall stopped, whichever tab, frame or link sent it, and since the last step too: a write nobody was told of would pass for none.
    await this.wallNow?.answers(); // what the console said is heard here too by then, and not told again of the next step
    const wall = this.wallNow?.take();
    const armed = this.wallNow?.armed === true;
    for (const b of wall?.blocked ?? []) if (!blocked.some((x) => x.method === b.method && x.path === b.path && x.reason === b.reason)) blocked.push(b);
    this.dialogAt = dialogs.length > 0 ? this.changes : undefined;
    // "No dialog was raised" is only known when the browser has the shim: without it the list is absent, not empty.
    const hasShim = this.init?.parts.some((p) => p.name === 'dialog-shim') === true;
    const info = scrubConsoleInfo(rest);
    const client = harClient(har);
    return {
      console: scrubConsole(rest, errors), network: withoutRefused(scrubHar(har, startMs), wall?.sent ?? []),
      ...(info.length > 0 ? { info } : {}),
      ...(client !== undefined ? { client } : {}),
      ...(obs ? { startedMs: startMs } : {}),
      ...(blocked.length > 0 ? { blockedWrites: blocked } : {}),
      // Once armed the wall read those calls itself, so with it no line of a page's is needed.
      ...((armed ? wall!.reads : knownReads).length > 0 ? { knownReads: armed ? wall!.reads : knownReads } : {}),
      ...(hasShim || dialogs.length > 0 ? { dialogs } : {}),
      ...(other.length > 0 ? { initEvents: other } : {}),
      ...((wall?.gaps.length ?? 0) > 0 ? { guardGaps: wall!.gaps } : {}),
      ...(harRead ? {} : { networkUnavailable: true as const }),
    };
  }

  /**
   * The boxes and line counts of the named elements, in ONE `eval` (layout checks, LC-1; `layout-probe.ts`). It reads the page and never changes it, so no earlier
   * read of the page is dropped.
   */
  async layoutFacts(targets: readonly LayoutProbeTarget[]): Promise<LayoutFact[]> {
    if (targets.length === 0) return [];
    const data = await (this.guardCli ?? this.rawCli).run<{ result?: unknown } | null>(['eval', layoutProbeScript(targets)]);
    return readLayoutFacts(data !== null && typeof data === 'object' && 'result' in data ? data.result : data, targets.length);
  }

  /** What the page's styles and images get wrong, in ONE `eval` (`look/probe.ts`). It reads the page and never changes it. */
  async look(): Promise<LookReport> {
    const data = await (this.guardCli ?? this.rawCli).run<{ result?: unknown } | null>(['eval', lookProbeScript()]);
    return readLook(data?.result);
  }

  /**
   * Boxes for every ref of the last snapshot in ONE call: `screenshot --annotate --json <path>` reports
   * `data.annotations[] = { ref, role, name, number, box }` in viewport CSS px. The annotated image has
   * numbered labels drawn on it, so it is deleted unread; the viewport comes from one `eval`.
   * (`get box` would be one process, about 190 ms, per element.)
   */
  async elementBoxes(): Promise<ElementBoxes> {
    const dir = await mkdtemp(join(tmpdir(), 'hoike-boxes-'));
    try {
      await this.inFront();
      const data = await this.cli.run<{ annotations?: unknown }>(['screenshot', '--annotate', join(dir, 'annotated.png')]);
      // The hit test is a page program, so it goes by the trusted command line, as the layout probe does: the typed path may still run only the
      // fixed size probe, which is all that a driver built without that line (never one the app starts) reads.
      const viewport = this.guardCli !== undefined
        ? await this.guardCli.run<{ result?: unknown }>(['eval', viewportScript(data)])
        : await this.cli.run<{ result?: unknown }>(['eval', VIEWPORT_PROBE]);
      return readBoxes(data, viewport);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** The record without the requests the wall refused, which are told apart as blocked writes. The browser lists them too, with no answer or with the wall's own. */
function withoutRefused(network: ReplayRequest[], refused: ReadonlyArray<{ method: string; url: string }>): ReplayRequest[] {
  const out = [...network];
  for (const r of refused) {
    const url = scrubUrl(r.url);
    const same = (n: ReplayRequest): boolean => n.method === r.method && n.url === url;
    const at = out.findIndex((n) => same(n) && (n.status === undefined || n.status === 204));
    if (at >= 0) out.splice(at, 1);
  }
  return out;
}

/** The console markers read when the driver was given no init script (a unit test's fake CLI): the built-in parts', for the guard's and the shim's lines. */
const DEFAULT_LINES: readonly ConsoleLine[] = assembleInitScript(builtinInitParts({ requestGuard: { origins: [], blockUnsafe: false, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] } }), { role: 'anonymous', readOnly: true, deviceClass: 'laptop', origins: [] }).lines;

/** Verbs that only read: after one of them the page is as it was, so an earlier read still holds. */
/** A request as the log and the guard both know it: the guard never says a query. */
const requestKey = (method: unknown, url: unknown): string => `${String(method).toUpperCase()} ${String(url).replace(/[?#].*$/s, '')}`;
/** The guard notes a request as the page makes it, and the log when the browser sends it. */
const SAME_REQUEST_MS = 1_500;

const READ_ONLY_VERBS: ReadonlySet<string> = new Set(['get', 'is', 'console', 'errors', 'network', 'storage', 'cookies', 'snapshot', 'screenshot', 'highlight']);

/** `value` when it is a whole address (`https://host/path?q#h`, `about:blank`), else undefined. */
function absoluteAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value === 'null') return undefined;
  try {
    new URL(value);
    return value;
  } catch {
    return undefined;
  }
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Parses annotate + eval output; throws when the shape is not what 0.45.1 returns (callers treat that as "no boxes"). */
export function readBoxes(data: { annotations?: unknown } | null | undefined, viewport: { result?: unknown } | null | undefined): ElementBoxes {
  const vp = viewport?.result;
  if (!Array.isArray(vp) || !num(vp[0]) || !num(vp[1])) throw new Error('unrecognised viewport from agent-browser eval');
  const list = data?.annotations;
  if (!Array.isArray(list)) throw new Error('unrecognised agent-browser annotate output');
  // The page's answer for each annotation, in order (`viewportScript`). An answer it could not give leaves every element unproven.
  const shown = vp.length > 2 ? (Array.isArray(vp[2]) ? (vp[2] as unknown[]) : []) : undefined;
  const byRef: ElementBoxes['byRef'] = {};
  for (const [i, a] of (list as Array<Record<string, unknown>>).entries()) {
    const box = a['box'] as Record<string, unknown> | undefined;
    if (typeof a['ref'] !== 'string' || typeof a['role'] !== 'string' || !box || !num(box['x']) || !num(box['y']) || !num(box['width']) || !num(box['height'])) continue;
    byRef[`@${a['ref'].replace(/^@/, '')}`] = {
      role: a['role'],
      ...(typeof a['name'] === 'string' ? { name: a['name'] } : {}),
      box: { x: box['x'], y: box['y'], width: box['width'], height: box['height'] },
      ...(shown !== undefined && shown[i] !== true ? { hidden: true as const } : {}),
    };
  }
  return { viewport: { width: vp[0], height: vp[1] }, byRef };
}

/**
 * The prefix pattern a route glob is given to agent-browser as, or undefined when it is none:
 * - an absolute address ending in `*` or `**`: a prefix, used as is;
 * - an origin-relative path (`/api/billing/*`), with or without a leading any-origin `**` before its first slash:
 *   joined to `origin`;
 * - no wildcard at all: an exact address;
 * - a wildcard anywhere but the end, or a relative glob with no known origin: undefined.
 */
/** The computed styles a `styles` inspect returns when none are named. */
const DEFAULT_STYLE_PROPS = 'display,visibility,position,color,background-color,font-size,font-weight,width,height,opacity,overflow,z-index';

export function routePattern(glob: string, origin: string | undefined): string | undefined {
  let g = glob.trim();
  if (g === '' || /\s/.test(g)) return undefined;
  g = g.replace(/^\*{1,2}\//, '/'); // a leading `**/` or `*/` means "any origin": use this page's
  const wildcard = /\*+$/.exec(g);
  const body = wildcard ? g.slice(0, wildcard.index) : g;
  if (body.includes('*')) return undefined;
  const tail = wildcard ? '*' : '';
  if (/^https?:\/\//.test(body)) return `${body}${tail}`;
  if (body.startsWith('/') && origin !== undefined) return `${origin}${body}${tail}`;
  return undefined;
}

export interface AgentBrowserDriverOptions {
  binary?: string;
  /**
   * The in-page request guard. Folded into the init script as its first part, unless `initScript` is given, which already holds whatever
   * parts the caller chose. The wall holds a browser that signs in by a recipe to it (`NetworkGuardOptions.signingIn`).
   */
  requestGuard?: RequestGuardSpec;
  /** For a browser that signs in by a recipe: the key its in-page guard was given. The wall lets go only what the guard names to it with this. */
  signInKey?: string;
  /** The init script this browser is started with, assembled by the caller from its parts. Default: the dialog shim, and the request guard when one was given. */
  initScript?: AssembledInitScript;
  /** Seams for tests: the environment the commands run in, and the watchdog's times. */
  env?: NodeJS.ProcessEnv;
  watchdog?: { stallMs?: number; graceMs?: number } | false;
  /** How busy this computer is: a page gets longer to answer on a busy one. Default: the system's own numbers. */
  load?: (() => Load) | undefined;
  /** False: no error of this browser says those numbers. */
  tellLoad?: boolean;
}

/** The watchdog's default times: 8 s of silence, then 5 s of grace (up to 45 s on a busy computer, `graceFor`), then the browser is closed. */
export const DEFAULT_WATCHDOG = { stallMs: 8_000, graceMs: 5_000 } as const;

export function createAgentBrowserDriver(session: string, opts: AgentBrowserDriverOptions = {}): AgentBrowserDriver {
  // agent-browser's own program rather than the npm script that starts it, and its daemon asked directly once it runs (`direct.ts`).
  let driver: AgentBrowserDriver | undefined;
  const program = opts.binary ?? nativeAgentBrowser(opts.env ?? process.env) ?? 'agent-browser';
  const binary = { binary: program, exec: directExec(undefined, () => driver?.walled !== true) };
  const env = opts.env !== undefined ? { env: opts.env } : {};
  // Every Hoʻike browser is started with one init script: the request guard when it has one, the dialog shim, and whatever else the caller assembled.
  // agent-browser registers it when the browser starts: its script goes to a private file, named to every command of the session (only the first, which
  // starts the browser, uses it), and removed when the browser closes.
  const assembled = opts.initScript ?? assembleInitScript(builtinInitParts({ requestGuard: opts.requestGuard }), { role: 'anonymous', readOnly: opts.requestGuard?.blockUnsafe === true, deviceClass: 'laptop', origins: opts.requestGuard?.origins ?? [] });
  const dir = mkdtempSync(join(tmpdir(), 'hoike-init-'));
  chmodSync(dir, 0o700);
  const path = join(dir, 'init.js');
  writeFileSync(path, assembled.source, { mode: 0o600 });
  const init = { initScript: path };
  const control = new SessionControl();
  // An adapter's command line for this session (a fixture's page API, a teardown) finds the control by the session's name, so after a forced close it refuses to run
  // instead of starting a browser with no guard and no dialog shim that nothing closes.
  registerSessionControl(session, control);
  // The browser that must be closed from outside. One killer for the whole driver: it marks the session closed (no later command runs, so none
  // can start a new daemon), kills what is in flight, runs `close` with a short limit, and kills the process tree when it does not answer.
  const killer = (reason: ClosedReason, atOnce?: boolean): Promise<CloseAndKillResult> => {
    control.shutDown(reason);
    // The watchdog has waited 13 s or more already, so its `close` gets less time than a person's `close_session` does (5 s).
    return closeAndKill({ session, binary: program, env: opts.env ?? process.env, closeTimeoutMs: reason === 'cancelled_by_close' ? 5_000 : 2_000, atOnce: atOnce === true });
  };
  const wdTimes = opts.watchdog === false ? undefined : { ...DEFAULT_WATCHDOG, ...(opts.watchdog ?? {}) };
  const watchdog: Watchdog | undefined = wdTimes === undefined ? undefined : {
    stallMs: wdTimes.stallMs, graceMs: wdTimes.graceMs, verbs: WATCHED_VERBS,
    load: opts.load ?? loadNow, ...(opts.tellLoad !== undefined ? { tellLoad: opts.tellLoad } : {}), sawDialog: () => driver?.sawDialog() === true,
    onStuck: async ({ reason }) => { await driver?.forceClose?.(reason); },
  };
  const guardCli = new AgentBrowserCli({ session, allowEval: true, ...binary, ...init, ...env, control, ...(watchdog ? { watchdog } : {}) });
  const cdpUrl = async (): Promise<string> => (await guardCli.run<{ cdpUrl?: string } | null>(['get', 'cdp-url']))?.cdpUrl ?? '';
  const guarded = assembled.parts.some((p) => p.name === 'request-guard');
  // allowEval: false, so no step can reach page script (the one fixed viewport probe is still allowed).
  // The typed path (steps) cannot reach page script; the escape hatch go through a second CLI with the raw policy (no watchdog: a script or a `wait` may
  // legitimately take long); the guard's own check, the dialog policy and the bot-check read go through a third, which may `eval` but only ever runs Hoʻike's
  // fixed scripts.
  driver = new AgentBrowserDriver({
    cli: new AgentBrowserCli({ session, allowEval: false, ...binary, ...init, ...env, control, ...(watchdog ? { watchdog } : {}) }),
    rawCli: new AgentBrowserCli({ session, policy: 'raw', ...binary, ...init, ...env, control }),
    guardCli,
    ...(guarded ? {
      daemon: () => runningDaemon(session, opts.env ?? process.env),
      networkGuard: async () => startNetworkGuard({
        cdpUrl: await cdpUrl(), initScript: assembled.source, signingIn: opts.requestGuard, signInKey: opts.signInKey,
        onLost: (died) => { if (control.closed === undefined) driver?.wallLost(died); },
      }),
    } : {}),
    toFront: async (targetId) => bringToFront(await cdpUrl(), targetId),
    cdpUrl,
    state: {
      read: async (sites) => readState(await cdpUrl(), sites),
      write: async (saved) => writeState(await cdpUrl(), saved),
      clear: async (sites) => clearState(await cdpUrl(), sites),
    },
    textReader: async () => {
      const page = (await guardCli.run<{ result?: unknown } | null>(['eval', WHICH_PAGE]))?.result;
      return readShownText(await cdpUrl(), String(page));
    },
    onClosed: async () => {
      releaseSessionControl(session, control);
      await rm(dir, { recursive: true, force: true });
    },
    initScript: assembled, control, killer,
    headerOpener: async (url, headers) => {
      const tracked = control.track();
      try {
        await openWithHeaders({ session, env: opts.env ?? process.env, url, headers, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS, signal: tracked.signal });
      } finally {
        tracked.done();
      }
    },
  });
  return driver;
}

/** Width/height from a PNG's IHDR chunk, or undefined when the bytes are not a PNG. */
export function pngSize(b: Uint8Array): { width: number; height: number } | undefined {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((v, i) => b[i] !== v)) return undefined;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Thrown when `get attr` returns a shape we do not recognise. */
export class UnrecognisedAttrOutputError extends Error {
  constructor(shape: string) {
    super(`unrecognised output from agent-browser get attr (${shape})`);
    this.name = 'UnrecognisedAttrOutputError';
  }
}

const ATTR_KEYS = ['value', 'attr', 'result'] as const;

/** A trimmed attribute value, undefined when the attribute is absent, or throws on an unrecognised shape. */
function readAttribute(data: unknown): string | undefined {
  if (data === null || data === undefined) return undefined;
  if (typeof data === 'string') return data.trim() === '' ? undefined : data.trim();
  if (typeof data === 'object' && !Array.isArray(data)) {
    const o = data as Record<string, unknown>;
    const key = ATTR_KEYS.find((k) => k in o);
    if (key !== undefined) {
      const v = o[key];
      if (v === null || v === undefined) return undefined;
      if (typeof v === 'string') return v.trim() === '' ? undefined : v.trim();
    }
    throw new UnrecognisedAttrOutputError(`object with keys: ${Object.keys(o).sort().join(', ') || 'none'}`);
  }
  throw new UnrecognisedAttrOutputError(Array.isArray(data) ? 'array' : typeof data);
}
