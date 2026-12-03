// Coach phones following a shared season or tournament (Stage 2: read-only,
// plus notes). One QR scan covers every game of the season/tournament.
//   #/join/{room}/{key}/{payload}   from the QR code
//   #/view                          seasons/tournaments shared with this phone
//   #/view/s/{room}                 its games (by date): Enter game / Report
//   #/view/g/{room}/{gameId}        live dashboard for one game
//   #/view/p/{room}/{gameId}        before the game: planned lineups and roster
//   #/view/r/{gameId}/{tab}         game report
//   #/view/t/{tournamentId}/{tab}   season/tournament report
// A coach can enter a game only if the host gave them a role for that game.
import { h, clear, setHeader, toast, confirmSheet } from '../ui.js';
import { applyTheme } from '../theme.js';
import { mmss, gameTime } from '../format.js';
import { unpackJson } from '../crypto.js';
import { cloudConfig } from '../cloud-config.js';
import { clockAt, computeGame, computeStats, designatedGoalies, shiftColor, nextUp } from '../engine.js';
import { makeRosterLookup, slotsFor, slotGroup } from '../lineup.js';
import { displayName, periodShort } from '../data.js';
import {
  joinRoom, getRoom, getRooms, updateRoom, forgetRoom, follow, tournamentData, roomTeam, roomCoaches, myRoles,
  VIEW_SOURCE, addViewerNote, gameResolvedEvents, gameRawEvents, gameRoleState, addCoachEvent, viewerCloud, myDeviceId,
} from '../viewer.js';
import { resolveEvents } from '../events.js';
import { lastUndoable } from '../engine.js';
import { KEY_PLAYS } from '../defaults.js';
import { sheet, field } from '../ui.js';
import { parseMmss } from '../format.js';
import { uuid } from '../ids.js';
import { startPresence, byCoach } from '../presence.js';
import { notesSheet, notesList, notesOf, nowInGame } from './notes.js';
import { tournamentView, gameView } from './reports.js';
import { jersey, gameLabel, metaParts } from './common.js';
import { go } from '../app.js';

let live = null; // the open season page or dashboard

export function cleanup() {
  if (!live) return;
  clearInterval(live.timer);
  live.sub?.stop();
  live.presence?.stop();
  live.wakeLock?.release().catch(() => {});
  document.removeEventListener('visibilitychange', live.onVisible);
  live = null;
}

function themeFor(rec, team) {
  if (rec) applyTheme(roomTeam(rec, team));
}

const kindWord = (rec) => (rec?.ctx?.kind === 'season' ? 'season' : 'tournament');
const titleOf = (rec) => rec?.payload?.tournament || (rec?.ctx ? (kindWord(rec) === 'season' ? 'Season' : 'Tournament') : 'Shared');

/** Can this phone open a game? Needs a role for it (any role). With no coach list, everyone views. */
function canEnter(rec, game) {
  if (!roomCoaches(rec).length) return true;
  return myRoles(rec, game).length > 0;
}

// ---------------------------------------------------------------- join

export async function renderJoin({ params, team }) {
  cleanup();
  setHeader({ title: 'Join', back: '#/view' });
  const [room, key, packed] = params;
  if (!room || !key || !packed) return h('div.card.empty', 'This link is incomplete. Scan the QR code on the host’s phone again.');
  let payload;
  try {
    payload = await unpackJson(decodeURIComponent(packed));
  } catch (err) {
    return h('div.errbox', `This link couldn’t be read: ${err.message || err}`);
  }
  if (payload.v !== 2) return h('div.errbox', 'This QR code is from an older version of the app. Ask the host to update the app and show the code again.');
  const rec = await joinRoom({ room, key, payload });
  // Take the key out of the address bar now that it is stored on this phone.
  history.replaceState(null, '', `${location.pathname}#/view/s/${room}`);
  themeFor(rec, team);
  if (!cloudConfig()) return h('div.errbox', 'This copy of the app isn’t set up for multi-phone games.');
  return coachPicker(rec);
}

function coachPicker(rec) {
  const coaches = roomCoaches(rec);
  const pick = async (coach) => {
    await updateRoom(rec.room, (cur) => ({ ...cur, coach }));
    go(`#/view/s/${rec.room}`);
  };
  if (!coaches.length) { setTimeout(() => pick(null), 0); return h('div.card.empty', 'Opening…'); }
  setHeader({ title: 'Who are you?', back: '#/view' });
  return h('div',
    h('div.card.stack',
      h('h3', [rec.payload.team, rec.payload.tournament].filter(Boolean).join(' · ') || 'Shared season'),
      h('p.small.muted', 'Pick your name. What you can do in each game comes from the roles the host coach gives you for that game.')),
    h('div.list', coaches.map((c) => h('button.list-item', { type: 'button', onclick: () => pick(c) },
      h('div.grow', h('div.pname', c.name)), h('span.small.muted', 'This is me →')))),
    h('p.small.muted', 'Not on the list? Ask the host coach to add you in Settings → Coaches and show the QR code again.'),
  );
}

// ---------------------------------------------------------------- list

