// Run: node --test tests/report.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { minutesMatrix, gameMinutes, positionMatrix, playerPositions, gameTable, toCsv, chartData } from '../js/report.js';

const P = (id, jersey, firstName) => ({ id, jersey, firstName });
const players = [P('a', '2', 'Ava'), P('b', '3', 'Bea'), P('g', '1', 'Gia'), P('x', '9', 'Xan')];
const pt = (field, goalie, slotTime, extra = {}) => ({ fieldNow: field, goalieNow: goalie, slotTime, shifts: [{ period: 1, start: 0, end: field + goalie, slot: Object.keys(slotTime)[0] }], slot: null, available: true, availableNow: true, par: 600, deficit: 600 - field, flag: null, ...extra });
const state = (m) => ({ players: new Map(Object.entries(m)) });
const r1 = { index: 0, game: { id: 'G1', opponent: 'Huntington' }, state: state({ a: pt(900, 0, { LA: 600, CA: 300 }), b: pt(300, 0, { LD: 300 }), g: pt(0, 1020, { G: 1020 }, { par: null }), x: pt(0, 0, {}, { available: false, availableNow: false }) }), stats: { players: new Map([['a', { goals: 2, points: 2, shots: 3, plusMinus: 1 }]]) } };
const r2 = { index: 1, game: { id: 'G2', opponent: '' }, state: state({ a: pt(600, 0, { LA: 600 }), b: pt(500, 120, { LD: 500, G: 120 }), g: pt(0, 900, { G: 900 }, { par: null }) }), stats: { players: new Map() } };

test('minutes by player by game, then the tournament total', () => {
  const m = minutesMatrix({ players, results: [r1, r2], owedNow: { b: 90 } });
  assert.deepEqual(m.columns.map((c) => c.label), ['#', 'Player', 'G1 Huntington', 'G2', 'Total', 'Owed now']);
  const row = (id) => m.rows.find((r) => r.id === id).cells;
  assert.deepEqual(row('a'), ['2', 'Ava', '15:00', '10:00', '25:00', '']);
  assert.deepEqual(row('b'), ['3', 'Bea', '5:00', '10:20', '15:20', '1:30'], 'goal time counts in the total');
  assert.deepEqual(row('g'), ['1', 'Gia', '17:00', '15:00', '32:00', '']);
  assert.equal(m.rows.find((r) => r.id === 'x'), undefined, 'players who never played and owe nothing are left out');
  assert.deepEqual(m.total, ['', 'Total', '37:00', '35:20', '72:20', '1:30']);
});

test('one game: time, shifts, vs par, owed next', () => {
  const g = gameMinutes({ players, state: r1.state, owedNext: { b: 300 } });
  assert.deepEqual(g.rows.find((r) => r.id === 'b').cells, ['3', 'Bea', '5:00', '1', '−5:00', '5:00']);
  assert.equal(g.rows.find((r) => r.id === 'g').cells[4], '—', 'goalies are not judged on par');
});

test('minutes by position, and the per-player drill-down by game', () => {
  const pm = positionMatrix({ players, results: [r1, r2] });
  assert.deepEqual(pm.columns.map((c) => c.label), ['#', 'Player', 'LA', 'CA', 'LD', 'G', 'Total']);
  assert.deepEqual(pm.rows.find((r) => r.id === 'b').cells, ['3', 'Bea', '', '', '13:20', '2:00', '15:20']);
  const d = playerPositions({ playerId: 'b', results: [r1, r2] });
  assert.deepEqual(d.columns.map((c) => c.label), ['Game', 'LD', 'G', 'Total']);
  assert.deepEqual(d.rows.map((r) => r.cells), [['G1 Huntington', '5:00', '', '5:00'], ['G2', '8:20', '2:00', '10:20']]);
  assert.deepEqual(d.total, ['Total', '13:20', '2:00', '15:20']);
});

test('stats table and CSV', () => {
  const t = gameTable({ players, state: r1.state, stats: r1.stats });
  const ava = t.rows.find((r) => r.id === 'a').cells;
  assert.ok(ava.includes('2') && ava.includes('+1'));
  const csv = toCsv([{ title: 'Test, "quoted"', table: minutesMatrix({ players, results: [r1] }) }]);
  assert.ok(csv.startsWith('﻿"Test, ""quoted"""'));
  assert.ok(csv.includes('#,Player,G1 Huntington,Total,Owed now'));
  assert.ok(csv.includes('2,Ava,15:00,15:00,'));
});

