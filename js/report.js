// Report tables (game and tournament), CSV text and shift-chart data.
// The table builders are pure, so they are unit-tested; loadReport() reads
// the database and event logs.
import { loadTournament, displayName } from './data.js';
import { getGameEvents, resolveEvents } from './events.js';
import { clockAt, computeGame, computeStats, designatedGoalies } from './engine.js';
import { makeRosterLookup, slotGroup } from './lineup.js';
import { tournamentOwed } from './owed.js';
import { mmss } from './format.js';

export const SLOT_ORDER = ['LA', 'CA', 'RA', 'LM', 'CM', 'RM', 'LD', 'CD', 'RD'];

/** A table without some columns (e.g. owed time, which a season doesn't track). */
export function dropColumns(table, keys) {
  if (!table) return table;
  const keep = table.columns.map((c, i) => (keys.includes(c.key) ? -1 : i)).filter((i) => i >= 0);
  if (keep.length === table.columns.length) return table;
  const pick = (cells) => keep.map((i) => cells[i]);
  return { ...table, columns: pick(table.columns), rows: table.rows.map((r) => ({ ...r, cells: pick(r.cells) })), total: table.total ? pick(table.total) : table.total };
}

const signed = (sec) => `${sec < 0 ? '−' : '+'}${mmss(Math.abs(sec))}`;
const blank = (v) => (v ? String(v) : '');
const pm = (v) => (!v ? '0' : v > 0 ? `+${v}` : `−${-v}`);

/** Slots that saw any time, in field order, then Flex slots, then G. */
export function slotsUsed(states) {
  const seen = new Set();
  for (const s of states) for (const p of s.players.values()) for (const [k, v] of Object.entries(p.slotTime || {})) if (v > 0.5) seen.add(k);
  const flex = [...seen].filter((k) => /^F\d+$/.test(k)).sort();
  return [...SLOT_ORDER.filter((k) => seen.has(k)), ...flex, ...(seen.has('G') ? ['G'] : [])];
}

function statColumns({ draw, customs }) {
  return [
    { key: 'goals', label: 'G' }, { key: 'assists', label: 'A' }, { key: 'points', label: 'Pts' }, { key: 'shots', label: 'Sh' },
    { key: 'fo', label: draw ? 'Draw W-L' : 'FO W-L' }, { key: 'gb', label: 'GB' }, { key: 'takeaway', label: 'TA' },
    { key: 'causedTO', label: 'CT' }, { key: 'turnover', label: 'TO' }, { key: 'save', label: 'Sv' },
    ...customs.map((c) => ({ key: c.id, label: c.label, custom: true })),
    { key: 'plusMinus', label: '+/−' },
  ];
}

function statCells(cols, st) {
  return cols.map((c) => {
    if (c.key === 'fo') return st.foWon || st.foLost ? `${st.foWon || 0}-${st.foLost || 0}` : '';
    if (c.key === 'plusMinus') return pm(st.plusMinus);
    if (c.custom) return blank(st.custom?.[c.key]);
    return blank(st[c.key]);
  });
}

function addStats(a, st) {
  for (const k of ['goals', 'assists', 'points', 'shots', 'foWon', 'foLost', 'gb', 'takeaway', 'causedTO', 'turnover', 'save', 'plusMinus']) a[k] = (a[k] || 0) + (st[k] || 0);
  a.custom = a.custom || {};
  for (const [k, v] of Object.entries(st.custom || {})) a.custom[k] = (a.custom[k] || 0) + v;
  return a;
}

const shiftCount = (t) => t.shifts.length + (t.slot != null ? 1 : 0);

/**
 * Game report table. Time = field + goal together. vs par uses field time.
 * Returns {columns, rows, total}; every cell is display text (also used for CSV).
 */
