import { runInNewContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DIALOG_MARKER, dialogPolicyScript, dialogShimPart, dialogShimSource, isDefaultDialogAnswer, parseDialogLine, scrubDialogText, shimPolicyOf } from './dialog-shim.js';

// The dialog shim (layer 1), run against a fake window in a `vm` context: what it answers, what it reports, and how a policy is set. The real
// browser's side of this (a page that calls confirm() never blocks) is dialog-shim.integration.test.ts, which is opt-in.

interface FakePage {
  win: Record<string, any>;
  lines: string[];
  run<T>(js: string): T;
  /** Raises beforeunload on the window as the browser does, with a real-looking event; returns what the page did to the REAL event. */
  unload(): { defaultPrevented: boolean; returnValue: unknown };
}

function fakePage(): FakePage {
  const lines: string[] = [];
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const win: Record<string, any> = {
    console: { info: (...a: unknown[]) => lines.push(a.join(' ')) },
    addEventListener(type: string, fn: (ev: unknown) => void) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    removeEventListener(type: string, fn: (ev: unknown) => void) { listeners.set(type, (listeners.get(type) ?? []).filter((l) => l !== fn)); },
  };
  win['window'] = win;
  win['console'].info = win['console'].info.bind(win['console']);
  const ctx = { ...win, window: win };
  return {
    win, lines,
    run: <T>(js: string): T => runInNewContext(js, ctx) as T,
    unload() {
      const real = { type: 'beforeunload', defaultPrevented: false, returnValue: '' as unknown, preventDefault() { this.defaultPrevented = true; } };
      for (const l of listeners.get('beforeunload') ?? []) l(real);
      return { defaultPrevented: real.defaultPrevented, returnValue: real.returnValue };
    },
  };
}

const reports = (page: FakePage): unknown[] => page.lines.filter((l) => l.startsWith(DIALOG_MARKER)).map((l) => JSON.parse(l.slice(DIALOG_MARKER.length)));

describe('the dialog shim script', () => {
  it('is valid JavaScript, installs once, and a second run does nothing', () => {
    expect(() => new Script(dialogShimSource())).not.toThrow();
    const page = fakePage();
    expect(page.run(dialogShimSource())).toBe('installed');
    expect(page.run(dialogShimSource())).toBe('present');
  });

  it('answers a confirm and a prompt with a dismiss by default, an alert and a print with nothing, and reports each once', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    expect(page.run('window.confirm("Delete this study?")')).toBe(false);
    expect(page.run('window.prompt("Name?", "dflt")')).toBe(null);
    expect(page.run('window.alert("Saved!")')).toBeUndefined();
    expect(page.run('window.print()')).toBeUndefined();
    expect(reports(page)).toEqual([
      { t: 'confirm', m: 'Delete this study?', a: 'dismiss' },
      { t: 'prompt', m: 'Name?', a: 'dismiss' },
      { t: 'alert', m: 'Saved!', a: 'none' },
      { t: 'print', m: '', a: 'none' },
    ]);
  });

  it('accepts a confirm and answers a prompt with its default, or with the step\'s text, when the policy says so', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    expect(page.run(dialogPolicyScript('accept'))).toBe('set');
    expect(page.run('window.confirm("Sure?")')).toBe(true);
    expect(page.run('window.prompt("Name?", "dflt")')).toBe('dflt');
    expect(page.run('window.prompt("Name?")')).toBe('');
    expect(page.run(dialogPolicyScript({ accept: true, text: 'Ruth' }))).toBe('set');
    expect(page.run('window.prompt("Name?", "dflt")')).toBe('Ruth');
    expect(page.run(dialogPolicyScript({ accept: false }))).toBe('set');
    expect(page.run('window.confirm("Sure?")')).toBe(false);
    expect(page.run('window.prompt("Name?", "dflt")')).toBe(null);
    page.run(dialogPolicyScript('accept'));
    page.run(dialogPolicyScript(undefined)); // back to the default
    expect(page.run('window.confirm("Sure?")')).toBe(false);
    // That an answer was typed in is reported, what it was is not: the step's own word is often a fixture's value, and the report goes on to the outcome and the kit.
    expect(reports(page).filter((r) => (r as { x?: number }).x !== undefined)).toEqual([{ t: 'prompt', m: 'Name?', a: 'accept', x: 1 }]);
    expect(page.lines.join('\n')).not.toContain('Ruth');
  });

  it('cuts a long message to 200 characters in the page, and survives a message that cannot be turned into text', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    page.run(`window.confirm("${'x'.repeat(500)}")`);
    page.run('window.confirm({ toString() { throw new Error("no") } })');
    const [long, odd] = reports(page) as Array<{ m: string }>;
    expect(long!.m).toHaveLength(200);
    expect(odd!.m).toBe('');
  });

  it('stops reporting after 100 dialogs in one document (a page that loops on confirm cannot flood the console), and keeps answering', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    for (let i = 0; i < 130; i++) expect(page.run('window.confirm("again")')).toBe(false);
    expect(reports(page)).toHaveLength(100);
  });

  it('uses the console it found before any page script, so a page that silences its own console cannot silence the report', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    page.win['console'].info = (): void => undefined; // the page replaces it afterwards
    page.run('window.confirm("quiet?")');
    expect(reports(page)).toEqual([{ t: 'confirm', m: 'quiet?', a: 'dismiss' }]);
  });

  it('neutralises beforeunload: the page\'s handler runs on a stand-in, the real event is never prevented, and a handler that asked for a prompt is reported as left', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    page.run(`window.addEventListener('beforeunload', function (e) { window.__ran = true; e.preventDefault(); e.returnValue = 'Unsaved changes'; })`);
    const real = page.unload();
    expect(page.win['__ran']).toBe(true); // the page still got to save its draft
    expect(real).toEqual({ defaultPrevented: false, returnValue: '' }); // and Chrome has nothing to show
    expect(reports(page)).toEqual([{ t: 'beforeunload', m: 'Unsaved changes', a: 'leave' }]);
  });

  it('a beforeunload handler that does not ask for a prompt is not reported, and one set through onbeforeunload is neutralised too', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    page.run(`window.addEventListener('beforeunload', function () { window.__quiet = true; })`);
    page.unload();
    expect(page.win['__quiet']).toBe(true);
    expect(reports(page)).toEqual([]);
    page.run(`window.onbeforeunload = function () { return 'Leave?'; }`);
    page.unload();
    expect(reports(page)).toEqual([{ t: 'beforeunload', m: 'Leave?', a: 'leave' }]);
  });

  it('removeEventListener still removes a handler that was wrapped', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    page.run(`window.__h = function (e) { e.preventDefault(); }; window.addEventListener('beforeunload', window.__h); window.removeEventListener('beforeunload', window.__h);`);
    page.unload();
    expect(reports(page)).toEqual([]);
  });

  it('cannot be removed or replaced by name', () => {
    const page = fakePage();
    page.run(dialogShimSource());
    expect(page.run('(function () { try { delete window.__hoikeDialog; window.__hoikeDialog = null; } catch (e) {} return typeof window.__hoikeDialog; })()')).toBe('object');
  });
});

