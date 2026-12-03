// Host side of multi-phone sharing (Stage 2: one-way sync to Viewer phones,
// plus notes from viewers).
//
// Sharing is per SEASON or TOURNAMENT: one QR scan follows every game in it,
// including games added later. One "room" in Firebase per shared season or
// tournament:
//   /games/{room}/meta                   {hostUid, expiresAt}   (plain: the rules need it)
//   /games/{room}/ctx                    encrypted context: ids only, no names
//   /games/{room}/events/{gameId}/{id}   encrypted game events
//   /games/{room}/notes/{gameId}/{id}    encrypted notes written by coaches' phones
//   /games/{room}/inbox/{gameId}/{id}    encrypted stats/clock events from coaches' phones (Stage 3)
//   /games/{room}/presence/{uid}         encrypted "here" marks (Stage 3)
// Each game's events and notes are deleted from the cloud 7 days after that
// game ends; the room itself expires 7 days after the last game (the rules
// refuse reads after that). The room id, the key and all names travel only in
// the QR code. This phone always keeps everything.
//
// Events are saved on the phone first; the outbox uploads them after, so GO
// and GOAL never wait for the network.
import { get as dbGet, getMeta, setMeta, tx, META_STORE } from './db.js';
import { getGameEvents, importRemote, getDeviceId } from './events.js';
import { loadTournament, displayName } from './data.js';
import { tournamentOwed } from './owed.js';
import { createCloud, CloudError } from './cloud.js';
import { cloudConfig } from './cloud-config.js';
import { encryptJson, decryptJson, randomId, newKeyText, packJson, shortUuid } from './crypto.js';
import { gameRoles, acceptRemote } from './roles.js';
import { startPresence } from './presence.js';
import { fillStartingLineup, syncGameStatus } from './gameops.js';

const DAY = 24 * 60 * 60 * 1000;
export const KEEP_AFTER_GAME = 7 * DAY;
const MAX_AHEAD = 59 * DAY; // the database rules refuse expiry dates more than 60 days ahead
const CHUNK = 100;

export const shareKey = (tournamentId) => `share:t:${tournamentId}`;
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

export const getShare = (tournamentId) => getMeta(shareKey(tournamentId), null);
const saveShare = (share) => setMeta(shareKey(share.tournamentId), share);

/** The share a game belongs to (its season or tournament), if any. */
export async function getShareForGame(gameId) {
  const game = await dbGet('games', gameId);
  return game ? getShare(game.tournamentId) : null;
}

async function allShareRows() {
  return (await tx(META_STORE, 'readonly', (s, p) => p(s[META_STORE].getAll()))).filter((r) => r.key.startsWith('share:'));
}
export async function listShares() {
  return (await allShareRows()).filter((r) => r.key.startsWith('share:t:')).map((r) => r.value);
}

// ---------------------------------------------------------------- dates

const dayEnd = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59).getTime() : null;
};

/** When a game's cloud copy is deleted: 7 days after it ends (null = not finished). */
export function gameExpiry(game, events) {
  if (!game || game.status !== 'final') return null;
  const last = events.reduce((m, e) => Math.max(m, e.wallTime || 0), 0);
  const end = last || dayEnd(game.startTime) || null;
  return end ? end + KEEP_AFTER_GAME : null;
}

/**
 * When the whole room expires: 7 days after the last game (finished, or
 * planned on a date), and never before 7 days from now while it's in use.
 */
export function roomExpiry(games, eventsByGame, now = Date.now()) {
  let end = now + KEEP_AFTER_GAME;
  for (const g of games) {
    const fin = gameExpiry(g, eventsByGame[g.id] || []);
    if (fin) end = Math.max(end, fin);
    else if (dayEnd(g.startTime)) end = Math.max(end, dayEnd(g.startTime) + KEEP_AFTER_GAME);
  }
  return Math.min(end, now + MAX_AHEAD);
}

// ---------------------------------------------------------------- what viewers get

/**
 * The encrypted context: everything a viewer's engines need besides the
 * events, by id only. No names of anyone or anything, and no jersey numbers.
 * Games whose cloud copy was removed are left out (viewers keep their copy).
 */
