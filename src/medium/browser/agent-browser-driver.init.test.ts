import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { AgentBrowserDriver, createAgentBrowserDriver } from './agent-browser-driver.js';
import { BrowserClosedError, SessionControl, type CliRunner } from './cli.js';
import { BLOCKED_MARKER } from './request-guard.js';
import { DIALOG_MARKER } from './dialog-shim.js';
import { assembleInitScript, builtinInitParts, initSentinelScript } from './init-script.js';
import { staticInitScriptPart } from './init-script-part.js';
import { BOT_CHECK_SCRIPT } from '../../screens/bot-check.js';
import type { CloseAndKillResult } from './session-kill.js';

// What the driver does with the init script it was started with: reads its lines back into the step's observation, checks it ran, sets
// the dialog answer, looks for a bot check, and closes the browser from outside. Over a fake command line: no browser.

const SPEC: RequestGuardSpec = { origins: ['https://staging.example.test'], blockUnsafe: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
const CTX = { role: 'leader', readOnly: true, deviceClass: 'laptop' as const, origins: ['https://staging.example.test'] };
const assembled = assembleInitScript(builtinInitParts({ requestGuard: SPEC }), CTX);
const shimOnly = assembleInitScript(builtinInitParts(), CTX);

class Cli implements CliRunner {
  calls: string[][] = [];
  constructor(private readonly answer: (args: string[]) => unknown = () => null) {}
  async run<T>(args: string[]): Promise<T> { this.calls.push(args); return this.answer(args) as T; }
}

/** A command line whose batch answers like a step's end: the console holds `messages`. */
function observingCli(messages: unknown[]): CliRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async <T>(args: string[]): Promise<T> => { calls.push(args); return null as T; },
    batch: async (commands: string[][]) => { calls.push(...commands); return commands.map((c) => ({ ok: true as const, data: c[0] === 'console' && c.length === 1 ? { messages } : {} })); },
  };
}

const msg = (text: string, type = 'info') => ({ type, text });
const dialogLine = (o: Record<string, unknown>) => msg(`${DIALOG_MARKER}${JSON.stringify(o)}`);
const blockedLine = (o: Record<string, unknown>) => msg(`${BLOCKED_MARKER}${JSON.stringify(o)}`, 'error');

describe('endObservation reads the init script\'s lines', () => {
  it('reports the dialogs the shim answered, in order, and the writes the guard refused with whether they were made on open', async () => {
    const cli = observingCli([
      msg('the app said something', 'error'),
      dialogLine({ t: 'confirm', m: 'Delete this study?', a: 'dismiss' }),
      blockedLine({ m: 'POST', p: '/api/projects', r: 'read-only', w: 'this browser is read-only', o: 1 }),
      blockedLine({ m: 'POST', p: '/api/projects', r: 'read-only', w: 'this browser is read-only', o: 1 }), // a retrying page: reported once
      dialogLine({ t: 'alert', m: 'Saved', a: 'none' }),
    ]);
    const driver = new AgentBrowserDriver({ cli, initScript: assembled });
    await driver.beginObservation();
    const obs = await driver.endObservation();
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'Delete this study?', answer: 'dismiss' }, { type: 'alert', message: 'Saved', answer: 'none' }]);
    expect(obs.blockedWrites).toEqual([{ method: 'POST', path: '/api/projects', reason: 'read-only', why: 'this browser is read-only', onOpen: true }]);
    expect(obs.console.map((c) => c.text)).toEqual(['the app said something']); // Hoʻike's lines are not the app's console
  });

  it('a browser with the shim always says so, even when nothing was raised: "no dialog" is known', async () => {
    const driver = new AgentBrowserDriver({ cli: observingCli([]), initScript: shimOnly });
    await driver.beginObservation();
    expect((await driver.endObservation()).dialogs).toEqual([]);
  });

  it('a driver that was given no init script cannot say "none", and reports only what it saw', async () => {
    const quiet = new AgentBrowserDriver({ cli: observingCli([]) });
    await quiet.beginObservation();
    expect('dialogs' in (await quiet.endObservation())).toBe(false);
    const loud = new AgentBrowserDriver({ cli: observingCli([dialogLine({ t: 'confirm', m: 'x', a: 'dismiss' })]) });
    await loud.beginObservation();
    expect((await loud.endObservation()).dialogs).toEqual([{ type: 'confirm', message: 'x', answer: 'dismiss' }]);
  });

  it('hands the events of other parts (lane M\'s observers) on, unread by this driver', async () => {
    const vitals = { name: 'web-vitals', version: '1', order: 20, appliesTo: () => true, source: () => '(function () {})()', consolePrefix: '[hoike-vitals] ', readLine: (t: string) => ({ part: 'web-vitals', kind: 'vitals', data: JSON.parse(t) as unknown }) };
    const a = assembleInitScript([...builtinInitParts({ requestGuard: SPEC }), vitals], CTX);
    const driver = new AgentBrowserDriver({ cli: observingCli([msg('[hoike-vitals] {"lcp":1200}')]), initScript: a });
    await driver.beginObservation();
    const obs = await driver.endObservation();
    expect(obs.initEvents).toEqual([{ part: 'web-vitals', kind: 'vitals', data: { lcp: 1200 } }]);
    expect(obs.console).toEqual([]);
  });

  it('readConsole (the console extra) does not show Hoʻike\'s own lines either', async () => {
    const cli = new Cli((args) => (args[0] === 'console' ? { messages: [msg('app line', 'log'), dialogLine({ t: 'confirm', m: 'x', a: 'dismiss' })] } : { errors: [] }));
    const driver = new AgentBrowserDriver({ cli, initScript: assembled });
    expect((await driver.readConsole()).messages.map((m) => m.text)).toEqual(['app line']);
  });
});

