import { z } from 'zod';
import { INBOX_CODE, SECRET_REF, conditionSchema, refuseLayoutKinds, selectorSchema, stepIdSchema, stepWaitSchema, stepWhenSchema, targetLocatorSchema } from '../control/step-schema.js';
import type { Condition, Selector, StepWait, StepWhen, TargetLocator } from '../control/types.js';
import { originOf, originSchema, type SchemaOf } from './parts.js';
import { MAX_CALLS, callLineSchema } from './calls.js';

// How a job signs in: steps that NAME secrets. The runner looks each value up at the keystroke. There is no way to write a value
// here: whatever a step types is a secret's name, or the code mailed to a test account that a journey made, and nothing else, the user name too, and the steps that could hide one (`script`, `raw`, typing key by key) are not allowed.

export const secretRef = (name: string): string => `{{secret.${name}}}`;

const typedSecret = z.string().refine((s) => SECRET_REF.test(s) || s === INBOX_CODE, { message: 'a sign-in step types a named secret and nothing else, such as {{secret.owner_password}}, or the mailed code {{inbox.code}}: never the value itself' });

const recipeEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('navigate'), payload: z.string().min(1).max(2000).refine((s) => !s.includes('{{') && !/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(s), { message: 'an address in a sign-in recipe carries no secret' }) }).strict(),
  z.object({ kind: z.literal('fill'), payload: typedSecret }).strict(),
  z.object({ kind: z.literal('type'), payload: typedSecret }).strict(),
  z.object({ kind: z.literal('press'), payload: z.string().regex(/^[A-Z][A-Za-z0-9]+$/, 'only a named key such as Enter or Tab: a sign-in step never types text key by key') }).strict(),
  z.object({ kind: z.literal('click') }).strict(),
  z.object({ kind: z.literal('check') }).strict(),
  z.object({ kind: z.literal('uncheck') }).strict(),
  z.object({ kind: z.literal('wait') }).strict(),
]);

