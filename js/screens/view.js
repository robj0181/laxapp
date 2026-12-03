// Coach phones following a shared season or tournament (Stage 2: read-only,
// plus notes). One QR scan covers every game of the season/tournament.
//   #/join/{room}/{key}/{payload}   from the QR code
//   #/view                          seasons/tournaments shared with this phone
//   #/view/s/{room}                 its games (by date): Enter game / Report
//   #/view/g/{room}/{gameId}        live dashboard for one game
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
  VIEW_SOURCE, addViewerNote, gameResolvedEvents,
} from '../viewer.js';
import { notesSheet, notesList, notesOf, nowInGame } from './notes.js';
import { tournamentView, gameView } from './reports.js';
import { jersey, gameLabel } from './common.js';
import { go } from '../app.js';

let live = null; // the open season page or dashboard

export function cleanup() {
  if (!live) return;
  clearInterval(live.timer);
  live.sub?.stop();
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
    h('p.small.muted', 'Everything received stays on this phone until you remove it. The host’s cloud copy of each game is deleted 7 days after the game.'),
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
  me.onVisible = () => { if (document.visibilityState === 'visible' && live === me) me.sub.kick(); };
  document.addEventListener('visibilitychange', me.onVisible);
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
    const button = !started ? null
      : !allowed ? h('span.small.muted', 'No access')
        : g.status === 'final' ? h('a.btn.tile-btn', { href: VIEW_SOURCE.gameHref(g.id) }, 'Report')
          : h('a.btn.primary.tile-btn', { href: `#/view/g/${rec.room}/${g.id}` }, 'Enter game');
    return h('div.list-item.game-row', { class: g.status === 'live' ? 'is-live' : '' },
      h('div.grow',
        h('div.pname', gameLabel(g, i)),
        h('div.psub', [gameTime(g.startTime) || 'No date yet', g.status === 'live' ? 'In progress' : g.status === 'final' ? 'Final' : null,
          sc ? `${sc.us}–${sc.them}` : null, roles.length ? `You: ${roles.join(' + ')}` : (roomCoaches(rec).length ? 'No role' : null)].filter(Boolean).join(' · '))),
      button);
  };
  return h('div',
    statusLine(live),
    games.length ? h('div.list', games.map(tile)) : h('div.card.empty', 'No games yet.'),
    h('a.btn.block', { href: VIEW_SOURCE.tournamentHref(t.data.tournament.id), style: { marginTop: '12px' } }, `${t.data.tournament.kind === 'season' ? 'Season' : 'Tournament'} report`),
    h('p.small.muted', 'Games are listed by date. Enter game opens the live view for games that have started and that you have a role in.'),
  );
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
  me.onVisible = () => { if (document.visibilityState === 'visible' && live === me) { me.sub.kick(); tick(); } };
  document.addEventListener('visibilitychange', me.onVisible);
  return root;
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
    me.events = t.eventsByGame[me.gameId] || [];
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
  return [s.clock.phase, s.clock.period, s.clock.running, due, flags, me.events.length, pend, me.conn === 'denied'].join('|');
}

const periodLabel = (p) => periodShort(live.data.data.tournament, p);

function statusLine(me) {
  const el = h('div.view-status.small');
  const update = () => {
    const last = me.rec?.lastAt || me.rec?.lastSeenAt;
    const ago = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : null;
    const when = ago == null ? '' : ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)} min ago` : new Date(last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const roles = me.game ? myRoles(me.rec, me.game) : [];
    const who = [me.rec?.coach?.name, me.game ? (roles.length ? roles.join(' + ') : 'Viewer') : null].filter(Boolean).join(' · ');
    const prefix = who ? `${who} · ` : '';
    el.className = `view-status small ${me.conn}`;
    el.textContent = me.conn === 'live' ? `${prefix}● Live${when ? ` · last update ${when}` : ''}`
      : me.conn === 'denied' ? `${prefix}No longer shared`
        : me.conn === 'connecting' ? `${prefix}Connecting…`
          : `${prefix}⚠ No signal — showing what arrived${when ? ` ${when}` : ''}`;
  };
  update();
  (me.updaters || (me.updaters = [])).push(update);
  return el;
}

function roleNote() {
  const roles = myRoles(live.rec, live.game);
  const active = roles.filter((r) => r !== 'Viewer');
  if (!active.length) return null;
  return h('p.small.muted.center', `Your role this game: ${roles.join(' + ')}. Recording from this phone comes in a later update; for now the host phone records everything.`);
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

  if (ph === 'pre') {
    return h('div', header, statusLine(me), roleNote(), h('div.card.empty', 'The game hasn’t started yet.'), notesCard(), links);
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
    breakNote,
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
