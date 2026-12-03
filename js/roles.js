// Coach roles. Each coach has default roles (Settings); each game can set
// different roles per coach (Game setup → Coaches). Viewer is read-only, so
// it isn't combined with the others. Stage 2: roles are recorded and shown;
// Stats and Clock phones that write events arrive in Stage 3.
import { ROLES } from './defaults.js';
import { resolveEvents } from './events.js';

/** A coach's default roles; older records stored a single defaultRole. */
export function coachRoles(c) {
  if (Array.isArray(c.defaultRoles)) return ROLES.filter((r) => c.defaultRoles.includes(r));
  return c.defaultRole ? [c.defaultRole] : [];
}

/** A coach's roles for one game: the game's setting, else their defaults. */
export function gameRoles(game, coach) {
  const set = game?.coachRoles?.[coach.id];
  return Array.isArray(set) ? ROLES.filter((r) => set.includes(r)) : coachRoles(coach);
}

/** Toggle a role in a list (Viewer can't be combined with the others). */
export function toggleRole(roles, r) {
  const on = roles.includes(r);
  let next = on ? roles.filter((x) => x !== r) : [...roles, r];
  if (!on && r === 'Viewer') next = ['Viewer'];
  else if (!on) next = next.filter((x) => x !== 'Viewer');
  return ROLES.filter((x) => next.includes(x));
}

// ---------------------------------------------------------------- Stage 3: who records what

/** Roles that record events, and the event kinds each one writes. */
export const RECORDING_ROLES = ['Subs', 'Stats', 'Clock'];
export const KINDS_FOR_ROLE = {
  Subs: ['sub', 'slotChange', 'availability', 'role'],
  Stats: ['stat'],
  Clock: ['clock'],
};
export function roleForKind(kind) {
  return Object.keys(KINDS_FOR_ROLE).find((r) => KINDS_FOR_ROLE[r].includes(kind)) || null;
}

/**
 * Who holds each recording role in a game: the first coach (in the coach
 * list's order) given that role in Game setup, then any handoffs ('role'
 * events: {holds, to, from}) in the order they happened. A voided handoff
 * (Reset game) no longer counts. null = nobody.
 * rolesByCoach: {coachId: [roles]}; coachOrder: [coachId] (list order).
 */
export function roleHolders(rolesByCoach, coachOrder, events = []) {
  const out = { Subs: null, Stats: null, Clock: null };
  for (const r of RECORDING_ROLES) out[r] = coachOrder.find((id) => (rolesByCoach[id] || []).includes(r)) || null;
  for (const e of resolveEvents(events).filter((x) => x.kind === 'role')) {
    if (RECORDING_ROLES.includes(e.holds)) out[e.holds] = e.to || null;
  }
  return out;
}

/** Everyone who held a role at any point in the game (assigned, or handed it). */
export function everHeld(rolesByCoach, coachOrder, events, role) {
  const set = new Set(coachOrder.filter((id) => (rolesByCoach[id] || []).includes(role)));
  for (const e of events) if (e.kind === 'role' && e.holds === role && e.to) set.add(e.to);
  return set;
}

/** When a coach's role moved to someone else (wallTime), or null. */
export function roleMovedAt(events, role, coachId) {
  const moves = resolveEvents(events).filter((e) => e.kind === 'role' && e.holds === role);
  for (const m of moves) if (m.from === coachId && m.to !== coachId) return m.wallTime;
  return null;
}

/**
 * May this event from another phone go into the game? Notes: anyone.
 * Stats/clock events: the coach who wrote it held that role in this game at
 * some point (events recorded offline after a handoff are still kept and
 * flagged, never lost). Corrections: only of that phone's own events.
 */
export function acceptRemote(ev, { rolesByCoach, coachOrder, events }) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.kind === 'note') return true;
  if (ev.kind === 'correction') {
    const target = events.find((e) => e.id === ev.targetId);
    return !!target && target.deviceId === ev.deviceId && ['void', 'amend'].includes(ev.action);
  }
  const role = roleForKind(ev.kind);
  if (role !== 'Stats' && role !== 'Clock') return false; // Subs stays on the host phone
  return !!ev.coachId && everHeld(rolesByCoach, coachOrder, events, role).has(ev.coachId);
}
