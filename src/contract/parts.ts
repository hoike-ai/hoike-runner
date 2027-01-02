import { z } from 'zod';

/** The most of a run's recording, and of one live picture of it. In `RUNNER_LIMITS` too. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;
export const MAX_FRAME_BYTES = 1024 * 1024;

// Small pieces the contract's schemas share.

/** A schema whose input is anything and whose output is `T`. */
export type SchemaOf<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

type FieldsOf<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? z.ZodType<T[K] | undefined, z.ZodTypeDef, unknown> : z.ZodType<T[K], z.ZodTypeDef, unknown>;
};

/**
 * A strict object for a type the engine already has. A field added to the type does not compile until the contract says what to do with it (pass
 * `Omit<T, 'field'>` to leave it out on purpose), so the two cannot drift apart without anybody noticing.
 */
export const objectOf = <T extends object>() => <S extends FieldsOf<T>>(shape: S & Record<Exclude<keyof S, keyof T>, never>): SchemaOf<T> =>
  z.object(shape as unknown as z.ZodRawShape).strict() as unknown as SchemaOf<T>;

/** Why a job or an action is refused. `env_refused` and `env_not_public` are the codes Hoʻike's routes answer with too. */
export const REFUSAL_CODES = ['contract_version', 'invalid', 'env_refused', 'env_not_public', 'writes_not_allowed'] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];
export interface Refusal { code: RefusalCode; message: string }

/** Adds an issue that carries its refusal code (`acceptJob` reads it back). */
export const refuseWith = (ctx: z.RefinementCtx, code: RefusalCode, message: string, path: Array<string | number> = []): void => {
  ctx.addIssue({ code: z.ZodIssueCode.custom, message, path, params: { refusal: code } });
};

export const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/, 'an id is letters, digits and _ . : -, at most 200 characters');
export const countSchema = z.number().int().min(0);
/** Epoch milliseconds. */
export const timeSchema = z.number().int().min(0);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 checksum is 64 lower-case hex characters');

const parseUrl = (s: string): URL | undefined => {
  try {
    return new URL(s);
  } catch {
    return undefined;
  }
};
const isHttp = (u: URL): boolean => u.protocol === 'http:' || u.protocol === 'https:';

/** An http(s) address with no user name or password in it. */
export const httpUrlSchema = z.string().max(2000).superRefine((s, ctx) => {
  const u = parseUrl(s);
  if (u === undefined || !isHttp(u)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be an http or https address' });
  else if (u.username !== '' || u.password !== '') ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an address never carries a user name or password' });
});

/** Exactly an origin (`https://app.example.com`, `http://localhost:3000`), as a browser writes it. */
export const originSchema = z.string().max(300).refine((s) => { const u = parseUrl(s); return u !== undefined && isHttp(u) && u.origin === s; }, { message: 'must be an origin such as https://app.example.com, with no path' });

/** A host name without a port. */
export const hostSchema = z.string().min(1).max(253).regex(/^[^\s/:@]+$|^\[[0-9a-fA-F:.]+\]$/, 'must be a host name, with no scheme, port or path');

/** A regular expression source. One that does not compile is refused: the in-page guard would skip it, and so block nothing. */
export const patternSchema = z.string().min(1).max(500).refine((s) => { try { return new RegExp(s) instanceof RegExp; } catch { return false; } }, { message: 'must be a valid regular expression' });

/** A host as the fences compare it: lower case, without the one trailing dot a browser ignores. */
export const bareHost = (host: string): string => host.toLowerCase().replace(/\.$/, '');
export const hostOf = (url: string): string | undefined => { const u = parseUrl(url); return u === undefined ? undefined : bareHost(u.hostname); };
export const originOf = (url: string): string | undefined => parseUrl(url)?.origin;

/** The size of a message on the wire. */
export const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
