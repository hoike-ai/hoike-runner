const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_DIGITS = /^\d+$/;
const LONG_HEX = /^[0-9a-f]{16,}$/i;
const LONG_DIGIT_RUN = /\d{4,}/;

function isDynamic(seg: string): boolean {
  return UUID.test(seg) || ALL_DIGITS.test(seg) || LONG_HEX.test(seg) || LONG_DIGIT_RUN.test(seg);
}

export function abstractRoute(urlOrPath: string): string {
  if (!urlOrPath) return '/';
  let path = urlOrPath;
  // Strip scheme + host if a full URL.
  const schemeMatch = /^[a-z]+:\/\/[^/]+(\/.*)?$/i.exec(urlOrPath);
  if (schemeMatch) path = schemeMatch[1] ?? '/';
  // Drop query + fragment.
  path = path.split('#')[0]!.split('?')[0]!;
  if (path === '' || path === '/') return '/';
  const segments = path.split('/').filter((s) => s.length > 0);
  const mapped = segments.map((s) => (isDynamic(s) ? ':id' : s));
  return '/' + mapped.join('/');
}
