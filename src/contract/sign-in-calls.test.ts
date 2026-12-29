import { describe, expect, it } from 'vitest';
import { blockedCallsIn, blockedCallsWords } from './sign-in-calls.js';
import { signInSchema } from './sign-in.js';

describe('sign-in calls', () => {
  it('what a failed sign-in says of stopped calls is read back from it', () => {
    const calls = ['POST /api/auth/signin/okta', 'PUT /__clerk/v1/client'];
    expect(blockedCallsIn(`It failed.${blockedCallsWords(calls)} And more.`)).toEqual(calls);
    expect(blockedCallsWords([])).toBe('');
    expect(blockedCallsWords(['DELETE /x'])).toBe('');
    expect(blockedCallsIn(undefined)).toEqual([]);
    expect(blockedCallsWords(Array.from({ length: 9 }, (_, i) => `POST /${'x'.repeat(200)}${String(i)}`)).length).toBeLessThan(600);
  });

  it('a recipe keeps them as written, and one that is no call is no recipe', () => {
    const recipe = { how: 'recipe', role: 'r', steps: [{ event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }], doneWhen: [{ kind: 'text', contains: 'Hi' }], origins: [] };
    expect(signInSchema.parse({ ...recipe, calls: ['post /in/:id'] })).toMatchObject({ calls: ['POST /in/:id'] });
    expect(signInSchema.safeParse({ ...recipe, calls: ['DELETE /in'] }).success).toBe(false);
  });
});