async function listView() {
  setHeader({ title: 'Shared with me', back: '#/' });
  const rooms = (await getRooms()).sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
  if (!rooms.length) {
    return h('div.card.empty', 'Nothing shared yet. To follow a season or tournament, scan the QR code on the host coach’s phone with the iPhone Camera.');
  }
  return h('div',
    h('div.list', rooms.map((r) => h('a.list-item', { href: `#/view/s/${r.room}` },
      h('div.grow',
        h('div.pname', titleOf(r)),
        h('div.psub', [r.payload?.team, r.ctx ? (kindWord(r) === 'season' ? 'Season' : 'Tournament') : 'Waiting for the host…', r.coach ? `You: ${r.coach.name}` : null, r.gone ? 'no longer shared' : null].filter(Boolean).join(' · '))),
      h('span.small.muted', 'Open →')))),
    h('p.small.muted', 'Everything received stays on this phone until you remove it. The host’s cloud copy is deleted 7 days after the season or tournament ends.'),
  );
}

// ---------------------------------------------------------------- season / tournament page

async function seasonPage(room, team) {
  const rec = await getRoom(room);
  if (!rec) { setHeader({ title: 'Shared', back: '#/view' }); return h('div.card.empty', 'This isn’t on this phone. Scan the host’s QR code to join.'); }
  if (!rec.coach && roomCoaches(rec).length) return coachPicker(rec);
  themeFor(rec, team);
  const root = h('div.viewer');
  live = { room, root, team, conn: 'connecting', kind: 'season', key: '' };
  setHeader({ title: titleOf(rec), back: '#/view', actions: [h('button.icon-btn', { type: 'button', 'aria-label': 'More', onclick: () => menu(room) }, '⋯')] });
  const me = live;
  const draw = async () => {
    if (live !== me) return;
    const cur = await getRoom(room);
    const t = cur?.tournamentId ? await tournamentData(cur.tournamentId) : null;
    if (live !== me) return;
    me.rec = cur;
    me.updaters = [];
    clear(root).append(seasonBody(cur, t));
    for (const u of me.updaters) u();
  };
  await draw();
  me.sub = follow(room, { onChange: draw, onState: (s) => { if (live === me) { me.conn = s; for (const u of me.updaters || []) u(); } } });
  me.timer = setInterval(() => { for (const u of me.updaters || []) u(); }, 1000);
  return root;
}

function seasonBody(rec, t) {
  if (!t) return h('div', statusLine(live), h('div.card.empty', live.conn === 'denied' ? 'This is no longer shared.' : 'Waiting for the host’s phone… Games appear here as soon as it uploads.'));
  const { games } = t.data;
  const tile = (g, i) => {
    const allowed = canEnter(rec, g);
    const roles = myRoles(rec, g);
    const started = g.status !== 'planned' && (t.eventsByGame[g.id] || []).length > 0;
    const sc = started ? computeStats(t.eventsByGame[g.id]).score : null;
    const button = !allowed ? h('span.small.muted', 'No role: ask the host')
      : !started ? h('a.btn.tile-btn', { href: `#/view/p/${rec.room}/${g.id}` }, 'Preview')
        : g.status === 'final' ? h('a.btn.tile-btn', { href: VIEW_SOURCE.gameHref(g.id) }, 'Report')
          : h('a.btn.primary.tile-btn', { href: `#/view/g/${rec.room}/${g.id}` }, 'Enter game');
    return h('div.list-item.game-row', { class: g.status === 'live' ? 'is-live' : '' },
      h('div.grow',
        h('div.pname', gameLabel(g, i)),
        h('div.psub', metaParts([gameTime(g.startTime) || 'No date yet', g.status === 'live' ? 'In progress' : g.status === 'final' ? 'Final' : null,
          sc ? `${sc.us}–${sc.them}` : null, roles.length ? `You: ${roles.join(' + ')}` : (roomCoaches(rec).length ? 'No role' : null)]))),
      button);
  };
  return h('div',
    statusLine(live),
    games.length ? h('div.list', games.map(tile)) : h('div.card.empty', 'No games yet.'),
    h('a.btn.block', { href: VIEW_SOURCE.tournamentHref(t.data.tournament.id), style: { marginTop: '12px' } }, `${t.data.tournament.kind === 'season' ? 'Season' : 'Tournament'} report`),
    h('p.small.muted', 'Games are listed by date. Preview shows the roster and planned lineups; Enter game opens a game in progress. Both need a role from the host.'),
  );
}

// ---------------------------------------------------------------- preview (before the game)

async function previewPage(room, gameId, team) {
  const rec = await getRoom(room);
  if (!rec) { setHeader({ title: 'Preview', back: '#/view' }); return h('div.card.empty', 'This isn’t on this phone. Scan the host’s QR code to join.'); }
  themeFor(rec, team);
  const root = h('div.viewer');
  live = { room, root, team, conn: 'connecting', kind: 'preview', key: '' };
  setHeader({ title: 'Preview', back: `#/view/s/${room}` });
  const me = live;
  const draw = async () => {
    if (live !== me) return;
    const cur = await getRoom(room);
    const t = cur?.tournamentId ? await tournamentData(cur.tournamentId) : null;
    if (live !== me) return;
    me.rec = cur;
    me.updaters = [];
    const game = t?.data.games.find((g) => g.id === gameId);
    if (game) setHeader({ title: gameLabel(game, game.viewIndex), back: `#/view/s/${room}` });
    clear(root).append(previewBody(cur, t, game));
    for (const u of me.updaters) u();
  };
  await draw();
  me.sub = follow(room, { onChange: draw, onState: (s) => { if (live === me) { me.conn = s; for (const u of me.updaters || []) u(); } } });
  me.timer = setInterval(() => { for (const u of me.updaters || []) u(); }, 1000);
  return root;
}

