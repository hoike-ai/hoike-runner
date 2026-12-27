import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { looksSecret, redactText, scrubConsole, scrubHar, scrubUrl, withSecretPathSegments } from './scrub.js';

const fx = (n: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), 'utf8'));
const STEP_START = Date.parse('2026-10-30T10:00:00.000Z');
const SECRETS = ['TOPSECRET', 'hunter2', 'abc123', 'SECRET123', 'pw0rd'];

describe('the probe payload (real HAR shape with Authorization, postData, cookies, ?token=)', () => {
  const network = scrubHar(fx('probe-har'), STEP_START);
  const console_ = scrubConsole((fx('probe-console') as { messages: unknown }).messages, (fx('probe-errors') as { errors: unknown }).errors);

  it('no secret survives anywhere in the serialized replay', () => {
    const all = JSON.stringify({ network, console_ });
    for (const s of SECRETS) expect(all, s).not.toContain(s);
  });

  it('keeps method, path, status, type, timing; query names survive and x=1 stays', () => {
    expect(network[0]).toEqual({ method: 'GET', url: 'http://127.0.0.1:8123/api/ok?token=…&x=1', status: 200, type: 'fetch', startMs: 100, durationMs: 40, failed: false });
    expect(network[1]).toMatchObject({ method: 'POST', url: 'http://127.0.0.1:8123/api/save', status: 500, startMs: 200, failed: true });
  });

  it('the 500 and the 404 are failed; a missing status (status 0) is failed with no status field', () => {
    expect(network.map((n) => n.failed)).toEqual([false, true, true, true]);
    expect(network[3]).not.toHaveProperty('status');
    expect(network[3]!.url).toBe('https://cdn.example.com/a.js'); // userinfo and fragment dropped
  });

  it('never reads headers, postData, cookies or bodies into the stored object', () => {
    for (const n of network) expect(Object.keys(n).sort().every((k) => ['method', 'url', 'status', 'type', 'startMs', 'durationMs', 'failed'].includes(k))).toBe(true);
  });

  it('console keeps warnings, errors and page errors only, redacted', () => {
    expect(console_.map((c) => c.level)).toEqual(['warning', 'error', 'pageerror']);
    expect(console_[0]!.text).toBe('slow Bearer [redacted] thing');
    expect(console_[1]!.text).toBe('save failed https://x.test/cb?code=…&n=1');
    expect(console_[2]!.text).toContain('Uncaught Error: boom');
    expect(console_[2]!.text).toContain('at save (app.js:10:5)');
    expect(console_[2]!.text).toContain('token=[redacted]');
  });
});

