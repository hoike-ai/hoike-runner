// What keeps a person signed in, as a browser holds it for a set of sites: cookies, local storage and IndexedDB. Read out of one browser and put into another (`BrowserDriver.saveState`
// and `loadState`). It is as good as a password.

export interface SavedCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  /** Only a cookie a site keeps apart for each page it is framed in has one. */
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

/** A value of IndexedDB in JSON. Text, true, false, null and plain numbers are themselves; anything else is a list that starts with its type (`storage-state.ts`). */
export type SavedValue = null | boolean | number | string | SavedValue[];

export interface SavedStore {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>;
  /** Each record's key and value. */
  records: Array<[SavedValue, SavedValue]>;
}

export interface SavedDatabase {
  name: string;
  version: number;
  stores: SavedStore[];
  /** The cryptographic keys its records hold, which the browser lets out. A record names one by its place here. */
  keys: SavedValue[];
}

export interface SavedOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
  indexedDB: SavedDatabase[];
}

/** Session storage is never in it: it belongs to one tab. */
export interface SavedState {
  cookies: SavedCookie[];
  origins: SavedOrigin[];
}

/** A site keeps something that can't be copied out of the browser, so none of its state is: half a session is no session. The message is for a person. */
export class CannotCopyState extends Error {
  constructor(message: string) { super(message); this.name = 'CannotCopyState'; }
}
