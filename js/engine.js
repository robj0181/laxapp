// Time engine: everything about a game is derived from its event log.
// Pure functions (no DOM, no database), so it is unit-tested and can run on
// Viewer phones later.
//
// Times: each event stores `gameClock`, the countdown value shown on the
// clock (seconds remaining in the period). For arithmetic the engine uses
// T = game time since the opening faceoff: (period - 1) * L + (L - gameClock).

import { slotGroup } from './lineup.js';

export const toT = (period, gameClock, L) => (period - 1) * L + (L - gameClock);

// ---------------------------------------------------------------- Clock

/**
 * Rebuild the game clock from clock events at wall-clock time `now` (ms).
 * phase: 'pre' (not started) | 'live' (period in progress) | 'break' (between
 * periods) | 'final' (last period over).
 */
export function clockAt(events, { L, periods }, now) {
  const clock = events.filter((e) => e.kind === 'clock').sort((a, b) => a.wallTime - b.wallTime || a.seq - b.seq);
  let period = 0;
  let phase = 'pre';
  let anchor = null;
  let shot = null; // {T}
  for (const e of clock) {
    switch (e.type) {
      case 'periodStart':
        period = e.period;
        phase = 'live';
        anchor = { wall: e.wallTime, value: e.gameClock ?? L, running: true };
        shot = null;
        break;
      case 'stop':
        if (e.period === period && phase === 'live') anchor = { wall: e.wallTime, value: e.gameClock, running: false };
        break;
      case 'start':
        if (e.period === period && phase === 'live') anchor = { wall: e.wallTime, value: e.gameClock, running: true };
        break;
      case 'sync':
        if (e.period === period && phase === 'live') anchor = { wall: e.wallTime, value: e.gameClock, running: anchor ? anchor.running : true };
        break;
      case 'periodEnd':
        if (e.period === period) {
          phase = period >= periods ? 'final' : 'break';
          anchor = { wall: e.wallTime, value: 0, running: false };
        }
        break;
      case 'shotReset':
        if (e.period === period) shot = { T: toT(period, e.gameClock, L) };
        break;
      default:
    }
  }
  let remaining = L;
  if (anchor) {
    const run = anchor.running ? Math.max(0, (now - anchor.wall) / 1000) : 0;
    remaining = Math.max(0, Math.min(L, anchor.value - run));
  }
  if (phase === 'pre') remaining = L;
  const T = period ? toT(period, remaining, L) : 0;
  return {
    period,
    phase,
    remaining,
    running: phase === 'live' && !!anchor && anchor.running,
    T,
    L,
    periods,
    gameLength: L * periods,
    shotT: shot ? shot.T : null,
  };
}

// ---------------------------------------------------------------- Game state

/**
 * Replay the (already resolved) event log up to clock.T.
 *
 * @returns {{
 *   clock, onField: {slot: playerId}, players: Map<playerId, PlayerTime>,
 *   fairShare, eligibleIds: Set, designatedGoalies: Set
 * }}
 * PlayerTime: {id, field, goalie, slot, shiftStart, shiftLen, restSince, restLen,
 *              shifts: [{period, start, end, slot}], slotTime: {slot: sec},
 *              available, par, deficit, flag: 'red'|'amber'|'ahead'|null}
 */
