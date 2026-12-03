// Run: node --test tests/owed.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { owedChain, owedEdits } from '../js/owed.js';

test('shortfalls carry to the next game; extra time does not', () => {
  const r = owedChain({ gameIds: ['G1', 'G2', 'G3'], edits: [], results: {
    G1: { a: { eligible: true, deficit: 120 }, b: { eligible: true, deficit: -90 }, g: { eligible: false, deficit: 0 } },
  } });
  assert.deepEqual(r.before.G1, {});
  assert.deepEqual(r.before.G2, { a: 120 });
  assert.deepEqual(r.next, { a: 120 });
});

test('catching up clears owed; staying short keeps the unpaid part', () => {
  const r = owedChain({ gameIds: ['G1', 'G2', 'G3'], edits: [], results: {
    G1: { a: { eligible: true, deficit: 120 }, c: { eligible: true, deficit: 60 } },
    // In G2 par already included what a and c were owed.
    G2: { a: { eligible: true, deficit: 0 }, c: { eligible: true, deficit: 75 } },
  } });
  assert.deepEqual(r.before.G3, { c: 75 });
});

test('absent players and designated goalies keep what they were owed', () => {
  const r = owedChain({ gameIds: ['G1', 'G2', 'G3'], edits: [], results: {
    G1: { a: { eligible: true, deficit: 100 } },
    G2: { a: { eligible: false, deficit: 0 } },
  } });
  assert.deepEqual(r.before.G3, { a: 100 });
});

test('coach edits set owed before a game; clear sets zero', () => {
  const edits = [{ playerId: 'a', beforeGameId: 'G2', seconds: 30 }, { playerId: 'b', beforeGameId: 'G2', seconds: 0 }];
  const r = owedChain({ gameIds: ['G1', 'G2'], edits, results: { G1: { a: { eligible: true, deficit: 200 }, b: { eligible: true, deficit: 50 } } } });
  assert.deepEqual(r.before.G2, { a: 30 });
});

test('older owedAdjustments are read as edits before the first game', () => {
  const e = owedEdits({ gameIds: ['G1'], owedAdjustments: { a: 120 } });
  assert.deepEqual(e.map(({ playerId, beforeGameId, seconds }) => ({ playerId, beforeGameId, seconds })), [{ playerId: 'a', beforeGameId: 'G1', seconds: 120 }]);
  assert.deepEqual(owedChain({ gameIds: ['G1'], edits: e, results: {} }).before.G1, { a: 120 });
});

test('a season never carries owed time between games', async () => {
  const { tournamentOwed } = await import('../js/owed.js');
  const o = await tournamentOwed({
    tournament: { kind: 'season', gameIds: ['a', 'b'], owedEdits: [{ playerId: 'p', beforeGameId: 'b', seconds: 120 }] },
    games: [{ id: 'a', status: 'final' }, { id: 'b', status: 'planned' }], players: [], entries: [], lineups: {}, team: { defaults: {} },
  });
  assert.deepEqual(o.before, { a: {}, b: {} });
  assert.deepEqual(o.after, { a: {}, b: {} });
  assert.deepEqual(o.next, {});
});
