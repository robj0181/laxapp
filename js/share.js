// Host side of multi-phone games (Stage 2: one-way sync to Viewer phones).
//
// Turning sharing on for a game creates a "room" in Firebase:
//   /games/{room}/meta   {hostUid, expiresAt}        (plain: the rules need it)
//   /games/{room}/ctx    encrypted game context      (ids only, no names)
//   /games/{room}/events/{eventId}  encrypted events
// The room id and the game key only travel in the QR code. Names travel in
// the QR code too (after the '#'), never to Firebase.
//
// Events are always saved on the phone first; the outbox uploads them after,
// so GO and GOAL never wait for the network. Anything not yet uploaded is
// retried when signal returns.
import { get as dbGet, getMeta, setMeta, tx, META_STORE } from './db.js';
import { getGameEvents, importNotes } from './events.js';
import { loadTournament, displayName } from './data.js';
import { tournamentOwed } from './owed.js';
import { createCloud, CloudError } from './cloud.js';
import { cloudConfig } from './cloud-config.js';
import { encryptJson, decryptJson, randomId, newKeyText, packJson, shortUuid } from './crypto.js';

const DAY = 24 * 60 * 60 * 1000;
const MAX_AHEAD = 59 * DAY; // the database rules refuse expiry dates more than 60 days ahead
const CHUNK = 100;

export const shareKey = (gameId) => `share:${gameId}`;
export const syncConfigured = () => !!cloudConfig();

let cloud = null;
export function hostCloud() {
  if (!cloud) {
    cloud = createCloud({
      load: () => getMeta('cloudAuth', null),
      save: (a) => setMeta('cloudAuth', a),
    });
  }
  return cloud;
}

export const getShare = (gameId) => getMeta(shareKey(gameId), null);
const saveShare = (share) => setMeta(shareKey(share.gameId), share);

export async function listShares() {
  const rows = await tx(META_STORE, 'readonly', (s, p) => p(s[META_STORE].getAll()));
  return rows.filter((r) => r.key.startsWith('share:')).map((r) => r.value);
}

/** 7 days after the tournament's end date (or the last activity, if later). */
export function expiryFor(tournament, now = Date.now()) {
  let end = now;
  if (tournament && /^\d{4}-\d{2}-\d{2}$/.test(tournament.endDate || '')) {
    const [y, m, d] = tournament.endDate.split('-').map(Number);
    end = Math.max(end, new Date(y, m - 1, d, 23, 59, 59).getTime());
  }
  return Math.min(end + 7 * DAY, now + MAX_AHEAD);
}

// ---------------------------------------------------------------- what viewers get

/**
 * The encrypted game context: everything a viewer's engines need besides the
 * events, by id only. No names: not the players', the coaches', the
 * tournament's or the opponent's.
 */
export function buildContext(data, owed, gameId) {
  const { tournament, games, players, entries, lineups, team } = data;
  const index = games.findIndex((g) => g.id === gameId);
  const game = games[index];
  const avail = Object.fromEntries(Object.entries(tournament.tournamentAvailability || {}).filter(([, v]) => v));
  return {
    v: 1,
    tournamentId: tournament.id,
    kind: tournament.kind === 'season' ? 'season' : 'tournament',
    format: tournament.format,
    formatSettings: tournament.formatSettings,
    tournamentAvailability: avail,
    game: { id: game.id, index, periodLengthSec: game.periodLengthSec, status: game.status },
    players: players.map((p) => ({ id: p.id, defaultSixesPos: p.defaultSixesPos || null, defaultFieldPos: p.defaultFieldPos || null })),
    entries: entries.filter((e) => e.gameId === gameId)
      .map(({ id, gameId: g, playerId, available, positions, gamePosition }) => ({ id, gameId: g, playerId, available, positions, gamePosition })),
    lineups: Object.values(lineups).filter((l) => l.gameId === gameId),
    owedBefore: owed.before[gameId] || {},
    owedAfter: owed.after[gameId] || {},
    settings: {
      flags: team.defaults.flags,
      rotation: team.defaults.rotation,
      keyPlays: team.defaults.keyPlays,
      customPlays: team.defaults.customPlays || [],
    },
  };
}

/** What travels only in the QR code: names and the team's look. */
export function buildPayload(data, gameId) {
  const { tournament, games, players, team } = data;
  const index = games.findIndex((g) => g.id === gameId);
  const game = games[index];
  return {
    v: 1,
    team: team.name || '',
    colors: [team.primary, team.accent],
    tournament: tournament.name || '',
    opponent: game ? game.opponent || '' : '',
    coaches: (team.coaches || []).map((c) => c.name).filter(Boolean),
    roster: players.map((p) => [shortUuid(p.id), p.jersey || '', displayName(p)]),
  };
}

