/**
 * Origin allowlist for anything that makes a browser open an address: only URLs on the same origin
 * as the target environment's base URLs may be opened. Pure.
 */

/** Distinct origins of an environment's base URLs. Unparseable entries are dropped. */
export function originsOf(baseUrls: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const v of Object.values(baseUrls)) {
    try {
      const u = new URL(v);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.origin);
    } catch {
      /* skip */
    }
  }
  return [...out];
}

/** True only for an http(s) URL whose origin is in `allowed`. */
export function isAllowedUrl(url: string, allowed: readonly string[]): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && allowed.includes(u.origin);
  } catch {
    return false;
  }
}

/**
 * The absolute address a navigate payload means: a path like `/pricing` is resolved against `base`
 * (a protocol-relative `//host` is NOT a path and is left as-is so the origin check refuses it).
 */
export function resolveNavigateTarget(payload: unknown, base: string | undefined): string {
  const p = typeof payload === 'string' ? payload : '';
  if (p.startsWith('/') && !p.startsWith('//') && base !== undefined && base !== '') {
    try {
      return new URL(p, base).toString();
    } catch {
      return p;
    }
  }
  return p;
}

// ---- raw commands ----
//
// A raw agent-browser command can load an address without a scheme: `open` documents "auto-prepends https:// if no protocol
// given", and `tab new`, `window new`, `diff url`, `vitals` and `a11y` take addresses too. So every address argument of those verbs is
// resolved here, the way the browser would load it, and only then compared with the environment's origins.

/** Flags of the address verbs that take a value, so the value is not mistaken for an address. */
const FLAGS_WITH_VALUE: ReadonlySet<string> = new Set(['--label', '--wait-until', '--selector', '-s', '--enable', '--headers', '-t', '--threshold', '--timeout', '--depth', '-d', '--tags']);

/**
 * The positions in a raw command (`argv[0]` is the verb) whose value is an address the browser will load. A flag's value is
 * skipped only for the flags above: the value of any other flag is treated as an address, which fails closed.
 */
export function rawAddressPositions(argv: readonly string[]): number[] {
  const verb = argv[0];
  let first: number;
  switch (verb) {
    case 'open': case 'goto': case 'navigate': case 'pushstate': case 'vitals': case 'web-vitals': case 'a11y':
      first = 1;
      break;
    case 'tab': case 'window':
      if (argv[1] !== 'new') return [];
      first = 2;
      break;
    case 'diff':
      if (argv[1] !== 'url') return [];
      first = 2;
      break;
    default:
      return [];
  }
  const out: number[] = [];
  for (let i = first; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (FLAGS_WITH_VALUE.has(a)) i++;
      continue;
    }
    out.push(i);
  }
  return out;
}

const FULL_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\//i;
const OPAQUE_SCHEME = /^(?:about|javascript|data|blob|file|chrome|chrome-error|view-source|mailto|tel):/i;

/**
 * The absolute address a raw address argument loads: a path against `base`, an address with a scheme as it is, a protocol-relative
 * one with `https:`, and a bare host (`example.test`, `localhost:3000/x`) with `https://`, as agent-browser does. A path with
 * no base stays a path, which `isAllowedUrl` refuses.
 */
export function resolveRawAddress(arg: string, base: string | undefined): string {
  if (arg.startsWith('/') && !arg.startsWith('//')) {
    if (base !== undefined && base !== '') {
      try {
        return new URL(arg, base).toString();
      } catch {
        return arg;
      }
    }
    return arg;
  }
  if (FULL_ADDRESS.test(arg) || OPAQUE_SCHEME.test(arg)) return arg;
  if (arg.startsWith('//')) return `https:${arg}`;
  return `https://${arg}`;
}