function previewBody(rec, t, game) {
  if (!game) return h('div', statusLine(live), h('div.card.empty', 'Waiting for the host’s phone…'));
  if (!canEnter(rec, game)) return h('div.card.empty', 'The host coach hasn’t given you a role for this game.');
  const { tournament, players, lineups } = t.data;
  const fs = tournament.formatSettings;
  const lookup = makeRosterLookup(t.data);
  const byId = new Map(players.map((p) => [p.id, p]));
  const who = (id) => (byId.has(id) ? `${jersey(byId.get(id))} ${displayName(byId.get(id))}` : 'open');
  const periods = Array.from({ length: fs.periods }, (_, i) => i + 1);
  const started = game.status !== 'planned' && (t.eventsByGame[game.id] || []).length > 0;
  const clockRole = myRoles(rec, game).includes('Clock');
  return h('div',
    statusLine(live),
    started || clockRole ? h('a.btn.primary.block', { href: `#/view/g/${rec.room}/${game.id}` }, started ? 'Enter game' : 'Open game screen (you run the clock)') : null,
    periods.map((p) => {
      const l = lineups[`${game.id}:${p}`];
      const planned = l && (l.goalieId || Object.keys(l.slots || {}).length);
      const slots = slotsFor(tournament.format, tournament.format === 'sixes' ? '3-2' : 'field', fs.playersOnField);
      return h('div',
        h('h3.section-title', `${periodShort(tournament, p)} starting lineup`),
        planned ? h('div.preview', [...slots, 'G'].map((x) => h('div.preview-row', h('b', x === 'G' ? 'Goalie' : x), h('span', who(x === 'G' ? l.goalieId : l.slots?.[x])))))
          : h('div.card.empty', 'No lineup planned yet.'));
    }),
    h('h3.section-title', 'Roster'),
    h('div.list', players.map((p) => h('div.list-item',
      h('div.grow', h('div.pname', `${jersey(p)} ${displayName(p)}`)),
      h('span.small.muted', lookup.isAvailable(game.id, p.id)
        ? periods.map((n) => `${periodShort(tournament, n)} ${lookup.posOf(game.id, p.id, n)}`).join(' · ')
        : 'Out')))),
    h('p.small.muted', 'View only. The host coach sets lineups and positions.'));
}

// ---------------------------------------------------------------- dashboard

async function dashboard(room, gameId, team) {
  const rec = await getRoom(room);
  if (!rec) { setHeader({ title: 'Game', back: '#/view' }); return h('div.card.empty', 'This isn’t on this phone. Scan the host’s QR code to join.'); }
  themeFor(rec, team);
  const root = h('div.viewer');
  live = { room, gameId, root, team, conn: 'connecting', data: null, key: '', title: '' };
  await reload();
  const me = live;
  me.sub = follow(room, {
    onChange: () => { if (live === me) reload(); },
    onState: (s) => { if (live === me) { me.conn = s; tick(); } },
  });
  me.timer = setInterval(tick, 500);
  const deviceId = await myDeviceId();
  me.presence = startPresence({
    cloud: viewerCloud(), room, key: rec.key,
    me: () => ({ coachId: me.rec?.coach?.id || null, name: me.rec?.coach?.name || 'Coach', deviceId, gameId }),
    onChange: (list) => { if (live === me) { me.here = list; tick(); } },
  });
  me.onVisible = () => { if (document.visibilityState === 'visible' && live === me) { keepAwake(me); tick(); } };
  document.addEventListener('visibilitychange', me.onVisible);
  keepAwake(me);
  return root;
}

// A coach's phone that locks stops saying it's here, so keep the screen on
// while a game is open (as the host's game screen does).
async function keepAwake(me) {
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (live === me) me.wakeLock = lock; else lock?.release().catch(() => {});
  } catch { /* not allowed on this phone */ }
}

async function reload() {
  const me = live;
  if (!me) return;
  const rec = await getRoom(me.room);
  const t = rec?.tournamentId ? await tournamentData(rec.tournamentId) : null;
  if (live !== me) return;
  me.rec = rec;
  me.data = t;
  me.game = t ? t.data.games.find((g) => g.id === me.gameId) : null;
  if (me.game) {
    me.raw = await gameRawEvents(me.gameId);
    if (live !== me) return;
    me.events = resolveEvents(me.raw);
    me.roles = gameRoleState(rec, me.game, me.raw);
    me.lookup = makeRosterLookup(t.data);
    me.goalies = designatedGoalies(me.gameId, t.data.lineups, me.events);
    me.byId = new Map(t.data.players.map((p) => [p.id, p]));
  }
  const title = me.game ? gameLabel(me.game, me.game.viewIndex) : 'Game';
  if (title !== me.title) {
    me.title = title;
    setHeader({ title, back: `#/view/s/${me.room}` });
  }
  me.key = '';
  tick();
}

