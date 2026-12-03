// Run: node --test tests/roles.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { roleHolders, everHeld, roleMovedAt, acceptRemote, gameRoles, toggleRole } from '../js/roles.js';

const rolesByCoach = { rob: ['Subs'], kelly: ['Stats'], mike: ['Clock'], dan: ['Viewer'] };
const order = ['rob', 'kelly', 'mike', 'dan'];
const take = { kind: 'role', holds: 'Stats', to: 'rob', from: 'kelly', wallTime: 100 };
const back = { kind: 'role', holds: 'Stats', to: 'kelly', from: 'rob', wallTime: 200 };

test('one holder per role, from Game setup then handoffs in order', () => {
  assert.deepEqual(roleHolders(rolesByCoach, order), { Subs: 'rob', Stats: 'kelly', Clock: 'mike' });
  assert.equal(roleHolders(rolesByCoach, order, [take]).Stats, 'rob');
  assert.equal(roleHolders(rolesByCoach, order, [back, take]).Stats, 'kelly', 'ordered by time, not by list order');
  assert.equal(roleHolders({ a: ['Stats'], b: ['Stats'] }, ['b', 'a']).Stats, 'b', 'first in the coach list wins');
});

test('who ever held a role, and when it moved away', () => {
  assert.deepEqual([...everHeld(rolesByCoach, order, [take], 'Stats')].sort(), ['kelly', 'rob']);
  assert.equal(roleMovedAt([take], 'Stats', 'kelly'), 100);
  assert.equal(roleMovedAt([take], 'Stats', 'rob'), null);
});

test('events from other phones: only for a role the coach held; corrections only of their own', () => {
  const ctx = { rolesByCoach, coachOrder: order, events: [{ id: 'g1', deviceId: 'kd', kind: 'stat' }, take] };
  assert.equal(acceptRemote({ kind: 'stat', coachId: 'kelly' }, ctx), true);
  assert.equal(acceptRemote({ kind: 'clock', coachId: 'mike' }, ctx), true);
  assert.equal(acceptRemote({ kind: 'stat', coachId: 'dan' }, ctx), false, 'a viewer can’t record stats');
  assert.equal(acceptRemote({ kind: 'stat', coachId: 'mike' }, ctx), false, 'Clock can’t record stats');
  assert.equal(acceptRemote({ kind: 'sub', coachId: 'rob' }, ctx), false, 'subs never come from another phone');
  assert.equal(acceptRemote({ kind: 'role', coachId: 'kelly' }, ctx), false, 'only the host hands roles over');
  assert.equal(acceptRemote({ kind: 'note', coachId: 'dan' }, ctx), true);
  assert.equal(acceptRemote({ kind: 'correction', deviceId: 'kd', targetId: 'g1', action: 'void' }, ctx), true);
  assert.equal(acceptRemote({ kind: 'correction', deviceId: 'other', targetId: 'g1', action: 'void' }, ctx), false);
  assert.equal(acceptRemote({ kind: 'stat', coachId: 'kelly' }, { ...ctx, events: [take] }), true, 'kept after a handoff (flagged, never lost)');
});

test('per-game roles and toggling', () => {
  assert.deepEqual(gameRoles({ coachRoles: { kelly: ['Clock'] } }, { id: 'kelly', defaultRoles: ['Stats'] }), ['Clock']);
  assert.deepEqual(gameRoles({}, { id: 'kelly', defaultRoles: ['Stats'] }), ['Stats']);
  assert.deepEqual(toggleRole(['Subs'], 'Viewer'), ['Viewer']);
  assert.deepEqual(toggleRole(['Viewer'], 'Stats'), ['Stats']);
});

test('voiding a handoff (Reset game) gives the role back', () => {
  const rolesByCoach = { rob: ['Subs'], kelly: ['Stats'] };
  const take = { id: 't', deviceId: 'h', seq: 1, wallTime: 100, kind: 'role', holds: 'Stats', to: 'rob', from: 'kelly' };
  const reset = { id: 'v', deviceId: 'h', seq: 2, wallTime: 200, kind: 'correction', action: 'void', targetId: 't' };
  assert.equal(roleHolders(rolesByCoach, ['rob', 'kelly'], [take]).Stats, 'rob');
  assert.equal(roleHolders(rolesByCoach, ['rob', 'kelly'], [take, reset]).Stats, 'kelly');
  assert.equal(roleMovedAt([take, reset], 'Stats', 'kelly'), null);
});
