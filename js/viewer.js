// Viewer phones (Stage 2): seasons and tournaments shared by a host, kept in a separate
// database ('lax-view') so viewing never touches this phone's own roster,
// tournaments or games. Events arrive encrypted from Firebase, are decrypted
// with the key from the QR code, and run through the same engines the host
// uses, so flags, minutes and reports match.
import { createCloud } from './cloud.js';
import { decryptJson, encryptJson, longUuid, shortUuid } from './crypto.js';
import { uuid } from './ids.js';
import { NOTE_MAX } from './events.js';
import { resolveEvents, compareEvents } from './events.js';
import { withTeamDefaults } from './defaults.js';
import { normalizeLineup } from './lineup.js';
import { buildReport } from './report.js';

const NAME = 'lax-view';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('rooms', { keyPath: 'room' });
      db.createObjectStore('events', { keyPath: 'k' }).createIndex('room', 'room');
      db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function run(stores, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
    const req = fn(t);
    if (req) req.onsuccess = () => { out = req.result; };
  }));
}

export const getRoom = (room) => run(['rooms'], 'readonly', (t) => t.objectStore('rooms').get(room));
export const getRooms = () => run(['rooms'], 'readonly', (t) => t.objectStore('rooms').getAll());
export const saveRoom = (rec) => run(['rooms'], 'readwrite', (t) => t.objectStore('rooms').put(rec));

