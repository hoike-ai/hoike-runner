import { expect, it } from 'vitest';
import { noErrorSurface } from './structural-invariants.js';

// The standard "no error surface" check looks for its words anywhere in a name, so "Terror" reads as "error". It runs on every full run, on runners too, and failed
// healthy pages of books.toscrape.com (4 of 4 catalogue journeys). Fails until a word has to match as a word.

const page = (name: string, role = 'link') => ({ url: 'https://books.test/', sig: 's', elements: [{ ref: 'e1', role, name }] });

it('a link whose text only contains "error" inside another word is not an error', () => {
  expect(noErrorSurface.check(page('The End of Faith: Religion, Terror, and the Future of Reason') as never, undefined as never)).toBeNull();
});

it('an alert that says an error still is', () => {
  expect(noErrorSurface.check(page('Error: try again', 'alert') as never, undefined as never)).not.toBeNull();
});
