// JSON backup and import of everything on the phone.
import { tx, ALL_STORES, META_STORE, EVENT_STORE, setMeta } from './db.js';
import { getDeviceId } from './events.js';
import { dateStamp } from './format.js';

export const BACKUP_APP = 'lax-rotation-tracker';
export const BACKUP_SCHEMA = 1;

// Meta rows that belong to this phone and must not be overwritten by a restore.
const DEVICE_META = new Set(['deviceId', 'eventSeq', 'lastBackupAt', 'cloudAuth']);

export async function buildBackup() {
  const stores = await tx(ALL_STORES, 'readonly', async (s, p) => {
    const out = {};
    for (const name of ALL_STORES) out[name] = await p(s[name].getAll());
    // The cloud sign-in is only needed to keep updating a shared season or
    // tournament after a restore; without one it stays on the phone.
    if (!out[META_STORE].some((row) => row.key.startsWith('share:'))) {
      out[META_STORE] = out[META_STORE].filter((row) => row.key !== 'cloudAuth');
    }
    return out;
  });
  return {
    app: BACKUP_APP,
    schema: BACKUP_SCHEMA,
    exportedAt: new Date().toISOString(),
    deviceId: await getDeviceId(),
    counts: Object.fromEntries(Object.entries(stores).map(([k, v]) => [k, v.length])),
    stores,
  };
}

/**
 * Hand the backup to the iPhone share sheet (choose "Save to Files" →
 * iCloud Drive). Falls back to a download link where sharing files isn't
 * supported. Resolves true if the file was handed off.
 */
export async function shareBackup() {
  const data = await buildBackup();
  const json = JSON.stringify(data);
  const name = `lax-backup_${dateStamp()}.json`;
  const file = new File([json], name, { type: 'application/json' });
  let handedOff = false;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Lacrosse tracker backup' });
      handedOff = true;
    } catch (err) {
      if (err && err.name === 'AbortError') return false; // coach cancelled
      // otherwise fall through to download
    }
  }
  if (!handedOff) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    handedOff = true;
  }
  await setMeta('lastBackupAt', Date.now());
  return handedOff;
}

/** Read and check a backup file. Throws with a readable message if it's wrong. */
export async function readBackupFile(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error('That file isn’t a valid backup (couldn’t read it as JSON).');
  }
  if (!data || data.app !== BACKUP_APP || !data.stores) {
    throw new Error('That file isn’t a backup from this app.');
  }
  if (data.schema > BACKUP_SCHEMA) {
    throw new Error('That backup is from a newer version of the app. Update the app first.');
  }
  for (const name of Object.keys(data.stores)) {
    if (!ALL_STORES.includes(name) || !Array.isArray(data.stores[name])) {
      throw new Error(`Backup has an unexpected section “${name}”.`);
    }
  }
  return data;
}

/**
 * Replace all data with the backup. This phone keeps its own device id, and
 * its event counter moves past any of its events in the backup, so new events
 * never reuse an id or sequence number.
 */
export async function restoreBackup(data) {
  const deviceId = await getDeviceId();
  await tx(ALL_STORES, 'readwrite', async (s, p) => {
    const keep = {};
    for (const key of DEVICE_META) {
      const row = await p(s[META_STORE].get(key));
      if (row) keep[key] = row;
    }
    for (const name of ALL_STORES) await p(s[name].clear());
    // A backup with sharing in it brings its cloud sign-in along: that sign-in
    // is what the database lets update the shared copy.
    const meta = data.stores[META_STORE] || [];
    const auth = meta.some((row) => row.key.startsWith('share:')) && meta.find((row) => row.key === 'cloudAuth');
    if (auth) keep.cloudAuth = auth;
    for (const name of ALL_STORES) {
      for (const row of data.stores[name] || []) {
        if (name === META_STORE && DEVICE_META.has(row.key)) continue;
        // Upload everything again: the cloud may not match this older copy.
        const fresh = name === META_STORE && row.key.startsWith('share:t:')
          ? { ...row, value: { ...row.value, uploaded: [], ctxJson: '', metaExpiresAt: 0, broken: false } }
          : row;
        await p(s[name].put(fresh));
      }
    }
    for (const row of Object.values(keep)) await p(s[META_STORE].put(row));
    const ownSeqs = (data.stores[EVENT_STORE] || []).filter((e) => e.deviceId === deviceId).map((e) => e.seq || 0);
    const current = keep.eventSeq ? keep.eventSeq.value : 0;
    await p(s[META_STORE].put({ key: 'eventSeq', value: Math.max(current, 0, ...ownSeqs) }));
  });
}
