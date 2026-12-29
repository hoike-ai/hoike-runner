import { describe, expect, it } from 'vitest';
import { FixtureDriver, type ScreenshotImage } from '../core/driver.js';
import { shownTexts, type LayoutSnapshot } from '../medium/browser/shown-text.js';
import { withNamedSecrets } from './named-secrets.js';
import { textsShow } from './pictures.js';
import { storeFor } from './test-kit.js';

const PIN = '482913';
const LONG = `${'hunter'}2-Iiii`;

describe('whether a page shows a value', () => {
  it.each<[string, string[], string]>([
    ['on a line of its own', ['Your code', '482913', 'Next'], PIN],
    ['after a line break in one text', ['Your code\n482913'], PIN],
    ['between other words and signs', ['code:482913.'], PIN],
    ['one letter to a box', ['4', '8', '2', '9', '1', '3'], PIN],
    ['in groups', ['482 913'], PIN],
    ['with a dash', ['482-913'], PIN],
    ['with a long dash, after a word and a dash', ['code\u2014482\u2013913'], PIN],
    ['with a soft hyphen in it', [`${LONG.slice(0, 4)}\u00ad${LONG.slice(4)}`], LONG],
    ['with zero-width characters in it', [[...LONG].join('\u200b')], LONG],
    ['a PIN in groups, in pieces', ['Your code', '48', '-', '29', '-', '13', '7 days'], PIN],
    ['a PIN with a dash, after a piece that ends in a number', ['Step 5', '482-913', '7 days'], PIN],
    ['a PIN after a dash', ['Code -482913', 'Room 12'], PIN],
    ['a PIN of digits and dashes, without them', ['1229'], '12-29'],
    ['a short word, without the dash it has', ['ab12c'], 'ab-12c'],
    ['without the dash it has', ['hunter2 iiii'], LONG],
    ['in another case', ['HUNTER2-IIII'], LONG],
    ['in pieces, inside other text', ['xhun', 'ter2-', ' iiiix'], LONG],
    ['in wide letters', ['ｈｕｎｔｅｒ２-Iiii'], LONG],
    ['as an address writes it', ['?p=a%26b%3Dc%26d%3De'], 'a&b=c&d=e'],
  ])('%s', (_how, texts, value) => { expect(textsShow(texts, [value])).toBe(true); });
  it.each<[string, string[], string]>([
    ['inside a longer number', ['1482913', '4829130'], PIN],
    ['a part of it', ['482', '91'], PIN],
    ['only dots', ['••••••'], PIN],
    ['inside a longer number, with an invisible character before it', ['1\u200b482913'], PIN],
    ['a PIN in a date', ['2026-12-29', '12-29-2026'], '1229'],
    ['a PIN in a date with long dashes', ['2026\u201312\u201329'], '1229'],
    ['a PIN in a range', ['Dec 12 - 29'], '1229'],
    ['a PIN in a date with slashes', ['12/29/2026'], '1229'],
    ['a PIN in a date in pieces', ['2026', '-', '12', '-', '29'], '1229'],
    ['a value of dashes and two letters, in any word', ['about'], 'ab------'],
    ['a value too short to look for', ['abc'], 'abc'],
  ])('not %s', (_how, texts, value) => { expect(textsShow(texts, [value])).toBe(false); });
});

it('reads a field as it shows: its text or its placeholder, and nothing of one that shows dots or can’t be seen', () => {
  const strings: string[] = [];
  const s = (x: string): number => { const at = strings.indexOf(x); return at >= 0 ? at : strings.push(x) - 1; };
  const fields: Array<[tag: string, type: string, value: string, placeholder: string, visibility: string, security: string]> = [
    ['INPUT', 'text', 'plain', 'no', 'visible', 'none'], ['INPUT', 'text', '', 'hint', 'visible', 'none'], ['INPUT', 'password', 'hidden1', '', 'visible', 'disc'],
    ['INPUT', 'text', 'hidden2', '', 'hidden', 'none'], ['INPUT', 'checkbox', 'hidden3', '', 'visible', 'none'], ['TEXTAREA', '', 'area', '', 'visible', 'none'],
  ];
  const rare = (tag: string): { index: number[]; value: number[] } => {
    const index = fields.flatMap(([t], i) => (t === tag ? [i] : []));
    return { index, value: index.map((i) => s(fields[i]![2])) };
  };
  const snapshot: LayoutSnapshot = { strings, documents: [{
    nodes: { nodeName: fields.map(([t]) => s(t)), nodeValue: fields.map(() => -1), parentIndex: fields.map(() => -1), attributes: fields.map(([, type, , p]) => [s('type'), s(type), s('placeholder'), s(p)]), inputValue: rare('INPUT'), textValue: rare('TEXTAREA') },
    layout: { nodeIndex: fields.map((_f, i) => i), styles: fields.map(([, , , , v, d]) => [s(v), s(d)]), text: fields.map(() => -1) },
  }] };
  expect(shownTexts(snapshot)).toEqual(['plain', 'hint', 'area']);
});

