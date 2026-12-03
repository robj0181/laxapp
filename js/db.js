// Small IndexedDB wrapper. Every store the whole app will need is created in
// version 1 so later build steps don't need a migration.
export const DB_NAME = 'lax-rotation';
export const DB_VERSION = 1;

// Setup data: editable records (keyPath "id").
export const SETUP_STORES = [
  'team', 'players', 'tournaments', 'games', 'rosterEntries',
  'lineups', 'templates', 'lineUnits', 'deviceRoles',
];
// Local-only, never synced.
export const LOCAL_STORES = ['queuedSubs'];
// Append-only game event log.
export const EVENT_STORE = 'events';
// Key/value device facts (deviceId, event counter, last backup).
export const META_STORE = 'meta';

export const ALL_STORES = [...SETUP_STORES, ...LOCAL_STORES, EVENT_STORE, META_STORE];

// Stores that are looked up by game.
const BY_GAME = ['rosterEntries', 'lineups', 'lineUnits', 'deviceRoles', 'queuedSubs', 'games'];

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [...SETUP_STORES, ...LOCAL_STORES]) {
        if (!db.objectStoreNames.contains(name)) {
          const s = db.createObjectStore(name, { keyPath: 'id' });
          if (BY_GAME.includes(name) && name !== 'games') s.createIndex('gameId', 'gameId');
          if (name === 'games') s.createIndex('tournamentId', 'tournamentId');
        }
      }
      if (!db.objectStoreNames.contains(EVENT_STORE)) {
        const ev = db.createObjectStore(EVENT_STORE, { keyPath: 'id' });
        ev.createIndex('gameId', 'gameId');
        ev.createIndex('device_seq', ['deviceId', 'seq'], { unique: true });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // If another tab upgrades the schema, close so it isn't blocked.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database is open in another window. Close it and try again.'));
  });
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Run fn inside one transaction. Resolves with fn's result only after the
 * transaction has committed, so callers know the data is on disk.
 */
export async function tx(storeNames, mode, fn) {
  const db = await openDB();
  const names = Array.isArray(storeNames) ? storeNames : [storeNames];
  let t;
  try {
    t = db.transaction(names, mode, { durability: 'strict' });
  } catch {
    t = db.transaction(names, mode);
  }
  const stores = Object.fromEntries(names.map((n) => [n, t.objectStore(n)]));
  let result;
  const done = new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
  try {
    result = await fn(stores, reqP);
  } catch (err) {
    try { t.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw err;
  }
  await done;
  return result;
}

export const get = (store, key) => tx(store, 'readonly', (s, p) => p(s[store].get(key)));
export const getAll = (store) => tx(store, 'readonly', (s, p) => p(s[store].getAll()));
export const getAllBy = (store, index, value) =>
  tx(store, 'readonly', (s, p) => p(s[store].index(index).getAll(value)));
export const put = (store, value) => tx(store, 'readwrite', (s, p) => p(s[store].put(value)));
export const del = (store, key) => tx(store, 'readwrite', (s, p) => p(s[store].delete(key)));

export async function getMeta(key, fallback = undefined) {
  const row = await get(META_STORE, key);
  return row ? row.value : fallback;
}
export const setMeta = (key, value) => put(META_STORE, { key, value });

/** Ask the browser not to evict our data. Returns true if granted. */
export async function requestPersistence() {
  try {
    if (!navigator.storage) return false;
    if (navigator.storage.persisted && (await navigator.storage.persisted())) return true;
    if (navigator.storage.persist) return await navigator.storage.persist();
  } catch { /* unsupported */ }
  return false;
}
