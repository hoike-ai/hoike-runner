import { secretStoreOf, type NamedSecret, type SecretStore } from './store.js';

/** A runner's secrets as they are once a person confirmed `origins` for each. One that has sites of its own keeps them; `sites` are more of them, besides `origins`. */
export const storeFor = (origins: readonly string[], entries: Readonly<Record<string, string | NamedSecret>>): SecretStore =>
  secretStoreOf(Object.fromEntries(Object.entries(entries).map(([name, e]) => {
    if (typeof e === 'string') return [name, { value: e, origins }];
    const { sites, ...own } = e;
    return [name, { ...own, origins: e.origins ?? [...origins, ...(sites ?? [])] }];
  })));

/** The person at `secrets set` and `secrets confirm` who says yes, whose app is at `app`, and who has no other site to add. */
export const saysYes = (app = 'https://books.test') => async (prompt: string): Promise<string> => (prompt.endsWith('[y/N] ') ? 'y' : prompt.startsWith('Your app') ? app : '');
