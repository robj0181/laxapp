// Viewer screens (read-only): join a shared game from its QR link, the list
// of games shared with this phone, the live dashboard and the reports.
//   #/join/{room}/{key}/{payload}   from the QR code
//   #/view                          games shared with this phone
//   #/view/g/{room}                 live dashboard
//   #/view/r/{gameId}/{tab}         game report
//   #/view/t/{tournamentId}/{tab}   tournament report
import { h, clear, setHeader, toast, confirmSheet } from '../ui.js';
import { applyTheme } from '../theme.js';
import { mmss } from '../format.js';
import { unpackJson } from '../crypto.js';
import { cloudConfig } from '../cloud-config.js';
import { clockAt, computeGame, computeStats, designatedGoalies, shiftColor, nextUp } from '../engine.js';
import { makeRosterLookup, slotsFor, slotGroup } from '../lineup.js';
import { displayName, periodShort } from '../data.js';
import {
  joinRoom, getRoom, getRooms, updateRoom, forgetRoom, follow, tournamentData, roomTeam, VIEW_SOURCE,
  addViewerNote, roomResolvedEvents,
} from '../viewer.js';
import { notesSheet, notesList, notesOf, nowInGame } from './notes.js';
import { tournamentView, gameView } from './reports.js';
import { jersey, gameLabel } from './common.js';
import { go } from '../app.js';

let live = null; // dashboard state while it is open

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

// ---------------------------------------------------------------- join

export async function renderJoin({ params, team }) {
  cleanup();
  setHeader({ title: 'Join game', back: '#/view' });
  const [room, key, packed] = params;
  if (!room || !key || !packed) return h('div.card.empty', 'This link is incomplete. Scan the QR code on the host’s phone again.');
  let payload;
  try {
    payload = await unpackJson(decodeURIComponent(packed));
  } catch (err) {
    return h('div.errbox', `This link couldn’t be read: ${err.message || err}`);
  }
  const rec = await joinRoom({ room, key, payload });
  // Take the key out of the address bar now that it is stored on this phone.
  history.replaceState(null, '', `${location.pathname}#/view/g/${room}`);
  themeFor(rec, team);
  if (!cloudConfig()) return h('div.errbox', 'This copy of the app isn’t set up for multi-phone games.');
  return coachPicker(rec);
}

function coachPicker(rec) {
  const coaches = rec.payload?.coaches || [];
  const pick = async (name) => {
    await updateRoom(rec.room, (cur) => ({ ...cur, coach: name }));
    go(`#/view/g/${rec.room}`);
  };
  if (!coaches.length) { setTimeout(() => pick(null), 0); return h('div.card.empty', 'Opening the game…'); }
  setHeader({ title: 'Who’s watching?', back: '#/view' });
  return h('div',
    h('div.card.stack',
      h('h3', [rec.payload.team, rec.payload.tournament].filter(Boolean).join(' · ') || 'Shared game'),
      h('p.small.muted', 'Pick your name. You are joining as a Viewer: you see the game live, but can’t change anything.')),
    h('div.list', coaches.map((name) => h('button.list-item', { type: 'button', onclick: () => pick(name) },
      h('div.grow', h('div.pname', name)), h('span.small.muted', 'Viewer')))),
    h('button.btn.block', { type: 'button', style: { marginTop: '12px' }, onclick: () => pick(null) }, 'Not on the list'),
  );
}

// ---------------------------------------------------------------- list

async function listView() {
  setHeader({ title: 'Shared with me', back: '#/' });
  const rooms = (await getRooms()).sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
  if (!rooms.length) {
    return h('div.card.empty', 'No shared games yet. To watch a game, scan the QR code on the host coach’s phone with the iPhone Camera.');
  }
  const tournaments = new Map();
  for (const r of rooms) if (r.tournamentId && !tournaments.has(r.tournamentId)) tournaments.set(r.tournamentId, r);
  return h('div',
    h('div.list', rooms.map((r) => h('a.list-item', { href: `#/view/g/${r.room}` },
      h('div.grow',
        h('div.pname', r.ctx ? gameLabel({ opponent: r.payload?.opponent }, r.ctx.game.index) : 'Waiting for the host…'),
        h('div.psub', [r.payload?.team, r.payload?.tournament, r.gone ? 'no longer shared' : null].filter(Boolean).join(' · '))),
      h('span.small.muted', 'Open →')))),
    tournaments.size ? h('h3.section-title', 'Season and tournament reports') : null,
    tournaments.size ? h('div.list', [...tournaments.values()].map((r) => h('a.list-item', { href: `#/view/t/${r.tournamentId}` },
      h('div.grow', h('div.pname', r.payload?.tournament || 'Tournament'), h('div.psub', 'Games shared with this phone only')),
      h('span.small.muted', 'Open →')))) : null,
    h('p.small.muted', 'Shared games stay on this phone until you remove them. The host’s cloud copy is deleted 7 days after the tournament.'),
  );
}

// ---------------------------------------------------------------- dashboard

