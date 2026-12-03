// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  slotsFor, normalizeLineup, slotFits, makeRosterLookup, tournamentColumns,
  planLineups, countStarts, startOutliers, nextPosition, balanceLabel,
} from '../js/lineup.js';

const mk = (id, six, fld) => ({ id, firstName: id, defaultSixesPos: six, defaultFieldPos: fld });
// Spec example: 10 active field players, 1 inactive, 2 goalies.
const players = [
  mk('a1', 'A', 'A'), mk('a2', 'A', 'A'), mk('a3', 'A', 'M'), mk('a4', 'A', 'M'), mk('a5', 'A', 'A'),
  mk('d1', 'D', 'D'), mk('d2', 'D', 'D'), mk('d3', 'D', 'M'), mk('d4', 'D', 'D'), mk('d5', 'D', 'D'),
  mk('x1', 'A', 'M'),
  mk('g1', 'G', 'G'), mk('g2', 'G', 'G'),
];
const sixes = (extra = {}) => ({
  id: 't', format: 'sixes', gameIds: ['G1', 'G2', 'G3', 'G4'],
  formatSettings: { playersOnField: 6, periods: 2 },
  tournamentAvailability: { x1: true }, ...extra,
});
const games = ['G1', 'G2', 'G3', 'G4'].map((id) => ({ id }));

test('slots: spec formations and field set', () => {
  assert.deepEqual(slotsFor('sixes', '3-2', 6), ['LA', 'CA', 'RA', 'LD', 'RD']);
  assert.deepEqual(slotsFor('sixes', '2-3', 6), ['LA', 'CA', 'RA', 'LD', 'RD'], 'sixes is always 3 attack + 2 defense');
  assert.deepEqual(slotsFor('field', 'field', 10), ['LA', 'CA', 'RA', 'LM', 'CM', 'RM', 'LD', 'CD', 'RD']);
  assert.equal(slotsFor('field', 'field', 8).length, 7);
  assert.ok(!slotsFor('field', 'field', 8).includes('CM'));
  assert.deepEqual(slotsFor('sixes', '3-2', 7), ['LA', 'CA', 'RA', 'LD', 'RD', 'F1']);
});

test('old 2-3 lineups are converted to 3-2', () => {
  const l = { formation: '2-3', slots: { LA: 1, RA: 3, LD: 4, CD: 2, RD: 5 } };
  assert.deepEqual(normalizeLineup(l, 'sixes'), { formation: '3-2', slots: { LA: 1, RA: 3, LD: 4, CA: 2, RD: 5 } });
  assert.equal(normalizeLineup(l, 'field'), l);
});

test('positions are defaults only; fit is advisory', () => {
  assert.ok(slotFits('A', 'LA'));
  assert.ok(!slotFits('D', 'RA'));
  assert.ok(slotFits('F', 'RD'));
  assert.ok(!slotFits('G', 'LA'));
  assert.equal(nextPosition('A', 'sixes'), 'D');
  assert.equal(nextPosition('D', 'sixes'), 'G');
  assert.equal(nextPosition('F', 'sixes'), 'A');
  assert.equal(nextPosition('M', 'field'), 'D');
});

test('roster lookup: tournament out, game override, position override', () => {
  const t = sixes();
  const lk = makeRosterLookup({ tournament: t, players, entries: [
    { id: 'G2:x1', available: true }, { id: 'G1:a1', available: false }, { id: 'G1:d1', gamePosition: 'G' },
  ] });
  assert.equal(lk.isAvailable('G1', 'x1'), false);
  assert.equal(lk.isAvailable('G2', 'x1'), true);
  assert.equal(lk.isAvailable('G1', 'a1'), false);
  assert.equal(lk.posOf('G1', 'd1'), 'G');
  assert.ok(lk.positionChanged('G1', 'd1'));
  assert.equal(lk.posOf('G2', 'd1'), 'D');
});