function compute(now = Date.now()) {
  const me = live;
  const t = me.data;
  const fs = t.data.tournament.formatSettings;
  const clock = clockAt(me.events, { L: me.game.periodLengthSec, periods: fs.periods }, now);
  return computeGame({
    events: me.events, clock, players: t.data.players,
    isAvailableBase: (id) => me.lookup.isAvailable(me.game.id, id),
    designatedGoalies: me.goalies, owed: t.owed.before[me.game.id] || {}, settings: t.data.team.defaults,
  });
}

function tick() {
  const me = live;
  if (!me || !me.root) return;
  if (!me.game) {
    const k = `wait|${me.conn}`;
    if (k !== me.key) { me.key = k; me.updaters = []; clear(me.root).append(waiting(me)); }
    return;
  }
  if (!canEnter(me.rec, me.game)) {
    if (me.key !== 'noaccess') { me.key = 'noaccess'; me.updaters = []; clear(me.root).append(h('div.card.empty', 'The host coach hasn’t given you a role for this game.')); }
    return;
  }
  const s = compute();
  if (me.roles?.mine.has('Clock') && s.clock.phase === 'live' && s.clock.remaining <= 0 && !me.ending) {
    me.ending = true;
    record('clock', { type: 'periodEnd', period: s.clock.period, gameClock: 0 }).finally(() => { me.ending = false; });
  }
  const key = structureKey(s);
  if (key !== me.key) {
    me.key = key;
    me.updaters = [];
    clear(me.root).append(build(s));
  }
  for (const u of me.updaters) u(s);
}

function waiting(me) {
  return h('div',
    statusLine(me),
    h('div.card.empty', me.conn === 'denied'
      ? 'This is no longer shared (it expired or the host stopped sharing).'
      : 'Waiting for the host’s phone… The game appears here as soon as it uploads.'));
}

function structureKey(s) {
  const me = live;
  const flags = [...s.players.values()].map((p) => `${p.id}:${p.flag || ''}:${p.availableNow ? 1 : 0}`).join(',');
  const due = Object.entries(s.onField).map(([slot, id]) => `${slot}=${id}:${shiftColor(s.players.get(id)?.shiftLen || 0, me.data.data.team.defaults.rotation)}`).join(',');
  const pend = (me.rec?.pendingNotes || []).length;
  const here = Object.values(byCoach(me.here || [])).map((m) => `${m.coachId}${m.here ? 1 : 0}`).join();
  return [[...(me.roles?.mine || [])].join('+'), here, s.clock.phase, s.clock.period, s.clock.running, due, flags, me.events.length, pend, me.conn === 'denied'].join('|');
}

const periodLabel = (p) => periodShort(live.data.data.tournament, p);

