import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { signInSchema, type SignIn } from '../contract/sign-in.js';
import { JOURNEY_MAX_STEPS } from '../control/limits.js';
import { deviceSchema, guardSettingsSchema, journeyStepSchema, storySchema } from '../control/step-schema.js';

// Local files without an account: `.hoike/journeys/<name>.json` in the format Hoʻike stores and exports ("hoike-journey/1", so an account
// can import it later), and `.hoike/runs/<time>/` for what a replay found. Journeys are meant to be committed; `runs/` can hold private pictures, so it is ignored.

export const JOURNEY_FORMAT = 'hoike-journey/1';

const journeyFileSchema = z.object({
  format: z.literal(JOURNEY_FORMAT),
  journey: z.object({
    id: z.string().min(1).max(200), name: z.string().min(1), description: z.string().optional(), role: z.string().min(1),
    steps: z.array(journeyStepSchema).max(JOURNEY_MAX_STEPS, `a journey can have at most ${String(JOURNEY_MAX_STEPS)} steps`),
    device: deviceSchema.optional(), writes: z.string().optional(), story: storySchema.optional(), guards: guardSettingsSchema.optional(),
  }).strict(),
}).strict();
export type JourneyFile = z.infer<typeof journeyFileSchema>;
export type LocalJourney = JourneyFile['journey'];

/** The place the journeys of this folder are replayed against, kept beside them (the journey format has no address). */
const configSchema = z.object({ baseUrl: z.string().url() }).strict();

export type SignInRecipe = Extract<SignIn, { how: 'recipe' }>;

/** A name as a safe file name: lowercase letters, digits and dashes, so no name can point outside the folder. */
export function slugOf(name: string): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (slug === '') throw new Error('a journey name needs at least one letter or digit');
  return slug;
}

export class LocalStore {
  constructor(readonly dir: string) {}

  private ensure(): void {
    mkdirSync(join(this.dir, 'journeys'), { recursive: true });
    mkdirSync(join(this.dir, 'runs'), { recursive: true });
    const ignore = join(this.dir, '.gitignore');
    const has = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
    if (!/^\/?runs\/?\s*$/m.test(has)) writeFileSync(ignore, `${has}${has === '' || has.endsWith('\n') ? '' : '\n'}# Pictures of replays can show private data. Journeys are meant to be committed.\nruns/\n`);
  }

  journeyPath(name: string): string { return join(this.dir, 'journeys', `${slugOf(name)}.json`); }

  saveJourney(j: LocalJourney): { file: string; replaced: boolean } {
    this.ensure();
    const file = this.journeyPath(j.id);
    const replaced = existsSync(file);
    writeFileSync(file, `${JSON.stringify({ format: JOURNEY_FORMAT, journey: j }, null, 2)}\n`);
    return { file, replaced };
  }

  readJourney(name: string): { ok: true; journey: LocalJourney; file: string } | { ok: false; message: string } {
    let file: string;
    try { file = this.journeyPath(name); } catch (err) { return { ok: false, message: (err as Error).message }; }
    if (!existsSync(file)) return { ok: false, message: `There is no journey named "${name}" in ${join(this.dir, 'journeys')}. list_journeys shows what there is.` };
    try {
      const parsed = journeyFileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      if (!parsed.success) return { ok: false, message: `${file} is not a valid journey: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}` };
      return { ok: true, journey: parsed.data.journey, file };
    } catch {
      return { ok: false, message: `${file} is not valid JSON.` };
    }
  }

  /** `.hoike/sign-in/<role>.json`: how to sign in as a role, with secrets by name only, so it can be committed like a journey. */
  signInPath(role: string): string { return join(this.dir, 'sign-in', `${slugOf(role)}.json`); }

  saveSignIn(recipe: SignInRecipe): string {
    this.ensure();
    mkdirSync(join(this.dir, 'sign-in'), { recursive: true });
    const file = this.signInPath(recipe.role);
    writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`);
    return file;
  }

  readSignIn(role: string): { ok: true; recipe: SignInRecipe } | { ok: false; message: string } {
    let file: string;
    try { file = this.signInPath(role); } catch { return { ok: false, message: `"${role}" is not a role name.` }; }
    if (!existsSync(file)) return { ok: false, message: `There is no sign-in for the role "${role}" yet (${file}). Call open with signIn to make one.` };
    try {
      const parsed = signInSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed.success && parsed.data.how === 'recipe' && parsed.data.role === role) return { ok: true, recipe: parsed.data };
      return { ok: false, message: `${file} is not a valid sign-in for "${role}"${parsed.success ? '' : `: ${parsed.error.issues[0]?.message ?? 'unknown problem'}`}.` };
    } catch {
      return { ok: false, message: `${file} is not valid JSON.` };
    }
  }

  listJourneys(): Array<{ name: string; file: string; steps?: number; description?: string; problem?: string }> {
    const folder = join(this.dir, 'journeys');
    if (!existsSync(folder)) return [];
    return readdirSync(folder).filter((f) => f.endsWith('.json')).sort().map((f) => {
      const id = f.slice(0, -'.json'.length);
      const r = this.readJourney(id);
      return r.ok
        ? { name: r.journey.name, file: join(folder, f), steps: r.journey.steps.length, ...(r.journey.description !== undefined ? { description: r.journey.description } : {}) }
        : { name: id, file: join(folder, f), problem: r.message };
    });
  }

  baseUrl(): string | undefined {
    try { return configSchema.parse(JSON.parse(readFileSync(join(this.dir, 'config.json'), 'utf8'))).baseUrl; } catch { return undefined; }
  }

  setBaseUrl(baseUrl: string, overwrite = false): void {
    this.ensure();
    if (!overwrite && this.baseUrl() !== undefined) return;
    writeFileSync(join(this.dir, 'config.json'), `${JSON.stringify({ baseUrl }, null, 2)}\n`);
  }

  /** A new folder for one replay: `runs/<time>/`. */
  newRun(now: Date): { dir: string; name: string } {
    this.ensure();
    const base = now.toISOString().replace(/[:.]/g, '-');
    let name = base;
    for (let n = 2; existsSync(join(this.dir, 'runs', name)); n++) name = `${base}-${String(n)}`;
    const dir = join(this.dir, 'runs', name);
    mkdirSync(dir, { recursive: true });
    return { dir, name };
  }
}
