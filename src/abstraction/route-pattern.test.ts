import { describe, it, expect } from 'vitest';
import { abstractRoute } from './route-pattern.js';

describe('abstractRoute', () => {
  it('abstracts a uuid segment', () => {
    expect(abstractRoute('/groups/3f1c8a2e-9b4d-4c1a-bf2e-0a1b2c3d4e5f/settings'))
      .toBe('/groups/:id/settings');
  });
  it('abstracts a numeric segment', () => {
    expect(abstractRoute('/users/12345')).toBe('/users/:id');
  });
  it('abstracts a long hex segment', () => {
    expect(abstractRoute('/m/0a1b2c3d4e5f6a7b/live')).toBe('/m/:id/live');
  });
  it('keeps static segments and drops query + fragment', () => {
    expect(abstractRoute('https://app.test/dashboard?tab=x#frag')).toBe('/dashboard');
  });
  it('normalizes trailing slash and root', () => {
    expect(abstractRoute('/plans/')).toBe('/plans');
    expect(abstractRoute('/')).toBe('/');
    expect(abstractRoute('')).toBe('/');
  });
  it('leaves a short alpha slug intact', () => {
    expect(abstractRoute('/studies/new')).toBe('/studies/new');
  });
  it('abstracts short numeric ids too', () => {
    expect(abstractRoute('/users/12')).toBe('/users/:id');
    expect(abstractRoute('/users/123')).toBe('/users/:id');
  });
});