export const recipeStepSchema = z.object({
  id: stepIdSchema.optional(),
  event: recipeEventSchema,
  targetName: z.string().min(1).max(500).optional(),
  locator: (targetLocatorSchema as unknown as SchemaOf<TargetLocator>).optional(),
  selector: (selectorSchema as unknown as SchemaOf<Selector>).optional(),
  when: (stepWhenSchema as unknown as SchemaOf<StepWhen>).optional(),
  wait: (stepWaitSchema as unknown as SchemaOf<StepWait>).optional(),
  note: z.string().max(200).optional(),
}).strict().superRefine((s, ctx) => {
  const targets = (s.targetName !== undefined ? 1 : 0) + (s.selector !== undefined ? 1 : 0);
  const needs = ['fill', 'type', 'click', 'check', 'uncheck'].includes(s.event.kind);
  if (needs && targets !== 1) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a ${s.event.kind} step names its element with targetName or selector (one of them)` });
  if (s.locator !== undefined && s.targetName === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a locator needs a targetName', path: ['locator'] });
  if (s.event.kind === 'wait' && s.wait === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a wait step needs a wait condition', path: ['wait'] });
});
export type RecipeStep = z.infer<typeof recipeStepSchema>;

const roleSchema = z.string().min(1).max(100);

/** The most sites, besides the app's own, that a session a person made is kept for. */
export const MAX_OWN_SITES = 20;

/** One sign-in call, kept as `POST /api/auth/signin/:provider`. */
export const signInCallSchema = callLineSchema('sign_in');

export const signInSchema = z.discriminatedUnion('how', [
  /** Nobody signs in: the browser just opens the address. */
  z.object({ how: z.literal('visitor'), role: z.literal('anonymous') }).strict(),
  z.object({
    how: z.literal('recipe'),
    role: roleSchema,
    steps: z.array(recipeStepSchema).min(1).max(50),
    /** What shows that the sign-in worked. Without it a failed sign-in would look like a broken app. */
    doneWhen: z.array(conditionSchema.superRefine(refuseLayoutKinds) as unknown as SchemaOf<Condition>).min(1).max(10),
    /** Origins the sign-in may visit besides the target's: the identity provider's. The browser is back on the target's origins before the work starts. */
    origins: z.array(originSchema).max(20),
    /**
     * What the app sends to itself to sign in, by method and path. In a job: the ones listed for its environment, which pass during the sign-in and aren't counted. In a recipe
     * an agent saves: the ones it asks for, which let nothing through until they are added to the role's for an environment.
     */
    calls: z.array(signInCallSchema).max(MAX_CALLS.sign_in).optional(),
  }).strict(),
  /**
   * A person signed in themselves, in a browser on the runner's computer, and that runner keeps the session. Nothing is typed. `origins`: the sites besides the target's that the
   * session is kept for, as the runner said when it was made.
   */
  z.object({ how: z.literal('own_session'), role: roleSchema, origins: z.array(originSchema).max(MAX_OWN_SITES) }).strict(),
]);
export type SignIn = z.infer<typeof signInSchema>;

/** Sites where people have an account of their own at another company. A recipe types no password there: it would open far more than the app. */
const ACCOUNT_PROVIDER = /(^|\.)(google\.com|googleusercontent\.com|microsoftonline\.com|live\.com|microsoft\.com|apple\.com|github\.com|gitlab\.com|facebook\.com|linkedin\.com|twitter\.com|x\.com|okta\.com|slack\.com|yahoo\.com)$/i;
export const isAccountProvider = (host: string): boolean => ACCOUNT_PROVIDER.test(host);

/** The most sites one test account's values can be confirmed for. An environment has 100 apps and 20 other addresses at most, and a recipe 20 sites and 50 steps: never more than this. */
export const MAX_SIGN_IN_SITES = 200;

/**
 * The sites of an environment, never a Production one, that Hoʻike accepts without a person on the runner's computer: it checked that they are the app's, and says why in its own rules.
 * `production`: the addresses the product's Production environments have or had, retired ones too. A value for any environment that a person confirmed for one of these is Production's too, so it is typed on none
 * of `sites` without a person.
 */
export const acceptedSitesSchema = z.object({ sites: z.array(originSchema).min(1).max(MAX_SIGN_IN_SITES), production: z.array(originSchema).max(MAX_SIGN_IN_SITES) }).strict();
export type AcceptedSites = z.infer<typeof acceptedSitesSchema>;

/** The names of the secrets a sign-in needs, so a runner can say which one is missing before it opens a browser. */
export function secretsNamed(signIn: SignIn): string[] {
  if (signIn.how !== 'recipe') return [];
  return [...new Set(signIn.steps.flatMap((s) => ('payload' in s.event ? SECRET_REF.exec(s.event.payload)?.[1] ?? [] : [])))];
}

/** The sites a recipe says it goes to besides the app's own: those it lists, and those its steps open. `bases`: the addresses a path in a step is on. */
export function recipeSites(recipe: { origins: readonly string[]; steps: ReadonlyArray<{ event: { kind: string; payload?: string } }> }, bases: readonly string[]): string[] {
  const own = new Set(bases.map(originOf));
  const opened = recipe.steps.flatMap(({ event }) => (event.kind !== 'navigate' || event.payload === undefined ? [] : bases.flatMap((base) => {
    try { return [new URL(event.payload!, base).origin]; } catch { return []; }
  })));
  return [...new Set([...recipe.origins, ...opened])].filter((o) => /^https?:/.test(o) && !own.has(o));
}

/** Every site a sign-in that starts at `baseUrl` types on, or may: the app's own address there, and the recipe's sites. A value must be confirmed for each of them. */
export const sitesTypedOn = (signIn: SignIn, baseUrl: string): string[] =>
  signIn.how !== 'recipe' ? [] : [...new Set([originOf(baseUrl) ?? baseUrl, ...recipeSites(signIn, [baseUrl])])];
