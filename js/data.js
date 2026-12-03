// Setup data (editable records). Each record carries id, createdAt,
// updatedAt and the deviceId that last wrote it.
import * as db from './db.js';
import { uuid, shortCode } from './ids.js';
import { getDeviceId } from './events.js';
import { withTeamDefaults, FORMATS } from './defaults.js';
import { entryId, lineupId, defaultFormation, normalizeLineup, periodPositionChanges } from './lineup.js';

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
  announceSetup(store);
  return rec;
}

/** Tell the multi-phone outbox that setup changed (shared games may need a new context). */
function announceSetup(store) {
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent('lax:setup', { detail: { store } }));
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

// ---- Tournaments, games, per-game roster entries, lineups ----

export async function getTournaments() {
  const list = await db.getAll('tournaments');
  return list.sort((a, b) => (b.startDate || '').localeCompare(a.startDate || '') || b.createdAt - a.createdAt);
}

/** A season: games on separate days. Like a tournament, except owed time never carries between games. */
export const isSeason = (t) => !!t && t.kind === 'season';
/** "season" or "tournament", for labels. */
export const kindWord = (t) => (isSeason(t) ? 'season' : 'tournament');

export function newTournament(team, format = 'sixes', kind = 'tournament') {
  return {
    kind,
    name: '',
    startDate: '',
    endDate: '',
    location: '',
    format,
    formatSettings: { ...team.defaults.formats[format] },
    gameIds: [],
    tournamentAvailability: {},
    owedAdjustments: {}, // starting a new tournament = owed time starts at zero
  };
}

export const saveTournament = (t) => saveRecord('tournaments', t);

export function periodName(t, plural = false) {
  const n = FORMATS[t.format].periodName;
  return plural ? `${n}s` : n;
}
export function periodShort(t, p) {
  return t.format === 'sixes' && t.formatSettings.periods === 2 ? `H${p}` : `Q${p}`;
}

/** Date order: earlier start first; games without a date after, in the order they were added. */
export function compareGames(a, b, order = []) {
  const ta = a.startTime || '';
  const tb = b.startTime || '';
  if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
  if (!!ta !== !!tb) return ta ? -1 : 1;
  return order.indexOf(a.id) - order.indexOf(b.id) || (a.createdAt || 0) - (b.createdAt || 0);
}

/** Everything a tournament screen needs, in one read. */
export async function loadTournament(id) {
  const tournament = await db.get('tournaments', id);
  if (!tournament) return null;
  const [games, players, allEntries, allLineups, team] = await Promise.all([
    db.getAllBy('games', 'tournamentId', id), getPlayers(), db.getAll('rosterEntries'), db.getAll('lineups'), getTeam(),
  ]);
  // Games in date order (ascending); undated games after, in the order added.
  const order = tournament.gameIds || [];
  games.sort((a, b) => compareGames(a, b, order));
  tournament.gameIds = games.map((g) => g.id);
  const gameIds = new Set(games.map((g) => g.id));
  const entries = allEntries.filter((e) => gameIds.has(e.gameId));
  const lineups = Object.fromEntries(allLineups.filter((l) => gameIds.has(l.gameId))
    .map((l) => normalizeLineup(l, tournament.format)).map((l) => [l.id, l]));
  return { tournament, games, players, entries, lineups, team };
}

export async function addGame(tournament, game) {
  const g = await saveRecord('games', {
    tournamentId: tournament.id,
    opponent: '',
    startTime: '',
    field: '',
    periodLengthSec: tournament.formatSettings.periodLengthSec,
    status: 'planned',
    gameCode: shortCode(),
    ...game,
  });
  tournament.gameIds = [...(tournament.gameIds || []), g.id];
  await saveTournament(tournament);
  return g;
}

export const saveGame = (g) => saveRecord('games', g);

