// Viewer phones (Stage 2): games shared by a host, kept in a separate
// database ('lax-view') so viewing never touches this phone's own roster,
// tournaments or games. Events arrive encrypted from Firebase, are decrypted
// with the key from the QR code, and run through the same engines the host
// uses, so flags, minutes and reports match.
import { createCloud } from './cloud.js';
import { decryptJson, longUuid } from './crypto.js';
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

/** Save a game from a join link. Returns the room record. */
export async function joinRoom({ room, key, payload }) {
  const old = await getRoom(room);
  const rec = {
    ...(old || { joinedAt: Date.now(), coach: null, ctx: null, lastAt: 0 }),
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
    const cur = await getRoom(rec.room);
    await saveRoom({ ...cur, ctx, gameId: ctx.game.id, tournamentId: ctx.tournamentId });
    return true;
  } catch { return false; }
}

/** Apply one Firebase stream message to the stored copy. True if anything changed. */
export async function applyRemote(rec, path, data, kind) {
  let changed = false;
  const parts = path.split('/').filter(Boolean);
  if (!parts.length) {
    if (data == null) {
      if (kind === 'put') { await saveRoom({ ...(await getRoom(rec.room)), gone: true }); return true; }
      return false;
    }
    if (typeof data.ctx === 'string') changed = (await storeCtx(rec, data.ctx)) || changed;
    if (data.events && typeof data.events === 'object') changed = (await storeEvents(rec, Object.entries(data.events))) > 0 || changed;
    return changed;
  }
  if (parts[0] === 'ctx' && typeof data === 'string') return storeCtx(rec, data);
  if (parts[0] === 'events') {
    if (parts.length === 1 && data && typeof data === 'object') return (await storeEvents(rec, Object.entries(data))) > 0;
    if (parts.length === 2) return (await storeEvents(rec, [[parts[1], data]])) > 0;
  }
  return false;
}

/**
 * Follow a shared game. onChange() after new data is stored; onState(state)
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
          await saveRoom({ ...(await getRoom(room)), lastAt: Date.now() });
          onChange();
        }
      }).catch((err) => console.warn('viewer update failed', err));
    },
    onState: async (s) => {
      if (s === 'live') {
        const rec = await getRoom(room);
        if (rec) await saveRoom({ ...rec, lastSeenAt: Date.now() });
      }
      onState(s);
    },
  });
}

// ---------------------------------------------------------------- data for the engines

/** Events of a room, decrypted, corrections applied. */
export async function roomResolvedEvents(room) {
  const raw = (await roomEvents(room)).map((r) => r.ev).sort(compareEvents);
  return resolveEvents(raw);
}

/** Players for a room: ids and positions from the context, names from the QR code. */
function roomPlayers(rec) {
  const names = new Map((rec.payload?.roster || []).map(([id, jersey, name]) => [longUuid(id), { jersey, name }]));
  return (rec.ctx?.players || []).map((p) => {
    const n = names.get(p.id) || {};
    return { id: p.id, jersey: n.jersey || '', nickname: n.name || '', firstName: '', lastName: '', defaultSixesPos: p.defaultSixesPos, defaultFieldPos: p.defaultFieldPos };
  });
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
    coaches: (pl.coaches || []).map((name, i) => ({ id: `c${i}`, name })),
    defaults: { flags: st.flags, rotation: st.rotation, keyPlays: st.keyPlays, customPlays: st.customPlays || [] },
  });
}

/**
 * Everything the engines and report screens need for one tournament, built
 * from the games of it this phone has joined. Same shape as loadTournament().
 */
export async function tournamentData(tournamentId) {
  const rooms = (await getRooms()).filter((r) => r.ctx && r.ctx.tournamentId === tournamentId)
    .sort((a, b) => a.ctx.game.index - b.ctx.game.index);
  if (!rooms.length) return null;
  const last = rooms[rooms.length - 1];
  const ctx = last.ctx;
  const byId = new Map();
  for (const r of rooms) for (const p of roomPlayers(r)) byId.set(p.id, { ...(byId.get(p.id) || {}), ...p, jersey: p.jersey || byId.get(p.id)?.jersey || '', nickname: p.nickname || byId.get(p.id)?.nickname || '' });
  const games = rooms.map((r) => ({
    id: r.ctx.game.id, tournamentId, opponent: r.payload?.opponent || '', periodLengthSec: r.ctx.game.periodLengthSec,
    status: r.ctx.game.status, viewIndex: r.ctx.game.index, room: r.room,
  }));
  const tournament = {
    id: tournamentId, name: last.payload?.tournament || 'Tournament', format: ctx.format, formatSettings: ctx.formatSettings,
    tournamentAvailability: ctx.tournamentAvailability || {}, gameIds: games.map((g) => g.id), startDate: '', endDate: '',
  };
  const entries = rooms.flatMap((r) => r.ctx.entries || []);
  const lineups = Object.fromEntries(rooms.flatMap((r) => r.ctx.lineups || []).map((l) => normalizeLineup(l, ctx.format)).map((l) => [l.id, l]));
  const players = [...byId.values()].sort((a, b) => {
    const ja = a.jersey !== '' && Number.isFinite(+a.jersey) ? +a.jersey : 9999;
    const jb = b.jersey !== '' && Number.isFinite(+b.jersey) ? +b.jersey : 9999;
    return ja - jb || a.nickname.localeCompare(b.nickname);
  });
  const owed = {
    before: Object.fromEntries(rooms.map((r) => [r.ctx.game.id, r.ctx.owedBefore || {}])),
    after: Object.fromEntries(rooms.map((r) => [r.ctx.game.id, r.ctx.owedAfter || {}])),
    next: last.ctx.owedAfter || {},
  };
  const eventsByGame = {};
  for (const r of rooms) eventsByGame[r.ctx.game.id] = await roomResolvedEvents(r.room);
  return { data: { tournament, games, players, entries, lineups, team: roomTeam(last) }, owed, eventsByGame, rooms };
}

/** Report source for the shared report screens (see screens/reports.js). */
export const VIEW_SOURCE = {
  async loadTournament(tid) {
    const t = await tournamentData(tid);
    return t ? buildReport(t) : null;
  },
  async loadGame(gid) {
    const rec = (await getRooms()).find((r) => r.ctx && r.ctx.game.id === gid);
    if (!rec) return null;
    const t = await tournamentData(rec.ctx.tournamentId);
    const r = buildReport(t);
    return { game: r.games.find((g) => g.id === gid), r };
  },
  tournamentHref: (tid) => `#/view/t/${tid}`,
  gameHref: (gid) => `#/view/r/${gid}`,
  listHref: '#/view',
};