function statusLine(me) {
  const text = h('span');
  const el = h('div.view-status.small', text,
    me.gameId ? h('button.here-link', { type: 'button', onclick: hereSheet }, 'Who’s here') : null);
  const update = () => {
    const last = me.rec?.lastAt || me.rec?.lastSeenAt;
    const ago = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : null;
    const when = ago == null ? '' : ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)} min ago` : new Date(last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const roles = me.game ? myRoles(me.rec, me.game) : [];
    const who = [me.rec?.coach?.name, me.game ? (roles.length ? roles.join(' + ') : 'Viewer') : null].filter(Boolean).join(' · ');
    const prefix = who ? `${who} · ` : '';
    el.className = `view-status small ${me.conn}`;
    text.textContent = me.conn === 'live' ? `${prefix}● Live${when ? ` · last update ${when}` : ''}`
      : me.conn === 'denied' ? `${prefix}No longer shared`
        : me.conn === 'connecting' ? `${prefix}Connecting…`
          : `${prefix}⚠ No signal — showing what arrived${when ? ` ${when}` : ''}`;
  };
  update();
  (me.updaters || (me.updaters = [])).push(update);
  return el;
}

function hereSheet() {
  const me = live;
  if (!me) return;
  const marks = byCoach(me.here || []);
  const others = roomCoaches(me.rec).filter((c) => c.id !== me.rec?.coach?.id && marks[c.id]);
  sheet('Who’s here', () => [
    others.length ? h('div.here-line', others.map((c) => {
      const roles = ['Stats', 'Clock'].filter((r) => me.roles?.holders[r] === c.id);
      return h(`span.here-chip${marks[c.id].here ? '.on' : ''}`, `${marks[c.id].here ? '● ' : '○ '}${c.name}${marks[c.id].host ? ' (host)' : ''}${roles.length ? ` (${roles.join(' + ')})` : ''}`);
    })) : h('p.muted.center', 'No other coaches are connected.'),
    h('p.small.muted.center', '● connected now · ○ not seen in the last minute'),
  ]);
}

function roleNote() {
  const me = live;
  const rs = me.roles;
  const coachName = (id) => roomCoaches(me.rec).find((c) => c.id === id)?.name || 'another coach';
  return h('div.roles-line',
    (rs?.movedAway || []).map((r) => h('div.banner.warn.role-banner', h('span', `${r} moved to ${coachName(rs.holders[r])}. This phone stopped recording ${r === 'Stats' ? 'stats' : 'the clock'}.`))));
}

// ---------------------------------------------------------------- recording (Stage 3)

const r1 = (x) => Math.round(x * 10) / 10;

async function record(kind, payload) {
  const me = live;
  const ev = await addCoachEvent(me.room, me.gameId, kind, payload);
  if (live === me) await reload();
  return ev;
}

const playLabel = (type) => {
  const fs = live.data.data.tournament.formatSettings;
  const k = KEY_PLAYS.find((x) => x.id === type);
  if (k) return fs.restartLabel === 'Draw' && k.drawLabel ? k.drawLabel : k.label;
  const custom = (live.data.data.team.defaults.customPlays || []).find((x) => x.id === type);
  return custom ? custom.label : { goal: 'Goal', assist: 'Assist', oppGoal: 'Opp goal' }[type] || type;
};

/** Pick a player: on-field tiles first, Other for the whole roster. */
function pickPlayer(title, s, { exclude = [], extra = null } = {}) {
  const me = live;
  return sheet(title, (close) => {
    const body = h('div.stack');
    const onField = Object.entries(s.onField).filter(([, id]) => id && !exclude.includes(id));
    const showField = () => body.replaceChildren(...[
      h('div.pick-grid', onField.map(([slot, id]) => h('button.pick-tile', { type: 'button', onclick: () => close(id) },
        h('span.pk-slot', slot === 'G' ? 'Goalie' : slot), h('span.pk-jersey', jersey(me.byId.get(id))), h('span.pk-name', displayName(me.byId.get(id) || {}))))),
      extra ? extra(close) : null,
      h('button.btn.block', { type: 'button', onclick: showAll }, 'Other (full roster)'),
    ].filter(Boolean));
    const showAll = () => body.replaceChildren(
      h('div.list', me.data.data.players.filter((p) => !exclude.includes(p.id)).map((p) => h('button.list-item', { type: 'button', onclick: () => close(p.id) },
        h('span.jersey', p.jersey || '–'), h('div.grow.pname', displayName(p))))),
      h('button.btn.block', { type: 'button', onclick: showField }, 'Back to the field'));
    showField();
    return body;
  }, { wide: true });
}

function stamp(s) {
  return { period: s.clock.period, gameClock: r1(Math.max(0, s.clock.remaining)), onField: Object.values(s.onField), batchId: uuid() };
}

async function goal() {
  const s = compute();
  if (s.clock.phase !== 'live') { toast('The period hasn’t started.'); return; }
  const st = stamp(s);
  const scorer = await pickPlayer('Goal: who scored?', s);
  if (!scorer) return;
  const g = await record('stat', { ...st, type: 'goal', playerId: scorer });
  const assister = await pickPlayer(`Goal by ${displayName(live.byId.get(scorer) || {})}: assist?`, s, {
    exclude: [scorer],
    extra: (close) => h('button.btn.primary.block', { type: 'button', onclick: () => close('none') }, 'No assist'),
  });
  if (assister && assister !== 'none') await record('stat', { ...st, type: 'assist', playerId: assister, linkedGoalId: g.id });
  const sc = computeStats(live.events).score;
  toast(`Goal ${displayName(live.byId.get(scorer) || {})}. ${sc.us}–${sc.them}`);
}

async function oppGoalHere() {
  const s = compute();
  if (s.clock.phase !== 'live') { toast('The period hasn’t started.'); return; }
  await record('stat', { ...stamp(s), type: 'oppGoal', playerId: null });
  const sc = computeStats(live.events).score;
  toast(`Opponent goal. ${sc.us}–${sc.them}`);
}

async function keyPlayHere(type) {
  const s = compute();
  if (s.clock.phase !== 'live') { toast('The period hasn’t started.'); return; }
  const st = stamp(s);
  const pid = type === 'save' && s.onField.G ? s.onField.G : await pickPlayer(`${playLabel(type)}: which player?`, s);
  if (!pid) return;
  await record('stat', { ...st, type, playerId: pid });
  toast(`${playLabel(type)}: ${displayName(live.byId.get(pid) || {})}`);
}

/** Undo this phone's last goal/play (or clock action). */
async function undoMine(kind) {
  const me = live;
  const dev = await myDeviceId();
  const mine = me.events.filter((e) => e.deviceId === dev && e.kind === kind);
  const batch = kind === 'stat' ? lastUndoable(mine) : mine.filter((e) => e.type !== 'shotReset').slice(-1);
  if (!batch.length) { toast('Nothing to undo.'); return; }
  for (const e of batch) await record('correction', { targetId: e.id, action: 'void', changes: {}, role: kind === 'stat' ? 'Stats' : 'Clock' });
  toast('Undone.');
}

function describeStat(e) {
  const n = (id) => (id ? `${jersey(live.byId.get(id))} ${displayName(live.byId.get(id) || {})}` : '');
  if (e.type === 'goal') {
    const a = live.events.find((x) => x.kind === 'stat' && x.type === 'assist' && x.linkedGoalId === e.id);
    return `Goal ${n(e.playerId)}${a ? ` (assist ${n(a.playerId)})` : ''}`;
  }
  if (e.type === 'oppGoal') return 'Opponent goal';
  return `${playLabel(e.type)} ${n(e.playerId)}`;
}

function statsPanel(s) {
  const me = live;
  const defaults = me.data.data.team.defaults;
  const order = [...KEY_PLAYS.map((k) => k.id), ...(defaults.customPlays || []).map((x) => x.id)];
  const shown = order.filter((id) => (defaults.keyPlays || []).includes(id));
  const recent = me.events.filter((e) => e.kind === 'stat' && e.type !== 'assist').slice(-4).reverse();
  return h('div.card.stack.role-panel',
    h('h3', 'Stats'),
    h('div.action-row',
      h('button.btn.opp-btn', { type: 'button', onclick: oppGoalHere }, 'Opp goal'),
      h('button.goal-btn', { type: 'button', onclick: goal }, 'GOAL'),
      h('button.undo-btn', { type: 'button', onclick: () => undoMine('stat'), 'aria-label': 'Undo this phone’s last goal or play' }, h('span', '↶'), h('span', 'Undo'))),
    shown.length ? h('div.play-row', shown.map((id) => h('button.play-btn', { type: 'button', onclick: () => keyPlayHere(id) }, playLabel(id)))) : null,
    recent.length ? h('div.list', recent.map((e) => h('div.list-item',
      h('span.mono.log-time', `${periodLabel(e.period)} ${mmss(e.gameClock)}`), h('div.grow', describeStat(e))))) : null);
}

function clockSheetHere() {
  const s = compute();
  if (s.clock.phase !== 'live') return;
  const L = live.game.periodLengthSec;
  return sheet('Game clock', (close) => {
    const input = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', placeholder: mmss(Math.ceil(s.clock.remaining)), 'data-noautofocus': '' });
    const set = async (v) => {
      const st = compute();
      await record('clock', { type: 'sync', period: st.clock.period, gameClock: r1(Math.max(0, Math.min(L, v))) });
      close();
    };
    return [
      h('p.small.muted', 'Keep the app in step with the horn. Every phone follows this clock.'),
      h('div.row',
        h('button.btn.grow', { type: 'button', onclick: () => set(compute().clock.remaining + 5) }, '+5 s'),
        h('button.btn.grow', { type: 'button', onclick: () => set(compute().clock.remaining - 5) }, '−5 s')),
      field('Or type the exact time on the scoreboard', input),
      h('button.btn.primary.block', { type: 'button', onclick: () => { const v = parseMmss(input.value); if (Number.isFinite(v)) set(v); else input.focus(); } }, 'Set clock'),
      h('button.btn.danger.block', {
        type: 'button',
        onclick: async () => {
          const st = compute();
          await record('clock', { type: 'sync', period: st.clock.period, gameClock: 0 });
          await record('clock', { type: 'periodEnd', period: st.clock.period, gameClock: 0 });
          close();
        },
      }, `End ${periodLabel(s.clock.period)} now`),
    ];
  });
}

function clockPanel(s) {
  const me = live;
  const fs = me.data.data.tournament.formatSettings;
  const ph = s.clock.phase;
  const L = me.game.periodLengthSec;
  const next = ph === 'pre' ? 1 : (s.clock.period || 0) + 1;
  const parts = [h('h3', 'Clock')];
  if (ph === 'pre' || ph === 'break') {
    parts.push(h('button.btn.primary.block.go-big', {
      type: 'button',
      onclick: async () => { await record('clock', { type: 'periodStart', period: next, gameClock: L, batchId: uuid() }); toast(`${periodLabel(next)} started.`); },
    }, `Start ${periodLabel(next)} at the horn`),
    h('p.small.muted.center', { style: { margin: 0 } }, 'Tap the moment the game clock starts. The host phone puts the planned lineup on the field.'));
  }
  if (ph === 'live') {
    parts.push(h('div.row',
      h('button.btn.grow', { type: 'button', onclick: clockSheetHere }, 'Adjust clock'),
      fs.clockMode === 'stop' ? h('button.btn.grow', {
        type: 'button', class: s.clock.running ? 'danger' : 'primary',
        onclick: async () => { const st = compute(); await record('clock', { type: st.clock.running ? 'stop' : 'start', period: st.clock.period, gameClock: r1(st.clock.remaining) }); },
      }, s.clock.running ? 'Stop' : 'Start') : null,
      h('button.undo-btn', { type: 'button', onclick: () => undoMine('clock'), 'aria-label': 'Undo this phone’s last clock action' }, h('span', '↶'), h('span', 'Undo'))));
    if (fs.shotClockOn) {
      const digits = h('span.shot-digits');
      const btn = h('button.shot-big.shot-wide', { type: 'button', 'aria-label': 'Shot clock. Press to reset.' }, h('span.shot-label', 'Shot ⟲'), digits);
      me.updaters.push((st) => {
        if (!st) return;
        const len = fs.shotClockSec;
        const left = st.clock.shotT == null ? len : Math.max(0, len - (st.clock.T - st.clock.shotT));
        digits.textContent = String(Math.ceil(left));
        btn.classList.toggle('warn', left <= 10 && left > 5);
        btn.classList.toggle('bad', left <= 5 && left > 0);
        btn.classList.toggle('expired', st.clock.shotT != null && left <= 0);
      });
      btn.addEventListener('pointerdown', async (e) => {
        e.preventDefault();
        const st = compute();
        if (st.clock.phase !== 'live') return;
        btn.classList.add('flash'); setTimeout(() => btn.classList.remove('flash'), 250);
        await record('clock', { type: 'shotReset', period: st.clock.period, gameClock: r1(st.clock.remaining) });
      });
      parts.push(btn);
    }
  }
  return h('div.card.stack.role-panel', parts);
}

function build(s) {
  const me = live;
  const t = me.data;
  const tour = t.data.tournament;
  const fs = tour.formatSettings;
  const sc = computeStats(me.events).score;
  const ph = s.clock.phase;
  const clockEl = h('div.big-clock.view-clock');
  me.updaters.push((st) => {
    if (!st) return;
    clockEl.textContent = ph === 'pre' ? mmss(me.game.periodLengthSec) : mmss(Math.ceil(st.clock.remaining));
    clockEl.classList.toggle('stopped', st.clock.phase === 'live' && !st.clock.running);
  });
  const header = h('div.clockbar',
    h('div.cb-left', h('div.cb-period', ph === 'final' ? 'Final' : periodLabel(s.clock.period || 1)), h('div.cb-score', `${sc.us}–${sc.them}`)),
    clockEl,
    h('div.cb-right'));
  const links = h('div.view-links',
    h('a.btn', { href: VIEW_SOURCE.gameHref(me.game.id) }, 'Game report'),
    h('a.btn', { href: `#/view/s/${me.room}` }, tour.kind === 'season' ? 'Season' : 'Tournament'));

  const clockP = me.roles?.mine.has('Clock') && ph !== 'final' ? clockPanel(s) : null;
  const statsP = me.roles?.mine.has('Stats') && ph === 'live' ? statsPanel(s) : null;
  if (clockP) {
    // The Clock phone: tap the big clock to adjust it.
    clockEl.classList.add('tappable');
    clockEl.addEventListener('click', clockSheetHere);
  }
  if (ph === 'pre') {
    return h('div', header, statusLine(me), roleNote(), clockP, clockP ? null : h('div.card.empty', 'The game hasn’t started yet.'), notesCard(), links);
  }
  if (ph === 'final') {
    return h('div', header, statusLine(me),
      h('div.card.center.score-card', h('div.small.muted', 'Final'), h('div.final-score', `${sc.us}–${sc.them}`),
        h('div.small.muted', Array.from({ length: fs.periods }, (_, i) => `${periodLabel(i + 1)} ${sc.byPeriod[i + 1]?.us || 0}–${sc.byPeriod[i + 1]?.them || 0}`).join(', '))),
      behindList(s), notesCard(), links);
  }

  const slots = slotsFor(tour.format, tour.format === 'sixes' ? '3-2' : 'field', fs.playersOnField);
  const rows = ['A', 'M', 'D', 'F'].map((g) => slots.filter((x) => slotGroup(x) === g)).filter((r) => r.length);
  const breakNote = ph === 'break' ? h('div.card.center', h('strong', `End of ${periodLabel(s.clock.period)}`), h('div.small.muted', 'Waiting for the next period to start.')) : null;
  return h('div',
    header,
    statusLine(me),
    roleNote(),
    clockP,
    statsP,
    clockP && ph === 'break' ? null : breakNote,
    ph === 'live' ? h('div.field-area', rows.map((r) => h('div.field-row', r.map((slot) => tile(slot, s.onField[slot])))),
      h('div.field-row', tile('G', s.onField.G))) : null,
    ph === 'live' ? breakList(s) : null,
    behindList(s),
    ph === 'live' ? nextUpList(s) : null,
    notesCard(),
    links,
  );
}

