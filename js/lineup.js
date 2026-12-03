// Lineup logic: slots, per-game positions and availability, start counts,
// Auto-plan and Suggest lineup. Pure functions (no DOM, no database) so they
// can be tested on their own and reused later.
import { SIXES_FORMATIONS, FIELD_SLOTS, SLOT_GROUP } from './defaults.js';

// ---------------------------------------------------------------- Slots

/**
 * Named field slots for a lineup. The spec's slot sets cover 5 field players
 * (sixes) and 9 (field). If a tournament changes players on field, center
 * slots are dropped first, and any extra spots become Flex slots F1, F2, ...
 */
export function slotsFor(format, formation, playersOnField) {
  const n = Math.max(1, (playersOnField || (format === 'sixes' ? 6 : 10)) - 1);
  const base = format === 'sixes' ? [...(SIXES_FORMATIONS[formation] || SIXES_FORMATIONS['3-2'])] : [...FIELD_SLOTS];
  const trim = format === 'sixes' ? ['CA', 'CD', 'LA', 'RD', 'RA', 'LD'] : ['CM', 'CA', 'CD', 'LM', 'RM', 'LA', 'RD', 'RA', 'LD'];
  while (base.length > n && trim.length) {
    const i = base.indexOf(trim.shift());
    if (i >= 0) base.splice(i, 1);
  }
  while (base.length > n) base.pop();
  for (let k = 1; base.length < n; k++) base.push(`F${k}`);
  return base;
}

export function slotGroup(slot) {
  return SLOT_GROUP[slot] || 'F';
}

/** Default formation for a new lineup. */
export function defaultFormation(format) {
  return format === 'sixes' ? '3-2' : 'field';
}

/** Switching formation turns CA into CD (or back) and leaves everyone else in place. */
export function switchFormation(lineup, to) {
  const slots = { ...(lineup.slots || {}) };
  if (lineup.formation === '3-2' && to === '2-3' && slots.CA) { slots.CD = slots.CA; delete slots.CA; }
  if (lineup.formation === '2-3' && to === '3-2' && slots.CD) { slots.CA = slots.CD; delete slots.CD; }
  if (to === '2-3') delete slots.CA;
  if (to === '3-2') delete slots.CD;
  return { ...lineup, formation: to, slots };
}

/** Does a player's game position suit a slot? Flex fits any field slot. Never enforced. */
export function slotFits(position, slot) {
  if (slot === 'G') return position === 'G';
  const g = slotGroup(slot);
  if (position === 'F' || g === 'F') return position !== 'G';
  return position === g;
}

// ---------------------------------------------------------------- Positions

export const POSITION_CYCLE = {
  sixes: ['A', 'D', 'G', 'F'],
  field: ['A', 'M', 'D', 'G', 'F'],
};

export function defaultPosition(player, format) {
  const p = format === 'sixes' ? player.defaultSixesPos : player.defaultFieldPos;
  return POSITION_CYCLE[format].includes(p) ? p : (format === 'sixes' ? 'A' : 'M');
}

export function nextPosition(current, format) {
  const cycle = POSITION_CYCLE[format];
  return cycle[(cycle.indexOf(current) + 1) % cycle.length];
}

// ---------------------------------------------------------------- Roster entries

export const entryId = (gameId, playerId) => `${gameId}:${playerId}`;
export const lineupId = (gameId, period) => `${gameId}:${period}`;

/**
 * Builds lookups for one tournament: who is available for each game and what
 * position each player plays in each game. Players without an entry get the
 * tournament-level availability and their roster default position.
 */
export function makeRosterLookup({ tournament, players, entries }) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out = tournament.tournamentAvailability || {};
  const format = tournament.format;
  const playerById = new Map(players.map((p) => [p.id, p]));
  return {
    entry: (gameId, playerId) => byId.get(entryId(gameId, playerId)),
    isAvailable(gameId, playerId) {
      const e = byId.get(entryId(gameId, playerId));
      if (e && typeof e.available === 'boolean') return e.available;
      return !out[playerId];
    },
    posOf(gameId, playerId) {
      const e = byId.get(entryId(gameId, playerId));
      if (e && e.gamePosition) return e.gamePosition;
      const p = playerById.get(playerId);
      return p ? defaultPosition(p, format) : 'F';
    },
    positionChanged(gameId, playerId) {
      const e = byId.get(entryId(gameId, playerId));
      const p = playerById.get(playerId);
      return !!(e && e.gamePosition && p && e.gamePosition !== defaultPosition(p, format));
    },
  };
}

// ---------------------------------------------------------------- Columns and counts

