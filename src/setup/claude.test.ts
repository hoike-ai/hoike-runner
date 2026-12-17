import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCode } from './claude.js';

// A stand-in `claude` that writes down each call's arguments and standard input, and keeps one local entry, as Claude Code does.
const FAKE = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$*" >> "$dir/args"
if [ "$2" = "add-json" ]; then
  if [ -n "$FAKE_REFUSE_STDIN" ]; then echo "Reading the JSON from stdin is refused inside a Claude Code session" >&2; exit 1; fi
  if [ -f "$dir/entry" ]; then echo "MCP server hoike already exists in local config" >&2; exit 1; fi
  cat > "$dir/entry"; exit 0
fi
if [ "$2" = "add" ]; then
  if [ -f "$dir/entry" ]; then echo "MCP server hoike already exists in local config" >&2; exit 1; fi
  echo "$*" > "$dir/entry"; echo "Added HTTP MCP server hoike"; exit 0
fi
if [ "$2" = "get" ]; then
  [ -f "$dir/entry" ] || { echo 'No MCP server named "hoike".'; exit 1; }
  echo "hoike:"; echo "  Scope: Local config"; echo "  Status: \${FAKE_STATUS:-✔ Connected}"; [ -n "$FAKE_ISSUE" ] && echo "  Issue: $FAKE_ISSUE"; echo "  URL: https://hoike.example.com/mcp"
  grep -q Authorization "$dir/entry" && { echo "  Headers:"; echo "    Authorization: [REDACTED]"; }
  exit 0
fi
if [ "$2" = "remove" ]; then rm -f "$dir/entry"; exit 0; fi
exit 2
`;

const URL_ = 'https://hoike.example.com/mcp';
const TOKEN = `hoike_${'pat'}_${'S'.repeat(43)}`; // made up; built here so no token-shaped text is in the file

let dir: string;
let bin: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-fake-'));
  mkdirSync(join(dir, 'bin'));
  bin = join(dir, 'bin', 'claude');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const args = (): string => { try { return readFileSync(join(dir, 'bin', 'args'), 'utf8'); } catch { return ''; } };
const entry = (): string => readFileSync(join(dir, 'bin', 'entry'), 'utf8');

describe('adding Hoʻike to Claude Code', () => {
  it('sends the token as an Authorization header, on standard input: it is in no argument', () => {
    const c = claudeCode({ PATH: '/usr/bin:/bin' }, dir);
    expect(c.addMcp(bin, URL_, dir, TOKEN)).toEqual({ ok: true, already: false });
    expect(JSON.parse(entry())).toEqual({ type: 'http', url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(args()).toContain('mcp add-json hoike - --scope local');
    expect(args()).not.toContain(TOKEN);
    expect(c.hasToken!(bin, URL_, dir)).toBe(true);
  });

  it('replaces an entry with no token, and one whose token Hoʻike turned away', () => {
    const c = claudeCode({ PATH: '/usr/bin:/bin' }, dir);
    c.addMcp(bin, URL_, dir);
    expect(c.hasToken!(bin, URL_, dir)).toBe(false);
    expect(c.addMcp(bin, URL_, dir, TOKEN)).toEqual({ ok: true, already: false });
    expect(entry()).toContain(TOKEN);
    expect(claudeCode({ PATH: '/usr/bin:/bin', FAKE_STATUS: '✘ Needs authentication' }, dir).hasToken!(bin, URL_, dir)).toBe(false);
    // As Claude Code 2.1 says it of a revoked token.
    const revoked = { PATH: '/usr/bin:/bin', FAKE_STATUS: '✘ Failed to connect', FAKE_ISSUE: 'Server rejected the configured Authorization header (HTTP 401). Check that the token is valid.' };
    expect(claudeCode(revoked, dir).hasToken!(bin, URL_, dir)).toBe(false);
    // Hoʻike not answering is no reason to throw the token away.
    expect(claudeCode({ PATH: '/usr/bin:/bin', FAKE_STATUS: '✘ Failed to connect', FAKE_ISSUE: 'ECONNREFUSED: Unable to connect.' }, dir).hasToken!(bin, URL_, dir)).toBe(true);
  });

  it('when Claude Code refuses standard input, sends the header as an argument instead, and still says nothing of the token', () => {
    const c = claudeCode({ PATH: '/usr/bin:/bin', FAKE_REFUSE_STDIN: '1' }, dir);
    expect(c.addMcp(bin, URL_, dir, TOKEN)).toEqual({ ok: true, already: false });
    expect(entry()).toContain(`--header Authorization: Bearer ${TOKEN}`);
  });

  it('when Claude Code refuses standard input for any other reason, never puts the token in an argument', () => {
    writeFileSync(bin, FAKE.replace('if [ -n "$FAKE_REFUSE_STDIN" ]', 'if [ -n "$FAKE_OTHER_ERROR" ]; then echo "error: unknown option" >&2; exit 1; fi\n  if [ -n "$FAKE_REFUSE_STDIN" ]'));
    const out = claudeCode({ PATH: '/usr/bin:/bin', FAKE_OTHER_ERROR: '1' }, dir).addMcp(bin, URL_, dir, TOKEN);
    expect(out).toEqual({ ok: false, said: 'error: unknown option' });
    expect(args()).not.toContain(TOKEN);
    expect(args()).not.toContain('--header');
  });

  it('hides a token in whatever Claude Code says back', () => {
    writeFileSync(bin, `#!/bin/sh\necho "failed for $*" >&2\nexit 1\n`);
    const out = claudeCode({ PATH: '/usr/bin:/bin' }, dir).addMcp(bin, URL_, dir, TOKEN);
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });
});
