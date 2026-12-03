// Run: node --test tests/engine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { clockAt, computeGame, nextUp, shiftColor, benchOrder, lastUndoable, toT } from '../js/engine.js';
import { resolveEvents } from '../js/events.js';

const L = 17 * 60;
const SETTINGS = { flags: { behindPct: 80, wellBehindPct: 60, aheadPct: 120, offUntilSec: 300 }, rotation: { amberSec: 180, redSec: 360 } };
const W0 = 1_000_000;
let seq = 0;
const ev = (kind, wallSec, payload) => ({ id: `e${++seq}`, kind, wallTime: W0 + wallSec * 1000, seq, deviceId: 'd', ...payload });
const clockEv = (type, wallSec, period, gameClock) => ev('clock', wallSec, { type, period, gameClock });
const sub = (wallSec, period, gameClock, playerIn, slot, extra = {}) => ev('sub', wallSec, { period, gameClock, playerIn, slot, ...extra });

const ids = ['g1', 'g2', 'a1', 'a2', 'a3', 'a4', 'a5', 'd1', 'd2', 'd3', 'd4', 'd5'];
const players = ids.map((id) => ({ id }));
function start(period, wall) {
  return [clockEv('periodStart', wall, period, L),
    sub(wall, period, L, period === 1 ? 'g1' : 'g2', 'G'), sub(wall, period, L, 'a1', 'LA'), sub(wall, period, L, 'a2', 'CA'),
    sub(wall, period, L, 'a3', 'RA'), sub(wall, period, L, 'd1', 'LD'), sub(wall, period, L, 'd2', 'RD')];
}
const state = (events, nowSec, opts = {}) => {
  const resolved = resolveEvents(events);
  const clock = clockAt(resolved, { L, periods: 2 }, W0 + nowSec * 1000);
  return computeGame({
    events: resolved, clock, players, isAvailableBase: () => true,
    designatedGoalies: new Set(['g1', 'g2']), owed: opts.owed || {}, settings: SETTINGS,
  });
};

test('running clock counts down from timestamps and survives "reopening"', () => {
  const events = start(1, 0);
  const c = clockAt(events, { L, periods: 2 }, W0 + 125_000);
  assert.equal(c.phase, 'live');
  assert.equal(Math.round(c.remaining), L - 125);
  assert.equal(Math.round(c.T), 125);
  assert.equal(clockAt([], { L, periods: 2 }, W0).phase, 'pre');
});

test('nudge and typed sync move the clock', () => {
  const events = [...start(1, 0), clockEv('sync', 60, 1, L - 65)]; // was 16:00, horn says 15:55
  const c = clockAt(events, { L, periods: 2 }, W0 + 70_000);
  assert.equal(Math.round(c.remaining), L - 75);
});

test('stop-clock pauses game time and every shift together', () => {
  const events = [...start(1, 0), clockEv('stop', 100, 1, L - 100), clockEv('start', 160, 1, L - 100)];
  const s = state(events, 200);
  assert.equal(Math.round(s.clock.T), 140); // 100 s, 60 s stopped, then 40 s
  assert.equal(Math.round(s.players.get('a1').shiftLen), 140);
  const stopped = state(events.slice(0, -1), 500);
  assert.equal(Math.round(stopped.clock.T), 100);
  assert.equal(stopped.clock.running, false);
});

test('subs: field time, goalie time, shifts, rest, slot minutes', () => {
  const events = [...start(1, 0), sub(240, 1, L - 240, 'a4', 'LA', { playerOut: 'a1' })];
  const s = state(events, 400);
  const a1 = s.players.get('a1');
  const a4 = s.players.get('a4');
  assert.equal(a1.fieldNow, 240);
  assert.equal(a1.slot, null);
  assert.equal(Math.round(a1.restLen), 160);
  assert.equal(Math.round(a4.shiftLen), 160);
  assert.equal(Math.round(a4.slotTime.LA), 160);
  assert.equal(Math.round(s.players.get('g1').goalieNow), 400);
  assert.equal(s.players.get('g1').fieldNow, 0);
  assert.equal(s.onField.LA, 'a4');
});

