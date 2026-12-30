import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { takeAccount, whatChanged } from './account.js';
import { placeOf, productOf, writeProduct, type ProductRecord } from './files.js';

const record: ProductRecord = { hoike: 'https://hoike.example.com', product: 'shop', productId: 'prd_1', productName: 'Shop', app: 'http://localhost:5299/', folder: '/work/shop' };
const at = (app: string | undefined): ProductRecord => { const { app: _app, ...rest } = record; return { ...rest, ...(app !== undefined ? { app } : {}) }; };

describe('what a person is told of a change in the account', () => {
  it('names the old port alone when only that changed, and the whole address otherwise', () => {
    expect(whatChanged(record, at('http://localhost:5300/'))).toEqual(['The address is now http://localhost:5300 (was :5299).']);
    expect(whatChanged(record, at('http://shop.localhost:5299/'))).toEqual(['The address is now http://shop.localhost:5299 (was http://localhost:5299).']);
    expect(whatChanged(at('http://localhost/'), at('http://localhost:5300/'))).toEqual(['The address is now http://localhost:5300 (was http://localhost).']);
  });

  it('says nothing of the same address written another way', () => {
    expect(whatChanged(record, at('http://localhost:5299'))).toEqual([]);
  });
});

describe('the running runner, told what the account says', () => {
  let dir: string;
  beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'account-')), 'hoike-runner'); });
  afterEach(() => { rmSync(join(dir, '..'), { recursive: true, force: true }); });
  const sleep = async (): Promise<void> => undefined;

  it('changes its config once, keeping what only this computer knows', async () => {
    const place = placeOf(dir, new URL(record.hoike), 'shop');
    writeProduct(place, record);
    const now = { id: 'prd_1', key: 'shop', name: 'Corner shop', app: 'http://localhost:5300' };
    expect(await takeAccount(dir, place.name, now, sleep)).toEqual(['The product is now called Corner shop (was Shop).', 'The address is now http://localhost:5300 (was :5299).']);
    expect(productOf(place)).toEqual({ ...record, productName: 'Corner shop', app: 'http://localhost:5300/' });
    expect(await takeAccount(dir, place.name, now, sleep)).toEqual([]);
  });

  it('doesn’t bring back a product that was taken off this computer', async () => {
    const place = placeOf(dir, new URL(record.hoike), 'shop');
    expect(await takeAccount(dir, place.name, { id: 'prd_1', key: 'shop', name: 'Shop' }, sleep)).toEqual([]);
    expect(productOf(place)).toBeUndefined();
  });
});