test('auto-plan: full tournament, balanced starts, A/D balance, goalies rotate', () => {
  const t = sixes();
  const lookup = makeRosterLookup({ tournament: t, players, entries: [] });
  const columns = tournamentColumns(t, games);
  assert.equal(columns.length, 8);
  const plan = planLineups({ columns, lineups: {}, players, lookup, tournament: t, targets: new Set(columns.map((c) => c.key)), mode: 'replace' });
  const lineups = columns.map((c) => plan[c.key]);
  for (const [i, l] of lineups.entries()) {
    const vals = Object.values(l.slots);
    assert.equal(vals.length, 5, `column ${i} full`);
    assert.equal(new Set(vals).size, 5, 'no duplicates');
    assert.ok(!vals.includes('x1'), 'inactive player left out');
    assert.ok(!vals.includes(l.goalieId), 'goalie not also in the field');
    assert.ok(['g1', 'g2'].includes(l.goalieId));
    const att = ['LA', 'CA', 'RA'].map((s) => l.slots[s]);
    assert.ok(att.every((p) => p.startsWith('a')), `attackers in attack slots (col ${i})`);
    assert.ok(['LD', 'RD'].every((s) => l.slots[s].startsWith('d')));
  }
  // goalies alternate within each game
  for (let g = 0; g < 4; g++) assert.notEqual(lineups[g * 2].goalieId, lineups[g * 2 + 1].goalieId);
  const { field, goalie } = countStarts(lineups);
  assert.equal(goalie.g1, 4);
  assert.equal(goalie.g2, 4);
  // 40 field starts over 10 eligible players: 4 each (attackers 24/5, defenders 16/5 by balance)
  const counts = players.filter((p) => !['x1', 'g1', 'g2'].includes(p.id)).map((p) => field[p.id] || 0);
  assert.equal(counts.reduce((a, b) => a + b), 40);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 2, `even-ish: ${counts}`);
  const atk = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => field[id]);
  assert.ok(Math.max(...atk) - Math.min(...atk) <= 1, `attackers rotate evenly: ${atk}`);
});

test('auto-plan fill mode keeps the coach’s picks', () => {
  const t = sixes();
  const lookup = makeRosterLookup({ tournament: t, players, entries: [] });
  const columns = tournamentColumns(t, games);
  const lineups = { 'G1:1': { id: 'G1:1', gameId: 'G1', period: 1, goalieId: 'g2', formation: '3-2', slots: { LD: 'a1' } } };
  const plan = planLineups({ columns, lineups, players, lookup, tournament: t, targets: new Set(['G1:1']), mode: 'fill' });
  const l = plan['G1:1'];
  assert.equal(l.goalieId, 'g2');
  assert.equal(l.slots.LD, 'a1');
  assert.equal(Object.keys(l.slots).length, 5);
});

test('suggest lineup: players owed the most start first', () => {
  const t = sixes();
  const lookup = makeRosterLookup({ tournament: t, players, entries: [] });
  const columns = tournamentColumns(t, games);
  const plan = planLineups({ columns, lineups: {}, players, lookup, tournament: t, targets: new Set(['G2:1']), mode: 'replace', owed: { a5: 120, d5: 90 }, owedFirst: true });
  const vals = Object.values(plan['G2:1'].slots);
  assert.ok(vals.includes('a5') && vals.includes('d5'));
});

test('anyone can fill any slot when positions run short', () => {
  const t = sixes({ tournamentAvailability: { d2: true, d3: true, d4: true, d5: true, x1: true } });
  const lookup = makeRosterLookup({ tournament: t, players, entries: [] });
  const columns = tournamentColumns(t, games).slice(0, 1);
  const plan = planLineups({ columns, lineups: {}, players, lookup, tournament: t, targets: new Set([columns[0].key]), mode: 'replace' });
  assert.equal(Object.keys(plan['G1:1'].slots).length, 5);
  assert.equal(balanceLabel(plan['G1:1'], 'G1', lookup, 'sixes'), '4A / 1D');
});

