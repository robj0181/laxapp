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
export async function appendEvent(gameId, kind, payload, role) {
  if (!gameId) throw new Error('appendEvent: gameId required');
  if (!(kind in ROLE_FOR_KIND) && kind !== 'correction') throw new Error(`Unknown event kind ${kind}`);
  const deviceId = await getDeviceId();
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

/**
 * Add events written by another phone (a viewer's game note). Only notes are
 * accepted, for the given game, each once. Returns the events added.
 */
export async function importNotes(gameId, list) {
  const ok = list.filter((e) => e && e.kind === 'note' && typeof e.id === 'string' && typeof e.deviceId === 'string'
    && Number.isFinite(e.seq) && Number.isFinite(e.wallTime) && typeof e.text === 'string' && e.text.trim() && e.text.length <= NOTE_MAX);
  if (!ok.length) return [];
  const added = await tx(EVENT_STORE, 'readwrite', async (s, p) => {
    const out = [];
    for (const e of ok) {
      if (await p(s[EVENT_STORE].get(e.id))) continue;
      const dup = await p(s[EVENT_STORE].index('device_seq').get([e.deviceId, e.seq]));
      if (dup) continue;
      const ev = {
        id: e.id, gameId, deviceId: e.deviceId, role: 'Viewer', seq: e.seq, wallTime: e.wallTime, kind: 'note',
        text: e.text.trim(), author: typeof e.author === 'string' ? e.author.slice(0, 60) : '',
        period: Number.isFinite(e.period) ? e.period : null, gameClock: Number.isFinite(e.gameClock) ? e.gameClock : null,
        phase: ['pre', 'live', 'break', 'final'].includes(e.phase) ? e.phase : null,
      };
      await p(s[EVENT_STORE].add(ev));
      out.push(ev);
    }
    return out;
  });
  if (added.length && typeof window !== 'undefined') {
    for (const ev of added) window.dispatchEvent(new CustomEvent('lax:event', { detail: ev }));
    window.dispatchEvent(new CustomEvent('lax:notes', { detail: { gameId } }));
  }
  return added;
}
