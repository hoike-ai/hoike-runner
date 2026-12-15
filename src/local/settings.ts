import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_RUNNER_SETTINGS, normalOrigin, runnerSettingsSchema, type RunnerSettings, type SiteMarking } from '../contract/safety.js';

// The runner's own settings: which sites the person said are test sites and which are live ones. They live on this computer, in one file,
// and Hoʻike never sends or changes them. A file that cannot be read is never "no settings": it is a problem to fix, because it may hold hosts that must stay refused.

export interface LoadedSettings {
  settings: RunnerSettings;
  /** Set when the file exists and could not be read. Every address but localhost is then refused. */
  problem?: string;
}

export function settingsPathOf(env: NodeJS.ProcessEnv): string {
  const set = env['HOIKE_RUNNER_SETTINGS']?.trim();
  if (set !== undefined && set !== '') return set;
  const base = env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config');
  return join(base, 'hoike-runner', 'settings.json');
}

export function loadSettings(file: string): LoadedSettings {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: DEFAULT_RUNNER_SETTINGS };
    return { settings: DEFAULT_RUNNER_SETTINGS, problem: `The runner's settings file ${file} could not be read.` };
  }
  try {
    const parsed = runnerSettingsSchema.safeParse(JSON.parse(text));
    if (parsed.success) return { settings: parsed.data };
    return { settings: DEFAULT_RUNNER_SETTINGS, problem: `The runner's settings file ${file} is not valid (${parsed.error.issues[0]?.message ?? 'unknown problem'}). Fix or remove it.` };
  } catch {
    return { settings: DEFAULT_RUNNER_SETTINGS, problem: `The runner's settings file ${file} is not valid JSON. Fix or remove it.` };
  }
}

/** Remembers a site as a test site or a live one. */
export function markSite(file: string, settings: RunnerSettings, url: string, marking: SiteMarking): RunnerSettings {
  const origin = normalOrigin(url);
  if (origin === undefined) throw new Error('that is not a web address');
  // A test site marked again keeps the permission its owner gave; a live one never has it.
  const before = settings.sites.filter((s) => normalOrigin(s.origin) === origin);
  const keeps = marking === 'test' && before.length > 0 && before.every((s) => s.marking === 'test' && s.unattendedWrites === true);
  const sites = [...settings.sites.filter((s) => normalOrigin(s.origin) !== origin), { origin, marking, ...(keeps ? { unattendedWrites: true } : {}) }];
  const next = runnerSettingsSchema.parse({ ...settings, sites });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return next;
}