test('field format: 9 slots, A/M/D balance, quarters', () => {
  const t = { id: 'f', format: 'field', gameIds: ['G1'], formatSettings: { playersOnField: 10, periods: 4 }, tournamentAvailability: {} };
  const many = [...players, mk('m1', 'A', 'M'), mk('m2', 'D', 'M'), mk('m3', 'A', 'M')];
  const lookup = makeRosterLookup({ tournament: t, players: many, entries: [] });
  const columns = tournamentColumns(t, [{ id: 'G1' }]);
  assert.equal(columns.length, 4);
  const plan = planLineups({ columns, lineups: {}, players: many, lookup, tournament: t, targets: new Set(columns.map((c) => c.key)), mode: 'replace' });
  for (const c of columns) {
    const l = plan[c.key];
    assert.equal(Object.keys(l.slots).length, 9);
    assert.ok(['LM', 'CM', 'RM'].every((s) => lookup.posOf('G1', l.slots[s]) === 'M'), 'middies in midfield');
  }
});

test('start outliers', () => {
  const o = startOutliers({ a: 4, b: 4, c: 1, d: 7 }, ['a', 'b', 'c', 'd']);
  assert.deepEqual(o, { c: 'low', d: 'high' });
});

import { assignPlayer } from '../js/lineup.js';
test('assign: bench to open slot, swap within lineup, displace to bench', () => {
  let l = { goalieId: 'g1', slots: { LA: 'a1', RD: 'd1' } };
  let r = assignPlayer(l, 'a2', 'CA');
  assert.equal(r.lineup.slots.CA, 'a2');
  r = assignPlayer(r.lineup, 'a2', 'LA'); // swap CA <-> LA
  assert.equal(r.lineup.slots.LA, 'a2');
  assert.equal(r.lineup.slots.CA, 'a1');
  r = assignPlayer(r.lineup, 'd2', 'RD'); // from bench: d1 displaced to bench
  assert.equal(r.displaced, 'd1');
  assert.ok(!Object.values(r.lineup.slots).includes('d1'));
  r = assignPlayer(r.lineup, 'd2', 'G'); // field player into goal, goalie swaps to RD
  assert.equal(r.lineup.goalieId, 'd2');
  assert.equal(r.lineup.slots.RD, 'g1');
});

import { applyLineUnit, lineGroups } from '../js/lineup.js';
test('lines: apply attack + defense units, skip absent', () => {
  const blue = { id: 'b', name: 'Blue', units: { A: { LA: 'a1', CA: 'a2', RA: 'a3' }, D: { LD: 'd1', RD: 'd2' } } };
  const gold = { id: 'g', name: 'Gold', units: { A: { LA: 'a4', CA: 'a5', RA: 'x1' }, D: { LD: 'd4', RD: 'd3' } } };
  const avail = (id) => id !== 'x1';
  const slots = slotsFor('sixes', '3-2', 6);
  let l = { goalieId: 'g1', formation: '3-2', slots: {} };
  l = applyLineUnit(l, blue, 'A', { slots, isAvailable: avail }).lineup;
  l = applyLineUnit(l, gold, 'D', { slots, isAvailable: avail }).lineup;
  assert.deepEqual(l.slots, { LA: 'a1', CA: 'a2', RA: 'a3', LD: 'd4', RD: 'd3' });
  const r = applyLineUnit({ goalieId: 'g1', formation: '3-2', slots: {} }, gold, 'A', { slots, isAvailable: avail });
  assert.deepEqual(r.lineup.slots, { LA: 'a4', CA: 'a5' });
  assert.deepEqual(r.skipped, ['x1']);
  assert.deepEqual(lineGroups('sixes').map((g) => g.slots), [['LA', 'CA', 'RA'], ['LD', 'RD']]);
  assert.equal(lineGroups('field').length, 3);
});