describe('a value the sign-in typed', () => {
  const SITE = 'https://app.test';
  class Page extends FixtureDriver {
    says = '';
    async screenshot(): Promise<ScreenshotImage> { return { bytes: new Uint8Array(1), contentType: 'image/png' } as ScreenshotImage; }
    override async shownText(): Promise<string[]> { return [this.says]; }
    field: 'secret' | 'plain' | undefined;
    async hideTyping(): Promise<'secret' | 'plain' | undefined> { return this.field; }
  }
  const open = async (value: string, field?: 'secret' | 'plain', label = 'Password', byStep = false): Promise<{ page: Page; wall: ReturnType<typeof withNamedSecrets> }> => {
    const page = new Page({ start: 'in', states: [{ sig: 'in', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'textbox', name: label }] }], transitions: [{ fromSig: 'in', eventKind: 'fill', toSig: 'in' }, { fromSig: 'in', eventKind: 'click', toSig: 'in' }] });
    page.field = field;
    let signingIn = !byStep;
    const wall = withNamedSecrets(page, { secrets: storeFor([SITE], { word: value }), allowedOrigins: () => [SITE], typing: () => byStep || signingIn, signingIn: () => signingIn });
    await wall.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: '{{secret.word}}' });
    signingIn = false;
    await wall.dispatch({ kind: 'click', target: { ref: '@e1' } });
    return { page, wall };
  };
  it('is in no later picture', async () => {
    const { page, wall } = await open(LONG);
    page.says = 'Welcome';
    await wall.screenshot!();
    page.says = `Your password is ${LONG}`;
    await expect(wall.screenshot!()).rejects.toThrow('no picture was kept: the page shows a secret that was typed');
  });
  it.each<[string, 'secret' | 'plain' | undefined, string]>([
    ['a field that says it is secret', 'secret', 'Entry'], ['a field whose label says so', 'plain', 'One-time code'], ['a field that could not be read', undefined, 'User name'],
  ])('is looked for when it went into %s', async (_how, field, label) => {
    const { page, wall } = await open('booksadmin', field, label);
    page.says = 'Signed in as booksadmin';
    await expect(wall.screenshot!()).rejects.toThrow('no picture was kept');
  });
  it('may be shown when it went into any other field: it is a user name', async () => {
    const { page, wall } = await open('booksadmin', 'plain', 'User name');
    page.says = 'Signed in as booksadmin';
    await wall.screenshot!();
  });
  it.each<[string, string, string]>([
    ['an email address, in a field that names a code', 'owner@acme.test', 'Email for your sign-in code'], ['an email address, in a field that names a passkey', 'owner@acme.test', 'Email or passkey'],
    ['a user name, in a field that names a passkey', 'booksadmin', 'User name or passkey'], ['a user name', 'booksadmin', 'User name'],
  ])('may be shown, typed by the sign-in or by a step: %s', async (_how, value, label) => {
    for (const byStep of [false, true]) {
      const { page, wall } = await open(value, 'plain', label, byStep);
      page.says = `Signed in as ${value}`;
      await wall.screenshot!();
    }
  });
  it('is looked for when a step typed it into a secret field, an email address too', async () => {
    const { page, wall } = await open('owner@acme.test', 'secret', 'Entry', true);
    page.says = 'Signed in as owner@acme.test';
    await expect(wall.screenshot!()).rejects.toThrow('no picture was kept');
  });
  it('is looked for right after a step typed it, whatever the field', async () => {
    const { page, wall } = await open('booksadmin', 'plain', 'User name', true);
    await wall.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: '{{secret.word}}' });
    page.says = 'Hello booksadmin';
    await expect(wall.screenshot!()).rejects.toThrow('no picture was kept');
  });
  it('is looked for before the picture too: it can be gone after it', async () => {
    const { page, wall } = await open(LONG);
    const said = [LONG, ''];
    page.shownText = async () => [said.shift() ?? ''];
    await expect(wall.screenshot!()).rejects.toThrow('no picture was kept: the page shows a secret that was typed');
  });
  it('may be shown when it is an email address: the app says who is signed in', async () => {
    const { page, wall } = await open('owner@acme.test', 'plain', 'Email');
    page.says = 'Signed in as owner@acme.test';
    await wall.screenshot!();
  });
});