export function computeGame({ events, clock, players, isAvailableBase, designatedGoalies = new Set(), owed = {}, settings }) {
  const { L } = clock;
  const flags = settings.flags;
  const P = new Map(players.map((p) => [p.id, {
    id: p.id, field: 0, goalie: 0, slot: null, shiftStart: null, slotStart: null,
    restSince: null, shifts: [], slotTime: {}, available: isAvailableBase(p.id),
  }]));
  const get = (id) => {
    if (!P.has(id)) P.set(id, { id, field: 0, goalie: 0, slot: null, shiftStart: null, slotStart: null, restSince: null, shifts: [], slotTime: {}, available: true });
    return P.get(id);
  };
  const onField = {};
  // Unavailable periods for par: {id: [ [fromT, toT|null], ... ]}
  const outSpans = {};

  const tOf = (e) => toT(e.period, e.gameClock ?? L, L);
  const timeline = events
    .filter((e) => ['sub', 'slotChange', 'availability'].includes(e.kind) || (e.kind === 'clock' && (e.type === 'periodEnd')))
    .map((e) => ({ e, T: e.kind === 'clock' ? e.period * L : tOf(e) }))
    .filter((x) => x.T <= clock.T + 1e-9 || (x.e.kind === 'clock'))
    // Same instant: earlier period first (a period's end comes before the next
    // period's starting lineup), and within a period the clock event last.
    .sort((a, b) => a.T - b.T || a.e.period - b.e.period || (a.e.kind === 'clock' ? 1 : 0) - (b.e.kind === 'clock' ? 1 : 0)
      || a.e.wallTime - b.e.wallTime || a.e.seq - b.e.seq);

  const closeSlotSeg = (p, t) => {
    if (p.slot == null) return;
    p.slotTime[p.slot] = (p.slotTime[p.slot] || 0) + Math.max(0, t - p.slotStart);
  };
  const closeShift = (id, t, period) => {
    const p = get(id);
    if (p.slot == null) return;
    closeSlotSeg(p, t);
    const len = Math.max(0, t - p.shiftStart);
    if (p.slot === 'G') p.goalie += len; else p.field += len;
    p.shifts.push({ period, start: p.shiftStart, end: t, slot: p.slot, goalie: p.slot === 'G' });
    if (onField[p.slot] === id) delete onField[p.slot];
    p.slot = null;
    p.shiftStart = null;
    p.restSince = t;
  };
  const openShift = (id, slot, t) => {
    const p = get(id);
    p.slot = slot;
    p.shiftStart = t;
    p.slotStart = t;
    onField[slot] = id;
  };
  const periodOf = (t) => Math.min(clock.periods, Math.floor(t / L) + 1);

  for (const { e, T } of timeline) {
    if (e.kind === 'clock') {
      if (T > clock.T + 1e-9) continue;
      for (const id of Object.values(onField)) closeShift(id, T, e.period);
      continue;
    }
    if (e.kind === 'availability') {
      const spans = (outSpans[e.playerId] = outSpans[e.playerId] || []);
      if (!e.available) spans.push([T, null]);
      else if (spans.length && spans[spans.length - 1][1] == null) spans[spans.length - 1][1] = T;
      continue;
    }
    if (e.kind === 'sub') {
      const slot = e.slot;
      const occupant = onField[slot];
      const inP = get(e.playerIn);
      if (occupant && occupant !== e.playerIn) closeShift(occupant, T, e.period);
      if (inP.slot != null && inP.slot !== slot) {
        const wasG = inP.slot === 'G';
        if (wasG !== (slot === 'G')) {
          // Moving between goal and the field ends one kind of shift and starts the other.
          closeShift(inP.id, T, e.period);
          openShift(inP.id, slot, T);
        } else {
          closeSlotSeg(inP, T);
          delete onField[inP.slot];
          inP.slot = slot;
          inP.slotStart = T;
          onField[slot] = inP.id;
        }
      } else if (inP.slot == null) {
        openShift(inP.id, slot, T);
      }
      continue;
    }
    if (e.kind === 'slotChange') {
      // Players trade slots; shifts keep running.
      const moves = Object.entries(e.assignments || {});
      for (const [, id] of moves) {
        const p = get(id);
        if (p.slot != null) { closeSlotSeg(p, T); if (onField[p.slot] === id) delete onField[p.slot]; }
      }
      for (const [slot, id] of moves) {
        const p = get(id);
        if (p.slot == null) { p.shiftStart = T; } // wasn't on the field (shouldn't happen)
        p.slot = slot;
        p.slotStart = T;
        onField[slot] = id;
      }
    }
  }

  // Live values at clock.T
  const now = clock.T;
  for (const p of P.values()) {
    p.shiftLen = p.slot != null ? Math.max(0, now - p.shiftStart) : 0;
    if (p.slot != null) {
      if (p.slot === 'G') p.goalieNow = p.goalie + p.shiftLen; else p.fieldNow = p.field + p.shiftLen;
      p.slotTime = { ...p.slotTime, [p.slot]: (p.slotTime[p.slot] || 0) + Math.max(0, now - p.slotStart) };
    }
    p.fieldNow = p.fieldNow ?? p.field;
    p.goalieNow = p.goalieNow ?? p.goalie;
    p.restLen = p.slot == null && p.restSince != null ? Math.max(0, now - p.restSince) : null;
    const spans = outSpans[p.id] || [];
    const outNow = spans.some(([a, b]) => a <= now && (b == null || b > now));
    p.availableNow = p.available && !outNow;
    p.fieldTotal = p.fieldNow;
    p.goalieTotal = p.goalieNow;
  }

  // Fair share and flags (spec: "Playing-time model").
  const eligible = [...P.values()].filter((p) => p.availableNow && !designatedGoalies.has(p.id));
  const total = eligible.reduce((a, p) => a + p.fieldNow, 0);
  const fairShare = eligible.length ? total / eligible.length : 0;
  const progress = clock.gameLength ? Math.min(1, now / clock.gameLength) : 0;
  for (const p of P.values()) {
    p.flag = null;
    p.par = null;
    p.deficit = 0;
    if (!p.availableNow || designatedGoalies.has(p.id)) continue;
    p.par = fairShare + (owed[p.id] || 0) * progress;
    p.deficit = p.par - p.fieldNow;
    if (now < flags.offUntilSec || p.par <= 0) continue;
    const ratio = p.fieldNow / p.par;
    if (ratio <= flags.wellBehindPct / 100) p.flag = 'red';
    else if (ratio <= flags.behindPct / 100) p.flag = 'amber';
    else if (ratio >= flags.aheadPct / 100) p.flag = 'ahead';
  }

  return { clock, onField, players: P, fairShare, eligibleIds: new Set(eligible.map((p) => p.id)), designatedGoalies };
}

