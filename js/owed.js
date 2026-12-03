// Owed time carried between games of one tournament (spec: "Carry-over
// between games").
//
// - Starts at zero for each tournament.
// - After a final game, an eligible player's owed time becomes their
//   end-of-game shortfall against par. Par in that game already included
//   what they were owed going in, so any part they didn't make up stays
//   owed. Only shortfalls carry; extra time doesn't.
// - Players who weren't eligible at the end of a game (absent, out,
//   or the game's designated goalie) keep what they were owed.
// - The coach can set a player's owed time by hand; an edit applies
//   before a given game and replaces the carried value from there on.
import { getGameEvents, resolveEvents } from './events.js';
import { clockAt, computeGame, designatedGoalies } from './engine.js';
import { makeRosterLookup } from './lineup.js';

/** Coach edits: [{playerId, beforeGameId, seconds}]; old builds stored owedAdjustments {pid: sec}. */
export function owedEdits(tournament) {
  const edits = [...(tournament.owedEdits || [])];
  const first = (tournament.gameIds || [])[0] || null;
  for (const [pid, sec] of Object.entries(tournament.owedAdjustments || {})) {
    if (!edits.some((e) => e.playerId === pid)) edits.unshift({ playerId: pid, beforeGameId: first, seconds: sec, legacy: true });
  }
  return edits;
}

/**
 * Pure chain. results[gameId] = {playerId: {eligible, deficit}} for final games.
 * Returns {before: {gameId: {pid: sec}}, after: {...}, next: {pid: sec}}.
 */
export function owedChain({ gameIds, edits, results }) {
  let owed = {};
  const before = {};
  const after = {};
  for (const gid of gameIds) {
    for (const e of edits) if (e.beforeGameId === gid) owed = { ...owed, [e.playerId]: Math.max(0, e.seconds || 0) };
    for (const k of Object.keys(owed)) if (!owed[k]) delete owed[k];
    before[gid] = { ...owed };
    const res = results[gid];
    if (res) {
      const next = { ...owed };
      for (const [pid, r] of Object.entries(res)) {
        if (!r.eligible) continue;
        const short = Math.round(Math.max(0, r.deficit || 0));
        if (short > 0) next[pid] = short; else delete next[pid];
      }
      owed = next;
    }
    after[gid] = { ...owed };
  }
  // Edits made after the last game (or for a game id no longer in the list) apply to "next".
  for (const e of edits) if (!gameIds.includes(e.beforeGameId)) owed = { ...owed, [e.playerId]: Math.max(0, e.seconds || 0) };
  for (const k of Object.keys(owed)) if (!owed[k]) delete owed[k];
  return { before, after, next: owed };
}

/** The first game in order that isn't final: where a coach's owed edit applies. */
export function nextUnplayedGameId(tournament, games) {
  const byId = new Map(games.map((g) => [g.id, g]));
  return (tournament.gameIds || []).find((id) => byId.get(id) && byId.get(id).status !== 'final') || null;
}

/**
 * Work out owed time for a whole tournament from its games' event logs.
 * data = loadTournament(...) result.
 */
export async function tournamentOwed(data) {
  const { tournament, games, players, team } = data;
  if (tournament.kind === 'season') {
    // Each game of a season is a new day: nobody carries owed time into the next game.
    const ids = (tournament.gameIds || []).filter((id) => games.some((g) => g.id === id));
    return { ...owedChain({ gameIds: ids, edits: [], results: {} }), edits: [] };
  }
  const lookup = makeRosterLookup(data);
  const edits = owedEdits(tournament);
  const gameIds = (tournament.gameIds || []).filter((id) => games.some((g) => g.id === id));
  const results = {};
  // Walk in order, because each game's par uses what was owed going in.
  for (const gid of gameIds) {
    const game = games.find((g) => g.id === gid);
    if (game.status !== 'final') continue;
    const chainSoFar = owedChain({ gameIds, edits, results });
    const events = resolveEvents(await getGameEvents(gid));
    const clock = clockAt(events, { L: game.periodLengthSec, periods: tournament.formatSettings.periods }, Date.now());
    if (clock.phase !== 'final') continue;
    const s = computeGame({
      events, clock, players, isAvailableBase: (id) => lookup.isAvailable(gid, id),
      designatedGoalies: designatedGoalies(gid, data.lineups, events), owed: chainSoFar.before[gid] || {}, settings: team.defaults,
    });
    results[gid] = Object.fromEntries([...s.players.values()].map((p) => [p.id, { eligible: p.par != null, deficit: p.deficit }]));
  }
  return { ...owedChain({ gameIds, edits, results }), edits };
}
