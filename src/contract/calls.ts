import { z } from 'zod';
import type { SchemaOf } from './parts.js';

// The lists of calls to the app that a person keeps in Settings › Product, each line written as `POST /api/books/:id/search`: a method and the call's whole path, where `:name` stands for one
// segment, whatever it is. There are two, and both are read and compared by what is here. Hoʻike never works a call out from an address: one that is stopped is named, so that a
// person can add it.
//   - `read` (a product's "Calls that only read"): calls whose method could write, which a person said only read. A read-only run always lets them through.
//   - `sign_in` (a role's "Sign-in calls"): what the app sends to itself to sign someone in. They pass while the role's recipe signs in, before or after a value is typed, and at no
//     other time.

/** A DELETE never only reads, and never signs anyone in. */
export const CALL_METHODS = ['POST', 'PUT', 'PATCH'] as const;

/** A call as the browser compares it: `path` is the source of a regular expression for the whole path. */
export interface AppCall { method: (typeof CALL_METHODS)[number]; path: string }

export type CallUse = 'read' | 'sign_in';
export const MAX_CALLS = { read: 100, sign_in: 30 } as const satisfies Record<CallUse, number>;

const WORDS: Record<CallUse, { example: string; changing: string; allChanging: string; methods: string; named: string }> = {
  read: {
    example: 'POST /api/search', changing: 'POST /api/books/:id/search', allChanging: 'POST /api/:id', named: 'The failed step names the call to add.',
    methods: 'Only a POST, PUT or PATCH is added here: a GET or a QUERY is always let through, and a DELETE never only reads.',
  },
  sign_in: {
    example: 'POST /api/auth/signin/:provider', changing: 'POST /api/auth/signin/:provider', allChanging: 'POST /auth/:provider', named: 'A sign-in that fails names the call to add.',
    methods: 'Only a POST, PUT or PATCH is added here: a GET is always let through, and a DELETE never signs anyone in.',
  },
};

/** One segment. Not a slash or a backslash written as a code, which a server may read as one, and not a comma, which joins several operations in one call (tRPC). */
const ONE_SEGMENT = '(?:(?!%(?:2[fF]|5[cC]|2[cC]))[^/,])+';
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Reads one line. The message is for whoever wrote it. */
export function parseCall(use: CallUse, line: string): { ok: true; text: string; call: AppCall } | { ok: false; message: string } {
  const w = WORDS[use];
  const no = (message: string) => ({ ok: false as const, message });
  const m = /^([A-Za-z]+)\s+(\S+)$/.exec(line.trim());
  if (m === null) return no(`Write each as a method and a path, as in \`${w.example}\`.`);
  const method = CALL_METHODS.find((x) => x === m[1]!.toUpperCase());
  const path = m[2]!;
  if (method === undefined) return no(w.methods);
  if (!path.startsWith('/') || path.startsWith('//')) return no(`Start the path with /, as in \`${w.example}\`.`);
  if (/[?#]/.test(path)) return no('Leave out what follows ? or #: only the path is compared.');
  if (path.length > 300) return no('Keep each path under 300 characters.');
  if (path.includes('*')) return no(`\`*\` isn’t taken here. Write \`:id\` for a part of the path that changes, as in \`${w.changing}\`.`);
  if (path.includes('`')) return no('A path has no ` in it.');
  const segments = path.slice(1).split('/');
  if (segments.some((s) => s.startsWith(':') && !/^:[A-Za-z_][A-Za-z0-9_]*$/.test(s))) return no('A part that changes is a : and a name, as in `:id`.');
  if (segments.every((s) => s.startsWith(':'))) return no(`Name at least one part of the path that doesn’t change, as in \`${w.allChanging}\`.`);
  // As the browser writes it, or it would never match.
  if (new URL(`http://x.invalid${path}`).pathname !== path) return no(`Write the path as the browser sends it. ${w.named}`);
  const source = `^${segments.map((s) => `/${s.startsWith(':') ? ONE_SEGMENT : literal(s)}`).join('')}$`;
  if (source.length > 500) return no('Keep each path shorter.'); // what `patternSchema` takes
  return { ok: true, text: `${method} ${path}`, call: { method, path: source } };
}

/** The calls of a saved list. A line that no longer reads is left out, so its call is stopped. */
export const callsOf = (use: CallUse, lines: readonly string[]): AppCall[] => lines.flatMap((l) => { const r = parseCall(use, l); return r.ok ? [r.call] : []; });

export const isListedCall = (calls: readonly AppCall[], method: string, path: string): boolean => calls.some((c) => c.method === method.toUpperCase() && new RegExp(c.path).test(path));

/** One line of a list, kept as `parseCall` writes it. */
export const callLineSchema = (use: CallUse): SchemaOf<string> => z.string().max(400).transform((line, ctx) => {
  const r = parseCall(use, line);
  if (r.ok) return r.text;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.message });
  return z.NEVER;
}) as unknown as SchemaOf<string>;

/** A list as a person sent it: each call once, or what is wrong with it. */
export function readCallList(use: CallUse, lines: readonly string[]): { ok: true; calls: string[] } | { ok: false; message: string } {
  const calls = new Set<string>();
  for (const line of lines) {
    const r = parseCall(use, line);
    if (!r.ok) return { ok: false, message: `${line.trim().slice(0, 80)}: ${r.message}` };
    calls.add(r.text);
  }
  return calls.size > MAX_CALLS[use] ? { ok: false, message: `List ${String(MAX_CALLS[use])} calls at most.` } : { ok: true, calls: [...calls] };
}