// ---------------------------------------------------------------- Designated goalies

/**
 * A game's goalies, who are left out of fair share: whoever the plan puts in
 * goal for any period, plus anyone who actually started a period in goal
 * (so a goalie change made on the day counts without editing the plan).
 * A skater who subs into goal mid-period isn't made a goalie by that.
 */
export function designatedGoalies(gameId, lineups, events) {
  const out = new Set(Object.values(lineups || {}).filter((l) => l.gameId === gameId && l.goalieId).map((l) => l.goalieId));
  for (const e of events || []) if (e.kind === 'sub' && e.slot === 'G' && !e.playerOut) out.add(e.playerIn);
  return out;
}

// ---------------------------------------------------------------- Shift colors

export function shiftColor(sec, rotation) {
  if (sec >= rotation.redSec) return 'red';
  if (sec >= rotation.amberSec) return 'amber';
  return 'green';
}

// ---------------------------------------------------------------- Bench order

/** Bench: furthest below par first, then longest rest. */
export function benchOrder(state, benchIds) {
  const P = state.players;
  return [...benchIds].sort((a, b) => {
    const pa = P.get(a);
    const pb = P.get(b);
    const rank = (p) => (p.flag === 'red' ? 0 : p.flag === 'amber' ? 1 : 2);
    return rank(pa) - rank(pb) || (pb.deficit || 0) - (pa.deficit || 0) || (pb.restLen ?? 1e9) - (pa.restLen ?? 1e9);
  });
}

// ---------------------------------------------------------------- Next up

/**
 * Up to `max` suggested pairs {out, in, slot}: field players with the longest
 * current shift (ahead-of-par players a little sooner), each paired with the
 * bench player of the same position (or Flex) who is furthest below par or
 * has rested longest. Only suggests once a shift reaches the rotation window.
 */