/** One column per period of every game, in game order. */
export function tournamentColumns(tournament, games) {
  const order = tournament.gameIds || games.map((g) => g.id);
  const byId = new Map(games.map((g) => [g.id, g]));
  const periods = tournament.formatSettings.periods;
  const cols = [];
  order.forEach((gid, gi) => {
    const game = byId.get(gid);
    if (!game) return;
    for (let p = 1; p <= periods; p++) cols.push({ key: lineupId(gid, p), gameId: gid, period: p, gameIndex: gi, game });
  });
  return cols;
}

/** Field starts and goalie starts per player across the given lineups. */
export function countStarts(lineups) {
  const field = {};
  const goalie = {};
  for (const l of lineups) {
    if (!l) continue;
    if (l.goalieId) goalie[l.goalieId] = (goalie[l.goalieId] || 0) + 1;
    for (const pid of Object.values(l.slots || {})) if (pid) field[pid] = (field[pid] || 0) + 1;
  }
  return { field, goalie };
}

/**
 * Balance check: players whose field starts are far from the average of the
 * players who started at least once in the field or are available.
 * Returns {playerId: 'low'|'high'}.
 */
export function startOutliers(fieldStarts, playerIds, tolerance = 1) {
  if (!playerIds.length) return {};
  const vals = playerIds.map((id) => fieldStarts[id] || 0);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const out = {};
  playerIds.forEach((id, i) => {
    if (vals[i] < mean - tolerance) out[id] = 'low';
    else if (vals[i] > mean + tolerance) out[id] = 'high';
  });
  return out;
}

// ---------------------------------------------------------------- Planner

/**
 * Fill lineups. Used by Auto-plan (whole tournament) and Suggest lineup (one
 * period). Rules from the spec:
 *  - rotate starts evenly, keeping the attack/defense (/midfield) balance;
 *  - Suggest lineup starts with the players owed the most time (owedFirst);
 *  - goalies rotate by period among the players whose game position is G.
 * Positions only rank players; any player can fill any slot if needed.
 *
 * @param {object} o
 * @param {Array}  o.columns     tournamentColumns(...)
 * @param {object} o.lineups     existing lineups by key
 * @param {Array}  o.players     roster players (order is the tie-break order)
 * @param {object} o.lookup      makeRosterLookup(...)
 * @param {object} o.tournament
 * @param {Set}    o.targets     keys of the columns to fill
 * @param {'fill'|'replace'} o.mode   keep existing picks, or start over
 * @param {object} [o.owed]      seconds owed by playerId
 * @param {boolean} [o.owedFirst]
 * @returns {object} new lineups by key, for the target columns only
 */
