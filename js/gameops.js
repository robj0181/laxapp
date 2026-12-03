// Game steps shared by the host's Game screen and by events arriving from a
// Clock phone (Stage 3): putting the starting lineup on the field when a
// period starts, and keeping the game's status (planned / live / final) in
// step with the clock.
import { loadTournament, saveGame } from './data.js';
import { get as dbGet } from './db.js';
import { appendEvent, getGameEvents, resolveEvents } from './events.js';
import { clockAt, computeGame, designatedGoalies } from './engine.js';
import { makeRosterLookup, slotsFor, normalizeLineup } from './lineup.js';
import { uuid } from './ids.js';

/** Who was on the field when a period ended: {goalieId, slots}. */
export function onFieldAtEnd(state, period, L) {
  const end = period * L;
  const out = { goalieId: null, slots: {} };
  for (const p of state.players.values()) {
    const sh = p.shifts.find((x) => Math.abs(x.end - end) < 0.5 && x.period === period);
    if (!sh) continue;
    if (sh.slot === 'G') out.goalieId = p.id; else out.slots[sh.slot] = p.id;
  }
  return out;
}

/**
 * Put a period's starting lineup on the field (sub events at the period's
 * first second): the planned lineup, or if nothing is planned, whoever was
 * on at the end of the last period. Players marked out stay off. Does
 * nothing if the period already has starters. Returns how many went on.
 */
export async function fillStartingLineup(gameId, period, { batchId = uuid(), carryOver = null } = {}) {
  const game = await dbGet('games', gameId);
  if (!game) return 0;
  const data = await loadTournament(game.tournamentId);
  const { tournament } = data;
  const L = game.periodLengthSec;
  const events = resolveEvents(await getGameEvents(gameId));
  if (events.some((e) => e.kind === 'sub' && e.period === period && e.gameClock === L && !e.playerOut)) return 0;
  const lookup = makeRosterLookup(data);
  const clock = clockAt(events, { L, periods: tournament.formatSettings.periods }, Date.now());
  const s = computeGame({
    events, clock, players: data.players, isAvailableBase: (id) => lookup.isAvailable(gameId, id),
    designatedGoalies: designatedGoalies(gameId, data.lineups, events), owed: {}, settings: data.team.defaults,
  });
  const raw = data.lineups[`${gameId}:${period}`];
  const plan = normalizeLineup(raw || { gameId, period, goalieId: null, formation: tournament.format === 'sixes' ? '3-2' : 'field', slots: {} }, tournament.format);
  let lineup = { goalieId: plan.goalieId, slots: { ...plan.slots } };
  const planned = plan.goalieId || Object.keys(plan.slots || {}).length;
  if (!planned) lineup = carryOver || (period > 1 ? onFieldAtEnd(s, period - 1, L) : lineup);
  const ok = (id) => id && s.players.get(id)?.availableNow;
  const slots = slotsFor(tournament.format, plan.formation, tournament.formatSettings.playersOnField);
  let n = 0;
  if (ok(lineup.goalieId)) { await appendEvent(gameId, 'sub', { period, gameClock: L, playerIn: lineup.goalieId, playerOut: null, slot: 'G', batchId }); n++; }
  for (const slot of slots) {
    const id = lineup.slots[slot];
    if (ok(id) && id !== lineup.goalieId) { await appendEvent(gameId, 'sub', { period, gameClock: L, playerIn: id, playerOut: null, slot, batchId }); n++; }
  }
  return n;
}

/** Keep the game's status in step with its clock events (live once started, final after the last period). */
export async function syncGameStatus(gameId) {
  const game = await dbGet('games', gameId);
  if (!game) return;
  const data = await loadTournament(game.tournamentId);
  const events = resolveEvents(await getGameEvents(gameId));
  const clock = clockAt(events, { L: game.periodLengthSec, periods: data.tournament.formatSettings.periods }, Date.now());
  const status = clock.phase === 'final' ? 'final' : clock.phase === 'pre' ? game.status : 'live';
  if (status !== game.status) await saveGame({ ...game, status });
}