test('backdated sub (late tap) and undo via corrections', () => {
  const late = sub(250, 1, L - 250, 'a4', 'LA', { playerOut: 'a1' });
  const amend = ev('correction', 251, { targetId: late.id, action: 'amend', changes: { gameClock: L - 240 } });
  let s = state([...start(1, 0), late, amend], 400);
  assert.equal(s.players.get('a1').fieldNow, 240);
  const undo = ev('correction', 252, { targetId: late.id, action: 'void', changes: {} });
  s = state([...start(1, 0), late, amend, undo], 400);
  assert.equal(s.onField.LA, 'a1');
  assert.equal(Math.round(s.players.get('a1').shiftLen), 400);
});

test('slot swap keeps shifts running but moves slot minutes', () => {
  const swap = ev('slotChange', 100, { period: 1, gameClock: L - 100, assignments: { LA: 'a2', CA: 'a1' } });
  const s = state([...start(1, 0), swap], 300);
  assert.equal(Math.round(s.players.get('a1').shiftLen), 300);
  assert.equal(Math.round(s.players.get('a1').slotTime.LA), 100);
  assert.equal(Math.round(s.players.get('a1').slotTime.CA), 200);
  assert.equal(s.onField.LA, 'a2');
});

test('mid-period goalie change: goalie time and field time tracked separately', () => {
  const swapIn = sub(300, 1, L - 300, 'g2', 'G', { playerOut: 'g1' });
  const g1toField = sub(300, 1, L - 300, 'g1', 'RD', { playerOut: 'd2' });
  const s = state([...start(1, 0), swapIn, g1toField], 500);
  assert.equal(Math.round(s.players.get('g1').goalieNow), 300);
  assert.equal(Math.round(s.players.get('g1').fieldNow), 200);
  assert.equal(Math.round(s.players.get('g2').goalieNow), 200);
  assert.equal(s.players.get('g1').flag, null, 'goalies are never flagged');
});

test('period end closes shifts; next period starts fresh at the same instant', () => {
  const events = [...start(1, 0), clockEv('periodEnd', L, 1, 0), ...start(2, L + 300)];
  const s = state(events, L + 300 + 60);
  assert.equal(s.clock.period, 2);
  assert.equal(Math.round(s.players.get('a1').fieldNow), L + 60);
  assert.equal(Math.round(s.players.get('a1').shiftLen), 60);
  assert.equal(s.players.get('a1').shifts.length, 1);
  assert.equal(Math.round(s.players.get('g1').goalieNow), L);
  assert.equal(s.onField.G, 'g2');
  const brk = clockAt(events.slice(0, 8), { L, periods: 2 }, W0 + (L + 100) * 1000);
  assert.equal(brk.phase, 'break');
});

test('spec example: par and flags at 10:00 (10 field players, 2 goalies)', () => {
  // a1,a2,d1 play the whole time; others rotate. At T=600: total field = 5*600 = 3000 → par 300 (5:00).
  const events = [...start(1, 0),
    sub(120, 1, L - 120, 'a4', 'CA', { playerOut: 'a2' }), // a2: 120
    sub(240, 1, L - 240, 'a5', 'RA', { playerOut: 'a3' }), // a3: 240
    sub(300, 1, L - 300, 'd3', 'RD', { playerOut: 'd2' }), // d2: 300
    sub(420, 1, L - 420, 'a2', 'CA', { playerOut: 'a4' }), // a4: 300, a2 back in at 420
  ];
  const s = state(events, 600);
  assert.equal(Math.round(s.fairShare), 300);
  const f = (id) => s.players.get(id);
  assert.equal(Math.round(f('a2').fieldNow), 300); // 120 + 180
  assert.equal(f('a3').flag, 'amber'); // 240 ≤ 80% of 300
  assert.equal(f('d4').flag, 'red'); // 0
  assert.equal(f('a1').flag, 'ahead'); // 600 ≥ 120%
  assert.equal(f('d2').flag, null); // 300 = par
  const early = state(events, 200);
  assert.equal(early.players.get('d4').flag, null, 'flags off until 5:00');
});

test('owed time raises par in proportion to the game played', () => {
  const s = state(start(1, 0), 510, { owed: { d4: 120 } }); // halfway through a 34:00 game? 510/2040 = 1/4
  assert.equal(Math.round(s.players.get('d4').par - s.fairShare), 30);
});

test('mid-game injury drops a player out of par', () => {
  const out = ev('availability', 200, { playerId: 'd5', available: false, period: 1, gameClock: L - 200 });
  const s = state([...start(1, 0), out], 600);
  assert.equal(s.players.get('d5').flag, null);
  assert.ok(!s.eligibleIds.has('d5'));
  assert.equal(Math.round(s.fairShare), Math.round(3000 / 9));
});

