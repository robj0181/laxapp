// Who's here (Stage 3): every phone following a shared season/tournament
// writes an encrypted "here" mark about every 30 seconds to
// /games/{room}/presence/{uid} and reads everyone else's. Used for the
// "Who's here" line and to know whether a role's phone has gone quiet.
import { encryptJson, decryptJson } from './crypto.js';

// Tests can shorten these (window.__LAX_PRESENCE__ = {beat, quiet}).
const T = globalThis.__LAX_PRESENCE__ || {};
export const HEARTBEAT_MS = T.beat || 30000;
export const QUIET_AFTER_MS = T.quiet || 75000; // no mark for this long = not connected

/**
 * Start sharing this phone's presence and following everyone's.
 * me() -> {coachId, name, deviceId, gameId}. onChange(list) with
 * [{coachId, name, deviceId, gameId, at, here}] (this phone included).
 */
export function startPresence({ cloud, room, key, me, onChange }) {
  const marks = new Map(); // uid -> mark
  let stopped = false;
  let timer = null;
  const emit = () => {
    const now = Date.now();
    onChange([...marks.values()].map((m) => ({ ...m, here: now - m.at < QUIET_AFTER_MS })));
  };
  const beat = async () => {
    if (stopped) return;
    try {
      const uid = await cloud.uid();
      const mark = { ...me(), at: Date.now() };
      marks.set(uid, mark);
      emit();
      await cloud.put(`games/${room}/presence/${uid}`, await encryptJson(key, mark));
    } catch { /* no signal: try again at the next beat */ }
  };
  const stream = cloud.stream(`games/${room}/presence`, {
    onData: async (path, data) => {
      const parts = path.split('/').filter(Boolean);
      const entries = parts.length ? [[parts[0], data]] : Object.entries(data || {});
      for (const [uid, text] of entries) {
        if (typeof text !== 'string') { marks.delete(uid); continue; }
        try { marks.set(uid, await decryptJson(key, text)); } catch { /* not for this key */ }
      }
      emit();
    },
    onState: () => {},
  });
  const onVisible = () => { if (document.visibilityState === 'visible') beat(); };
  document.addEventListener('visibilitychange', onVisible);
  beat();
  timer = setInterval(() => { beat(); emit(); }, HEARTBEAT_MS);
  return {
    stop() { stopped = true; clearInterval(timer); stream.stop(); document.removeEventListener('visibilitychange', onVisible); },
    beat,
    list() { const now = Date.now(); return [...marks.values()].map((m) => ({ ...m, here: now - m.at < QUIET_AFTER_MS })); },
  };
}

/** Latest mark per coach: {coachId: {at, here, ...}}. */
export function byCoach(list) {
  const out = {};
  for (const m of list) if (m.coachId && (!out[m.coachId] || out[m.coachId].at < m.at)) out[m.coachId] = m;
  return out;
}
