import { createHash } from 'node:crypto';

/** Deterministic screen id from the stable identity (product, route pattern, role), so concurrent first sightings converge on one row and a runner can say where a step landed without asking. */
export function screenIdFor(productId: string, routePattern: string, role: string): string {
  const h = createHash('sha256').update(`${productId}\u0000${routePattern}\u0000${role}`).digest('hex');
  return `scr_${h.slice(0, 16)}`;
}