function name(id) {
  const p = live.byId.get(id);
  return p ? `${jersey(p)} ${displayName(p)}` : 'Player';
}

function tile(slot, id) {
  const me = live;
  const p = id ? me.byId.get(id) : null;
  if (!id) return h('div.ftile.empty', h('span.ft-slot', slot === 'G' ? 'Goalie' : slot), h('span.ft-open', 'Empty'));
  const timer = h('span.ft-timer');
  const total = h('span.ft-total');
  const el = h('div.ftile', { class: slot === 'G' ? 'goalie' : '' },
    h('span.ft-top', h('span.ft-slot', slot)),
    h('span.ft-jersey', jersey(p)),
    h('span.ft-name', p ? displayName(p) : 'Player'),
    timer,
    h('span.ft-sub', total));
  me.updaters.push((s) => {
    const pt = s?.players.get(id);
    if (!pt) return;
    timer.textContent = mmss(pt.shiftLen);
    const col = slot === 'G' ? 'goalie' : shiftColor(pt.shiftLen, me.data.data.team.defaults.rotation);
    timer.className = `ft-timer ${col}`;
    el.classList.toggle('overdue', col === 'red');
    total.textContent = `${mmss(pt.fieldNow + pt.goalieNow)} total`;
  });
  return el;
}

