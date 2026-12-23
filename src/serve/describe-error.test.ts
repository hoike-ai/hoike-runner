import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type ClaimResponse, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { describeError } from './describe-error.js';
import { serve } from './serve.js';

const password = `${'hunter'}2-correct-horse`;
const key = `hoike_rnk_${'described'}Key0123456789`;

describe('an unexpected error, in words', () => {
  it('has the code, the path and the message', () => {
    const err = Object.assign(new Error("ENOSPC: no space left on device, open '/home/a/.config/hoike-runner/runner.json'"), { code: 'ENOSPC', path: '/home/a/.config/hoike-runner/runner.json' });
    const said = describeError(err);
    expect(said).toContain('ENOSPC');
    expect(said).toContain('/home/a/.config/hoike-runner/runner.json');
    expect(said).toContain('no space left on device');
  });

  it('never has a secret', () => {
    const said = describeError(new Error(`could not type ${password} with ${key} at https://me:${password}@app.test/?token=${password}`), { owner_password: password });
    expect(said).not.toContain(password);
    expect(said).not.toContain(key);
    expect(said).toContain('could not type');
  });

  it('leaves out a message that quotes a file or a command line, and keeps the code', () => {
    const parse = ((): unknown => { try { return JSON.parse(`{"p": ${password}}`); } catch (e) { return e; } })();
    expect(describeError(parse)).toBe('SyntaxError');
    const command = Object.assign(new Error(`Command failed: security add -w ${password}`), { status: 45, cmd: `security add -w ${password}` });
    expect(describeError(command)).toBe('Error (status 45)');
    expect(describeError(password)).toBe('error');
  });

  it('is what a failed job says in the log', async () => {
    const lines: string[] = [];
    const job: Job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', leaseExpiresAt: Date.now() + 60_000, maxSeconds: 60, kind: 'sign_in_check',
      target: { baseUrl: 'https://app.example.test', allowedOrigins: ['https://app.example.test'], environment: { id: 'env_1', name: 'staging' }, product: { id: 'prd_1' } },
      safety: { writes: 'none', rules: readOnlyRules(['https://app.example.test']) }, work: { role: 'owner' },
    } as unknown as Job;
    await serve({
      config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'], stopAfterJobs: 1, signal: new AbortController().signal, log: (l) => lines.push(l),
      secretValues: () => ({ owner_password: password }),
      client: {
        claim: async () => ({ status: 'job', job, heartbeatSeconds: 15 }) as ClaimResponse,
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 1, repeated: 0, state: 'active' as const }),
      },
      execute: async () => { throw Object.assign(new Error(`EACCES: permission denied, mkdir '/tmp/x' ${password}`), { code: 'EACCES', path: '/tmp/x' }); },
    });
    const failed = lines.find((l) => l.startsWith('job job_1: failed'))!;
    expect(failed).toContain('EACCES');
    expect(failed).toContain('permission denied');
    expect(failed).not.toContain(password);
  });
});
