import { closeSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';

// The runner's log is only ever added to, by the service manager or by setup. At each start it is cut down to its last part, in the same file, so that whatever holds it open
// to append goes on writing to it.

/** Once the log is larger than `overBytes`, only whole lines from its last `keepBytes` are kept. Best effort: a log that can't be cut never stops the runner. */
export function capLog(file: string, { overBytes = 8 * 1024 * 1024, keepBytes = 3 * 1024 * 1024 } = {}): void {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r+');
    const { size } = fstatSync(fd);
    if (size <= overBytes) return;
    const tail = Buffer.alloc(keepBytes);
    const read = readSync(fd, tail, 0, keepBytes, size - keepBytes);
    const from = tail.indexOf(0x0a) + 1;
    ftruncateSync(fd, 0);
    writeSync(fd, tail, from, read - from, 0);
  } catch {
    // No log yet, or one this user can't change.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
