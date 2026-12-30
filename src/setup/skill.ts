import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writePrivateFile } from './files.js';

// The Hoʻike skill, as the Hoʻike being set up publishes it: written each time setup runs, so that what the agent reads is never older than the Hoʻike it talks to.

const SKILL_PATH = '/mcp/files/skill/SKILL.md';

/** Where Claude Code reads it, for every folder of this user's. */
export const skillFileOf = (env: NodeJS.ProcessEnv, home: string): string => join(env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude'), 'skills', 'hoike', 'SKILL.md');

export type SkillWritten = { ok: true; changed: boolean; version: string } | { ok: false; why: string };

export async function writeSkill(at: { hoike: URL; file: string; fetch: typeof fetch }): Promise<SkillWritten> {
  let text: string;
  try {
    const res = await at.fetch(new URL(SKILL_PATH, at.hoike), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return { ok: false, why: `Hoʻike answered ${String(res.status)}` };
    text = await res.text();
  } catch {
    return { ok: false, why: 'Hoʻike didn’t answer' };
  }
  // A sign-in page of the network answers 200 too: only the skill is written where an agent takes instructions from.
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
  const version = head !== undefined && /^name: hoike$/m.test(head) ? /^\s+version: "?([0-9A-Za-z][0-9A-Za-z._-]{0,39})"?$/m.exec(head)?.[1] : undefined;
  if (version === undefined) return { ok: false, why: 'what came back isn’t the skill, so something between this computer and Hoʻike may have answered' };
  try {
    if (readFileSync(at.file, 'utf8') === text) return { ok: true, changed: false, version };
  } catch { /* none yet */ }
  try {
    mkdirSync(dirname(at.file), { recursive: true });
    writePrivateFile(at.file, text);
  } catch (err) {
    return { ok: false, why: `${at.file} can’t be written (${(err as NodeJS.ErrnoException).code ?? 'unknown'})` };
  }
  return { ok: true, changed: true, version };
}
