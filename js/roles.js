// Coach roles. Each coach has default roles (Settings); each game can set
// different roles per coach (Game setup → Coaches). Viewer is read-only, so
// it isn't combined with the others. Stage 2: roles are recorded and shown;
// Stats and Clock phones that write events arrive in Stage 3.
import { ROLES } from './defaults.js';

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