export function joinUrl(share, packed) {
  const base = `${location.origin}${location.pathname}`;
  return `${base}#/join/${share.room}/${share.key}/${packed}`;
}

/** The link (and QR text) for a shared game, built fresh so the roster is current. */
export async function shareLink(gameId) {
  const share = await getShare(gameId);
  if (!share) return null;
  const game = await dbGet('games', gameId);
  const data = await loadTournament(game.tournamentId);
  return joinUrl(share, await packJson(buildPayload(data, gameId)));
}

// ---------------------------------------------------------------- start / stop

/** Turn sharing on for a game (works offline; uploads when signal returns). */
export async function startShare(gameId) {
  if (!syncConfigured()) throw new Error('Multi-phone sync isn’t set up yet (no Firebase settings in this copy of the app).');
  const existing = await getShare(gameId);
  if (existing && !existing.deleted) return existing;
  const game = await dbGet('games', gameId);
  const data = await loadTournament(game.tournamentId);
  const share = {
    gameId,
    tournamentId: game.tournamentId,
    room: randomId(),
    key: newKeyText(),
    createdAt: Date.now(),
    expiresAt: expiryFor(data.tournament),
    hostUid: null,
    metaExpiresAt: 0,
    ctxJson: '',
    uploaded: [],
  };
  await saveShare(share);
  scheduleSync(gameId, 0);
  return share;
}

/** Remove the cloud copy now. The phone keeps everything. */
export async function deleteShare(gameId) {
  const share = await getShare(gameId);
  if (!share) return;
  if (share.hostUid) {
    try {
      await hostCloud().del(`games/${share.room}`);
    } catch (err) {
      if (!(err instanceof CloudError) || !err.denied) throw err; // offline: try again later
    }
  }
  await tx(META_STORE, 'readwrite', (s, p) => p(s[META_STORE].delete(shareKey(gameId))));
  stopNotes(gameId);
  setStatus(gameId, null);
}

/** On app open: delete the cloud copy of games past their expiry date. */
export async function cleanupExpired(now = Date.now()) {
  if (!syncConfigured()) return 0;
  let n = 0;
  for (const share of await listShares()) {
    if (share.expiresAt > now) continue;
    try { await deleteShare(share.gameId); n++; } catch { /* no signal: next time */ }
  }
  return n;
}

// ---------------------------------------------------------------- outbox

const status = new Map(); // gameId -> {state, pending, error}
export const syncStatus = (gameId) => status.get(gameId) || null;

function setStatus(gameId, s) {
  if (s) status.set(gameId, s); else status.delete(gameId);
  window.dispatchEvent(new CustomEvent('lax:sync', { detail: { gameId, status: s } }));
}

const running = new Map(); // gameId -> promise
const timers = new Map();
const backoff = new Map();

export function scheduleSync(gameId, delay = 300) {
  clearTimeout(timers.get(gameId));
  timers.set(gameId, setTimeout(() => { timers.delete(gameId); syncGame(gameId); }, delay));
}

/** Upload whatever this game still needs to (one run at a time per game). */
export function syncGame(gameId) {
  if (running.has(gameId)) {
    // Run once more after the current pass, to pick up anything new.
    const next = running.get(gameId).then(() => runSync(gameId));
    running.set(gameId, next);
    return next;
  }
  const p = runSync(gameId).finally(() => { if (running.get(gameId) === p) running.delete(gameId); });
  running.set(gameId, p);
  return p;
}

