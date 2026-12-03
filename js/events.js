// Append-only game event log (spec: "Sync-ready design").
//
// Every event: id, gameId, deviceId, role, seq (per-device counter), wallTime,
// kind, plus a payload. Events are only ever ADDED. Undo, edits and deletes are
// new `correction` events that point at the original by targetId.
//
// kinds:
//   clock      { type: periodStart|sync|stop|start|periodEnd|shotReset, period, gameClock }
//   sub        { period, gameClock, playerIn, playerOut|null, slot, queuedAt, activatedAt }
//   slotChange { period, gameClock, assignments: {slot: playerId} }
//   availability { playerId, available, period, gameClock }
//   stat       { period, gameClock, type, playerId, linkedGoalId, onField: [] }
//   note       { text, author, period|null, gameClock|null }   free-text game note
//   role       { holds, to, from }   a recording role handed over to coach `to` (host only)
//   (every event may also carry coachId: the coach whose phone wrote it)
//   correction { targetId, action: void|amend, changes }
import { tx, EVENT_STORE, META_STORE } from './db.js';
import { uuid } from './ids.js';

export const ROLE_FOR_KIND = {
  clock: 'Clock',
  sub: 'Subs',
  slotChange: 'Subs',
  availability: 'Subs',
  stat: 'Stats',
  note: 'Subs',
  role: 'Subs',
};

export const NOTE_MAX = 2000; // characters

let cachedDeviceId = null;

/** Stable id for this install, created once. */
export async function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  cachedDeviceId = await tx(META_STORE, 'readwrite', async (s, p) => {
    const row = await p(s[META_STORE].get('deviceId'));
    if (row) return row.value;
    const id = uuid();
    await p(s[META_STORE].put({ key: 'deviceId', value: id }));
    return id;
  });
  return cachedDeviceId;
}

/**
 * Write one event. The event and the device's sequence counter are written in
 * the same transaction, and this resolves only after it has committed.
 */
let myCoach;
/** The coach this phone belongs to (Settings → This phone is), stamped on its events. */
async function myCoachId() {
  if (myCoach === undefined) {
    const row = await tx(META_STORE, 'readonly', (s, p) => p(s[META_STORE].get('myCoachId')));
    myCoach = row ? row.value : null;
  }
  return myCoach;
}
export function setMyCoachCache(id) { myCoach = id || null; }

export async function appendEvent(gameId, kind, payload, role) {
  if (!gameId) throw new Error('appendEvent: gameId required');
  if (!(kind in ROLE_FOR_KIND) && kind !== 'correction') throw new Error(`Unknown event kind ${kind}`);
  const deviceId = await getDeviceId();
  const coachId = await myCoachId();
  return tx([EVENT_STORE, META_STORE], 'readwrite', async (s, p) => {
    const row = await p(s[META_STORE].get('eventSeq'));
    const seq = (row ? row.value : 0) + 1;
    const event = {
      ...payload,
      id: uuid(),
      gameId,
      deviceId,
      role: role || ROLE_FOR_KIND[kind] || 'Subs',
      seq,
      wallTime: Date.now(),
      kind,
      ...(coachId ? { coachId } : {}),
    };
    await p(s[META_STORE].put({ key: 'eventSeq', value: seq }));
    await p(s[EVENT_STORE].add(event)); // add(), never put(): ids can't be overwritten
    return event;
  }).then((event) => {
    // After the commit: a shared game's outbox uploads it (never before it is saved here).
    if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent('lax:event', { detail: event }));
    return event;
  });
}

/** Undo / delete: mark an earlier event void with a new correction event. */
export function voidEvent(target) {
  return appendEvent(target.gameId, 'correction', { targetId: target.id, action: 'void', changes: {} },
    target.kind === 'correction' ? 'Subs' : ROLE_FOR_KIND[target.kind]);
}

/** Edit / backdate: record changed fields with a new correction event. */
export function amendEvent(target, changes) {
  return appendEvent(target.gameId, 'correction', { targetId: target.id, action: 'amend', changes },
    ROLE_FOR_KIND[target.kind]);
}