export function planLineups(o) {
  const { columns, players, lookup, tournament, targets, mode = 'fill', owed = {}, owedFirst = false } = o;
  const format = tournament.format;
  const nOnField = tournament.formatSettings.playersOnField;
  const current = { ...o.lineups };
  const result = {};

  // Start counts from everything that isn't being re-planned.
  const fieldStarts = {};
  const goalieStarts = {};
  const add = (l, sign = 1) => {
    if (!l) return;
    if (l.goalieId) goalieStarts[l.goalieId] = (goalieStarts[l.goalieId] || 0) + sign;
    for (const pid of Object.values(l.slots || {})) if (pid) fieldStarts[pid] = (fieldStarts[pid] || 0) + sign;
  };
  for (const c of columns) {
    if (!targets.has(c.key) || mode === 'fill') add(current[c.key]);
  }

  const order = new Map(players.map((p, i) => [p.id, i]));

  columns.forEach((c, ci) => {
    if (!targets.has(c.key)) return;
    const existing = current[c.key];
    const formation = existing?.formation || defaultFormation(format);
    let lineup;
    if (mode === 'fill' && existing) {
      lineup = { ...existing, slots: { ...(existing.slots || {}) } };
      add(existing, -1); // re-added below after cleaning
    } else {
      lineup = { id: c.key, gameId: c.gameId, period: c.period, goalieId: null, formation, slots: {} };
    }
    const slots = slotsFor(format, formation, nOnField);
    const avail = players.filter((p) => lookup.isAvailable(c.gameId, p.id));
    const availIds = new Set(avail.map((p) => p.id));

    // Drop anyone no longer available, and slot names that don't exist any more.
    if (lineup.goalieId && !availIds.has(lineup.goalieId)) lineup.goalieId = null;
    for (const [s, pid] of Object.entries(lineup.slots)) {
      if (!slots.includes(s) || !availIds.has(pid) || pid === lineup.goalieId) delete lineup.slots[s];
    }

    // Previous column of the same game (for goalie rotation and shift variety).
    const prev = ci > 0 && columns[ci - 1].gameId === c.gameId ? (result[columns[ci - 1].key] || current[columns[ci - 1].key]) : null;
    const prevStarters = new Set(prev ? Object.values(prev.slots || {}) : []);

    // Goalie: rotate among this game's G-position players, fewest periods in net first.
    if (!lineup.goalieId) {
      const cands = avail.filter((p) => lookup.posOf(c.gameId, p.id) === 'G');
      cands.sort((a, b) =>
        (goalieStarts[a.id] || 0) - (goalieStarts[b.id] || 0) ||
        (prev && prev.goalieId === a.id ? 1 : 0) - (prev && prev.goalieId === b.id ? 1 : 0) ||
        order.get(a.id) - order.get(b.id));
      const taken = new Set(Object.values(lineup.slots));
      const g = cands.find((p) => !taken.has(p.id));
      if (g) lineup.goalieId = g.id;
    }

    // Players in net for another period of this game are field players last.
    const gameGoalies = new Set();
    for (const cc of columns) {
      if (cc.gameId !== c.gameId || cc.key === c.key) continue;
      const l = result[cc.key] || current[cc.key];
      if (l && l.goalieId) gameGoalies.add(l.goalieId);
    }

    const used = new Set([lineup.goalieId, ...Object.values(lineup.slots)].filter(Boolean));
    const pool = avail.filter((p) => !used.has(p.id));
    const n = players.length || 1;
    const rank = (p) => [
      gameGoalies.has(p.id) || lookup.posOf(c.gameId, p.id) === 'G' ? 1 : 0,
      owedFirst ? -(owed[p.id] || 0) : 0,
      fieldStarts[p.id] || 0,
      owedFirst ? 0 : -(owed[p.id] || 0),
      prevStarters.has(p.id) ? 1 : 0,
      (order.get(p.id) - ci * 3 + n * 100) % n, // rotate ties so the same players don't always win
    ];
    const cmp = (a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    };

    const empty = slots.filter((s) => !lineup.slots[s]);
    // Fill the scarcest position group first so balance holds.
    const groups = [...new Set(empty.map(slotGroup))];
    const matching = (g) => pool.filter((p) => g === 'F' || lookup.posOf(c.gameId, p.id) === g).length;
    groups.sort((a, b) => matching(a) - matching(b));
    for (const g of groups) {
      for (const s of empty.filter((x) => slotGroup(x) === g)) {
        const tiers = [
          (p) => g !== 'F' && lookup.posOf(c.gameId, p.id) === g,
          (p) => lookup.posOf(c.gameId, p.id) === 'F' || g === 'F',
          (p) => lookup.posOf(c.gameId, p.id) !== 'G',
          () => true,
        ];
        let pick = null;
        for (const t of tiers) {
          const list = pool.filter(t).sort(cmp);
          if (list.length) { pick = list[0]; break; }
        }
        if (!pick) break;
        lineup.slots[s] = pick.id;
        pool.splice(pool.indexOf(pick), 1);
      }
    }

    add(lineup);
    result[c.key] = lineup;
    current[c.key] = lineup;
  });

  return result;
}

/** Count of position mismatches in a lineup (for the small warnings). */
export function mismatches(lineup, gameId, lookup) {
  const out = {};
  for (const [s, pid] of Object.entries(lineup?.slots || {})) {
    if (pid && !slotFits(lookup.posOf(gameId, pid), s)) out[s] = true;
  }
  return out;
}

/** Balance on the field for a lineup, e.g. "3A / 2D" or "3A / 3M / 3D". */
export function balanceLabel(lineup, gameId, lookup, format) {
  const counts = { A: 0, M: 0, D: 0, F: 0 };
  for (const pid of Object.values(lineup?.slots || {})) {
    if (!pid) continue;
    const p = lookup.posOf(gameId, pid);
    if (p in counts) counts[p]++;
  }
  const parts = format === 'sixes' ? ['A', 'D'] : ['A', 'M', 'D'];
  const s = parts.map((k) => `${counts[k]}${k}`).join(' / ');
  return counts.F ? `${s} / ${counts.F} Flex` : s;
}

/**
 * Put a player in a slot, in goal ('G') or on the bench ('bench') in one
 * lineup. If the target is taken, that player swaps into the mover's old
 * spot, or goes to the bench if the mover came from the bench.
 */