/** Change a room record in one transaction (read and write together), so updates never undo each other. */
export function updateRoom(room, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(['rooms'], 'readwrite');
    const store = t.objectStore('rooms');
    let out = null;
    const req = store.get(room);
    req.onsuccess = () => {
      if (!req.result) return;
      out = fn(req.result);
      if (out) store.put(out);
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const roomEvents = (room) => run(['events'], 'readonly', (t) => t.objectStore('events').index('room').getAll(room));

export async function forgetRoom(room) {
  const keys = (await roomEvents(room)).map((r) => r.k);
  await run(['rooms', 'events'], 'readwrite', (t) => {
    t.objectStore('rooms').delete(room);
    for (const k of keys) t.objectStore('events').delete(k);
  });
}

let cloud = null;
function viewerCloud() {
  if (!cloud) {
    cloud = createCloud({
      load: () => run(['meta'], 'readonly', (t) => t.objectStore('meta').get('cloudAuth')).then((r) => (r ? r.value : null)),
      save: (value) => run(['meta'], 'readwrite', (t) => t.objectStore('meta').put({ key: 'cloudAuth', value })),
    });
  }
  return cloud;
}

// ---------------------------------------------------------------- joining

/** Save a shared season/tournament from a join link. Returns the room record. */
export async function joinRoom({ room, key, payload }) {
  const old = await getRoom(room);
  const rec = {
    ...(old || { joinedAt: Date.now(), coach: null, ctx: null, games: {}, lastAt: 0 }),
    room,
    key,
    payload, // names: kept only on this phone
  };
  await saveRoom(rec);
  return rec;
}

// ---------------------------------------------------------------- live updates

const seen = new Map(); // room -> Set of event ids stored

async function storeEvents(rec, entries) {
  if (!seen.has(rec.room)) seen.set(rec.room, new Set((await roomEvents(rec.room)).map((r) => r.ev.id)));
  const have = seen.get(rec.room);
  const fresh = [];
  for (const [id, text] of entries) {
    if (have.has(id) || typeof text !== 'string') continue;
    try {
      const ev = await decryptJson(rec.key, text);
      fresh.push({ k: `${rec.room}:${ev.id}`, room: rec.room, ev });
    } catch { /* not readable with this key: ignore */ }
  }
  if (!fresh.length) return 0;
  await run(['events'], 'readwrite', (t) => { for (const r of fresh) t.objectStore('events').put(r); });
  for (const r of fresh) have.add(r.ev.id);
  return fresh.length;
}

async function storeCtx(rec, text) {
  try {
    const ctx = await decryptJson(rec.key, text);
    if (ctx.v !== 2 || !Array.isArray(ctx.games)) return false;
    // Remember every game ever seen: when the host's cloud copy of an old game
    // is deleted, this phone keeps that game and its events.
    await updateRoom(rec.room, (cur) => ({
      ...cur, ctx, tournamentId: ctx.tournamentId,
      games: { ...(cur.games || {}), ...Object.fromEntries(ctx.games.map((g) => [g.id, g])) },
    }));
    return true;
  } catch { return false; }
}

/** [id, text] pairs from events/notes data at any level: {gid: {id: text}}, {id: text} or text. */
function flatten(parts, data) {
  const out = [];
  if (data == null) return out; // deletions in the cloud never delete what this phone has
  if (parts.length === 1) {
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string') out.push([k.split('/').pop(), v]); // multi-location update: "gameId/eventId"
      else if (v && typeof v === 'object') out.push(...Object.entries(v));
    }
  }
  if (parts.length === 2 && typeof data === 'object') out.push(...Object.entries(data));
  if (parts.length === 3) out.push([parts[2], data]);
  return out;
}

/** Apply one Firebase stream message to the stored copy. True if anything changed. */
export async function applyRemote(rec, path, data, kind) {
  let changed = false;
  const parts = path.split('/').filter(Boolean);
  if (!parts.length) {
    if (data == null) {
      if (kind === 'put') { await updateRoom(rec.room, (cur) => ({ ...cur, gone: true })); return true; }
      return false;
    }
    if (typeof data.ctx === 'string') changed = (await storeCtx(rec, data.ctx)) || changed;
    for (const k of ['events', 'notes']) if (data[k] && typeof data[k] === 'object') changed = (await storeEvents(rec, flatten([k], data[k]))) > 0 || changed;
    return changed;
  }
  if (parts[0] === 'ctx' && typeof data === 'string') return storeCtx(rec, data);
  if (parts[0] === 'events' || parts[0] === 'notes') return (await storeEvents(rec, flatten(parts, data))) > 0;
  return false;
}

/**
 * Follow a shared season/tournament. onChange() after new data is stored; onState(state)
 * with 'live' | 'offline' | 'denied'. Returns {stop, kick}.
 */
export function follow(room, { onChange, onState }) {
  let chain = Promise.resolve();
  return viewerCloud().stream(`games/${room}`, {
    onData: (path, data, kind) => {
      chain = chain.then(async () => {
        const rec = await getRoom(room);
        if (!rec) return;
        if (await applyRemote(rec, path, data, kind)) {
          await updateRoom(room, (cur) => ({ ...cur, lastAt: Date.now() }));
          onChange();
        }
      }).catch((err) => console.warn('viewer update failed', err));
    },
    onState: async (s) => {
      if (s === 'live') {
        const rec = await updateRoom(room, (cur) => ({ ...cur, lastSeenAt: Date.now() }));
        if (rec?.pendingNotes?.length) flushNotes(room).then(() => onChange()).catch(() => {});
      }
      onState(s);
    },
  });
}

// ---------------------------------------------------------------- notes from this phone

async function viewerDevice() {
  return run(['meta'], 'readonly', (t) => t.objectStore('meta').get('device')).then(async (row) => {
    if (row) return row.value;
    const value = { deviceId: uuid(), seq: 0 };
    await run(['meta'], 'readwrite', (t) => t.objectStore('meta').put({ key: 'device', value }));
    return value;
  });
}

/**
 * Add a game note from this viewer phone. It is saved here at once and
 * uploaded (encrypted) when there is signal; the host adds it to the game.
 */
export async function addViewerNote(room, gameId, { text, author, period, gameClock, phase }) {
  const clean = String(text || '').trim().slice(0, NOTE_MAX);
  if (!clean) return null;
  const rec = await getRoom(room);
  if (!rec?.games?.[gameId]) throw new Error('Wait until the game has loaded.');
  const dev = await viewerDevice();
  dev.seq += 1;
  await run(['meta'], 'readwrite', (t) => t.objectStore('meta').put({ key: 'device', value: dev }));
  const ev = {
    id: uuid(), gameId, deviceId: dev.deviceId, role: 'Viewer', seq: dev.seq, wallTime: Date.now(),
    kind: 'note', text: clean, author: author || '', period: period ?? null, gameClock: gameClock ?? null, phase: phase || null,
  };
  await run(['events'], 'readwrite', (t) => t.objectStore('events').put({ k: `${room}:${ev.id}`, room, ev }));
  if (seen.has(room)) seen.get(room).add(ev.id);
  await updateRoom(room, (cur) => ({ ...cur, pendingNotes: [...(cur.pendingNotes || []), ev] }));
  await flushNotes(room);
  return ev;
}

const flushing = new Map(); // room -> promise: one upload pass at a time

/** Upload notes written here while there was no signal. Returns how many are still waiting. */
export function flushNotes(room) {
  const prev = flushing.get(room) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => flushNow(room));
  flushing.set(room, next);
  next.finally(() => { if (flushing.get(room) === next) flushing.delete(room); }).catch(() => {});
  return next;
}

