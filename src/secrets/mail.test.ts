import { describe, expect, it } from 'vitest';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import type { InboxWant } from '../control/step-schema.js';
import { withOriginGuard } from '../screens/origin-guard.js';
import { engine, stepCtx } from '../steps/test-kit.js';
import { redactSecrets } from '../session/redact.js';
import { secretsOfLink, withNamedSecrets } from './named-secrets.js';
import type { JourneyStep } from '../control/types.js';
import { jobSecretsOf, secretStoreOf } from './store.js';

// A mail's code and link at the browser's wall: when they are asked for, where they are used, and that nothing says them. With real Chrome: `serve/making.integration.test.ts`.

const SITE = 'https://books.test';
const CODE = '481516';
const LINK = `${SITE}/verify?ticket=tk_0123456789abcdef`;
const page = (): FixtureSpec => ({ start: 'p', transitions: [], states: [{ sig: 'p', url: `${SITE}/sign-up`, elements: [{ ref: '@e1', role: 'heading', name: `Your code is ${CODE}` }, { ref: '@e2', role: 'textbox', name: 'Code' }] }] });

function wrapped(answer: string, origins = [SITE], typing?: () => boolean) {
  const inner = new FixtureDriver(page());
  const sent: EngineEvent[] = [];
  const asked: InboxWant[] = [];
  // The page repeats the code once it has it, as a careless app might.
  const read = inner.snapshot.bind(inner);
  inner.snapshot = async () => { const s = await read(); return sent.length > 0 ? s : { ...s, elements: s.elements.filter((e) => e.role !== 'heading') }; };
  inner.dispatch = async (e) => { sent.push(e); };
  const met = jobSecretsOf(secretStoreOf({})); // as `openSessionBrowser` has it
  const wall = withNamedSecrets(inner, { secrets: met, allowedOrigins: () => origins, ...(typing !== undefined ? { typing } : {}), mail: async (w) => { asked.push(w); met.redactToo(w.want === 'code' ? [answer] : secretsOfLink(answer, w.path)); return answer; } });
  return { driver: withOriginGuard(wall, origins, `${SITE}/`), wall, inner, sent, asked };
}
const typeCode: JourneyStep & { event: EngineEvent } = { event: { kind: 'fill', payload: '{{inbox.code}}' }, targetName: 'Code' };
const open = (payload: string): JourneyStep => ({ event: { kind: 'navigate', payload } });

describe('the code of a mail', () => {
  it('is asked for at the keystroke, typed, and in nothing the step or the page says', async () => {
    const w = wrapped(CODE);
    const out = await engine().execute(typeCode, stepCtx(w.driver));
    expect(out).toMatchObject({ status: 'pass' });
    expect(w.sent.map((e) => e.payload)).toEqual([CODE]);
    expect(w.asked).toEqual([{ want: 'code' }]);
    expect(JSON.stringify([out, await w.driver.snapshot()])).not.toContain(CODE);
  });

  it('isn’t asked for when it could not be typed: a code is good for one use', async () => {
    const elsewhere = wrapped(CODE, ['https://other.test']);
    await expect(elsewhere.wall.dispatch({ ...typeCode.event, target: { ref: '@e2' } })).rejects.toThrow(/the mailed code is not typed on https:\/\/books\.test/);
    const listening = wrapped(CODE);
    await listening.driver.evalScript!('document.title');
    expect((await engine().execute(typeCode, stepCtx(listening.driver))).reason).toMatch(/could be listening/);
    expect([...elsewhere.asked, ...listening.asked]).toEqual([]);
  });

  it('where no mail can be read, the step is refused, and says so', async () => {
    const out = await engine().execute(typeCode, stepCtx(new FixtureDriver(page())));
    expect(out).toMatchObject({ status: 'fail', reason: expect.stringContaining('no mail can be read here') });
  });
});

