import { describe, expect, it } from 'vitest';
import { redactText } from '../replay/scrub.js';
import { blockedCallsIn, blockedCallsWords, providerCallsWords } from './sign-in-calls.js';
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

  it('calls to the environment’s other addresses: what to do comes first, and every site is whole once the text is redacted', () => {
    const [one, two] = ['https://api.login.test', 'https://id.login.test'];
    const said = redactText(providerCallsWords(new Map([['POST /v1/environment', one], ['POST /v1/client', two]])), 2_000);
    expect(said).toMatch(/^ If https:\/\/api\.login\.test\/? and https:\/\/id\.login\.test\/? are the sign-in provider’s, move them from the environment’s addresses to the recipe’s origins\. /);
    expect(said).toContain('stopped `POST /v1/environment`, `POST /v1/client` while signing in');
    expect(providerCallsWords(new Map())).toBe('');
  });

  it('a recipe keeps them as written, and one that is no call is no recipe', () => {
    const recipe = { how: 'recipe', role: 'r', steps: [{ event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }], doneWhen: [{ kind: 'text', contains: 'Hi' }], origins: [] };
    expect(signInSchema.parse({ ...recipe, calls: ['post /in/:id'] })).toMatchObject({ calls: ['POST /in/:id'] });
    expect(signInSchema.safeParse({ ...recipe, calls: ['DELETE /in'] }).success).toBe(false);
  });
});