describe('the dialog policy and the init script check', () => {
  it('setDialogPolicy sends one fixed script to the page, through the command line that may run only Hoʻike\'s scripts', async () => {
    const guardCli = new Cli();
    const driver = new AgentBrowserDriver({ cli: new Cli(), guardCli, initScript: assembled });
    await driver.setDialogPolicy('accept');
    await driver.setDialogPolicy(undefined);
    expect(guardCli.calls).toHaveLength(2);
    expect(guardCli.calls[0]![0]).toBe('eval');
    expect(guardCli.calls[0]![1]).toContain('"confirm":"accept"');
    expect(guardCli.calls[1]![1]).toContain('"confirm":"dismiss"');
    await new AgentBrowserDriver({ cli: new Cli() }).setDialogPolicy('accept'); // no trusted command line: nothing is sent, nothing throws
  });

  it('has seen a dialog when a step\'s end reported one, until something changes the page', async () => {
    const quiet = new AgentBrowserDriver({ cli: observingCli([]), initScript: shimOnly });
    await quiet.endObservation();
    expect(quiet.sawDialog()).toBe(false);
    const driver = new AgentBrowserDriver({ cli: observingCli([dialogLine({ t: 'confirm', m: 'Sure?', a: 'dismiss' })]), initScript: shimOnly });
    expect(driver.sawDialog()).toBe(false);
    await driver.endObservation();
    expect(driver.sawDialog()).toBe(true);
    await driver.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(driver.sawDialog()).toBe(false);
  });

  it('verifyInitScript is applied only when the page\'s sentinel names the version this browser was started with', async () => {
    const sentinel = (version: string): string => JSON.stringify({ version, parts: assembled.parts.map((p) => `${p.name}@${p.version}`) });
    const ok = new Cli(() => ({ result: sentinel(assembled.version) }));
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: ok, initScript: assembled }).verifyInitScript()).toMatchObject({ applied: true, version: assembled.version });
    expect(ok.calls[0]).toEqual(['eval', initSentinelScript()]);
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli(() => ({ result: sentinel('hoike-init@old') })), initScript: assembled }).verifyInitScript()).toMatchObject({ applied: false });
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli(() => ({ result: null })), initScript: assembled }).verifyInitScript()).toEqual({ applied: false });
    const failing = new Cli(() => { throw new Error('eval failed'); });
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: failing, initScript: assembled }).verifyInitScript()).toEqual({ applied: false });
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: ok }).verifyInitScript()).toEqual({ applied: false }); // started with no init script: nothing to verify
  });

  it('a browser whose script lost a part is not applied: the sentinel lists the parts that ran, and the dialog shim or the guard missing fails the check', async () => {
    const all = assembled.parts.map((p) => `${p.name}@${p.version}`);
    const sentinel = (parts: string[]): string => JSON.stringify({ version: assembled.version, parts });
    const check = (parts: string[]) => new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli(() => ({ result: sentinel(parts) })), initScript: assembled }).verifyInitScript();
    expect(await check(all)).toMatchObject({ applied: true });
    const noShim = await check(all.filter((p) => !p.startsWith('dialog-shim')));
    expect(noShim).toMatchObject({ applied: false, missing: [expect.stringMatching(/^dialog-shim@/)] });
    expect(await check(all.filter((p) => !p.startsWith('request-guard')))).toMatchObject({ applied: false, missing: [expect.stringMatching(/^request-guard@/)] });
    expect(await check([])).toMatchObject({ applied: false });
  });

  it('a measurement part that did not run is noted and skipped; only the guard and the shim stop the browser', async () => {
    const measured = assembleInitScript([...builtinInitParts({ requestGuard: SPEC }), staticInitScriptPart({ name: 'web-vitals', version: '1', order: 310, source: '(function () {})()' }), staticInitScriptPart({ name: 'loading-tracker', version: '1', order: 320, source: '(function () {})()' })], CTX);
    const all = measured.parts.map((p) => `${p.name}@${p.version}`);
    const check = (parts: string[]) => new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli(() => ({ result: JSON.stringify({ version: measured.version, parts }) })), initScript: measured }).verifyInitScript();
    const whole = await check(all);
    expect(whole).toMatchObject({ applied: true });
    expect(whole.skipped).toBeUndefined();
    // The observers threw (an observer type the build lacks): the browser still opens, and says what it lacks.
    expect(await check(all.filter((p) => !p.startsWith('web-vitals') && !p.startsWith('loading-tracker')))).toMatchObject({ applied: true, skipped: ['web-vitals@1', 'loading-tracker@1'] });
    expect(await check(all.filter((p) => !p.startsWith('web-vitals')))).toMatchObject({ applied: true, skipped: ['web-vitals@1'] });
    // The shim or the guard is what a browser must have, with or without the rest.
    const noShim = await check(all.filter((p) => !p.startsWith('dialog-shim')));
    expect(noShim).toMatchObject({ applied: false, missing: [expect.stringMatching(/^dialog-shim@/)] });
    expect(await check(all.filter((p) => !p.startsWith('request-guard') && !p.startsWith('web-vitals')))).toMatchObject({ applied: false, missing: [expect.stringMatching(/^request-guard@/)], skipped: ['web-vitals@1'] });
  });

  it('detectBotCheck runs the fixed read-only script and reads its answer; a page that cannot be read says none was found', async () => {
    const cli = new Cli(() => ({ result: JSON.stringify({ found: true, signal: 'element iframe[src*="challenges.cloudflare.com"]' }) }));
    const driver = new AgentBrowserDriver({ cli: new Cli(), guardCli: cli });
    expect(await driver.detectBotCheck()).toEqual({ found: true, signal: 'element iframe[src*="challenges.cloudflare.com"]' });
    expect(cli.calls).toEqual([['eval', BOT_CHECK_SCRIPT]]);
    expect(await new AgentBrowserDriver({ cli: new Cli(), guardCli: new Cli(() => { throw new Error('x'); }) }).detectBotCheck()).toEqual({ found: false });
    expect(await new AgentBrowserDriver({ cli: new Cli() }).detectBotCheck()).toEqual({ found: false });
  });
});