export function buildContext(data, owed, { skip = [] } = {}) {
  const { tournament, games, players, entries, lineups, team } = data;
  const avail = Object.fromEntries(Object.entries(tournament.tournamentAvailability || {}).filter(([, v]) => v));
  return {
    v: 2,
    tournamentId: tournament.id,
    kind: tournament.kind === 'season' ? 'season' : 'tournament',
    format: tournament.format,
    formatSettings: tournament.formatSettings,
    tournamentAvailability: avail,
    players: players.map((p) => ({ id: p.id, defaultSixesPos: p.defaultSixesPos || null, defaultFieldPos: p.defaultFieldPos || null })),
    coachOrder: (team.coaches || []).map((c) => c.id),
    settings: {
      flags: team.defaults.flags,
      rotation: team.defaults.rotation,
      keyPlays: team.defaults.keyPlays,
      customPlays: team.defaults.customPlays || [],
    },
    games: games.map((game, index) => ({ game, index })).filter(({ game }) => !skip.includes(game.id)).map(({ game, index }) => ({
      id: game.id,
      index,
      periodLengthSec: game.periodLengthSec,
      status: game.status,
      startTime: game.startTime || '',
      // Roles for this game, by coach id (coach names travel in the QR code).
      roles: Object.fromEntries((team.coaches || []).map((c) => [c.id, gameRoles(game, c)])),
      entries: entries.filter((e) => e.gameId === game.id)
        .map(({ id, gameId: g, playerId, available, positions, gamePosition }) => ({ id, gameId: g, playerId, available, positions, gamePosition })),
      lineups: Object.values(lineups).filter((l) => l.gameId === game.id),
      owedBefore: owed.before[game.id] || {},
      owedAfter: owed.after[game.id] || {},
    })),
  };
}

/** Short key for a game id in the QR code (8 characters is plenty within one season). */
export const gameTag = (id) => shortUuid(id).slice(0, 8);

/** What travels only in the QR code: names and the team's look. */
export function buildPayload(data) {
  const { tournament, games, players, team } = data;
  return {
    v: 2,
    team: team.name || '',
    colors: [team.primary, team.accent],
    tournament: tournament.name || '',
    coaches: (team.coaches || []).filter((c) => c.name).map((c) => [shortUuid(c.id), c.name]),
    roster: players.map((p) => [shortUuid(p.id), p.jersey || '', displayName(p)]),
    opponents: Object.fromEntries(games.filter((g) => g.opponent).map((g) => [gameTag(g.id), g.opponent])),
  };
}

export function joinUrl(share, packed) {
  return `${location.origin}${location.pathname}#/join/${share.room}/${share.key}/${packed}`;
}

/** The link (and QR text), built fresh so the roster, coaches and opponents are current. */
export async function shareLink(tournamentId) {
  const share = await getShare(tournamentId);
  if (!share) return null;
  const data = await loadTournament(tournamentId);
  return joinUrl(share, await packJson(buildPayload(data)));
}

// ---------------------------------------------------------------- start / stop

/** Turn sharing on for a season or tournament (works offline; uploads when signal returns). */
export async function startShare(tournamentId) {
  if (!syncConfigured()) throw new Error('Multi-phone sync isn’t set up yet (no Firebase settings in this copy of the app).');
  const existing = await getShare(tournamentId);
  if (existing) return existing;
  const share = {
    tournamentId,
    room: randomId(),
    key: newKeyText(),
    createdAt: Date.now(),
    expiresAt: Date.now() + KEEP_AFTER_GAME,
    hostUid: null,
    metaExpiresAt: 0,
    ctxJson: '',
    uploaded: [],
    removedGames: [], // games whose cloud copy has been deleted
  };
  await saveShare(share);
  scheduleSync(tournamentId, 0);
  return share;
}

/** Stop sharing: remove the whole cloud copy now. The phone keeps everything. */
export async function deleteShare(tournamentId) {
  const share = await getShare(tournamentId);
  if (!share) return;
  if (share.hostUid) {
    try {
      await hostCloud().del(`games/${share.room}`);
    } catch (err) {
      if (!(err instanceof CloudError) || !err.denied) throw err; // offline: try again later
    }
  }
  await tx(META_STORE, 'readwrite', (s, p) => p(s[META_STORE].delete(shareKey(tournamentId))));
  stopNotes(tournamentId);
  setStatus(tournamentId, null);
}

