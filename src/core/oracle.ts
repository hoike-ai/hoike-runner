import type { DataPredicate, RowMatcher, Diff, StateDiff } from './types.js';
import { stateDiffFrom } from './types.js';

export interface RowStore {
  query(table: string, where: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

export class MemoryRowStore implements RowStore {
  private tables = new Map<string, Record<string, unknown>[]>();

  insert(table: string, row: Record<string, unknown>): void {
    const rows = this.tables.get(table) ?? [];
    rows.push(row);
    this.tables.set(table, rows);
  }

  clear(): void {
    this.tables.clear();
  }

  async query(table: string, where: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const rows = this.tables.get(table) ?? [];
    return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
  }
}

export function resolveValue(value: unknown, refs: Record<string, unknown>): unknown {
  if (typeof value === 'string' && value.startsWith(':')) return refs[value.slice(1)];
  return value;
}

export function resolveObject(
  obj: Record<string, unknown>,
  refs: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveValue(v, refs)]));
}

async function evaluateMatcher(
  store: RowStore,
  table: string,
  matcher: RowMatcher,
  refs: Record<string, unknown>,
): Promise<Diff[]> {
  const where = matcher.where ? resolveObject(matcher.where, refs) : {};
  const rows = await store.query(table, where);
  const diffs: Diff[] = [];

  if (matcher.exactly !== undefined && rows.length !== matcher.exactly) {
    diffs.push({
      kind: 'count', table, expected: matcher.exactly, actual: rows.length,
      message: `${table}: expected exactly ${matcher.exactly} row(s), found ${rows.length}`,
    });
  }
  if (matcher.atLeast !== undefined && rows.length < matcher.atLeast) {
    diffs.push({
      kind: 'count', table, expected: `>=${matcher.atLeast}`, actual: rows.length,
      message: `${table}: expected at least ${matcher.atLeast} row(s), found ${rows.length}`,
    });
  }
  if (matcher.shape) {
    const expectedShape = resolveObject(matcher.shape, refs);
    for (const row of rows) {
      for (const [col, expectedVal] of Object.entries(expectedShape)) {
        if (row[col] !== expectedVal) {
          diffs.push({
            kind: 'shape', table, expected: { [col]: expectedVal }, actual: { [col]: row[col] },
            message: `${table}.${col}: expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(row[col])}`,
          });
        }
      }
    }
  }
  return diffs;
}

export async function evaluatePredicate(
  store: RowStore,
  predicate: DataPredicate,
  refs: Record<string, unknown>,
): Promise<StateDiff> {
  const diffs: Diff[] = [];
  for (const [table, matcher] of Object.entries(predicate.rows ?? {})) {
    const matchers = Array.isArray(matcher) ? matcher : [matcher];
    for (const m of matchers) {
      diffs.push(...(await evaluateMatcher(store, table, m, refs)));
    }
  }
  return stateDiffFrom(diffs);
}