export function gameTable({ players, state, stats, owedNext = {}, customs = [], draw = false }) {
  const slots = []; // minutes by position have their own view
  const sc = statColumns({ draw, customs });
  const columns = [
    { key: 'jersey', label: '#' }, { key: 'name', label: 'Player' }, { key: 'time', label: 'Time' }, { key: 'shifts', label: 'Shifts' },
    { key: 'vsPar', label: 'vs par' }, { key: 'owedNext', label: 'Owed next' },
    ...slots.map((s) => ({ key: `slot:${s}`, label: s, slot: true })),
    ...sc,
  ];
  const tot = { time: 0, shifts: 0, slots: {}, owed: 0, st: {} };
  const rows = [];
  for (const p of players) {
    const t = state.players.get(p.id);
    const st = stats.players.get(p.id) || {};
    if (!t || !(t.fieldNow || t.goalieNow || st.goals || st.assists || st.plusMinus)) continue;
    const time = t.fieldNow + t.goalieNow;
    tot.time += time;
    tot.shifts += shiftCount(t);
    tot.owed += owedNext[p.id] || 0;
    addStats(tot.st, st);
    for (const s of slots) tot.slots[s] = (tot.slots[s] || 0) + (t.slotTime[s] || 0);
    rows.push({
      id: p.id,
      flag: t.flag,
      cells: [
        p.jersey || '', displayName(p), mmss(time), String(shiftCount(t)),
        t.par == null ? '—' : signed(-t.deficit),
        owedNext[p.id] ? mmss(owedNext[p.id]) : '',
        ...slots.map((s) => (t.slotTime[s] > 0.5 ? mmss(t.slotTime[s]) : '')),
        ...statCells(sc, st),
      ],
    });
  }
  const total = ['', 'Total', mmss(tot.time), String(tot.shifts), '', tot.owed ? mmss(tot.owed) : '',
    ...slots.map((s) => (tot.slots[s] ? mmss(tot.slots[s]) : '')),
    ...statCells(sc, { ...tot.st, plusMinus: undefined }).map((v, i, arr) => (i === arr.length - 1 ? '' : v))];
  return { columns, rows, total };
}

/**
 * Tournament report: the game columns summed across games, plus games
 * played and owed time now. vs par is the net of each game's result.
 */
export function tournamentTable({ players, results, owedNow = {}, customs = [], draw = false }) {
  const slots = []; // minutes by position have their own view
  const sc = statColumns({ draw, customs });
  const columns = [
    { key: 'jersey', label: '#' }, { key: 'name', label: 'Player' }, { key: 'gp', label: 'GP' }, { key: 'time', label: 'Time' },
    { key: 'shifts', label: 'Shifts' }, { key: 'vsPar', label: 'Net vs par' }, { key: 'owed', label: 'Owed now' },
    ...slots.map((s) => ({ key: `slot:${s}`, label: s, slot: true })),
    ...sc,
  ];
  const tot = { gp: 0, time: 0, shifts: 0, owed: 0, slots: {}, st: {} };
  const rows = [];
  for (const p of players) {
    let gp = 0; let time = 0; let shifts = 0; let net = 0; let judged = false;
    const slotT = {};
    const st = {};
    for (const r of results) {
      const t = r.state.players.get(p.id);
      const s = r.stats.players.get(p.id) || {};
      addStats(st, s);
      if (!t) continue;
      const tt = t.fieldNow + t.goalieNow;
      if (tt > 0) gp++;
      time += tt;
      shifts += shiftCount(t);
      if (t.par != null) { net += -t.deficit; judged = true; }
      for (const sl of slots) slotT[sl] = (slotT[sl] || 0) + (t.slotTime[sl] || 0);
    }
    if (!gp && !st.goals && !st.assists && !owedNow[p.id]) continue;
    tot.gp += gp; tot.time += time; tot.shifts += shifts; tot.owed += owedNow[p.id] || 0;
    addStats(tot.st, st);
    for (const sl of slots) tot.slots[sl] = (tot.slots[sl] || 0) + (slotT[sl] || 0);
    rows.push({
      id: p.id,
      cells: [
        p.jersey || '', displayName(p), String(gp), mmss(time), String(shifts), judged ? signed(net) : '—',
        owedNow[p.id] ? mmss(owedNow[p.id]) : '',
        ...slots.map((s) => (slotT[s] > 0.5 ? mmss(slotT[s]) : '')),
        ...statCells(sc, st),
      ],
    });
  }
  const total = ['', 'Total', '', mmss(tot.time), String(tot.shifts), '', tot.owed ? mmss(tot.owed) : '',
    ...slots.map((s) => (tot.slots[s] ? mmss(tot.slots[s]) : '')),
    ...statCells(sc, { ...tot.st, plusMinus: undefined }).map((v, i, arr) => (i === arr.length - 1 ? '' : v))];
  return { columns, rows, total };
}