describe('scrubUrl', () => {
  it('keeps a blob: URL readable instead of doubling its origin', () => {
    expect(scrubUrl('blob:https://staging.example.test/ab5f3bb3-889e-492f-802d-436abfb8e6be')).toBe('blob:https://staging.example.test/ab5f3bb3-889e-492f-802d-436abfb8e6be');
    expect(scrubUrl('blob:https://a.test/x?token=abc')).toBe('blob:https://a.test/x?token=…');
  });

  it('redacts query values by name and by shape, keeping names and benign values', () => {
    expect(scrubUrl('https://a.test/p?token=abc&page=2&name=bob')).toBe('https://a.test/p?token=…&page=2&name=bob');
    expect(scrubUrl('https://a.test/p?q=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig')).toBe('https://a.test/p?q=…');
    expect(scrubUrl('https://a.test/p?q=abcdefghijklmnopqrstuvwxyz0123')).toBe('https://a.test/p?q=…');
    expect(scrubUrl('https://a.test/p?__clerk_db_jwt=x&state=y&otp=1')).toBe('https://a.test/p?__clerk_db_jwt=…&state=…&otp=…');
  });
  it('redacts secret-looking path segments but keeps ids and words', () => {
    expect(scrubUrl('https://a.test/reset/abcdefghijklmnopqrstuvwx1234/confirm')).toBe('https://a.test/reset/…/confirm');
    expect(scrubUrl('https://a.test/groups/0f8fad5b-d9cb-469f-a165-70867728950e/members')).toBe('https://a.test/groups/0f8fad5b-d9cb-469f-a165-70867728950e/members');
    expect(scrubUrl('https://a.test/api/groups')).toBe('https://a.test/api/groups');
  });
  it('redacts a UUID that follows a credential-flow segment, keeps one that is just an id', () => {
    expect(scrubUrl('https://a.test/invite/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c')).toBe('https://a.test/invite/…');
    expect(scrubUrl('https://a.test/reset-password/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c')).toBe('https://a.test/reset-password/…');
    expect(scrubUrl('https://a.test/groups/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c/members')).toBe('https://a.test/groups/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c/members');
    for (const flow of ['verify', 'magic-link', 'accept-invitation', 'confirm', 'unsubscribe', 'auth/callback', 'sso', 'activate']) {
      expect(scrubUrl(`https://a.test/${flow}/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c`), flow).toContain('/…');
    }
    // only the segment right after the flow name, and not the first segment
    expect(scrubUrl('https://a.test/invite/3f2b8c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c/groups/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe('https://a.test/invite/…/groups/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('drops userinfo and fragments, keeps relative urls relative, caps the length', () => {
    expect(scrubUrl('https://u:p@a.test/x#y')).toBe('https://a.test/x');
    expect(scrubUrl('/api/x?token=1#f')).toBe('/api/x?token=…');
    expect(scrubUrl(`https://a.test/${'a/'.repeat(400)}`).length).toBeLessThanOrEqual(500);
  });
  it('a value-less parameter stays a bare name', () => {
    expect(scrubUrl('https://a.test/p?flag&x=1')).toBe('https://a.test/p?flag&x=1');
  });
});

describe('redactText', () => {
  it('redacts Bearer and Basic credentials, JWTs, key=value pairs and long mixed tokens', () => {
    expect(redactText('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('Basic dXNlcjpwYXNz')).toBe('Basic [redacted]');
    expect(redactText('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc here')).toBe('jwt [redacted] here');
    expect(redactText('password=hunter2 and token: "x y"')).toBe('password=[redacted] and token: [redacted]');
    expect(redactText('id 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 end')).toBe('id [redacted] end');
  });
  it('leaves ordinary text, long plain words and short ids alone', () => {
    expect(redactText('Failed to load /api/groups (500)')).toBe('Failed to load /api/groups (500)');
    expect(redactText('Internationalizationandlocalizationconfigurationmanager')).toBe('Internationalizationandlocalizationconfigurationmanager');
  });
});

describe('a secret in a longer name (finding 1)', () => {
  const rows: Array<[string, string]> = [
    ['refresh_token=short-1 was refused', 'short-1'],
    ['client_secret=Zx81kQpL', 'Zx81kQpL'],
    ['401 {"accessToken":"tok_9f8e7d"}', 'tok_9f8e7d'],
    ['x-api-key: k-123', 'k-123'],
    ['userPassword="two words"', 'two words'],
  ];
  it('is redacted in text, a console error and a page error, and stays the same text the second time', () => {
    for (const [text, secret] of rows) {
      const once = redactText(text);
      expect(once, text).not.toContain(secret);
      expect(redactText(once), text).toBe(once);
      expect(JSON.stringify(scrubConsole([{ type: 'error', text }], [text])), text).not.toContain(secret);
    }
    expect(redactText('refresh_token=short-1 was refused')).toBe('refresh_token=[redacted] was refused');
  });
  it('the short names still count only as whole words', () => {
    expect(redactText('pwd=a1 pass=b2 auth=c3 session=d4 sid=e5')).toBe('pwd=[redacted] pass=[redacted] auth=[redacted] session=[redacted] sid=[redacted]');
    for (const text of ['bypass=yes', 'inside=1', 'author=Jane', 'compass: north']) expect(redactText(text), text).toBe(text);
  });
});

describe('redactText on addresses', () => {
  const url = 'https://staging.example.test/groups/0b5c3c7e-1111-4222-8333-444455556666/meetings/new';
  it('keeps an address with an id in its path readable, even inside a sentence', () => {
    expect(redactText(url)).toBe(url);
    expect(redactText(`The address is ${url}`)).toBe(`The address is ${url}`);
    expect(redactText('http://127.0.0.1:55302/groups/0b5c3c7e-1111-4222-8333-444455556666/meetings')).toBe('http://127.0.0.1:55302/groups/0b5c3c7e-1111-4222-8333-444455556666/meetings');
  });
  it('gives the same text when it runs twice, and never loops on an address that is not one', () => {
    for (const text of [`The address is ${url}`, 'http://[bad token=abcdef0123456789abcdef0123456789abcd', 'Bearer abcdefghij and http://x.com/a/b']) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
    expect(redactText('http://[bad token=abcdef0123456789abcdef0123456789abcd')).toBe('http://[bad token=[redacted]');
    expect(scrubUrl('http://[bad')).toBe('http://[bad');
  });
});

describe('an address that does not parse still loses the tokens in it', () => {
  const TOKEN = 'k8Hq2ZpL0vRtYw3XcB7nMa9Ds5FgJe1UiO4h';
  it('scrubUrl and redactText never return a long token that sits in an address new URL cannot parse', () => {
    for (const bad of [`https://staging.example.test:99999/x?q=${TOKEN}`, `https://host:NaN/callback?code=${TOKEN}`, `https://[::1/x?code=${TOKEN}`]) {
      expect(scrubUrl(bad), bad).not.toContain(TOKEN);
      expect(redactText(bad), bad).not.toContain(TOKEN);
      expect(redactText(`GET ${bad} failed with 500`), bad).not.toContain(TOKEN);
    }
    // The same address with a valid port was already scrubbed the ordinary way.
    expect(scrubUrl(`https://staging.example.test:443/x?q=${TOKEN}`)).toBe('https://staging.example.test/x?q=…');
  });
  it('keeps what is not secret in such an address, and does not change an address that parses', () => {
    expect(redactText('GET https://host:NaN/callback?step=2 failed')).toBe('GET https://host:NaN/callback?step=2 failed');
    const ok = 'https://staging.example.test/groups/0b5c3c7e-1111-4222-8333-444455556666/meetings/new';
    expect(redactText(`see ${ok}`)).toBe(`see ${ok}`);
  });
});

describe('looksSecret', () => {
  it('flags JWTs and 24+ character tokens, not short values or UUIDs', () => {
    expect(looksSecret('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.x')).toBe(true);
    expect(looksSecret('abcdefghijklmnopqrstuvwx')).toBe(true);
    expect(looksSecret('abc123')).toBe(false);
    expect(looksSecret('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(false);
  });
});

// A step that went to a group's page was once shown as "Go to /[redacted]" and a write as "POST /[redacted]". A path with a UUID in it is one long run of letters, digits and slashes, which the token rule took for a secret.
describe('ordinary paths are not secrets', () => {
  const g = '0b5c3c7e-1111-4222-8333-444455556666';
  const m = '9c1d2e3f-aaaa-4bbb-8ccc-ddddeeeeffff';

  it('keeps a path that carries ids, wherever it sits in a sentence', () => {
    for (const text of [
      `Go to /groups/${g}`,
      `Go to /groups/${g}/meetings/${m}`,
      `POST /api/groups/${g}/meetings`,
      `POST /api/artifacts/${m}/content 200`,
      `POST /api/artifacts/${m}/checkpoint: no response`,
      `Go to /studies/${m}/edit?meeting=${g}`,
      `The page is at (/groups/${g}/members), then back`,
      `href="/groups/${g}/meetings/new"`,
      `redirected to next=/groups/${g}`,
      `step "navigate" /groups/${g}.`,
    ]) expect(redactText(text), text).toBe(text);
  });

  it('keeps long tRPC procedure names in a path, which are dotted words, not tokens', () => {
    for (const p of ['/api/trpc/groups.plannedBreaks.create?batch=1', '/api/trpc/projects.studies.createFromConversation', '/api/trpc/groups.occurrences.prepareForMeeting?batch=1', '/api/trpc/projects.studies.setSectionVisibility']) {
      expect(scrubUrl(p), p).toBe(p);
      expect(redactText(`POST ${p} (failed)`), p).toBe(`POST ${p} (failed)`);
      expect(scrubUrl(`https://staging.example.test${p}`)).toBe(`https://staging.example.test${p}`);
    }
    expect(looksSecret('projects.studies.createFromConversation')).toBe(false);
  });

  it('keeps template tokens, alone, in a sentence and in front of a path', () => {
    for (const token of ['{{gen.tag}}', '{{gen.date:+14d}}', '{{gen.datetime:+14d@18:00}}', '{{gen.text:Chapter 3-4}}']) {
      expect(redactText(token), token).toBe(token);
      expect(redactText(`Go to ${token}`), token).toBe(`Go to ${token}`);
      expect(redactText(`Go to ${token}/meetings/${m}`), token).toBe(`Go to ${token}/meetings/${m}`);
    }
  });

  it('is the same text when it runs twice', () => {
    for (const text of [`Go to /groups/${g}/meetings/${m}?x=1`, 'Go to {{gen.tag}}', 'POST /api/trpc/groups.plannedBreaks.create?batch=1']) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
  });
});

describe('real secrets are still redacted, in a path, a query string or text', () => {
  const g = '0b5c3c7e-1111-4222-8333-444455556666';
  const HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
  const USER_ID = 'user_2abcdefghijklmnopqrstuvwxyz1';

  it('a token-shaped path segment, a JWT in a path and a credential-flow id', () => {
    expect(redactText('GET /reset/abcdefghijklmnopqrstuvwx1234/confirm')).toBe('GET /reset/…/confirm');
    expect(redactText(`GET /groups/${HEX}/x`)).toBe('GET /groups/…/x');
    expect(redactText(`GET /cb/${JWT}`)).toBe('GET /cb/[redacted]'); // a JWT is redacted by its shape, before paths are looked at
    expect(redactText(`GET /invite/${g}`)).toBe('GET /invite/…');
    expect(redactText(`GET /verify/${g}/groups/${g}`)).toBe(`GET /verify/…/groups/${g}`);
  });

  it('query values by name and by shape, including user ids and handshake tokens', () => {
    expect(redactText('GET /cb?token=abc&code=xyz&page=2')).toBe('GET /cb?token=[redacted]&code=…&page=2'); // `token` is a pair the text rule names; `code` is judged by the path rule
    expect(redactText(`GET /dashboard?__clerk_handshake=abc&__clerk_db_jwt=def&user=${USER_ID}&page=2`)).toBe('GET /dashboard?__clerk_handshake=…&__clerk_db_jwt=…&user=…&page=2');
    expect(redactText(`GET https://staging.example.test/cb?ticket=abc&id=${USER_ID}`)).toBe('GET https://staging.example.test/cb?ticket=…&id=…');
  });

  it('JWTs, bearer and basic credentials, cookies, auth headers and key=value pairs in text', () => {
    expect(redactText(`session ${JWT} end`)).toBe('session [redacted] end');
    expect(redactText('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: Basic [redacted]');
    expect(redactText(`Cookie: __session=${JWT}; theme=dark`)).not.toContain(JWT);
    expect(redactText(`Set-Cookie: __client_uat=1700000000; __session=${HEX}`)).not.toContain(HEX);
    expect(redactText('password=hunter2 token: "x y" api_key=abc123 sid=s3cr3t')).toBe('password=[redacted] token: [redacted] api_key=[redacted] sid=[redacted]');
    expect(redactText(`id ${HEX} end`)).toBe('id [redacted] end');
    expect(redactText(`key ${USER_ID} end`)).toBe('key [redacted] end');
    expect(redactText('AWS wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY123 end')).not.toContain('bPxRfiCYEXAMPLEKEY123');
  });
});

// A secret is redacted by its SHAPE, whatever surrounds it. The paths held aside to keep ids readable were never looked at by
// the Bearer, JWT and name=value rules, and each segment was judged as a whole, so a JWT followed by a backslash, a brace, a pipe or a
// backtick, or `;token=` inside a segment, came through. Inputs below are the review's table, then every secret shape against every delimiter.
describe('a secret is redacted by its shape, whatever surrounds it', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlYWJjZGVm';
  const BEARER = '/abc123DEFghi456JKL789mno012PQR345stu456';
  const HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
  const USER_ID = 'user_2abcdefghijklmnopqrstuvwxyz1';
  const SK = `sk_live_${'Fake1'.repeat(7)}`; // made up; built here so no key-shaped text is in the file

  it('the review\'s table: JWTs and Bearer tokens next to \\ } | ` and inside a path, and secret-named pairs inside a segment', () => {
    const rows: Array<[string, string]> = [
      [`{\\"url\\":\\"/api/session/${JWT}\\"}`, JWT],
      [`{path:/api/s/${JWT}}`, JWT],
      [`/x?t=${JWT}}`, JWT],
      [`GET /api/x\`${JWT}\``, JWT],
      [`next=/api/s/${JWT}|other`, JWT],
      [`Authorization: Bearer ${BEARER}`, BEARER.slice(1)],
      ['failed /api/x;token=abc123def456ghi789jkl012mno', 'abc123def456ghi789jkl012mno'],
      ['/api/x&session=abc123def456', 'abc123def456'],
    ];
    for (const [text, secret] of rows) expect(redactText(text), text).not.toContain(secret);
  });

  it('every secret shape, in every kind of place, against every delimiter', () => {
    const delimiters = ['\\', '}', '{', '|', '`', ';', '&', ',', '"', "'", '(', ')', '[', ']', '<', '>', ':', '!', '@', '#', '$', '%', '^', '*', '+', '~', '?', ' ', '\n', '\t', '=', '/'];
    const shapes: Record<string, string> = { jwt: JWT, hex: HEX, userId: USER_ID, stripe: SK, bearerPath: BEARER.slice(1) };
    const places: Array<[string, (s: string, d: string) => string]> = [
      ['in a path, then the delimiter', (s, d) => `GET /api/s/${s}${d}tail`],
      ['in a path after the delimiter', (s, d) => `GET /api/x${d}${s}`],
      ['a path after the delimiter', (s, d) => `${d}/api/s/${s}`],
      ['in a query value', (s, d) => `/x?t=${s}${d}rest`],
      ['a path inside a pair', (s, d) => `next=/api/s/${s}${d}other`],
      ['on its own', (s, d) => `see ${d}${s}${d} end`],
      ['after Bearer', (s, d) => `Authorization: Bearer ${s}${d}x`],
      ['in a JSON string', (s, d) => `{"u":"/api/s/${s}${d}"}`],
    ];
    const leaks: string[] = [];
    for (const [shape, secret] of Object.entries(shapes)) {
      for (const [place, make] of places) {
        for (const d of delimiters) {
          const out = redactText(make(secret, d));
          if (out.includes(secret)) leaks.push(`${shape} ${place} ${JSON.stringify(d)} -> ${JSON.stringify(out)}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('a secret-named pair inside a path or a query, after any delimiter, loses its value', () => {
    const names = ['token', 'secret', 'session', 'sid', 'password', 'pwd', 'api_key', 'credential', 'authorization'];
    const before = ['/', ';', '&', ',', '|', '`', '(', '{', '"', ' ', '\\', ':', '!'];
    const leaks: string[] = [];
    for (const name of names) {
      for (const d of before) {
        for (const text of [`failed /api/x${d}${name}=hunter2value&ok=1`, `/api/x?a=1${d}${name}=hunter2value`, `see${d}${name}=hunter2value`]) {
          if (redactText(text).includes('hunter2value')) leaks.push(JSON.stringify(text));
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('a token inside a segment is replaced and what surrounds it stays, so an id next to it is still readable', () => {
    expect(redactText(`GET /groups/0b5c3c7e-1111-4222-8333-444455556666/members/${HEX}|x`)).toBe('GET /groups/0b5c3c7e-1111-4222-8333-444455556666/members/…|x');
    expect(redactText('GET /groups/0b5c3c7e-1111-4222-8333-444455556666}')).toBe('GET /groups/0b5c3c7e-1111-4222-8333-444455556666}');
  });

  it('is still the same text when it runs twice', () => {
    for (const text of [`{path:/api/s/${JWT}}`, `next=/api/s/${HEX}|other`, 'failed /api/x;token=abc123def456ghi789jkl012mno', 'Authorization: Bearer /abc123DEF456ghi789JKL012mno345pqr678']) {
      const once = redactText(text);
      expect(redactText(once), text).toBe(once);
    }
  });

  it('leaves ids, procedure names and template tokens alone next to the same delimiters', () => {
    const g = '0b5c3c7e-1111-4222-8333-444455556666';
    for (const d of ['\\', '}', '|', '`', ';', '&', ',', '"']) {
      for (const text of [`/groups/${g}${d}x`, `/api/trpc/groups.plannedBreaks.create${d}x`, `{{gen.tag}}${d}x`, `/studies/${g}/edit?meeting=${g}${d}`]) {
        expect(redactText(text), text).toBe(text);
      }
    }
  });
});

describe('links that carry a token in the path, as the environment names them', () => {
  const g = '0b5c3c7e-1111-4222-8333-444455556666';
  const named = <T>(work: () => T): T => withSecretPathSegments(['w', 'guest-pass'], work);
  it('the segment after a named one is a secret, however short and wherever it is in the path', () => {
    for (const [text, secret] of [
      ['GET /w/AbCd1234', 'AbCd1234'],
      ['GET /W/AbCd1234', 'AbCd1234'],
      [`GET /events/${g}/guest-pass/Qw3rTy9u/x`, 'Qw3rTy9u'],
      ['https://staging.example.test/w/AbCd1234', 'AbCd1234'],
    ] as const) {
      expect(named(() => redactText(text)), text).not.toContain(secret);
      expect(named(() => scrubUrl(text.replace(/^GET /, ''))), text).not.toContain(secret);
    }
    expect(named(() => redactText(`GET /events/${g}/guest-pass/Qw3rTy9u/x`))).toBe(`GET /events/${g}/guest-pass/…/x`);
    const once = named(() => redactText('GET /w/AbCd1234?x=1'));
    expect(named(() => redactText(once))).toBe(once);
  });
  it('matches the segment whole, so longer words and a path that ends there are ordinary', () => {
    for (const text of ['GET /ways/jane', '/groups/x/guest-passes/new', `GET /events/${g}/guest-pass`, '/w']) expect(named(() => redactText(text)), text).toBe(text);
  });
  it('holds through the awaits of its own work, and for nothing outside it', async () => {
    const other = withSecretPathSegments(['v'], async () => { await Promise.resolve(); return redactText('/w/AbCd1234 /v/AbCd1234'); });
    const mine = named(async () => { await Promise.resolve(); return redactText('/w/AbCd1234 /v/AbCd1234'); });
    expect([await mine, await other]).toEqual(['/w/… /v/AbCd1234', '/w/AbCd1234 /v/…']);
    expect(redactText('GET /w/AbCd1234')).toBe('GET /w/AbCd1234');
  });
});

describe('what the scrubber keeps by design', () => {
  it('only the known template tokens are exempt, so a long token dressed as one is redacted', () => {
    const HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    expect(redactText(`{{gen.a${HEX}}}`)).not.toContain(HEX);
  });
  it('a pair is split at the equals sign: a secret written as aaaa=bbbb with each side under 32 characters is not one long run (it was not redacted before either)', () => {
    expect(redactText('x aaaaaaaaaaaaaaaa1=bbbbbbbbbbbbbbbb2 y')).toBe('x aaaaaaaaaaaaaaaa1=bbbbbbbbbbbbbbbb2 y');
  });
});