/** All raw events for a game, in the order they were written. */
export async function getGameEvents(gameId) {
  const list = await tx(EVENT_STORE, 'readonly', (s, p) => p(s[EVENT_STORE].index('gameId').getAll(gameId)));
  return list.sort(compareEvents);
}

export function compareEvents(a, b) {
  return a.wallTime - b.wallTime || (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0) || a.seq - b.seq;
}

/**
 * Apply corrections and return the effective events (voided ones dropped,
 * amendments merged in, correction events themselves removed). Later
 * corrections win. A void of a correction re-instates what it changed.
 */
export function resolveEvents(events) {
  const sorted = [...events].sort(compareEvents);
  const corrections = sorted.filter((e) => e.kind === 'correction');
  // A correction can itself be voided (e.g. undoing an undo).
  const voidedCorrections = new Set(
    corrections.filter((c) => c.action === 'void' && corrections.some((t) => t.id === c.targetId)).map((c) => c.targetId)
  );
  const voided = new Set();
  const amends = new Map();
  for (const c of corrections) {
    if (voidedCorrections.has(c.id)) continue;
    if (c.action === 'void') voided.add(c.targetId);
    else if (c.action === 'amend') amends.set(c.targetId, { ...(amends.get(c.targetId) || {}), ...c.changes });
  }
  return sorted
    .filter((e) => e.kind !== 'correction' && !voided.has(e.id))
    .map((e) => (amends.has(e.id) ? { ...e, ...amends.get(e.id), amended: true } : e));
}

/** Fields kept from another phone's event, by kind (anything else is dropped). */
const REMOTE_FIELDS = {
  note: ['text', 'author', 'period', 'gameClock', 'phase'],
  stat: ['period', 'gameClock', 'type', 'playerId', 'linkedGoalId', 'onField', 'batchId'],
  clock: ['type', 'period', 'gameClock', 'batchId'],
  correction: ['targetId', 'action', 'changes'],
};

function cleanRemote(gameId, e) {
  const keep = REMOTE_FIELDS[e.kind];
  if (!keep || typeof e.id !== 'string' || typeof e.deviceId !== 'string' || !Number.isFinite(e.seq) || !Number.isFinite(e.wallTime)) return null;
  if (e.kind === 'note' && !(typeof e.text === 'string' && e.text.trim() && e.text.length <= NOTE_MAX)) return null;
  const ev = {
    id: e.id, gameId, deviceId: e.deviceId, seq: e.seq, wallTime: e.wallTime, kind: e.kind,
    role: ['Stats', 'Clock', 'Viewer', 'Subs'].includes(e.role) ? e.role : 'Viewer',
    ...(typeof e.coachId === 'string' ? { coachId: e.coachId } : {}),
  };
  for (const k of keep) if (e[k] !== undefined) ev[k] = e[k];
  if (e.kind === 'note') {
    ev.text = e.text.trim();
    ev.author = typeof e.author === 'string' ? e.author.slice(0, 60) : '';
  }
  return ev;
}

/**
 * Add events written by another phone (notes, and stats/clock events from
 * a coach holding that role; the caller checks the role). Each is added once.
 * Returns the events added.
 */
export async function importRemote(gameId, list) {
  const ok = list.map((e) => (e && typeof e === 'object' ? cleanRemote(gameId, e) : null)).filter(Boolean);
  if (!ok.length) return [];
  const added = await tx(EVENT_STORE, 'readwrite', async (s, p) => {
    const out = [];
    for (const ev of ok) {
      if (await p(s[EVENT_STORE].get(ev.id))) continue;
      if (await p(s[EVENT_STORE].index('device_seq').get([ev.deviceId, ev.seq]))) continue;
      await p(s[EVENT_STORE].add(ev));
      out.push(ev);
    }
    return out;
  });
  if (added.length && typeof window !== 'undefined') {
    for (const ev of added) window.dispatchEvent(new CustomEvent('lax:event', { detail: ev }));
    if (added.some((e) => e.kind === 'note')) window.dispatchEvent(new CustomEvent('lax:notes', { detail: { gameId } }));
  }
  return added;
}

/** Notes from viewer phones (kept for Stage 2 callers). */
export const importNotes = (gameId, list) => importRemote(gameId, list.filter((e) => e && e.kind === 'note'));
