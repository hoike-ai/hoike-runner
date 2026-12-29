import { describe, expect, it } from 'vitest';
import { NO_SOCKET, SOCKET } from '../medium/browser/request-guard.js';
import { socketWarning } from './write-guard.js';

describe('a live connection a read-only browser did not open', () => {
  it('is said once in plain words, with the line that would let it through', () => {
    expect(socketWarning(undefined)).toBeUndefined();
    expect(socketWarning([])).toBeUndefined();
    const said = socketWarning(['/live/socket'])!;
    expect(said).toContain('a live connection (WebSocket) to /live/socket, and a read-only browser opens none');
    expect(said).toMatch(/`POST \/live\/socket` in Settings › Runs and test data › Calls that only read/);
    expect(said).not.toContain(SOCKET);
    expect(NO_SOCKET).toMatch(/read-only/);
  });
});