async function flushNow(room) {
  let rec = await getRoom(room);
  for (const ev of [...(rec?.pendingNotes || [])]) {
    try {
      await viewerCloud().put(`games/${room}/notes/${ev.gameId}/${ev.id}`, await encryptJson(rec.key, ev));
    } catch (err) {
      if (!err.denied) break; // no signal: keep it for later
      // Refused: already uploaded, or the game is no longer shared. Either way, stop retrying.
    }
    await updateRoom(room, (cur) => ({ ...cur, pendingNotes: (cur.pendingNotes || []).filter((x) => x.id !== ev.id) }));
  }
  return ((await getRoom(room))?.pendingNotes || []).length;
}

// ---------------------------------------------------------------- data for the engines

/** Events of one game (from every room of its season/tournament), decrypted, corrections applied. */
export async function gameResolvedEvents(gameId) {
  const all = [];
  const ids = new Set();
  for (const r of await getRooms()) {
    if (!r.games?.[gameId]) continue;
    for (const row of await roomEvents(r.room)) if (row.ev.gameId === gameId && !ids.has(row.ev.id)) { ids.add(row.ev.id); all.push(row.ev); }
  }
  return resolveEvents(all.sort(compareEvents));
}

const tag = (id) => shortUuid(id).slice(0, 8);

/** Players: ids and positions from the context, names from the QR code. */
function roomPlayers(rec) {
  const names = new Map((rec.payload?.roster || []).map(([id, jersey, name]) => [longUuid(id), { jersey, name }]));
  return (rec.ctx?.players || []).map((p) => {
    const n = names.get(p.id) || {};
    return { id: p.id, jersey: n.jersey || '', nickname: n.name || '', firstName: '', lastName: '', defaultSixesPos: p.defaultSixesPos, defaultFieldPos: p.defaultFieldPos };
  });
}

/** Coaches from the QR code: [{id, name}]. */
export function roomCoaches(rec) {
  return (rec.payload?.coaches || []).map(([id, name]) => ({ id: longUuid(id), name }));
}

/** This phone's roles for a game (from the host's coach roles for that game). */
export function myRoles(rec, game) {
  if (!rec?.coach?.id) return [];
  return game?.roles?.[rec.coach.id] || [];
}

/** The team as the host set it up, from the QR code and context. */
export function roomTeam(rec, own = {}) {
  const pl = rec.payload || {};
  const st = rec.ctx?.settings || {};
  return withTeamDefaults({
    id: 'team',
    name: pl.team || 'Team',
    primary: pl.colors?.[0] || own.primary,
    accent: pl.colors?.[1] || own.accent,
    dark: own.dark,
    highContrast: own.highContrast,
    coaches: roomCoaches(rec),
    defaults: { flags: st.flags, rotation: st.rotation, keyPlays: st.keyPlays, customPlays: st.customPlays || [] },
  });
}

