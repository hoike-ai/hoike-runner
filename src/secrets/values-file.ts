import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { SecretsError, secretStoreOf } from './store.js';

// The file `hoike-runner secrets set --from-file` reads: the test accounts' values as an app's own `.env` files hold them. One `KEY=value` a line, the key being a value's name in
// capitals (LEADER_PASSWORD is leader_password). Blank lines and lines that start with # are passed over, `export ` before a key too, and one pair of quotes around a value is taken off.
// Nothing else of a value is read in any way: no escapes, no other variable put in. The file is only read. What is said of it names a line, never what is on it.

const MAX_FILE_BYTES = 256 * 1024;
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/;

const keyFor = (name: string): string => name.toUpperCase();

/** A value as it stands after the `=`. Throws `SecretsError` when what it is isn't certain. */
function valueOf(raw: string, line: number): string {
  const text = raw.trim();
  const quote = text[0];
  if (quote === '"' || quote === '\'') {
    if (text.length < 2 || !text.endsWith(quote)) throw new SecretsError(`Line ${String(line)} starts with a quote and doesn’t end with one. Put the whole value in quotes, with nothing after them.`);
    return text.slice(1, -1);
  }
  if (/\s#/.test(text)) throw new SecretsError(`Line ${String(line)} has a # after a space, which may be a comment or part of the value. Put the value in quotes, with nothing after them.`);
  return text;
}

/** The values of `names` in the text of such a file. A name whose key isn't there, or has nothing after its `=`, is left out. Throws `SecretsError`. */
export function readValues(text: string, names: readonly string[]): Map<string, string> {
  const wanted = new Map(names.map((n) => [keyFor(n), n]));
  const out = new Map<string, string>();
  const at = new Map<string, number>();
  for (const [i, line] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    const found = LINE.exec(line);
    if (found === null) throw new SecretsError(`Line ${String(i + 1)} isn’t KEY=value. A value is on one line.`);
    const name = wanted.get(found[1]!);
    if (name === undefined) continue;
    if (at.has(name)) throw new SecretsError(`Line ${String(i + 1)} gives ${found[1]!} again, after line ${String(at.get(name))}. Keep one.`);
    at.set(name, i + 1);
    const value = valueOf(found[2]!, i + 1);
    if (value === '') continue;
    // Judged as the runner judges it when it starts.
    secretStoreOf({ [name]: value });
    out.set(name, value);
  }
  return out;
}

/** The same, of the file at `path`. */
export function readValuesFile(path: string, names: readonly string[]): Map<string, string> {
  let fd: number;
  // A named pipe would hold the command up for as long as nobody writes to it.
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch { throw new SecretsError('The file could not be read. Check its path.'); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SecretsError('That is not a file.');
    if (st.size > MAX_FILE_BYTES) throw new SecretsError(`The file is larger than ${String(MAX_FILE_BYTES / 1024)} KB, so it isn’t a file of test accounts.`);
    return readValues(readFileSync(fd, 'utf8'), names);
  } finally {
    closeSync(fd);
  }
}