/** Remove one game's cloud copy now (it won't be uploaded again). */
export async function deleteGameCloud(gameId) {
  const game = await dbGet('games', gameId);
  const share = game ? await getShare(game.tournamentId) : null;
  if (!share) return;
  if (share.hostUid) {
    const c = hostCloud();
    await c.del(`games/${share.room}/events/${gameId}`);
    await c.del(`games/${share.room}/notes/${gameId}`);
    await c.del(`games/${share.room}/inbox/${gameId}`);
  }
  await patchShare(game.tournamentId, (cur) => ({ removedGames: [...new Set([...(cur.removedGames || []), gameId])] }));
  scheduleSync(game.tournamentId, 0); // drop it from the context too
}

/** On app open: delete rooms past their expiry date, and rooms from the old per-game sharing. */
export async function cleanupExpired(now = Date.now()) {
  if (!syncConfigured()) return 0;
  let n = 0;
  for (const row of await allShareRows()) {
    const share = row.value;
    const legacy = !row.key.startsWith('share:t:');
    if (!legacy && share.expiresAt > now) continue;
    try {
      if (share.hostUid) {
        try { await hostCloud().del(`games/${share.room}`); } catch (err) { if (!(err instanceof CloudError) || !err.denied) throw err; }
      }
      await tx(META_STORE, 'readwrite', (s, p) => p(s[META_STORE].delete(row.key)));
      if (!legacy) { stopNotes(share.tournamentId); setStatus(share.tournamentId, null); }
      n++;
    } catch { /* no signal: next time */ }
  }
  return n;
}

// ---------------------------------------------------------------- outbox

const status = new Map(); // tournamentId -> {state, pending, error}
export const syncStatus = (tournamentId) => status.get(tournamentId) || null;

function setStatus(tournamentId, s) {
  if (s) status.set(tournamentId, s); else status.delete(tournamentId);
  window.dispatchEvent(new CustomEvent('lax:sync', { detail: { tournamentId, status: s } }));
}

const running = new Map();
const timers = new Map();
const backoff = new Map();

export function scheduleSync(tournamentId, delay = 300) {
  clearTimeout(timers.get(tournamentId));
  timers.set(tournamentId, setTimeout(() => { timers.delete(tournamentId); syncShare(tournamentId); }, delay));
}

/** Upload whatever a shared season/tournament still needs (one run at a time). */
export function syncShare(tournamentId) {
  if (running.has(tournamentId)) {
    const next = running.get(tournamentId).then(() => runSync(tournamentId));
    running.set(tournamentId, next);
    return next;
  }
  const p = runSync(tournamentId).finally(() => { if (running.get(tournamentId) === p) running.delete(tournamentId); });
  running.set(tournamentId, p);
  return p;
}

async function patchShare(tournamentId, changes) {
  const cur = await getShare(tournamentId);
  if (!cur) return null;
  const next = { ...cur, ...(typeof changes === 'function' ? changes(cur) : changes) };
  await saveShare(next);
  return next;
}

