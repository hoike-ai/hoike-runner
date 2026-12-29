import { isAllowedUrl, rawAddressPositions, resolveRawAddress } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';
import { rawRefusal } from '../medium/browser/cli.js';
import { isSensitiveName } from './util.js';

// `raw` steps: any agent-browser verb except the refused ones. The refused verbs and flags are the driver's
// own list (`rawRefusal`, medium/browser/cli.ts), asked first so a refusal is a clear step failure instead of a thrown error.
// This module adds what only the executor knows: where an address leads, and which fields are sensitive. It keeps the fences
// that protect production, secrets and other people: nothing that talks to a model, attaches another browser, switches
// session or profile, reads or writes files, or opens an address off this environment.

/** Verbs that only read: not recorded, nothing to replay. */
const READ_VERBS = new Set(['get', 'is', 'snapshot', 'screenshot', 'console', 'errors', 'diff']);
const READ_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  network: new Set(['requests', 'request', 'list', 'get']),
  cookies: new Set(['get', 'list']),
  // `storage local|session` and `storage local <key>` read; `set` and `clear` change the page's storage (see below).
  storage: new Set(['get', 'list', 'local', 'session']),
  tab: new Set(['list']),
};
export type RawCheck = { ok: true; argv: string[]; readOnly: boolean } | { ok: false; code: 'invalid_step' | 'unsupported_action' | 'sensitive_field'; message: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
}

/**
 * Vet a raw command. Pure. `allowedOrigins` (live runs and sessions) bounds every address in it; a relative path after
 * `open` is resolved against `baseUrl`. `sensitiveRefs` are the refs of password-like fields on the page, which `fill`
 * and `type` never target.
 */
export function checkRaw(payload: unknown, opts: { allowedOrigins?: readonly string[] | undefined; baseUrl?: string | undefined; sensitiveRefs?: ReadonlySet<string> }): RawCheck {
  if (!isStringArray(payload)) return { ok: false, code: 'invalid_step', message: 'a raw step needs a payload: the agent-browser command as an array of strings, for example ["get","text","@e3"]' };
  const argv = [...payload];
  const refusal = rawRefusal(argv);
  if (refusal !== undefined) return { ok: false, code: 'unsupported_action', message: `${refusal}, so the command was not run` };
  const verb = argv[0]!;
  const idx = argv.indexOf(verb);
  const rest = argv.slice(idx + 1);
  if ((verb === 'fill' || verb === 'type') && rest[0] !== undefined && (opts.sensitiveRefs?.has(rest[0]) === true || isSensitiveName(rest[0]))) {
    return { ok: false, code: 'sensitive_field', message: `sensitive_field: "${rest[0]}" looks like a password, token or code field, so nothing was typed` };
  }

  // Every address in the command stays on this environment. The address verbs (open, goto, navigate, pushstate, tab new, window
  // new, diff url, vitals, a11y) are resolved the way the browser loads them, with or without a scheme, and rewritten to the full
  // address; a bare host, a protocol-relative address or a path is no way round the check.
  const out = [...argv];
  const handled = new Set<number>();
  for (const i of rawAddressPositions(argv)) {
    handled.add(i);
    const target = resolveRawAddress(out[i]!, opts.baseUrl);
    if (!SCHEME.test(target)) return { ok: false, code: 'invalid_step', message: `cannot resolve "${out[i]!.slice(0, 80)}" against ${opts.baseUrl ?? 'no base address'}` };
    if (opts.allowedOrigins !== undefined && !isAllowedUrl(target, opts.allowedOrigins)) {
      return { ok: false, code: 'unsupported_action', message: `"${withoutQuery(out[i]!).slice(0, 80)}" is outside this environment, so the command was not run (give an address on this environment: a path like /groups, or a full address)` };
    }
    out[i] = target;
  }
  // Any other argument that is itself an address with a scheme (a `wss:` one counts as https) must be on the environment too.
  for (let i = idx + 1; i < out.length; i++) {
    const a = out[i]!;
    if (a.startsWith('-') || handled.has(i)) continue;
    if (SCHEME.test(a) && /^(https?|wss?|ftp|file|data|javascript|blob|about|chrome|view-source):/i.test(a)) {
      if (opts.allowedOrigins !== undefined && !isAllowedUrl(a.replace(/^wss?:/i, (m) => (m.toLowerCase() === 'wss:' ? 'https:' : 'http:')), opts.allowedOrigins)) {
        return { ok: false, code: 'unsupported_action', message: `"${withoutQuery(a).slice(0, 80)}" is outside this environment, so the command was not run` };
      }
    }
  }

  const sub = rest[0];
  let readOnly = READ_VERBS.has(verb) || (READ_SUBCOMMANDS[verb]?.has(sub ?? '') === true) || (verb === 'tab' && sub === undefined);
  // A storage write is an action: recorded, and replayed.
  if (verb === 'storage' && (rest[1] === 'set' || rest[1] === 'clear')) readOnly = false;
  return { ok: true, argv: out, readOnly };
}