/** On the field past the red mark: needs a break. */
function breakList(s) {
  const rot = live.data.data.team.defaults.rotation;
  const due = Object.entries(s.onField).filter(([slot, id]) => slot !== 'G' && (s.players.get(id)?.shiftLen || 0) >= rot.redSec);
  if (!due.length) return null;
  return h('div.card.view-flags',
    h('h3', 'Needs a break'),
    due.map(([slot, id]) => {
      const len = h('span.mono');
      live.updaters.push((st) => { if (st) len.textContent = mmss(st.players.get(id)?.shiftLen || 0); });
      return h('div.view-flag.red', h('span', `${name(id)} (${slot})`), len);
    }));
}

/** Behind on playing time (amber/red), furthest behind first. */
function behindList(s) {
  const list = [...s.players.values()].filter((p) => p.flag === 'red' || p.flag === 'amber').sort((a, b) => b.deficit - a.deficit);
  return h('div.card.view-flags',
    h('h3', 'Behind on time'),
    list.length ? list.map((p) => {
      const gap = h('span.mono');
      live.updaters.push((st) => { const q = st?.players.get(p.id); if (q) gap.textContent = `−${mmss(Math.max(0, q.deficit))}`; });
      return h(`div.view-flag.${p.flag}`, h('span', `${name(p.id)}${p.flag === 'red' ? ' · well behind' : ''}`), gap);
    }) : h('p.small.muted', 'Nobody is behind right now.'));
}