async function runSync(tournamentId) {
  let share = await getShare(tournamentId);
  if (!share || share.broken) return;
  if (share.hostUid && share.expiresAt <= Date.now()) { setStatus(tournamentId, { state: 'expired', pending: 0 }); return; }
  const data = await loadTournament(tournamentId);
  if (!data) return;
  const eventsByGame = {};
  for (const g of data.games) eventsByGame[g.id] = await getGameEvents(g.id);
  const countPending = (sh) => {
    const done = new Set(sh.uploaded);
    return data.games.filter((g) => !(sh.removedGames || []).includes(g.id))
      .reduce((n, g) => n + eventsByGame[g.id].filter((e) => !done.has(e.id)).length, 0);
  };
  setStatus(tournamentId, { state: 'uploading', pending: countPending(share) });
  try {
    const c = hostCloud();
    const uid = await c.uid();

    // 1. Room meta (who may write, and when reads stop).
    const want = roomExpiry(data.games, eventsByGame);
    if (share.hostUid !== uid || !share.metaExpiresAt || Math.abs(want - share.metaExpiresAt) > DAY) {
      await c.put(`games/${share.room}/meta`, { hostUid: uid, expiresAt: want });
      share = await patchShare(tournamentId, { hostUid: uid, metaExpiresAt: want, expiresAt: want });
    }

    // 2. Games finished more than 7 days ago: delete their cloud copy.
    for (const g of data.games) {
      if ((share.removedGames || []).includes(g.id)) continue;
      const exp = gameExpiry(g, eventsByGame[g.id]);
      if (exp && exp <= Date.now()) {
        await c.del(`games/${share.room}/events/${g.id}`);
        await c.del(`games/${share.room}/notes/${g.id}`);
        await c.del(`games/${share.room}/inbox/${g.id}`);
        share = await patchShare(tournamentId, (cur) => ({ removedGames: [...new Set([...(cur.removedGames || []), g.id])] }));
      }
    }

    // 3. Context, when it changed.
    const ctx = buildContext(data, await tournamentOwed(data), { skip: share.removedGames || [] });
    const json = JSON.stringify(ctx);
    if (json !== share.ctxJson) {
      await c.put(`games/${share.room}/ctx`, await encryptJson(share.key, ctx));
      share = await patchShare(tournamentId, { ctxJson: json });
    }

    // 4. Events not yet uploaded, oldest first, under their game.
    const done = new Set(share.uploaded);
    const pending = data.games.filter((g) => !(share.removedGames || []).includes(g.id))
      .flatMap((g) => eventsByGame[g.id].filter((e) => !done.has(e.id)))
      .sort((a, b) => a.wallTime - b.wallTime);
    for (let i = 0; i < pending.length; i += CHUNK) {
      const batch = pending.slice(i, i + CHUNK);
      const body = {};
      for (const e of batch) body[`${e.gameId}/${e.id}`] = await encryptJson(share.key, e);
      await c.patch(`games/${share.room}/events`, body);
      share = await patchShare(tournamentId, (cur) => ({ uploaded: [...new Set([...cur.uploaded, ...batch.map((e) => e.id)])] }));
      setStatus(tournamentId, { state: 'uploading', pending: pending.length - i - batch.length });
    }
    backoff.delete(tournamentId);
    setStatus(tournamentId, { state: 'ok', pending: 0, at: Date.now() });
    followNotes(share);
  } catch (err) {
    const left = countPending((await getShare(tournamentId)) || share);
    if (err instanceof CloudError && err.denied && !err.offline) {
      await patchShare(tournamentId, { broken: true });
      setStatus(tournamentId, { state: 'error', pending: left, error: 'This phone can’t update the shared copy. Stop sharing and share again.' });
      return;
    }
    setStatus(tournamentId, { state: err.offline ? 'offline' : 'error', pending: left, error: err.message });
    const wait = Math.min((backoff.get(tournamentId) || 2000) * 2, 30000);
    backoff.set(tournamentId, wait);
    scheduleSync(tournamentId, wait);
  }
}

/** Retry every shared season/tournament (signal came back, app reopened). */
export async function syncAll() {
  if (!syncConfigured()) return;
  for (const share of await listShares()) if (share.expiresAt > Date.now() && !share.broken) scheduleSync(share.tournamentId, 0);
}