const byDate = (a, b) => ((a.startTime || '') && (b.startTime || '') && a.startTime !== b.startTime
  ? (a.startTime < b.startTime ? -1 : 1)
  : (!!(b.startTime) - !!(a.startTime)) || a.viewIndex - b.viewIndex);

/**
 * Everything the engines and report screens need for one season or
 * tournament, from what this phone has received. Same shape as
 * loadTournament(). Games whose cloud copy was deleted are still here.
 */
export async function tournamentData(tournamentId) {
  const rooms = (await getRooms()).filter((r) => r.ctx && r.tournamentId === tournamentId)
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
  if (!rooms.length) return null;
  const last = rooms[rooms.length - 1];
  const ctx = last.ctx;
  const byId = new Map();
  for (const r of rooms) for (const p of roomPlayers(r)) {
    const old = byId.get(p.id) || {};
    byId.set(p.id, { ...old, ...p, jersey: p.jersey || old.jersey || '', nickname: p.nickname || old.nickname || '' });
  }
  const gameCtx = new Map();
  for (const r of rooms) for (const g of Object.values(r.games || {})) gameCtx.set(g.id, { ...g, room: r.room, opponent: r.payload?.opponents?.[tag(g.id)] || gameCtx.get(g.id)?.opponent || '' });
  const games = [...gameCtx.values()].map((g) => ({
    id: g.id, tournamentId, opponent: g.opponent, periodLengthSec: g.periodLengthSec, status: g.status,
    startTime: g.startTime || '', viewIndex: g.index, roles: g.roles || {}, room: g.room,
  })).sort(byDate);
  games.forEach((g, i) => { g.viewIndex = i; });
  const tournament = {
    id: tournamentId, kind: ctx.kind || 'tournament', name: last.payload?.tournament || (ctx.kind === 'season' ? 'Season' : 'Tournament'),
    format: ctx.format, formatSettings: ctx.formatSettings,
    tournamentAvailability: ctx.tournamentAvailability || {}, gameIds: games.map((g) => g.id), startDate: '', endDate: '',
  };
  const all = [...gameCtx.values()];
  const entries = all.flatMap((g) => g.entries || []);
  const lineups = Object.fromEntries(all.flatMap((g) => g.lineups || []).map((l) => normalizeLineup(l, ctx.format)).map((l) => [l.id, l]));
  const players = [...byId.values()].sort((a, b) => {
    const ja = a.jersey !== '' && Number.isFinite(+a.jersey) ? +a.jersey : 9999;
    const jb = b.jersey !== '' && Number.isFinite(+b.jersey) ? +b.jersey : 9999;
    return ja - jb || a.nickname.localeCompare(b.nickname);
  });
  const owed = {
    before: Object.fromEntries(all.map((g) => [g.id, g.owedBefore || {}])),
    after: Object.fromEntries(all.map((g) => [g.id, g.owedAfter || {}])),
    next: (gameCtx.get(games[games.length - 1]?.id) || {}).owedAfter || {},
  };
  const eventsByGame = {};
  for (const g of games) eventsByGame[g.id] = await gameResolvedEvents(g.id);
  return { data: { tournament, games, players, entries, lineups, team: roomTeam(last) }, owed, eventsByGame, rooms };
}

/** Report source for the shared report screens (see screens/reports.js). */
export const VIEW_SOURCE = {
  async loadTournament(tid) {
    const t = await tournamentData(tid);
    return t ? buildReport(t) : null;
  },
  async loadGame(gid) {
    const rec = (await getRooms()).find((r) => r.games?.[gid]);
    if (!rec) return null;
    const t = await tournamentData(rec.tournamentId);
    const r = buildReport(t);
    return { game: r.games.find((g) => g.id === gid), r };
  },
  tournamentHref: (tid) => `#/view/t/${tid}`,
  gameHref: (gid) => `#/view/r/${gid}`,
  listHref: '#/view',
};