export function nextUp(state, { benchIds, posOf, rotation, queued = new Set(), max = 3 }) {
  const P = state.players;
  const field = Object.entries(state.onField)
    .filter(([slot, id]) => slot !== 'G' && !queued.has(id))
    .map(([slot, id]) => ({ slot, id, p: P.get(id) }))
    .filter((x) => x.p.shiftLen >= rotation.amberSec)
    .sort((a, b) => (b.p.shiftLen + (b.p.flag === 'ahead' ? 60 : 0)) - (a.p.shiftLen + (a.p.flag === 'ahead' ? 60 : 0)));
  const used = new Set();
  const bench = benchIds.filter((id) => !queued.has(id) && P.get(id)?.availableNow);
  const pairs = [];
  for (const f of field) {
    if (pairs.length >= max) break;
    const group = slotGroup(f.slot);
    const score = (id) => {
      const p = P.get(id);
      return (p.deficit || 0) * 1000 + (p.restLen ?? 0);
    };
    const pool = bench.filter((id) => !used.has(id));
    const fits = pool.filter((id) => { const pos = posOf(id); return pos === group || pos === 'F'; });
    const nonGoalie = pool.filter((id) => posOf(id) !== 'G');
    const choice = (fits.length ? fits : nonGoalie).sort((a, b) => score(b) - score(a))[0];
    if (!choice) continue;
    used.add(choice);
    pairs.push({ out: f.id, in: choice, slot: f.slot });
  }
  return pairs;
}

// ---------------------------------------------------------------- Undo

/** The last undoable action: the newest sub, goal, play, swap, availability change or period start (whole batch). */
export function lastUndoable(events) {
  const cands = events.filter((e) => ['sub', 'slotChange', 'availability', 'stat'].includes(e.kind) || (e.kind === 'clock' && e.type === 'periodStart'));
  if (!cands.length) return [];
  const last = cands.reduce((a, b) => (b.wallTime > a.wallTime || (b.wallTime === a.wallTime && b.seq > a.seq) ? b : a));
  return last.batchId ? events.filter((e) => e.batchId === last.batchId) : [last];
}

// ---------------------------------------------------------------- Stats

export const STAT_KEYS = ['goals', 'assists', 'points', 'shots', 'foWon', 'foLost', 'gb', 'takeaway', 'causedTO', 'turnover', 'save', 'plusMinus'];

/**
 * Per-player stats from resolved stat events. Goals count as shots
 * automatically. Plus/minus: +1 for everyone on the field (goalie included)
 * when we score, −1 when the opponent scores. Custom plays are counted under
 * custom[typeId].
 */
export function computeStats(events) {
  const out = new Map();
  const get = (id) => {
    if (!out.has(id)) out.set(id, { goals: 0, assists: 0, points: 0, shots: 0, foWon: 0, foLost: 0, gb: 0, takeaway: 0, causedTO: 0, turnover: 0, save: 0, plusMinus: 0, custom: {} });
    return out.get(id);
  };
  const score = { us: 0, them: 0, byPeriod: {} };
  for (const e of events) {
    if (e.kind !== 'stat') continue;
    const per = (score.byPeriod[e.period] = score.byPeriod[e.period] || { us: 0, them: 0 });
    if (e.type === 'goal') {
      score.us++; per.us++;
      if (e.playerId) { const p = get(e.playerId); p.goals++; p.points++; p.shots++; }
      for (const id of e.onField || []) get(id).plusMinus++;
    } else if (e.type === 'oppGoal') {
      score.them++; per.them++;
      for (const id of e.onField || []) get(id).plusMinus--;
    } else if (e.type === 'assist') {
      if (e.playerId) { const p = get(e.playerId); p.assists++; p.points++; }
    } else if (e.playerId) {
      const p = get(e.playerId);
      if (e.type.startsWith('custom:')) p.custom[e.type] = (p.custom[e.type] || 0) + 1;
      else if (e.type === 'shot') p.shots++;
      else if (e.type in p) p[e.type]++;
    }
  }
  return { players: out, score };
}