test('shift chart rows as fractions of each period', () => {
  const st = state({ a: { ...pt(600, 0, { LA: 600 }), shifts: [{ period: 1, start: 0, end: 510, slot: 'LA' }, { period: 2, start: 1020, end: 1530, slot: 'LD' }] } });
  const c = chartData({ players, state: st, clock: { L: 1020, periods: 2, phase: 'final' } });
  assert.deepEqual(c.rows[0].bars.map((b) => [b.period, b.from, b.to, b.group]), [[1, 0, 0.5, 'A'], [2, 0, 0.5, 'D']]);
});

import { alertsSummary } from '../js/report.js';
test('alerts: meaningfully under and over across games', () => {
  const flags = { behindPct: 80, wellBehindPct: 60, aheadPct: 120 };
  const s = (m) => ({ players: new Map(Object.entries(m)) });
  const t = (field, par) => ({ fieldNow: field, goalieNow: 0, par, deficit: par - field, slotTime: {}, shifts: [] });
  const results = [
    { state: s({ a: t(900, 600), b: t(300, 600), c: t(560, 600), d: t(450, 600), g: { ...t(0, 0), par: null } }) },
    { state: s({ a: t(800, 600), b: t(250, 600), c: t(640, 600), d: t(500, 600) }) },
  ];
  const a = alertsSummary({ players: ['a', 'b', 'c', 'd', 'g'].map((id) => ({ id, firstName: id })), results, flags, owedNow: { b: 650 } });
  assert.deepEqual(a.under.map((x) => [x.id, x.level, x.gap]), [['b', 'red', -650], ['d', 'amber', -250]]);
  assert.equal(a.under[0].owed, 650);
  assert.deepEqual(a.over.map((x) => [x.id, x.gap]), [['a', 500]]);
  assert.ok(!a.under.concat(a.over).some((x) => x.id === 'c' || x.id === 'g'), 'near par and goalies are not listed');
});

import { teamStatsByPeriod } from '../js/report.js';
test('team stats by period: goals count as shots, faceoffs won-lost, untracked plays hidden', () => {
  const ev = (type, period) => ({ kind: 'stat', type, period });
  const t = teamStatsByPeriod({
    events: [ev('goal', 1), ev('assist', 1), ev('shot', 1), ev('shot', 2), ev('oppGoal', 2), ev('foWon', 1), ev('foLost', 2), ev('foWon', 2), ev('gb', 2)],
    periods: 2, periodLabels: ['H1', 'H2'], shownPlays: ['foWon', 'foLost', 'gb', 'shot'],
  });
  assert.deepEqual(t.columns.map((c) => c.label), ['Team', 'H1', 'H2', 'Total']);
  const row = (label) => t.rows.find((r) => r.cells[0] === label).cells.slice(1);
  assert.deepEqual(row('Goals'), ['1', '0', '1']);
  assert.deepEqual(row('Opponent goals'), ['0', '1', '1']);
  assert.deepEqual(row('Shots (incl. goals)'), ['2', '1', '3']);
  assert.deepEqual(row('Faceoffs won-lost'), ['1-0', '1-1', '2-1']);
  assert.deepEqual(row('Ground balls'), ['0', '1', '1']);
  assert.ok(!t.rows.some((r) => r.cells[0] === 'Saves'), 'untracked, never-logged plays are hidden');
});

test('dropColumns removes a column from header, rows and total', async () => {
  const { dropColumns } = await import('../js/report.js');
  const t = { columns: [{ key: 'a' }, { key: 'owed' }, { key: 'c' }], rows: [{ id: 1, cells: [1, 2, 3] }], total: ['T', 'x', 9] };
  const d = dropColumns(t, ['owed']);
  assert.deepEqual(d.columns.map((c) => c.key), ['a', 'c']);
  assert.deepEqual(d.rows[0].cells, [1, 3]);
  assert.deepEqual(d.total, ['T', 9]);
  assert.equal(dropColumns(t, ['zzz']), t);
});
