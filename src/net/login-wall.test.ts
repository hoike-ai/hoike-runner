import { describe, expect, it } from 'vitest';
import { answersWithLoginWall, isLoginWall } from './login-wall.js';

const APP = 'https://acme-pr-7-team.vercel.app/';

describe('a hosting service\'s sign-in page', () => {
  it('is known by the service\'s own address, and an app\'s sign-in page is never taken for one', () => {
    for (const url of ['https://vercel.com/sso-api?url=x', 'https://vercel.com/login?next=x', 'https://acme.cloudflareaccess.com/cdn-cgi/access/login/x']) expect(isLoginWall(url), url).toBe(true);
    for (const url of [`${APP}login`, `${APP}sso-api`, 'https://vercel.com/docs', 'https://vercel.com.evil.test/login', 'https://notcloudflareaccess.com/', 'http://vercel.com/login', 'https://login.example.com/', 'not an address']) expect(isLoginWall(url), url).toBe(false);
  });

  it('is known from the first answer: a redirect to one, or Vercel\'s own 401', () => {
    expect(answersWithLoginWall(APP, { status: 302, location: 'https://vercel.com/sso-api?url=x' })).toBe(true);
    expect(answersWithLoginWall(APP, { status: 401, server: 'Vercel' })).toBe(true);
    for (const answer of [
      { status: 200, server: 'Vercel' }, { status: 401, server: 'nginx' }, { status: 401 }, { status: 403, server: 'Vercel' }, { status: 302 },
      { status: 302, location: '/login' }, { status: 302, location: 'https://login.example.com/' }, { status: 302, location: 'http://[' }, { status: 200, location: 'https://vercel.com/login' },
    ]) expect(answersWithLoginWall(APP, answer), JSON.stringify(answer)).toBe(false);
  });
});