function nextUpList(s) {
  const me = live;
  const on = new Set(Object.values(s.onField));
  const bench = me.data.data.players.filter((p) => !on.has(p.id) && s.players.get(p.id)?.availableNow).map((p) => p.id);
  const posOf = (id) => me.lookup.posOf(me.game.id, id, s.clock.period || 1);
  const pairs = nextUp(s, { benchIds: bench, posOf, rotation: me.data.data.team.defaults.rotation, max: 3 });
  return h('div.nextup', h('span.nu-label', 'Next up'),
    pairs.length ? pairs.map((p) => h('span.nu-chip', h('span.in', name(p.in)), ' for ', h('span.out', name(p.out))))
      : h('span.small.muted', 'Nobody is due yet.'),
    h('span.small.muted', { style: { width: '100%' } }, 'Suggestions only. The host coach makes the subs.'));
}

/** The latest notes, and Add note (any coach with a role in this game). */
function notesCard() {
  const me = live;
  const pending = new Set((me.rec?.pendingNotes || []).map((n) => n.id));
  const notes = notesOf(me.events).map((n) => (pending.has(n.id) ? { ...n, pending: true } : n));
  const tour = me.data.data.tournament;
  return h('div.card.stack.view-notes',
    h('div.row.between', h('h3', `Game notes${notes.length ? ` · ${notes.length}` : ''}`),
      h('button.btn.primary', { type: 'button', onclick: () => openViewerNotes() }, 'Add note')),
    notesList(notes.slice(-3).reverse(), tour, { empty: 'No notes yet. Anything you add is shared with every coach on this game.' }),
    notes.length > 3 ? h('button.btn.block', { type: 'button', onclick: () => openViewerNotes() }, `All ${notes.length} notes`) : null);
}

async function openViewerNotes() {
  const me = live;
  if (!me?.rec || !me.game) return;
  const { room, gameId } = me;
  const tour = me.data.data.tournament;
  await notesSheet({
    tournament: tour,
    author: me.rec.coach?.name || '',
    lockAuthor: true,
    load: async () => {
      const rec = await getRoom(room);
      const pending = new Set((rec?.pendingNotes || []).map((n) => n.id));
      return notesOf(await gameResolvedEvents(gameId)).map((n) => (pending.has(n.id) ? { ...n, pending: true } : n));
    },
    add: async (text) => {
      const at = nowInGame(await gameResolvedEvents(gameId), me.game, tour.formatSettings.periods);
      await addViewerNote(room, gameId, { text, author: me.rec.coach?.name || '', ...at });
    },
  });
  if (live === me) reload();
}

async function menu(room) {
  const ok = await confirmSheet('Remove from this phone?', 'Deletes this season or tournament from this phone only. You can scan the QR code again to rejoin while it is still shared.', { ok: 'Remove', danger: true });
  if (!ok) return;
  cleanup();
  await forgetRoom(room);
  toast('Removed from this phone.');
  go('#/view');
}

// ---------------------------------------------------------------- router entry

export async function render({ params, team }) {
  cleanup();
  const [kind, id, sub] = params;
  if (kind === 's' && id) return seasonPage(id, team);
  if (kind === 'g' && id && sub) return dashboard(id, sub, team);
  if (kind === 'p' && id && sub) return previewPage(id, sub, team);
  if (kind === 'r' && id) {
    themeFor((await getRooms()).find((r) => r.games?.[id]), team);
    return gameView(id, sub, VIEW_SOURCE);
  }
  if (kind === 't' && id) {
    themeFor((await getRooms()).find((r) => r.tournamentId === id), team);
    return tournamentView(id, sub, VIEW_SOURCE);
  }
  return listView();
}
