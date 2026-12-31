import { readdirSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { askHidden, askShown } from '../secrets/command.js';
import { harmless, printableJson } from './printable.js';

/** Every character that changes which way a line reads. */
export const TURNS = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
const turned = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

describe('what is printed', () => {
  it('has no text-direction characters', () => {
    expect(harmless(`a${TURNS}b`)).toBe('ab');
  });

  it('gives no order once they are gone', () => {
    expect(harmless('\u202e::error::x')).toBe(':\u200b:error::x');
    expect(harmless('a ##\u2066[error]b ##vso\u200f[c]d')).not.toMatch(/##[a-z]*\[/);
  });

  it('as JSON it says the same, with nothing that turns, breaks a line or gives an order', () => {
    const value = { a: `x${TURNS}\u2028\u2029\u0085\u009by`, b: '##[error] ##vso[c]' };
    const line = printableJson(JSON.stringify(value));
    expect(JSON.parse(line)).toEqual(value);
    expect(line).not.toMatch(turned);
    expect(line).not.toMatch(/[\u007f-\u009f\u2028\u2029]|##[a-z]*\[/);
  });

  it.each([['shown', askShown], ['hidden', askHidden]])('a question, answer %s, is asked without them', async (_name, ask) => {
    const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => undefined }) as unknown as NodeJS.ReadStream;
    const output = new PassThrough();
    let written = '';
    output.on('data', (d: Buffer) => { written += d.toString('utf8'); });
    const answer = ask(`Password for ${TURNS}\u001b[2JAdmin\n::error::x: `, input, output as unknown as NodeJS.WriteStream);
    (input as unknown as PassThrough).write('\r');
    await answer;
    expect(written).toBe('Password for  [2JAdmin\n:\u200b:error::x: \n');
  });
});

describe('every write to the terminal', () => {
  const src = fileURLToPath(new URL('..', import.meta.url));
  // Text of this program's own, with nothing in it that somebody else wrote.
  const OWN = [/`hoike-runner \$\{BUILD\}\\n`/, /`\$\{SETUP_USAGE\}\\n`/, /\.write\('usage: hoike-runner setup /, /Waiting for another change of this computer’s runner/];

  it('goes through the filter', () => {
    const raw = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !/\.test\.ts$|testkit|test-kit/.test(f))
      .flatMap((f) => readFileSync(`${src}/${f}`, 'utf8').split('\n').map((line) => `${f}: ${line.trim()}`))
      .filter((l) => /process\.std(out|err)\)?\.write\(|console\.(log|error|warn|info)\(/.test(l) && !l.includes('console.info.bind') && !l.includes('BLOCKED_MARKER')) // the last two run inside the tested page
      .filter((l) => !/harmless\(|printableJson\(/.test(l) && !OWN.some((o) => o.test(l)));
    expect(raw).toEqual([]);
  });
});