test('shift colors and Next up', () => {
  assert.equal(shiftColor(179, SETTINGS.rotation), 'green');
  assert.equal(shiftColor(180, SETTINGS.rotation), 'amber');
  assert.equal(shiftColor(360, SETTINGS.rotation), 'red');
  const events = [...start(1, 0), sub(100, 1, L - 100, 'a4', 'CA', { playerOut: 'a2' })];
  const s = state(events, 400);
  const bench = ['a2', 'a3', 'a5', 'd3', 'd4', 'd5'].filter((id) => !Object.values(s.onField).includes(id));
  const posOf = (id) => (id.startsWith('a') ? 'A' : id.startsWith('d') ? 'D' : 'G');
  const pairs = nextUp(s, { benchIds: bench, posOf, rotation: SETTINGS.rotation });
  assert.equal(pairs.length, 3);
  assert.ok(pairs.every((p) => posOf(p.in) === posOf(p.out)), 'same position');
  assert.ok(!pairs.some((p) => p.out === 'a4'), 'a4 has the shortest shift');
  const order = benchOrder(s, bench);
  assert.equal(order[0].startsWith('d') || order[0] === 'a5', true);
});

test('undo takes the whole last batch', () => {
  const a = sub(10, 1, L - 10, 'a4', 'LA', { batchId: 'b1' });
  const b = sub(10, 1, L - 10, 'd3', 'LD', { batchId: 'b1' });
  assert.deepEqual(lastUndoable([...start(1, 0), a, b]).map((e) => e.id).sort(), [a.id, b.id].sort());
  assert.equal(toT(2, L, L), L);
});

import { computeStats } from '../js/engine.js';
test('stats: goals count as shots, assists, plus/minus, custom plays, undo of a goal batch', () => {
  const onA = ['g1', 'a1', 'a2', 'a3', 'd1', 'd2'];
  const goal = ev('stat', 100, { period: 1, gameClock: 900, type: 'goal', playerId: 'a1', onField: onA, batchId: 'gb1' });
  const assist = ev('stat', 101, { period: 1, gameClock: 900, type: 'assist', playerId: 'a2', linkedGoalId: goal.id, onField: onA, batchId: 'gb1' });
  const shot = ev('stat', 120, { period: 1, gameClock: 880, type: 'shot', playerId: 'a1', onField: onA });
  const opp = ev('stat', 200, { period: 2, gameClock: 500, type: 'oppGoal', playerId: null, onField: ['g2', 'a1', 'a4', 'a5', 'd3', 'd4'] });
  const save = ev('stat', 210, { period: 2, gameClock: 480, type: 'save', playerId: 'g2', onField: [] });
  const clear = ev('stat', 220, { period: 2, gameClock: 470, type: 'custom:abc', playerId: 'd3', onField: [] });
  const s = computeStats(resolveEvents([goal, assist, shot, opp, save, clear]));
  const a1 = s.players.get('a1');
  assert.deepEqual([a1.goals, a1.shots, a1.points, a1.plusMinus], [1, 2, 1, 0]);
  assert.deepEqual([s.players.get('a2').assists, s.players.get('a2').points, s.players.get('a2').plusMinus], [1, 1, 1]);
  assert.equal(s.players.get('g1').plusMinus, 1);
  assert.equal(s.players.get('d3').plusMinus, -1);
  assert.equal(s.players.get('g2').save, 1);
  assert.equal(s.players.get('d3').custom['custom:abc'], 1);
  assert.deepEqual([s.score.us, s.score.them], [1, 1]);
  assert.deepEqual(s.score.byPeriod, { 1: { us: 1, them: 0 }, 2: { us: 0, them: 1 } });
  // Undo takes the goal and its assist together
  const batch = lastUndoable([goal, assist]);
  assert.equal(batch.length, 2);
});

import { designatedGoalies } from '../js/engine.js';
test('goalies: planned, or started a period in goal; a mid-period sub into goal does not count', () => {
  const lineups = { 'G1:1': { gameId: 'G1', goalieId: 'g1' } };
  const events = [
    { kind: 'sub', slot: 'G', playerIn: 'g2', playerOut: null }, // started period 2 in goal, not planned
    { kind: 'sub', slot: 'G', playerIn: 'd5', playerOut: 'g2' }, // emergency sub into goal
  ];
  assert.deepEqual([...designatedGoalies('G1', lineups, events)].sort(), ['g1', 'g2']);
});