/** Delete a game and its plan (roster entries, lineups, line units). */
export async function deleteGame(tournament, gameId) {
  await db.tx(['games', 'rosterEntries', 'lineups', 'lineUnits', 'queuedSubs', 'deviceRoles'], 'readwrite', async (s, p) => {
    await p(s.games.delete(gameId));
    for (const name of ['rosterEntries', 'lineups', 'lineUnits', 'queuedSubs', 'deviceRoles']) {
      const keys = await p(s[name].index('gameId').getAllKeys(gameId));
      for (const k of keys) await p(s[name].delete(k));
    }
  });
  tournament.gameIds = (tournament.gameIds || []).filter((id) => id !== gameId);
  await saveTournament(tournament);
}

export async function gameHasEvents(gameId) {
  const list = await db.getAllBy('events', 'gameId', gameId);
  return list.length > 0;
}

export async function deleteTournament(tournament) {
  for (const gid of [...(tournament.gameIds || [])]) await deleteGame(tournament, gid);
  await db.del('tournaments', tournament.id);
}

/** Update one player's entry for one game (availability and/or position). */
export async function setRosterEntry(gameId, playerId, changes) {
  const id = entryId(gameId, playerId);
  const existing = (await db.get('rosterEntries', id)) || { id, gameId, playerId };
  return saveRecord('rosterEntries', { ...existing, ...changes });
}

export async function saveLineup(lineup) {
  return saveRecord('lineups', { ...lineup, id: lineupId(lineup.gameId, lineup.period) });
}

export function emptyLineup(tournament, gameId, period) {
  return { id: lineupId(gameId, period), gameId, period, goalieId: null, formation: defaultFormation(tournament.format), slots: {} };
}

export async function saveLineups(lineups) {
  for (const l of lineups) await saveLineup(l);
}

// ---- Templates and line units ----
export async function getTemplates(format) {
  return (await db.getAll('templates')).filter((t) => t.format === format).sort((a, b) => a.name.localeCompare(b.name));
}
export const saveTemplate = (t) => saveRecord('templates', t);
export const getLineUnits = (gameId) => db.getAllBy('lineUnits', 'gameId', gameId);
export const saveLineUnit = (u) => saveRecord('lineUnits', u);

// ---- Live game: sub queue (local only, never synced) ----
export async function getQueue(gameId) {
  const list = await db.getAllBy('queuedSubs', 'gameId', gameId);
  return list.sort((a, b) => a.createdAt - b.createdAt);
}
export async function addQueued(item) {
  const rec = { ...item, id: uuid(), createdAt: Date.now() };
  await db.put('queuedSubs', rec);
  return rec;
}
export const saveQueued = (item) => db.put('queuedSubs', item);
export const deleteQueued = (id) => db.del('queuedSubs', id);
export async function clearQueue(gameId) {
  for (const q of await getQueue(gameId)) await db.del('queuedSubs', q.id);
}

/** The game currently live (status 'live'), if any. */
export async function getLiveGame() {
  const games = await db.getAll('games');
  return games.filter((g) => g.status === 'live').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
}

/** Set one player's position for one period of one game (null = roster default). */
export async function setPeriodPosition(gameId, player, period, pos, { periods, format }) {
  const existing = await db.get('rosterEntries', entryId(gameId, player.id));
  return setRosterEntry(gameId, player.id, periodPositionChanges(existing, period, pos, { periods, player, format }));
}

/**
 * Clear a game so it can be played again from the start. The log stays
 * append-only: every event still in effect gets a `void` correction, so the
 * game reads as never started (and a backup taken before still has it all).
 * The plan (lineups, positions, availability) is kept.
 */
export async function resetGame(gameId) {
  const { getGameEvents, resolveEvents, voidEvent } = await import('./events.js');
  const live = resolveEvents(await getGameEvents(gameId));
  for (const e of live) await voidEvent(e);
  await clearQueue(gameId);
  const game = await db.get('games', gameId);
  if (game) await saveGame({ ...game, status: 'planned' });
  return live.length;
}