describe('closing the browser from outside', () => {
  const killer = (log: string[], how: CloseAndKillResult['how'] = 'killed') => async (reason: string): Promise<CloseAndKillResult> => { log.push(`kill ${reason}`); return { how, killed: [1] }; };

  it('forceClose shuts the session down first, runs the killer once for however many callers, and removes the init script file after', async () => {
    const log: string[] = [];
    const control = new SessionControl();
    const driver = new AgentBrowserDriver({ cli: new Cli(), control, killer: killer(log), onClosed: async () => { log.push('files removed'); } });
    const [a, b] = await Promise.all([driver.forceClose!('cancelled_by_close'), driver.forceClose!('native_dialog_unhandled')]);
    expect(a).toBe(b);
    expect(log).toEqual(['kill cancelled_by_close', 'files removed']);
    expect(control.closed).toEqual({ reason: 'cancelled_by_close' });
  });

  it('after a forced close the driver runs no command, and close() starts nothing (a `close` for a session with no daemon would start one)', async () => {
    const cli = new Cli();
    const log: string[] = [];
    const control = new SessionControl();
    const driver = new AgentBrowserDriver({ cli, control, killer: killer(log), onClosed: async () => { log.push('files removed'); } });
    await driver.forceClose!();
    await driver.close();
    expect(cli.calls).toEqual([]); // not even `close`
    expect(log.filter((l) => l === 'files removed')).toHaveLength(2); // removal is idempotent
  });

  it('a driver with no killer offers no forceClose, so a wrapper forwards nothing', () => {
    expect(new AgentBrowserDriver({ cli: new Cli() }).forceClose).toBeUndefined();
    expect(new AgentBrowserDriver({ cli: new Cli(), killer: killer([]) }).forceClose).toBeTypeOf('function');
  });

  it('says whether the browser was closed from outside, why, and how it ended, so its owner learns of a kill no call reported', async () => {
    const control = new SessionControl();
    const release: { fn?: () => void } = {};
    const driver = new AgentBrowserDriver({ cli: new Cli(), control, killer: async () => { await new Promise<void>((r) => { release.fn = r; }); return { how: 'killed', killed: [1] }; } });
    expect(driver.closedReason()).toBeUndefined();
    const closing = driver.forceClose!('native_dialog_unhandled');
    expect(driver.closedReason()).toEqual({ reason: 'native_dialog_unhandled' }); // closed, and the kill is still running
    release.fn!();
    await closing;
    expect(driver.closedReason()).toEqual({ reason: 'native_dialog_unhandled', how: 'killed' });
    expect(new AgentBrowserDriver({ cli: new Cli() }).closedReason()).toBeUndefined();
  });

  it('a close that left something running is tried again when asked again; one that ended well is not asked twice', async () => {
    let n = 0;
    const answers: Array<CloseAndKillResult['how']> = ['not_killed', 'killed'];
    const driver = new AgentBrowserDriver({ cli: new Cli(), control: new SessionControl(), killer: async () => ({ how: answers[n++]!, killed: [] }) });
    expect((await driver.forceClose!()).how).toBe('not_killed');
    expect(driver.closedReason()).toMatchObject({ how: 'not_killed' });
    expect((await driver.forceClose!()).how).toBe('killed'); // a second try, because the first left it running
    expect((await driver.forceClose!()).how).toBe('killed'); // and a third is the answer already given
    expect(n).toBe(2);
  });

  it('a killer that throws is a close that left the browser running, never an exception the caller has to know about', async () => {
    const driver = new AgentBrowserDriver({ cli: new Cli(), control: new SessionControl(), killer: async () => { throw new Error('ps is not there'); } });
    expect(await driver.forceClose!()).toMatchObject({ how: 'not_killed', detail: 'ps is not there' });
  });

  it('a close that is not forced is the close it always was', async () => {
    const cli = new Cli();
    await new AgentBrowserDriver({ cli, control: new SessionControl() }).close();
    expect(cli.calls).toEqual([['close']]);
  });
});

