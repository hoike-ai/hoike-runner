import { GRAPHQL_PARSE_SOURCE } from './graphql-parse.generated.js';

// The one POST a read-only browser sends without being told that it may: a GraphQL call whose document holds queries only. graphql-js's own `parse` reads the document, and
// anything it refuses is refused here. So is a call with a stored query's hash (`extensions.persistedQuery`): the server may run what it stored, not what stands beside it.
// No call is judged by what its address is named: an app may write at /api/search. A call that only reads is a person's to say
// (`readCalls` in the job's rules), and signing in is a recipe's (`session/sign-in.ts`).
// The request guard asks before the call leaves the page, and the write guard asks again of the network record, so both read the ONE source below.

/** For any page. `path` may have its query. `body` is the call's own text, null when the guard can't see it, undefined when only the address is asked about. */
const SOURCE = String.raw`(function () {
  var parse;
  // Read once, and only in a page that sends such a call.
  function parser() { ${GRAPHQL_PARSE_SOURCE}
    return graphqlJs.parse; }
  function decode(s) { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s; } }
  function queriesOnly(text) {
    parse = parse || parser();
    var all = parse(text, { noLocation: true }).definitions; var queries = 0;
    for (var i = 0; i < all.length; i++) {
      if (all[i].kind === 'OperationDefinition' && all[i].operation === 'query') queries++;
      else if (all[i].kind !== 'FragmentDefinition') return false;
    }
    return queries > 0;
  }
  function stored(extensions) {
    if (extensions === undefined || extensions === null) return false;
    if (typeof extensions !== 'object' || Array.isArray(extensions)) return true;
    for (var e in extensions) if (/^persistedquery$/i.test(e)) return true;
    return false;
  }
  return function (method, path, body) {
    if (String(method).toUpperCase() !== 'POST') return false;
    var parts = String(path).split('#')[0].split('?');
    if (!/\/(graphql|gql)\/?$/i.test(parts[0])) return false;
    // A server may take the document from the address before the body's.
    var keys = parts.slice(1).join('?').split('&');
    for (var k = 0; k < keys.length; k++) if (/^(query|extensions|id|documentid|doc_id)$/i.test(decode(keys[k].split('=')[0]))) return false;
    if (body === undefined) return true;
    try {
      var sent = JSON.parse(body);
      var all = Array.isArray(sent) ? sent : [sent];
      if (all.length === 0) return false;
      for (var a = 0; a < all.length; a++) {
        for (var f in all[a]) if (['query', 'operationName', 'variables', 'extensions'].indexOf(f) < 0) return false;
        if (typeof all[a].query !== 'string' || stored(all[a].extensions) || !queriesOnly(all[a].query)) return false;
      }
      return true;
    } catch (e) { return false; }
  };
})()`;

/** The recognizer as page source: an expression that is a function. */
export const knownReadSource = (): string => SOURCE;

const recognize = new Function(`return ${SOURCE};`)() as (method: string, path: string, body?: string | null) => boolean;

/** What the guard answers in the page. `body` is null when the call's text can't be seen. */
export const knownRead = (method: string, path: string, body: string | null): boolean => recognize(method, path, body);

/** Whether a call the page says it let through could have been, by its method and address alone: a page can write to its console too, so its word is not enough. */
export const mayBeKnownRead = (method: string, path: string): boolean => recognize(method, path);