async function runSync(gameId) {
  let share = await getShare(gameId);
  if (!share || share.deleted || share.broken) return;
  if (share.expiresAt <= Date.now()) { setStatus(gameId, { state: 'expired', pending: 0 }); return; }
  const raw = await getGameEvents(gameId);
  const done = new Set(share.uploaded);
  const pending = raw.filter((e) => !done.has(e.id));
  setStatus(gameId, { state: 'uploading', pending: pending.length });
  try {
    const c = hostCloud();
    const uid = await c.uid();
    const game = await dbGet('games', gameId);
    const data = game ? await loadTournament(game.tournamentId) : null;

    // 1. Room meta (who may write, and when reads stop).
    // Push the expiry later only in whole days, so the meta isn't rewritten on every sync.
    if (data) {
      const want = expiryFor(data.tournament);
      if (want - share.expiresAt > DAY) share.expiresAt = want;
    }
    if (share.hostUid !== uid || share.metaExpiresAt !== share.expiresAt) {
      await c.put(`games/${share.room}/meta`, { hostUid: uid, expiresAt: share.expiresAt });
      share = { ...share, hostUid: uid, metaExpiresAt: share.expiresAt };
      await saveShare(share);
    }
    // 2. Context, when it changed.
    if (data) {
      const ctx = buildContext(data, await tournamentOwed(data), gameId);
      const json = JSON.stringify(ctx);
      if (json !== share.ctxJson) {
        await c.put(`games/${share.room}/ctx`, await encryptJson(share.key, ctx));
        share = { ...share, ctxJson: json };
        await saveShare(share);
      }
    }
    // 3. Events not yet uploaded, oldest first.
    for (let i = 0; i < pending.length; i += CHUNK) {
      const batch = pending.slice(i, i + CHUNK);
      const body = {};
      for (const e of batch) body[e.id] = await encryptJson(share.key, e);
      await c.patch(`games/${share.room}/events`, body);
      share = { ...(await getShare(gameId)), hostUid: share.hostUid, metaExpiresAt: share.metaExpiresAt, ctxJson: share.ctxJson };
      share.uploaded = [...new Set([...share.uploaded, ...batch.map((e) => e.id)])];
      await saveShare(share);
      setStatus(gameId, { state: 'uploading', pending: pending.length - i - batch.length });
    }
    backoff.delete(gameId);
    setStatus(gameId, { state: 'ok', pending: 0, at: Date.now() });
    followNotes(share);
  } catch (err) {
    const left = (await getGameEvents(gameId)).length - ((await getShare(gameId))?.uploaded.length || 0);
    if (err instanceof CloudError && err.denied && !err.offline) {
      // Another phone owns this room (e.g. data restored from a backup onto a new phone).
      await saveShare({ ...(await getShare(gameId)), broken: true });
      setStatus(gameId, { state: 'error', pending: left, error: 'This phone can’t update the shared copy. Stop sharing and share again.' });
      return;
    }
    setStatus(gameId, { state: err.offline ? 'offline' : 'error', pending: left, error: err.message });
    const wait = Math.min((backoff.get(gameId) || 2000) * 2, 30000);
    backoff.set(gameId, wait);
    scheduleSync(gameId, wait);
  }
}

/** Retry every shared game (signal came back, app reopened). */
export async function syncAll() {
  if (!syncConfigured()) return;
  for (const share of await listShares()) if (share.expiresAt > Date.now() && !share.broken) scheduleSync(share.gameId, 0);
}

/** Wire the outbox to new events and to the phone coming back online. */
export function startOutbox() {
  if (!syncConfigured()) return;
  window.addEventListener('lax:event', async (e) => {
    const gameId = e.detail && e.detail.gameId;
    if (gameId && (await getShare(gameId))) scheduleSync(gameId);
  });
  let setupTimer = null;
  window.addEventListener('lax:setup', (e) => {
    if (!['games', 'rosterEntries', 'lineups', 'tournaments', 'players', 'team'].includes(e.detail?.store)) return;
    clearTimeout(setupTimer);
    setupTimer = setTimeout(() => syncAll(), 1500);
  });
  window.addEventListener('online', () => syncAll());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncAll(); });
  cleanupExpired().finally(async () => {
    syncAll();
    for (const share of await listShares()) if (share.hostUid && share.expiresAt > Date.now()) followNotes(share);
  });
}

// ---------------------------------------------------------------- notes from viewer phones

// Viewers may add game notes (encrypted, write-once) under /games/{room}/notes.
// The host follows them, adds them to its own event log, and the outbox then
// sends them to every viewer with the rest of the game.
const noteStreams = new Map(); // gameId -> stream

export function followNotes(share) {
  if (!share || noteStreams.has(share.gameId) || share.expiresAt <= Date.now()) return;
  let chain = Promise.resolve();
  const stream = hostCloud().stream(`games/${share.room}/notes`, {
    onData: (path, data) => {
      const entries = path === '/' ? Object.entries(data || {}) : [[path.split('/').filter(Boolean)[0], data]];
      chain = chain.then(async () => {
        const list = [];
        for (const [, text] of entries) {
          if (typeof text !== 'string') continue;
          try { list.push(await decryptJson(share.key, text)); } catch { /* not from this game */ }
        }
        if (list.length) await importNotes(share.gameId, list);
      }).catch((err) => console.warn('note import failed', err));
    },
    onState: (s) => { if (s === 'denied') stopNotes(share.gameId); },
  });
  noteStreams.set(share.gameId, stream);
}

function stopNotes(gameId) {
  const s = noteStreams.get(gameId);
  if (s) { s.stop(); noteStreams.delete(gameId); }
}