describe('createAgentBrowserDriver', () => {
  it('writes the init script to a private file named to every command, offers forceClose, and removes the file when it is closed from outside', async () => {
    // `process.execPath` stands in for agent-browser: it refuses the arguments at once, so nothing is started and nothing is killed.
    const driver = createAgentBrowserDriver(`ut-${String(process.pid)}`, { binary: process.execPath, requestGuard: SPEC, env: { PATH: process.env['PATH'] ?? '', HOME: '/nonexistent' }, watchdog: false });
    expect(driver.forceClose).toBeTypeOf('function');
    // The file is where the first command would name it: read it back through a command that fails, via the env the cli builds.
    const rawCli = (driver as unknown as { cli: { childEnv(): NodeJS.ProcessEnv } }).cli;
    const path = rawCli.childEnv()['AGENT_BROWSER_INIT_SCRIPTS']!;
    expect(path).toMatch(/hoike-init-[^/]+\/init\.js$/);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('__hoikeGuard');
    expect(text).toContain('__hoikeDialog');
    expect(text.indexOf('__hoikeGuard')).toBeLessThan(text.indexOf('__hoikeDialog'));
    await driver.forceClose!();
    expect(existsSync(path)).toBe(false);
    await expect(driver.snapshot()).rejects.toBeInstanceOf(BrowserClosedError);
  });
});