export function assignPlayer(lineup, playerId, target) {
  const l = { ...lineup, slots: { ...(lineup.slots || {}) } };
  let from = null;
  if (l.goalieId === playerId) { from = 'G'; l.goalieId = null; }
  for (const [s, p] of Object.entries(l.slots)) if (p === playerId) { from = s; delete l.slots[s]; }
  let displaced = null;
  if (target === 'G') { displaced = l.goalieId || null; l.goalieId = playerId; }
  else if (target !== 'bench') { displaced = l.slots[target] || null; l.slots[target] = playerId; }
  if (displaced && from) {
    if (from === 'G') l.goalieId = displaced; else l.slots[from] = displaced;
  }
  return { lineup: l, displaced, swappedTo: displaced && from ? from : null };
}

/** Remove a player from a lineup entirely (e.g. marked absent). */
export function removePlayer(lineup, playerId) {
  return assignPlayer(lineup, playerId, 'bench').lineup;
}

// ---------------------------------------------------------------- Lines
// Lines (e.g. "Blue", "Gold") are set once per tournament, one unit per
// position group. A unit lists players by slot across both sixes formations:
// the attack unit has LA/CA/RA and the defense unit LD/CD/RD; CA is used in
// 3-2 and CD in 2-3. Field adds a midfield unit LM/CM/RM.

export function lineGroups(format) {
  return format === 'sixes'
    ? [{ group: 'A', label: 'Attack', slots: ['LA', 'CA', 'RA'] }, { group: 'D', label: 'Defense', slots: ['LD', 'CD', 'RD'] }]
    : [{ group: 'A', label: 'Attack', slots: ['LA', 'CA', 'RA'] }, { group: 'M', label: 'Midfield', slots: ['LM', 'CM', 'RM'] }, { group: 'D', label: 'Defense', slots: ['LD', 'CD', 'RD'] }];
}

export const LINE_COLORS = [
  { name: 'Blue', color: '#2563eb' },
  { name: 'Gold', color: '#eab308' },
  { name: 'White', color: '#e5e7eb' },
  { name: 'Green', color: '#16a34a' },
  { name: 'Red', color: '#dc2626' },
  { name: 'Black', color: '#111827' },
];

/**
 * Put one line's unit for one group into a lineup. Only slots that exist in
 * the lineup's formation are used; players who are unavailable, or already
 * placed elsewhere in this lineup by another group, leave their slot open.
 * Returns {lineup, skipped: [playerIds]}.
 */
export function applyLineUnit(lineup, line, group, { slots, isAvailable }) {
  const unit = (line.units || {})[group] || {};
  const l = { ...lineup, slots: { ...(lineup.slots || {}) } };
  const groupSlots = slots.filter((s) => slotGroup(s) === group);
  for (const s of groupSlots) delete l.slots[s];
  const skipped = [];
  const placed = new Set([l.goalieId, ...Object.values(l.slots)].filter(Boolean));
  for (const s of groupSlots) {
    const pid = unit[s];
    if (!pid) continue;
    if (!isAvailable(pid) || placed.has(pid)) { skipped.push(pid); continue; }
    l.slots[s] = pid;
    placed.add(pid);
  }
  return { lineup: l, skipped };
}

/** Which line (by id) each player is on for a group, for labels. */
export function lineOf(lines, playerId) {
  const out = [];
  for (const line of lines || []) {
    for (const [g, unit] of Object.entries(line.units || {})) {
      if (Object.values(unit).includes(playerId)) out.push({ line, group: g });
    }
  }
  return out;
}

/**
 * Auto-plan with lines: column by column the lines take turns (Blue, Gold,
 * Blue, ...) in every position group, then the regular planner fills any
 * gaps (absent players, empty units) and picks goalies.
 */
export function planWithLines(o) {
  const { columns, lineups, lines, tournament, lookup, targets, mode = 'fill' } = o;
  const seeded = { ...lineups };
  const groups = lineGroups(tournament.format).map((g) => g.group);
  let k = 0;
  for (const c of columns) {
    if (!targets.has(c.key)) continue;
    const existing = lineups[c.key];
    let l = mode === 'fill' && existing
      ? { ...existing, slots: { ...(existing.slots || {}) } }
      : { id: c.key, gameId: c.gameId, period: c.period, goalieId: null, formation: existing?.formation || defaultFormation(tournament.format), slots: {} };
    const slots = slotsFor(tournament.format, l.formation, tournament.formatSettings.playersOnField);
    const line = lines[k % lines.length];
    for (const g of groups) {
      const groupSlots = slots.filter((s) => slotGroup(s) === g);
      if (mode === 'fill' && groupSlots.some((s) => l.slots[s])) continue; // coach already chose this group
      l = applyLineUnit(l, line, g, { slots, isAvailable: (pid) => lookup.isAvailable(c.gameId, pid) }).lineup;
    }
    seeded[c.key] = l;
    k++;
  }
  return planLineups({ ...o, lineups: seeded, mode: 'fill' });
}
