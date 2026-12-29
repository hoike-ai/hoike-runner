import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { knownRead, mayBeKnownRead } from './known-reads.js';

const ask = (path: string, body: unknown = null, method = 'POST') => knownRead(method, path, body === null || typeof body === 'string' ? body : JSON.stringify(body));
const gql = (query: string) => ask('/graphql', { query });

describe('the POST a read-only browser sends without being told', () => {
  it.each(['/api/search', '/api/books.list', '/api/trpc/books.list,books.get', '/shop.Books/GetBook', '/login', '/auth/v1/token', '/api/auth/session', '/session', '/'])('no call by its name: %s', (path) => {
    expect([ask(path), ask(path, { query: '{ a }' }), mayBeKnownRead('POST', path)]).toEqual([false, false, false]);
  });

  it.each([
    '{ books { id } }',
    'query Books($a: [Int!]! = [1, -2.5e3], $f: F = {k: "v"} @d) @live { books(q: "mutation {", w: {in: $a, s: ENUM}) @include(if: true) { id title: name } } # mutation',
    'fragment F on Book { mutation } query { books { ...F ... on Book @x { id } ... { subscription } } }',
    'query mutation { mutation }', '{ a(s: """block \\""" mutation { x } """) }', '\uFEFF query A { a } query B { b }',
  ])('GraphQL queries: %s', (q) => { expect(gql(q)).toBe(true); });

  it.each([
    'mutation { add { id } }', 'query A { a } mutation B { b }', '{ a } mutation { b }', 'subscription { a }', 'query A {', '', '# only a comment', 'fragment F on Book { id }',
    '{ a } }', '{ a(s: "x\nmutation") }', '{ a } type T { a: Int }', '{ }', 'query ($a: Int = $b) { a }', '{ a ? }', '{ a(s: "\\") } mutation { b }',
    '{ a(s: """) } mutation { b }', 'fragment on on Book { id } { a }', `${'{ a '.repeat(200_000)}`,
  ])('anything else in a document, or one that does not parse', (q) => { expect(gql(q)).toBe(false); });

  it('only as a plain GraphQL request: every one of a batch, with no other field, and no document in the address', () => {
    expect(ask('/api/graphql?op=Books', [{ query: '{ a }', operationName: null, variables: {}, extensions: {} }, { query: '{ b }' }])).toBe(true);
    for (const body of [null, 'not json', 'null', '[]', '{}', [{ query: '{ a }' }, { query: 'mutation { b }' }], { id: 'persisted' }, { query: '{ a }', id: 'persisted' }, { query: '{ a }', action: 'delete' }]) expect(ask('/graphql', body), JSON.stringify(body)).toBe(false);
    for (const q of ['query=mutation{b}', 'a=1&%71uery=mutation{b}', 'documentId=9']) expect(ask(`/graphql?${q}`, { query: '{ a }' }), q).toBe(false);
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(ask('/graphql', { query: '{ a }' }, m)).toBe(false);
  });

  it('never with a stored query’s hash, which the server may run in place of the document beside it', () => {
    const hash = { version: 1, sha256Hash: 'ab12' };
    for (const extensions of [{ persistedQuery: hash }, { PersistedQuery: hash }, { persistedQuery: null }, 'persistedQuery', [hash]]) {
      expect(ask('/graphql', { query: '{ a }', extensions }), JSON.stringify(extensions)).toBe(false);
      expect(ask('/graphql', [{ query: '{ b }' }, { query: '{ a }', extensions }])).toBe(false);
    }
    expect([ask('/graphql', { extensions: { persistedQuery: hash } }), ask('/graphql', { query: '{ a }', extensions: null }), ask('/graphql', { query: '{ a }', extensions: { client: 'web' } })]).toEqual([false, true, true]);
  });

  it('the parser in the page is the one the installed graphql gives', () => {
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../scripts/graphql-page.mjs', import.meta.url)), '--check'], { stdio: 'pipe' });
  });

  it('the page’s word for a call is taken only when its address agrees', () => {
    expect([mayBeKnownRead('POST', '/graphql'), mayBeKnownRead('POST', '/api/books'), mayBeKnownRead('DELETE', '/graphql')]).toEqual([true, false, false]);
  });
});