/** CSV text (with a header block). Cells containing commas, quotes or line breaks are quoted. */
export function toCsv(sections) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  for (const sec of sections) {
    if (sec.title) lines.push(esc(sec.title));
    for (const row of sec.lines || []) lines.push(row.map(esc).join(','));
    if (sec.table) {
      lines.push(sec.table.columns.map((c) => esc(c.label)).join(','));
      for (const r of sec.table.rows) lines.push(r.cells.map(esc).join(','));
      if (sec.table.total) lines.push(sec.table.total.map(esc).join(','));
    }
    lines.push('');
  }
  return `﻿${lines.join('\r\n')}`; // BOM so Excel reads the dashes and accents
}

/**
 * Shift-chart data: for each player, their shifts per period as fractions of
 * the period (0..1), with the slot group for color. Includes a shift still
 * running in a game in progress.
 */
export function chartData({ players, state, clock }) {
  const L = clock.L;
  const rows = [];
  for (const p of players) {
    const t = state.players.get(p.id);
    if (!t) continue;
    const shifts = [...t.shifts];
    if (t.slot != null && clock.phase === 'live') shifts.push({ period: clock.period, start: t.shiftStart, end: clock.T, slot: t.slot });
    if (!shifts.length) continue;
    rows.push({
      id: p.id,
      label: `${p.jersey ? `#${p.jersey} ` : ''}${displayName(p)}`,
      bars: shifts.map((sh) => {
        const base = (sh.period - 1) * L;
        return { period: sh.period, from: Math.max(0, (sh.start - base) / L), to: Math.min(1, (sh.end - base) / L), group: sh.slot === 'G' ? 'G' : slotGroup(sh.slot), slot: sh.slot };
      }).filter((b) => b.to > b.from),
    });
  }
  return { rows, periods: clock.periods };
}

/** Everything the report screens need for one tournament. */
export async function loadReport(tournamentId) {
  const data = await loadTournament(tournamentId);
  if (!data) return null;
  const owed = await tournamentOwed(data);
  const eventsByGame = {};
  for (const game of data.games) eventsByGame[game.id] = resolveEvents(await getGameEvents(game.id));
  return buildReport({ data, owed, eventsByGame });
}

/**
 * Pure part of loadReport. data = loadTournament(...) shape, owed = {before,
 * after, next}, eventsByGame = {gameId: resolved events}. Viewer phones call
 * this with the data they received from the host.
 */
export function buildReport({ data, owed, eventsByGame, now = Date.now() }) {
  const { tournament, games, players, team } = data;
  const lookup = makeRosterLookup(data);
  const periods = tournament.formatSettings.periods;
  const results = [];
  for (const [index, game] of games.entries()) {
    const events = eventsByGame[game.id] || [];
    if (!events.length) continue;
    const clock = clockAt(events, { L: game.periodLengthSec, periods }, now);
    if (clock.phase === 'pre') continue;
    const state = computeGame({
      events, clock, players, isAvailableBase: (id) => lookup.isAvailable(game.id, id),
      designatedGoalies: designatedGoalies(game.id, data.lineups, events), owed: owed.before[game.id] || {}, settings: team.defaults,
    });
    results.push({ game, index: game.viewIndex ?? index, clock, state, events, stats: computeStats(events) });
  }
  return {
    data, tournament, games, players, team, owed, results,
    customs: team.defaults.customPlays || [],
    draw: tournament.formatSettings.restartLabel === 'Draw',
  };
}

// ---------------------------------------------------------------- Minutes summaries (the main reports)

const gameShort = (r) => `G${r.index + 1}${r.game.opponent ? ` ${r.game.opponent}` : ''}`;

/**
 * Tournament minutes: one row per player, one column per game played so far,
 * then the tournament total and owed time now. "out" = not available for
 * that game. Time = field + goal together.
 */