async function dashboard(room, team) {
  const rec = await getRoom(room);
  if (!rec) {
    setHeader({ title: 'Game', back: '#/view' });
    return h('div.card.empty', 'This game isn’t on this phone. Scan the host’s QR code to join.');
  }
  themeFor(rec, team);
  const root = h('div.viewer');
  live = { room, root, team, conn: 'connecting', data: null, key: '' };
  header(rec);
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

function header(rec) {
  const title = rec.ctx ? gameLabel({ opponent: rec.payload?.opponent }, rec.ctx.game.index) : 'Shared game';
  if (live) live.title = title;
  setHeader({ title, back: '#/view', actions: [h('button.icon-btn', { type: 'button', 'aria-label': 'More', onclick: () => menu(rec.room) }, '⋯')] });
}

async function reload() {
  const me = live;
  if (!me) return;
  const rec = await getRoom(me.room);
  const t = rec?.ctx ? await tournamentData(rec.ctx.tournamentId) : null;
  if (live !== me) return;
  if (rec && me.title === 'Shared game' && rec.ctx) header(rec);
  me.rec = rec;
  me.data = t;
  if (t) {
    const gid = rec.ctx.game.id;
    me.game = t.data.games.find((g) => g.id === gid);
    me.events = t.eventsByGame[gid] || [];
    me.lookup = makeRosterLookup(t.data);
    me.goalies = designatedGoalies(gid, t.data.lineups, me.events);
    me.byId = new Map(t.data.players.map((p) => [p.id, p]));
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
  if (!me) return;
  if (!me.data || !me.game) {
    const k = `wait|${me.conn}`;
    if (k !== me.key) { me.key = k; clear(me.root).append(waiting(me)); }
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
      ? 'This game is no longer shared (it expired or the host removed the cloud copy).'
      : 'Waiting for the host’s phone… The game appears here as soon as it uploads.'));
}

function structureKey(s) {
  const me = live;
  const flags = [...s.players.values()].map((p) => `${p.id}:${p.flag || ''}:${p.availableNow ? 1 : 0}`).join(',');
  const due = Object.entries(s.onField).map(([slot, id]) => `${slot}=${id}:${shiftColor(s.players.get(id)?.shiftLen || 0, me.data.data.team.defaults.rotation)}`).join(',');
  return [s.clock.phase, s.clock.period, s.clock.running, due, flags, me.events.length, me.conn === 'denied'].join('|');
}

const periodLabel = (p) => periodShort(live.data.data.tournament, p);

function statusLine(me) {
  const el = h('div.view-status.small');
  const update = () => {
    const last = me.rec?.lastAt || me.rec?.lastSeenAt;
    const ago = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : null;
    const when = ago == null ? '' : ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)} min ago` : new Date(last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const coach = me.rec?.coach ? `${me.rec.coach} · ` : '';
    el.className = `view-status small ${me.conn}`;
    el.textContent = me.conn === 'live' ? `${coach}Viewer · ● Live${when ? ` · last update ${when}` : ''}`
      : me.conn === 'denied' ? `${coach}Viewer · No longer shared`
        : me.conn === 'connecting' ? `${coach}Viewer · Connecting…`
          : `${coach}Viewer · ⚠ No signal — showing what arrived${when ? ` ${when}` : ''}`;
  };
  update();
  (me.updaters || (me.updaters = [])).push(update);
  return el;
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
    clockEl.textContent = ph === 'pre' ? mmss(me.game.periodLengthSec) : mmss(Math.ceil(st.clock.remaining));
    clockEl.classList.toggle('stopped', st.clock.phase === 'live' && !st.clock.running);
  });
  const header = h('div.clockbar',
    h('div.cb-left', h('div.cb-period', ph === 'final' ? 'Final' : periodLabel(s.clock.period || 1)), h('div.cb-score', `${sc.us}–${sc.them}`)),
    clockEl,
    h('div.cb-right'));
  const links = h('div.view-links',
    h('a.btn', { href: VIEW_SOURCE.gameHref(me.game.id) }, 'Game report'),
    h('a.btn', { href: VIEW_SOURCE.tournamentHref(tour.id) }, tour.kind === 'season' ? 'Season' : 'Tournament'));

  if (ph === 'pre') {
    return h('div', header, statusLine(me), h('div.card.empty', 'The game hasn’t started yet.'), notesCard(), links);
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
    const pt = s.players.get(id);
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
      live.updaters.push((st) => { len.textContent = mmss(st.players.get(id)?.shiftLen || 0); });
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
      live.updaters.push((st) => { const q = st.players.get(p.id); gap.textContent = q ? `−${mmss(Math.max(0, q.deficit))}` : ''; });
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

/** The latest notes, and Add note (any coach, including viewers). */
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
  if (!me?.rec) return;
  const room = me.room;
  const tour = me.data.data.tournament;
  await notesSheet({
    tournament: tour,
    author: me.rec.coach || '',
    lockAuthor: true,
    load: async () => {
      const rec = await getRoom(room);
      const pending = new Set((rec?.pendingNotes || []).map((n) => n.id));
      return notesOf(await roomResolvedEvents(room)).map((n) => (pending.has(n.id) ? { ...n, pending: true } : n));
    },
    add: async (text) => {
      const at = nowInGame(await roomResolvedEvents(room), me.game, tour.formatSettings.periods);
      await addViewerNote(room, { text, author: me.rec.coach || '', ...at });
    },
  });
  if (live === me) reload();
}

async function menu(room) {
  const ok = await confirmSheet('Remove this game?', 'It is deleted from this phone only. You can scan the QR code again to rejoin while the game is still shared.', { ok: 'Remove', danger: true });
  if (!ok) return;
  cleanup();
  await forgetRoom(room);
  toast('Removed from this phone.');
  go('#/view');
}

// ---------------------------------------------------------------- router entry

export async function render({ params, team }) {
  cleanup();
  const [kind, id, tab] = params;
  let rec = null;
  if (kind === 'g' && id) return dashboard(id, team);
  if (kind === 'r' && id) {
    rec = (await getRooms()).find((r) => r.ctx && r.ctx.game.id === id);
    themeFor(rec, team);
    return gameView(id, tab, VIEW_SOURCE);
  }
  if (kind === 't' && id) {
    rec = (await getRooms()).find((r) => r.ctx && r.ctx.tournamentId === id);
    themeFor(rec, team);
    return tournamentView(id, tab, VIEW_SOURCE);
  }
  return listView();
}