/** Wire the outbox to new events, setup changes and the phone coming back online. */
export function startOutbox() {
  if (!syncConfigured()) return;
  window.addEventListener('lax:event', async (e) => {
    const gameId = e.detail && e.detail.gameId;
    if (!gameId) return;
    const game = await dbGet('games', gameId);
    if (game && (await getShare(game.tournamentId))) scheduleSync(game.tournamentId);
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

// ---------------------------------------------------------------- events from coaches' phones

// Coaches' phones send notes (/notes/{gameId}) and, if they hold Stats or
// Clock for a game, stats and clock events (/inbox/{gameId}). The host adds
// each to the game's log after checking the writer's role; the outbox then
// publishes it with everything else. A period started on a Clock phone gets
// its starting lineup from the host's plan.
const follows = new Map(); // tournamentId -> {notes, inbox, presence, list}

/** Flatten a stream message under notes/ or inbox/ to [gameId, text] pairs. */
function flattenGameItems(path, data) {
  const parts = path.split('/').filter(Boolean);
  const found = [];
  if (parts.length === 0) for (const [gid, byId] of Object.entries(data || {})) for (const t of Object.values(byId || {})) found.push([gid, t]);
  else if (parts.length === 1) for (const [k, t] of Object.entries(data || {})) found.push(k.includes('/') ? [parts[0], t] : [parts[0], t]);
  else found.push([parts[0], data]);
  return found;
}

async function importFromPhones(share, found) {
  const data = await loadTournament(share.tournamentId);
  if (!data) return;
  const games = new Map(data.games.map((g) => [g.id, g]));
  const coachOrder = (data.team.coaches || []).map((c) => c.id);
  const byGame = new Map();
  for (const [gid, text] of found) {
    if (!games.has(gid) || typeof text !== 'string') continue;
    try {
      const ev = await decryptJson(share.key, text);
      if (ev && ev.gameId === gid) byGame.set(gid, [...(byGame.get(gid) || []), ev]);
    } catch { /* not from this season or tournament */ }
  }
  for (const [gid, list] of byGame) {
    const game = games.get(gid);
    const rolesByCoach = Object.fromEntries((data.team.coaches || []).map((c) => [c.id, gameRoles(game, c)]));
    // Oldest first, so corrections find their targets.
    list.sort((a, b) => (a.wallTime || 0) - (b.wallTime || 0));
    const accepted = [];
    let events = await getGameEvents(gid);
    for (const ev of list) {
      if (!acceptRemote(ev, { rolesByCoach, coachOrder, events: [...events, ...accepted] })) continue;
      accepted.push(ev);
    }
    const added = await importRemote(gid, accepted);
    for (const ev of added.filter((e) => e.kind === 'clock' && e.type === 'periodStart')) {
      await fillStartingLineup(gid, ev.period, { batchId: ev.batchId });
    }
    if (added.some((e) => e.kind === 'clock')) await syncGameStatus(gid);
  }
}

let hereGame = null; // the game this phone has open (shown in Who's here)
export function setHereGame(gameId) { hereGame = gameId || null; for (const f of follows.values()) f.presence?.beat(); }

/** Who's here for a shared season/tournament: [{coachId, name, gameId, at, here}]. */
export const presenceFor = (tournamentId) => follows.get(tournamentId)?.list || [];

export function followNotes(share) {
  if (!share || follows.has(share.tournamentId) || share.expiresAt <= Date.now()) return;
  const f = { list: [] };
  follows.set(share.tournamentId, f);
  let chain = Promise.resolve();
  const onData = (path, data) => {
    const found = flattenGameItems(path, data);
    chain = chain.then(() => importFromPhones(share, found)).catch((err) => console.warn('import from phones failed', err));
  };
  const onState = (st) => { if (st === 'denied') stopNotes(share.tournamentId); };
  f.notes = hostCloud().stream(`games/${share.room}/notes`, { onData, onState });
  f.inbox = hostCloud().stream(`games/${share.room}/inbox`, { onData, onState });
  getMeta('myCoachId', null).then(async (myId) => {
    if (!follows.has(share.tournamentId)) return;
    const data = await loadTournament(share.tournamentId);
    const me = (data?.team.coaches || []).find((c) => c.id === myId);
    const deviceId = await getDeviceId();
    f.presence = startPresence({
      cloud: hostCloud(), room: share.room, key: share.key,
      me: () => ({ coachId: myId, name: me?.name || 'Host phone', deviceId, gameId: hereGame, host: true }),
      onChange: (list) => {
        f.list = list;
        window.dispatchEvent(new CustomEvent('lax:presence', { detail: { tournamentId: share.tournamentId, list } }));
      },
    });
  });
}

function stopNotes(tournamentId) {
  const f = follows.get(tournamentId);
  if (!f) return;
  f.notes?.stop();
  f.inbox?.stop();
  f.presence?.stop();
  follows.delete(tournamentId);
}