import { planWithLines } from '../js/lineup.js';
test('auto-plan with lines alternates Blue and Gold and fills gaps', () => {
  const t = { id: 't', format: 'sixes', gameIds: ['G1', 'G2'], formatSettings: { playersOnField: 6, periods: 2 }, tournamentAvailability: { a3: true, x1: true } };
  const lookup = makeRosterLookup({ tournament: t, players, entries: [] });
  const columns = tournamentColumns(t, [{ id: 'G1' }, { id: 'G2' }]);
  const blue = { id: 'b', units: { A: { LA: 'a1', CA: 'a2', RA: 'a3' }, D: { LD: 'd1', RD: 'd2' } } };
  const gold = { id: 'g', units: { A: { LA: 'a4', CA: 'a5', RA: 'x1' }, D: { LD: 'd3', RD: 'd4' } } };
  const plan = planWithLines({ columns, lineups: {}, lines: [blue, gold], players, lookup, tournament: t, targets: new Set(columns.map((c) => c.key)), mode: 'replace' });
  assert.equal(plan['G1:1'].slots.LA, 'a1');
  assert.equal(plan['G1:2'].slots.LA, 'a4');
  assert.equal(plan['G2:1'].slots.LD, 'd1');
  assert.ok(plan['G1:1'].slots.RA && plan['G1:1'].slots.RA !== 'a3', 'absent a3 replaced');
  assert.ok(plan['G1:2'].slots.RA && plan['G1:2'].slots.RA !== 'x1', 'inactive x1 replaced');
  for (const c of columns) { assert.equal(Object.keys(plan[c.key].slots).length, 5); assert.ok(plan[c.key].goalieId); }
});

import { periodPositionChanges } from '../js/lineup.js';
test('positions are set per game and per period', () => {
  const t = sixes();
  const player = players.find((p) => p.id === 'a1');
  let entry = { id: 'G1:a1', gameId: 'G1', playerId: 'a1', ...periodPositionChanges(null, 1, 'D', { periods: 2, player, format: 'sixes' }) };
  let lk = makeRosterLookup({ tournament: t, players, entries: [entry] });
  assert.equal(lk.posOf('G1', 'a1', 1), 'D');
  assert.equal(lk.posOf('G1', 'a1', 2), 'A', 'other half unchanged');
  assert.ok(lk.positionChanged('G1', 'a1', 1));
  assert.ok(!lk.positionChanged('G1', 'a1', 2));
  // back to default for H1 clears it
  entry = { ...entry, ...periodPositionChanges(entry, 1, 'A', { periods: 2, player, format: 'sixes' }) };
  assert.deepEqual(entry.positions, {});
  // an older whole-game override is spread across periods before one changes
  const legacy = { id: 'G2:a1', gamePosition: 'F' };
  const ch = periodPositionChanges(legacy, 2, 'G', { periods: 2, player, format: 'sixes' });
  assert.deepEqual(ch, { positions: { 1: 'F', 2: 'G' }, gamePosition: null });
  // the planner uses each period's position
  const goalieH2 = { id: 'G1:d3', gameId: 'G1', playerId: 'd3', positions: { 2: 'G' } };
  lk = makeRosterLookup({ tournament: t, players: players.filter((p) => !['g1', 'g2'].includes(p.id)), entries: [goalieH2] });
  const columns = tournamentColumns(t, games).slice(0, 2);
  const plan = planLineups({ columns, lineups: {}, players: players.filter((p) => !['g1', 'g2'].includes(p.id)), lookup: lk, tournament: t, targets: new Set(columns.map((c) => c.key)), mode: 'replace' });
  assert.equal(plan['G1:1'].goalieId, null, 'no goalie position in H1');
  assert.equal(plan['G1:2'].goalieId, 'd3', 'd3 is the H2 goalie');
});