describe('the policy a step\'s dialog answer stands for', () => {
  it('maps each answer to what the shim reads', () => {
    expect(shimPolicyOf(undefined)).toEqual({ confirm: 'dismiss', prompt: { accept: false } });
    expect(shimPolicyOf('dismiss')).toEqual({ confirm: 'dismiss', prompt: { accept: false } });
    expect(shimPolicyOf('accept')).toEqual({ confirm: 'accept', prompt: { accept: true } });
    expect(shimPolicyOf({ accept: true, text: 'Ruth' })).toEqual({ confirm: 'accept', prompt: { accept: true, text: 'Ruth' } });
    expect(shimPolicyOf({ accept: true })).toEqual({ confirm: 'accept', prompt: { accept: true } });
    expect(shimPolicyOf({ accept: false, text: 'ignored' })).toEqual({ confirm: 'dismiss', prompt: { accept: false } });
  });

  it('knows which answers are the shim\'s own default, so nothing needs to be sent for them', () => {
    expect(isDefaultDialogAnswer(undefined)).toBe(true);
    expect(isDefaultDialogAnswer('dismiss')).toBe(true);
    expect(isDefaultDialogAnswer({ accept: false })).toBe(true);
    expect(isDefaultDialogAnswer('accept')).toBe(false);
    expect(isDefaultDialogAnswer({ accept: true, text: 'x' })).toBe(false);
  });

  it('writes the text of a prompt answer as data, never as script', () => {
    const script = dialogPolicyScript({ accept: true, text: '"); window.__pwned = 1; ("' });
    const page = fakePage();
    page.run(dialogShimSource());
    page.run(script);
    expect(page.win['__pwned']).toBeUndefined();
    expect(page.run('window.prompt("x")')).toBe('"); window.__pwned = 1; ("');
    expect(runInNewContext(dialogPolicyScript('accept'), { window: {} })).toBe('no shim'); // a document with no shim says so
  });
});

describe('reading a shim line back', () => {
  it('turns a line into a record, scrubbed, and refuses anything the shim did not write', () => {
    expect(parseDialogLine('{"t":"confirm","m":"Delete study 3?","a":"dismiss"}')).toEqual({ type: 'confirm', message: 'Delete study 3?', answer: 'dismiss' });
    expect(parseDialogLine('{"t":"prompt","m":"Name?","a":"accept","x":1}')).toEqual({ type: 'prompt', message: 'Name?', answer: 'accept', answered: true });
    expect(parseDialogLine('{"t":"prompt","m":"Name?","a":"accept","x":"an invite code"}')).toEqual({ type: 'prompt', message: 'Name?', answer: 'accept' }); // a text in the mark's place is never stored
    expect(parseDialogLine('{"t":"confirm","m":"Remove ruth@example.com from the group?","a":"dismiss"}')!.message).toBe('Remove [email] from the group?'); // an address is scrubbed
    expect(scrubDialogText('Call +1 (843) 555-0100 on 2026-11-24, study 12345')).toBe('Call [phone] on 2026-11-24, study 12345'); // a phone number is, a date and an id are not
    for (const bad of ['not json', '{"t":"nope","m":"","a":"none"}', '{"t":"confirm","m":"","a":"maybe"}', '{"m":"x"}', '[]']) expect(parseDialogLine(bad), bad).toBeUndefined();
  });

  it('is an init-script part that goes after the request guard and reads its own lines', () => {
    expect(dialogShimPart).toMatchObject({ name: 'dialog-shim', order: 10, consolePrefix: DIALOG_MARKER });
    expect(dialogShimPart.readLine!('{"t":"alert","m":"hi","a":"none"}')).toEqual({ part: 'dialog-shim', kind: 'dialog', data: { type: 'alert', message: 'hi', answer: 'none' } });
    expect(dialogShimPart.readLine!('nope')).toBeUndefined();
  });
});
