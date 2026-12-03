// Setup data (editable records). Each record carries id, createdAt,
// updatedAt and the deviceId that last wrote it.
import * as db from './db.js';
import { uuid } from './ids.js';
import { getDeviceId } from './events.js';
import { withTeamDefaults } from './defaults.js';

export async function saveRecord(store, record) {
  const now = Date.now();
  const rec = {
    ...record,
    id: record.id || uuid(),
    createdAt: record.createdAt || now,
    updatedAt: now,
    deviceId: await getDeviceId(),
  };
  await db.put(store, rec);
  return rec;
}

export const deleteRecord = (store, id) => db.del(store, id);

// ---- Team (one per install) ----
export async function getTeam() {
  return withTeamDefaults(await db.get('team', 'team'));
}
export const saveTeam = (team) => saveRecord('team', { ...team, id: 'team' });

// ---- Players ----
export async function getPlayers() {
  const list = await db.getAll('players');
  return list.sort(comparePlayers);
}
export function comparePlayers(a, b) {
  const ja = Number.isFinite(+a.jersey) && a.jersey !== '' ? +a.jersey : 9999;
  const jb = Number.isFinite(+b.jersey) && b.jersey !== '' ? +b.jersey : 9999;
  return ja - jb || fullName(a).localeCompare(fullName(b));
}
/** Short name for tiles: nickname, else first name. */
export function displayName(p) {
  return (p.nickname || p.firstName || '').trim() || 'Player';
}
/** First and last name, e.g. for the roster and reports. */
export function fullName(p) {
  return [p.firstName, p.lastName].map((x) => (x || '').trim()).filter(Boolean).join(' ') || displayName(p);
}
export const savePlayer = (p) => saveRecord('players', p);

/** True if the player is used by any game, lineup or event (so can't be deleted). */
export async function playerInUse(playerId) {
  const [entries, lineups, events] = await Promise.all([
    db.getAll('rosterEntries'), db.getAll('lineups'), db.getAll('events'),
  ]);
  if (entries.some((e) => e.playerId === playerId)) return true;
  if (lineups.some((l) => l.goalieId === playerId || Object.values(l.slots || {}).includes(playerId))) return true;
  return events.some((e) => e.playerId === playerId || e.playerIn === playerId || e.playerOut === playerId);
}