describe('the link of a mail', () => {
  it('is opened on the environment’s own addresses, and no result holds its ticket', async () => {
    const w = wrapped(LINK);
    const out = await engine().execute(open('{{inbox.link:/verify}}'), stepCtx(w.driver));
    expect(out).toMatchObject({ status: 'pass' });
    expect(w.asked).toEqual([{ want: 'link', path: '/verify' }]);
    expect(w.sent.map((e) => e.payload)).toEqual([LINK]);
    expect(JSON.stringify(out)).not.toContain('tk_0123456789abcdef');
  });

  it('to another host is never opened: the step stops and names the host, and nothing else of the link', async () => {
    for (const [link, host] of [['https://evil.test/verify?ticket=tk_0123456789abcdef', 'evil.test'], ['http://books.test/verify?ticket=tk_0123456789abcdef', 'books.test'], ['https://books.test.evil.test/x?ticket=tk_0123456789abcdef', 'books.test.evil.test'], ['https://books.test@evil.test/?ticket=tk_0123456789abcdef', 'evil.test'], ['javascript:alert(1)', 'no web address']] as const) {
      const w = wrapped(link);
      const out = await engine().execute(open('{{inbox.link}}'), stepCtx(w.driver));
      expect(out.status, link).toBe('fail');
      expect(out.reason).toContain(`the link in the mail leads to ${host}, which is not one of this environment’s addresses`);
      expect(JSON.stringify(out)).not.toContain('tk_0123456789abcdef');
      expect(w.sent).toEqual([]);
    }
  });

  it('every value it asks with, and every part of its path after the named one, is taken out of its address, whatever its length', () => {
    const said = (path: string, named?: string): string => redactSecrets(`Opened ${SITE}${path} now`, Object.fromEntries(secretsOfLink(`${SITE}${path}`, named).map((v, i) => [String(i), v])));
    for (const [path, named, out] of [
      ['/verify?ticket=tk_0123456789abcdef', '/verify', '/verify?ticket=[redacted]'],
      ['/verify/482913', '/verify', '/verify/[redacted]'],
      ['/invite/x7k2pq', undefined, '/invite/[redacted]'],
      ['/magic/abcdefghijklmnop', '/magic', '/magic/[redacted]'],
      ['/r?t=abc1234&next=dashboard', '/r', '/r?t=[redacted][redacted]'],
      ['/r?t=a7&u=1', '/r', '/r[redacted][redacted]'],
      ['/verify/email/482', '/verify', '/[redacted]'],
      ['/verify#c=48151', '/verify', '/verify#c=[redacted]'],
      ['/#/verify?token=abcdefgh12', undefined, '/[redacted]?token=[redacted]'],
      ['/welcome-back', undefined, '/welcome-back'],
      ['/verification?ticket=tk_0123456789abcdef', undefined, '/verification?ticket=[redacted]'],
      // No path is named, and the first part is itself the ticket.
      ['/3f9a8b7c6d5e4f3a2b1c0d9e', undefined, '/[redacted]'],
      ['/tk0123456789abcdef', undefined, '/[redacted]'],
      ['/aBcDeFgHiJkLmNoP', undefined, '/[redacted]'],
      ['/abcdefghijklmnopqrstuvwx', undefined, '/[redacted]'],
      ['/482913', undefined, '/[redacted]'],
      ['/tk0123456789abcdef/confirm', undefined, '/[redacted]'],
      // Padded, and after a semicolon.
      ['/verify?dG9rZW4xMjM0NTY3ODk=', '/verify', '/verify?[redacted]'],
      ['/verify?t=dG9rZW4xMjM0NTY3ODk=', '/verify', '/verify?t=[redacted]'],
      ['/verify;t=abc123456', undefined, '/verify;t=[redacted]'],
      ['/verify;t=abc123456/x7k2pq', '/verify', '/verify;t=[redacted]/[redacted]'],
      ['/verify?a=1;t=abc123456', '/verify', '/verify?a=[redacted]'],
    ] as const) {
      expect(said(path, named), path).toBe(`Opened ${SITE}${out} now`);
      expect(URL.canParse(`${SITE}${out}`), path).toBe(true);
    }
  });

  it('a plain word of it stays readable in the app, and so does the site it leads on to', () => {
    const values = Object.fromEntries(secretsOfLink(`${SITE}/r?t=abc1234&next=dashboard&to=${encodeURIComponent(`${SITE}/start?key=zz99zz`)}`, '/r').map((v, i) => [String(i), v]));
    expect(redactSecrets(`Open your dashboard at ${SITE}/start`, values)).toBe(`Open your dashboard at ${SITE}/start`);
    expect(redactSecrets('abc1234 zz99zz', values)).toBe('[redacted] [redacted]');
  });

  it('a ticket that starts with a slash, one that is padded and one after a semicolon are taken out wherever the app shows them again', () => {
    for (const [query, shown] of [
      ['?ticket=/9j4AAQSk+abc/xYz12==', ['/9j4AAQSk+abc/xYz12==', '%2F9j4AAQSk%2Babc%2FxYz12%3D%3D']],
      ['?ticket=%2F9j4AAQSk%2Babc%2FxYz12%3D%3D', ['/9j4AAQSk+abc/xYz12==']],
      ['?dG9rZW4xMjM0NTY3ODk=', ['dG9rZW4xMjM0NTY3ODk=', 'dG9rZW4xMjM0NTY3ODk']],
      ['?a=1;t=abc123456', ['abc123456']],
    ] as const) {
      const values = Object.fromEntries(secretsOfLink(`${SITE}/verify${query}`, '/verify').map((v, i) => [String(i), v]));
      for (const s of shown) expect(redactSecrets(`Sent ${s} again`, values), s).toMatch(/^Sent (?:\/|%2F)?\[redacted\] again$/);
    }
  });

  it('a ticket with an extra = before it, or after an encoded semicolon, is taken out wherever the app shows it again', () => {
    for (const path of ['/verify?t==abc123def', '/verify?t=%3Dabc123def', '/verify%3Bt=abc123def', '/verify%3bt=abc123def', '/verify/x%3Bt=abc123def']) {
      for (const named of ['/verify', undefined]) {
        const values = Object.fromEntries(secretsOfLink(`${SITE}${path}`, named).map((v, i) => [String(i), v]));
        expect(redactSecrets('Sent abc123def again', values), path).toBe('Sent [redacted] again');
        expect(redactSecrets(`${SITE}${path}`, values), path).not.toContain('abc123def');
      }
    }
  });

  it('where to go next is no ticket: the page it names stays readable everywhere, and only its place in the link is hidden', () => {
    for (const next of ['/teams2', '/Dashboard', '/getting-started-with-books', '/organizations', '/teams2/Settings/Members', '/teams2?tab=Members', `${SITE}/teams2`, `${SITE}/Dashboard`]) {
      for (const asked of [next, encodeURIComponent(next)]) {
        const link = `${SITE}/reset?ticket=tk_0123456789abcdef&next=${asked}`;
        const values = Object.fromEntries(secretsOfLink(link, '/reset').map((v, i) => [String(i), v]));
        const page = next.replace(SITE, '').split('?')[0]!;
        expect(redactSecrets(`Now at ${SITE}${page}`, values), asked).toBe(`Now at ${SITE}${page}`);
        expect(redactSecrets(link, values), asked).toBe(`${SITE}/reset?ticket=[redacted][redacted]`);
      }
    }
    // What the page to go to next is asked with is hidden all the same, and so is a ticket in its path.
    const deep = Object.fromEntries(secretsOfLink(`${SITE}/reset?next=${encodeURIComponent('/teams2/x7k2pq?key=zz99zz')}`, '/reset').map((v, i) => [String(i), v]));
    expect(redactSecrets('x7k2pq zz99zz', deep)).toBe('[redacted] [redacted]');
  });

  it('a slashed ticket is told from a page by its +, its = or its length with digits and capitals', () => {
    for (const ticket of ['/9j4AAQSk+abc', '/9j4AAQSkabc=', '/9j4AAQSkZJRgABAQ', '/9j4AAQSk/ZJRgABAQ']) {
      for (const asked of [ticket, encodeURIComponent(ticket)]) {
        const values = Object.fromEntries(secretsOfLink(`${SITE}/verify?ticket=${asked}`, '/verify').map((v, i) => [String(i), v]));
        for (const s of [ticket, ticket.replace(/=+$/, '')]) expect(redactSecrets(`Sent ${s} again`, values), `${asked} as ${s}`).toBe('Sent /[redacted] again');
      }
    }
  });

  it('once one was opened, no script and no raw read runs in that browser again, wherever it goes: its history keeps the ticket', async () => {
    const w = wrapped(`${SITE}/tk0123456789abcdef`);
    const at = w.inner.snapshot;
    let url = `${SITE}/tk0123456789abcdef`;
    w.inner.snapshot = async () => ({ ...await at(), url });
    const ran: unknown[] = [];
    w.inner.evalScript = async (js) => { ran.push(js); return 'ran' as never; };
    w.inner.raw = async (argv) => { ran.push(argv); return 'ran' as never; };
    await w.wall.dispatch({ kind: 'navigate', payload: '{{inbox.link}}' });
    for (url of [url, `${SITE}/home`]) {
      await expect(w.wall.evalScript!('navigation.entries().map((e) => e.url).join(" ")')).rejects.toThrow(/sensitive_field: a mailed link was opened in this browser/);
      await expect(w.wall.raw!(['get', 'html', 'body'])).rejects.toThrow(/a mailed link was opened in this browser/);
    }
    expect(ran).toEqual([]);
    // One that acts like a hand on the page still does.
    await w.wall.raw!(['click', '@e1']);
    expect(ran).toEqual([['click', '@e1']]);
  });

  it('once one was opened, no raw command waits for an address: whether it came would tell the ticket a character at a time', async () => {
    const w = wrapped(LINK);
    const ran: string[][] = [];
    w.inner.raw = async (argv) => { ran.push(argv); return 'ran' as never; };
    const forAddress = ['wait', '--timeout', '500', '--url', '**ticket=tk_0*'];
    await w.wall.raw!(forAddress);
    await w.wall.dispatch({ kind: 'navigate', payload: '{{inbox.link}}' });
    await expect(w.wall.raw!(forAddress)).rejects.toThrow(/sensitive_field: a mailed link was opened in this browser.*waits for an address/);
    await w.wall.raw!(['wait', '--text', 'Welcome']);
    expect(ran).toEqual([forAddress, ['wait', '--text', 'Welcome']]);
  });

  it('isn’t opened after a script or a raw command ran in that browser, and no mail is asked for: a second tab could read its address', async () => {
    for (const first of ['script', 'raw'] as const) {
      const w = wrapped(LINK);
      w.inner.raw = async () => 'ran' as never;
      await (first === 'script' ? w.wall.evalScript!('document.title') : w.wall.raw!(['eval', 'document.title']));
      const out = await engine().execute(open('{{inbox.link:/verify}}'), stepCtx(w.driver));
      expect(out, first).toMatchObject({ status: 'fail', reason: expect.stringMatching(/the mailed link was not opened: a script or a raw command ran in this browser.*in another journey/) });
      expect([w.asked, w.sent], first).toEqual([[], []]);
    }
  });

  it('none is opened once typing is over', async () => {
    const over = wrapped(LINK, [SITE], () => false);
    await expect(over.wall.dispatch({ kind: 'navigate', payload: '{{inbox.link}}' })).rejects.toThrow(/the mailed link was not opened: in a live session that signed in a mail is used only by the sign-in, and the sign-in is over/);
    expect([over.asked, over.sent]).toEqual([[], []]);
  });
});