export function minutesMatrix({ players, results, owedNow = {} }) {
  const columns = [
    { key: 'jersey', label: '#' }, { key: 'name', label: 'Player' },
    ...results.map((r) => ({ key: `game:${r.game.id}`, label: gameShort(r), short: `G${r.index + 1}`, sub: r.game.opponent || '', gameId: r.game.id })),
    { key: 'total', label: 'Total' }, { key: 'owed', label: 'Owed now' },
  ];
  const gameTotals = results.map(() => 0);
  let grand = 0;
  let owedTot = 0;
  const rows = [];
  for (const p of players) {
    let total = 0;
    let any = false;
    const cells = results.map((r, i) => {
      const t = r.state.players.get(p.id);
      if (!t) return '';
      const sec = t.fieldNow + t.goalieNow;
      if (!t.available && !sec) return 'out';
      any = true;
      total += sec;
      gameTotals[i] += sec;
      return mmss(sec);
    });
    if (!any && !owedNow[p.id]) continue;
    grand += total;
    owedTot += owedNow[p.id] || 0;
    rows.push({ id: p.id, seconds: total, cells: [p.jersey || '', displayName(p), ...cells, mmss(total), owedNow[p.id] ? mmss(owedNow[p.id]) : ''] });
  }
  const total = ['', 'Total', ...gameTotals.map((s) => mmss(s)), mmss(grand), owedTot ? mmss(owedTot) : ''];
  return { columns, rows, total };
}

/** One game's minutes: time, shifts, vs par (field time against fair share) and owed next. */
export function gameMinutes({ players, state, owedNext = {} }) {
  const columns = [
    { key: 'jersey', label: '#' }, { key: 'name', label: 'Player' }, { key: 'time', label: 'Time' },
    { key: 'shifts', label: 'Shifts' }, { key: 'vsPar', label: 'vs par' }, { key: 'owed', label: 'Owed next' },
  ];
  let tt = 0; let ts = 0; let to = 0;
  const rows = [];
  for (const p of players) {
    const t = state.players.get(p.id);
    if (!t) continue;
    const sec = t.fieldNow + t.goalieNow;
    if (!sec && !t.availableNow) continue;
    tt += sec; ts += shiftCount(t); to += owedNext[p.id] || 0;
    rows.push({
      id: p.id, flag: t.flag,
      cells: [p.jersey || '', displayName(p), mmss(sec), String(shiftCount(t)), t.par == null ? '—' : signed(-t.deficit), owedNext[p.id] ? mmss(owedNext[p.id]) : ''],
    });
  }
  return { columns, rows, total: ['', 'Total', mmss(tt), String(ts), '', to ? mmss(to) : ''] };
}

/**
 * Minutes by position: players × slots (G included), summed over the given
 * results. Used for one game or the whole tournament.
 */
export function positionMatrix({ players, results }) {
  const slots = slotsUsed(results.map((r) => r.state));
  const columns = [{ key: 'jersey', label: '#' }, { key: 'name', label: 'Player' }, ...slots.map((s) => ({ key: `slot:${s}`, label: s })), { key: 'total', label: 'Total' }];
  const colTot = Object.fromEntries(slots.map((s) => [s, 0]));
  let grand = 0;
  const rows = [];
  for (const p of players) {
    const per = Object.fromEntries(slots.map((s) => [s, 0]));
    for (const r of results) {
      const t = r.state.players.get(p.id);
      if (!t) continue;
      for (const s of slots) per[s] += t.slotTime[s] || 0;
    }
    const total = slots.reduce((a, s) => a + per[s], 0);
    if (total < 0.5) continue;
    grand += total;
    for (const s of slots) colTot[s] += per[s];
    rows.push({ id: p.id, cells: [p.jersey || '', displayName(p), ...slots.map((s) => (per[s] > 0.5 ? mmss(per[s]) : '')), mmss(total)] });
  }
  return { columns, rows, total: ['', 'Total', ...slots.map((s) => (colTot[s] ? mmss(colTot[s]) : '')), mmss(grand)] };
}

/** Drill-down for one player: minutes at each position in each game, with totals. */
export function playerPositions({ playerId, results }) {
  const slots = slotsUsed(results.map((r) => r.state));
  const used = slots.filter((s) => results.some((r) => (r.state.players.get(playerId)?.slotTime[s] || 0) > 0.5));
  const columns = [{ key: 'game', label: 'Game' }, ...used.map((s) => ({ key: `slot:${s}`, label: s })), { key: 'total', label: 'Total' }];
  const colTot = Object.fromEntries(used.map((s) => [s, 0]));
  const rows = [];
  for (const r of results) {
    const t = r.state.players.get(playerId);
    if (!t) continue;
    const vals = used.map((s) => t.slotTime[s] || 0);
    const sum = vals.reduce((a, b) => a + b, 0);
    used.forEach((s, i) => { colTot[s] += vals[i]; });
    rows.push({ id: r.game.id, cells: [gameShort(r), ...vals.map((v) => (v > 0.5 ? mmss(v) : '')), sum ? mmss(sum) : (t.available ? '0:00' : 'out')] });
  }
  const grand = used.reduce((a, s) => a + colTot[s], 0);
  return { columns, rows, total: ['Total', ...used.map((s) => (colTot[s] ? mmss(colTot[s]) : '')), mmss(grand)] };
}

// ---------------------------------------------------------------- Alerts

/**
 * Players meaningfully under or over their fair share, using the same
 * thresholds as the live flags (Behind ≤ 80%, Well behind ≤ 60%, Ahead ≥ 120%
 * by default). Over several games it compares total field time with total
 * par from the games where the player was judged (goalies and absent
 * players aren't). Returns {under: [...], over: [...]}, biggest gaps first.
 */
export function alertsSummary({ players, results, flags, owedNow = {} }) {
  const under = [];
  const over = [];
  for (const p of players) {
    let field = 0; let par = 0; let games = 0;
    for (const r of results) {
      const t = r.state.players.get(p.id);
      if (!t || t.par == null) continue;
      field += t.fieldNow;
      par += t.par;
      games++;
    }
    if (!games || par <= 0) continue;
    const ratio = field / par;
    const gap = field - par;
    const item = { id: p.id, name: displayName(p), jersey: p.jersey || '', field, par, gap, ratio, games, owed: owedNow[p.id] || 0 };
    if (ratio <= flags.wellBehindPct / 100) under.push({ ...item, level: 'red' });
    else if (ratio <= flags.behindPct / 100) under.push({ ...item, level: 'amber' });
    else if (ratio >= flags.aheadPct / 100) over.push({ ...item, level: 'ahead' });
  }
  under.sort((a, b) => a.gap - b.gap);
  over.sort((a, b) => b.gap - a.gap);
  return { under, over };
}

// ---------------------------------------------------------------- Team stats by period

/**
 * Team totals by period (not per player): rows are stats, columns are the
 * periods and a Total. Goals count as shots. Faceoffs/draws show won-lost.
 */
export function teamStatsByPeriod({ events, periods, periodLabels, draw = false, customs = [], shownPlays = null }) {
  const cnt = {}; // type -> [per period...]
  const bump = (type, p) => {
    if (!cnt[type]) cnt[type] = Array(periods).fill(0);
    if (p >= 1 && p <= periods) cnt[type][p - 1]++;
  };
  for (const e of events) {
    if (e.kind !== 'stat') continue;
    bump(e.type, e.period);
    if (e.type === 'goal') bump('shot', e.period); // goals count as shots
  }
  const get = (t) => cnt[t] || Array(periods).fill(0);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const plain = (label, t) => { const v = get(t); return { key: t, cells: [label, ...v.map(String), String(sum(v))] }; };
  const rows = [
    plain('Goals', 'goal'),
    plain('Opponent goals', 'oppGoal'),
    plain('Assists', 'assist'),
    plain('Shots (incl. goals)', 'shot'),
  ];
  const fw = get('foWon');
  const fl = get('foLost');
  rows.push({ key: 'fo', cells: [draw ? 'Draws won-lost' : 'Faceoffs won-lost', ...fw.map((w, i) => `${w}-${fl[i]}`), `${sum(fw)}-${sum(fl)}`] });
  for (const [label, t] of [['Ground balls', 'gb'], ['Takeaways', 'takeaway'], ['Caused turnovers', 'causedTO'], ['Turnovers', 'turnover'], ['Saves', 'save']]) rows.push(plain(label, t));
  for (const c of customs) rows.push(plain(c.label, c.id));
  // Hide key plays the team doesn't track (and never logged), to keep it short.
  const always = new Set(['goal', 'oppGoal', 'assist', 'shot']);
  const trimmed = rows.filter((r) => {
    if (always.has(r.key)) return true;
    const logged = r.key === 'fo' ? sum(fw) + sum(fl) > 0 : sum(get(r.key)) > 0;
    const tracked = !shownPlays || shownPlays.includes(r.key === 'fo' ? 'foWon' : r.key) || (r.key === 'fo' && shownPlays.includes('foLost'));
    return logged || tracked;
  });
  return {
    columns: [{ key: 'stat', label: 'Team' }, ...periodLabels.map((l, i) => ({ key: `p${i + 1}`, label: l })), { key: 'total', label: 'Total' }],
    rows: trimmed,
  };
}
