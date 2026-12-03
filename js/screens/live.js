// Live Game screen (single phone holds every role).
// Everything shown is computed from the event log by js/engine.js; the screen
// only writes events. Timers update in place 4 times a second; the layout is
// rebuilt only when something structural changes, so taps aren't lost.
import { h, clear, setHeader, field, segmented, sheet, confirmSheet, toast } from '../ui.js';
import {
  loadTournament, saveGame, displayName, periodShort, getQueue, addQueued, saveQueued, deleteQueued, clearQueue, saveLineup,
} from '../data.js';
import { get as dbGet } from '../db.js';
import { appendEvent, amendEvent, voidEvent, getGameEvents, resolveEvents } from '../events.js';
import { clockAt, computeGame, shiftColor, benchOrder, nextUp, lastUndoable, computeStats, designatedGoalies } from '../engine.js';
import { KEY_PLAYS } from '../defaults.js';
import { tournamentOwed } from '../owed.js';
import {
  makeRosterLookup, slotsFor, slotGroup, slotFits, normalizeLineup, lineGroups, planLineups, tournamentColumns,
  assignPlayer, removePlayer,
} from '../lineup.js';
import { mmss, parseMmss } from '../format.js';
import { uuid } from '../ids.js';
import { go } from '../app.js';
import { jersey, gameLabel, posBadge, playerPickerSheet, confirmAndResetGame } from './common.js';
import { openShareSheet, syncIcon } from './sharing.js';
import { hostNotes } from './notes.js';
import { getShare, syncConfigured, presenceFor, setHereGame } from '../share.js';
import { getMeta } from '../db.js';
import { gameRoles, roleHolders, roleMovedAt } from '../roles.js';
import { fillStartingLineup } from '../gameops.js';

let ctx = null;

export function cleanup() {
  if (!ctx) return;
  clearInterval(ctx.timer);
  if (ctx.onRemote) { window.removeEventListener('lax:event', ctx.onRemote); window.removeEventListener('lax:presence', ctx.onPresence); }
  setHereGame(null);
  document.removeEventListener('visibilitychange', ctx.onVisible);
  if (ctx.wakeLock) ctx.wakeLock.release().catch(() => {});
  ctx = null;
}

export async function render({ params }) {
  cleanup();
  const game = await dbGet('games', params[0]);
  if (!game) {
    setHeader({ title: 'Game', back: '#/tournaments' });
    return h('div.card.empty', 'This game no longer exists.');
  }
  const data = await loadTournament(game.tournamentId);
  const { tournament, games, players, team } = data;
  const gi = games.findIndex((g) => g.id === game.id);
  const lookup = makeRosterLookup(data);
  const fs = tournament.formatSettings;
  const root = h('div.live');
  ctx = {
    game, data, tournament, players, team, gi, lookup, fs, root,
    L: game.periodLengthSec, periods: fs.periods,
    byId: new Map(players.map((p) => [p.id, p])),
    posOf: (id) => lookup.posOf(game.id, id, 1),
    selected: null,
    updaters: [],
    lastBuild: 0,
    lastTouch: 0,
    structKey: '',
    // Shown at the start of every game; Hide applies to this game only.
    shotHidden: readPref(`shotHidden:${game.id}`, false),
    keyPlaysHidden: readPref('keyPlaysHidden', false),
  };
  setHeader({
    title: gameLabel(game, gi),
    back: `#/g/${game.id}`,
    actions: [
      h('button.btn.notes-btn', { type: 'button', onclick: () => hostNotes(game.id, { team, tournament }) }, 'Notes'),
      h('button.icon-btn', { type: 'button', 'aria-label': 'More', onclick: menu }, '⋯'),
    ],
  });
  root.addEventListener('pointerdown', () => { if (ctx) ctx.lastTouch = Date.now(); }, true);
  ctx.owed = (await tournamentOwed(data)).before[game.id] || {};
  ctx.shared = !!(await getShare(game.tournamentId));
  ctx.myCoachId = await getMeta('myCoachId', null);
  if (ctx.shared) {
    setHereGame(game.id);
    const me = ctx;
    // Events from other phones (Stats, Clock, notes) and who's connected.
    let t = null;
    me.onRemote = (e) => { if (ctx === me && e.detail?.gameId === me.game.id) { clearTimeout(t); t = setTimeout(() => reload({ fromRemote: true }), 120); } };
    me.onPresence = (e) => { if (ctx === me && e.detail?.tournamentId === me.game.tournamentId) me.presence = e.detail.list; }; // the layout key notices who came or went
    me.presence = presenceFor(game.tournamentId);
    window.addEventListener('lax:event', me.onRemote);
    window.addEventListener('lax:presence', me.onPresence);
  }
  await reload();
  ctx.timer = setInterval(tick, 250);
  ctx.onVisible = () => { if (document.visibilityState === 'visible') { keepAwake(); tick(); } };
  document.addEventListener('visibilitychange', ctx.onVisible);
  keepAwake();
  return root;
}

// ---------------------------------------------------------------- data

async function reload({ fromRemote = false } = {}) {
  if (!ctx) return;
  const c = ctx;
  const [raw, queue, data] = await Promise.all([getGameEvents(c.game.id), getQueue(c.game.id), loadTournament(c.game.tournamentId)]);
  if (ctx !== c) return;
  c.raw = raw;
  c.events = resolveEvents(raw);
  c.queue = queue;
  c.data = data;
  c.lookup = makeRosterLookup(data);
  c.posOf = (id) => c.lookup.posOf(c.game.id, id, c.period || 1);
  c.game = data.games.find((g) => g.id === c.game.id) || c.game;
  c.designatedGoalies = designatedGoalies(c.game.id, data.lineups, c.events);
  // An update from another phone doesn't swap the screen out from under a
  // finger: it waits until the tap is done (tick rebuilds then).
  if (fromRemote && Date.now() - c.lastTouch < 700) c.structKey = '';
  else build();
}

function compute(now = Date.now()) {
  const c = ctx;
  const clock = clockAt(c.events, { L: c.L, periods: c.periods }, now);
  return computeGame({
    events: c.events,
    clock,
    players: c.players,
    isAvailableBase: (id) => c.lookup.isAvailable(c.game.id, id),
    designatedGoalies: c.designatedGoalies,
    owed: c.owed || {},
    settings: c.team.defaults,
  });
}

const write = (kind, payload) => appendEvent(ctx.game.id, kind, payload);

// ---------------------------------------------------------------- roles (Stage 3)
// When the game is shared, Stats and Clock can be on other coaches' phones.
// This phone covers a role when it's this phone's coach's, when nobody has
// it, or when the coach who has it hasn't joined this game yet. If that
// coach joined and then went quiet, "Take over" is one tap.
function roleState() {
  const c = ctx;
  const all = { mine: new Set(['Subs', 'Stats', 'Clock']), holders: {}, takeover: {}, byMe: {} };
  if (!c.shared) return all;
  const coaches = c.team.coaches || [];
  const order = coaches.map((x) => x.id);
  const rolesByCoach = Object.fromEntries(coaches.map((x) => [x.id, gameRoles(c.game, x)]));
  const holders = roleHolders(rolesByCoach, order, c.raw || []);
  const marks = {};
  for (const m of c.presence || []) if (m.coachId && (!marks[m.coachId] || marks[m.coachId].at < m.at)) marks[m.coachId] = m;
  const out = { mine: new Set(['Subs']), holders, takeover: {}, byMe: {} };
  for (const r of ['Stats', 'Clock']) {
    const who = holders[r];
    const seen = who && ((c.events || []).some((e) => e.coachId === who && e.kind !== 'note') || marks[who]?.gameId === c.game.id);
    const here = who && marks[who]?.here;
    if (!who || who === c.myCoachId || !seen) out.mine.add(r);
    else if (!here) out.takeover[r] = who;
    // Took it over from the coach set in Game setup: offer to give it back.
    const assigned = roleHolders(rolesByCoach, order, [])[r];
    if (who && who === c.myCoachId && assigned && assigned !== who) out.byMe[r] = assigned;
  }
  return out;
}

const coachName = (id) => (ctx.team.coaches || []).find((x) => x.id === id)?.name || 'Another coach';

async function takeOver(role) {
  const c = ctx;
  if (!c.myCoachId) { toast('Pick your name in Settings → This phone is first.'); return; }
  const from = roleState().holders[role];
  if (from === c.myCoachId) return; // already on this phone
  await write('role', { holds: role, to: c.myCoachId, from: from || null });
  await reload();
  toast(`${role} is on this phone now.`);
}

async function giveBack(role, to) {
  if (roleState().holders[role] === to) return;
  await write('role', { holds: role, to, from: ctx.myCoachId });
  await reload();
  toast(`${role} handed back to ${coachName(to)}.`);
}

/** Who's here, in a pop-up (opened from the ⋯ menu so it takes no room on the game screen). */
function hereSheet() {
  const c = ctx;
  const rs = roleState();
  const marks = {};
  for (const m of c.presence || []) if (m.coachId && (!marks[m.coachId] || marks[m.coachId].at < m.at)) marks[m.coachId] = m;
  const coaches = (c.team.coaches || []).filter((x) => x.id !== c.myCoachId && (marks[x.id] || Object.values(rs.holders).includes(x.id)));
  const label = (x) => {
    const roles = ['Stats', 'Clock'].filter((r) => rs.holders[r] === x.id);
    return h(`span.here-chip${marks[x.id]?.here ? '.on' : ''}`, `${marks[x.id]?.here ? '● ' : '○ '}${x.name}${roles.length ? ` (${roles.join(' + ')})` : ''}`);
  };
  return sheet('Who’s here', () => [
    coaches.length ? h('div.here-line', coaches.map(label)) : h('p.muted.center', 'No other coaches have joined yet.'),
    h('p.small.muted.center', '● connected now · ○ not seen in the last minute'),
  ]);
}

/** Role banners (take over / give back). */
function rolesLine() {
  if (!ctx.shared) return null;
  const rs = roleState();
  const banners = [
    ...Object.entries(rs.takeover).map(([r, who]) => h('div.banner.warn.role-banner',
      h('span', `${coachName(who)}’s ${r} phone hasn’t been seen for a minute.`),
      h('button.btn.primary', { type: 'button', onclick: () => takeOver(r) }, `Take over ${r}`))),
    ...Object.entries(rs.byMe).map(([r, to]) => h('div.banner.role-banner',
      h('span', `You took over ${r} from ${coachName(to)}.`),
      h('button.btn', { type: 'button', onclick: () => giveBack(r, to) }, 'Give it back'))),
  ];
  return banners.length ? h('div.roles-line', banners) : null;
}

// ---------------------------------------------------------------- tick

function tick() {
  if (!ctx) return;
  const s = compute();
  // The period ends on its own at 0:00 (once).
  if (s.clock.phase === 'live' && s.clock.remaining <= (roleState().mine.has('Clock') ? 0 : -10) && !ctx.ending) {
    ctx.ending = true;
    endPeriod(s, false).finally(() => { if (ctx) ctx.ending = false; });
    return;
  }
  periodAlert(s);
  const key = structureKey(s);
  const touchedRecently = Date.now() - ctx.lastTouch < 700;
  const stale = Date.now() - ctx.lastBuild > 30000;
  if (key !== ctx.structKey && !touchedRecently && (key.split('#')[0] !== ctx.structKey.split('#')[0] || stale)) {
    build(s);
    return;
  }
  for (const u of ctx.updaters) u(s);
}

/** What the layout depends on. Bench order (after '#') only re-sorts every 30 s. */
function structureKey(s) {
  const c = ctx;
  const bench = benchIds(s);
  const pairs = s.clock.phase === 'live' ? suggestions(s, bench) : [];
  const flags = [...s.players.values()].map((p) => `${p.id}:${p.flag === 'red' || p.flag === 'amber' ? p.flag : ''}`).join(',');
  const rs = roleState();
  const roleKey = [...rs.mine].join('+') + JSON.stringify(rs.takeover) + JSON.stringify(rs.byMe) + (c.presence || []).map((m) => `${m.coachId}${m.here ? 1 : 0}`).join();
  return [roleKey, s.clock.phase, s.clock.period, s.clock.running, JSON.stringify(s.onField), c.queue.map((q) => q.id).join(','),
    pairs.map((p) => p.in + p.out).join(','), flags, c.selected ? c.selected.id : ''].join('|')
    + '#' + benchOrder(s, bench).join(',');
}

function benchIds(s) {
  const on = new Set(Object.values(s.onField));
  return ctx.players.filter((p) => !on.has(p.id) && s.players.get(p.id)?.availableNow).map((p) => p.id);
}

function suggestions(s, bench) {
  const queued = new Set(ctx.queue.flatMap((q) => [q.playerIn, q.playerOut]).filter(Boolean));
  return nextUp(s, { benchIds: bench, posOf: ctx.posOf, rotation: ctx.team.defaults.rotation, queued, max: 3 });
}

// ---------------------------------------------------------------- build

function build(state) {
  const c = ctx;
  if (!c) return;
  const s = state || compute();
  c.period = s.clock.period || 1;
  c.updaters = [];
  c.lastBuild = Date.now();
  c.structKey = structureKey(s);
  const ph = s.clock.phase;
  const view = ph === 'pre' ? preGame(s)
    : ph === 'live' ? liveView(s)
      : ph === 'break' ? breakView(s)
        : finalView(s);
  clear(c.root).append(view);
  for (const u of c.updaters) u(s);
}

function periodLabel(p) {
  return periodShort(ctx.tournament, p);
}

function score() {
  return computeStats(ctx.events).score;
}

// ---- header with clock
function clockBar(s) {
  const c = ctx;
  const sc = score();
  const hasClock = roleState().mine.has('Clock');
  const clockBtn = h('button.big-clock', {
    type: 'button', 'aria-label': 'Game clock. Tap to adjust.',
    onclick: hasClock ? clockSheet : () => toast(`${coachName(roleState().holders.Clock)}’s phone runs the clock.`),
  });
  c.updaters.push((st) => {
    clockBtn.textContent = mmss(Math.ceil(st.clock.remaining));
    clockBtn.classList.toggle('stopped', st.clock.phase === 'live' && !st.clock.running);
  });
  const parts = [
    h('div.cb-left', h('div.cb-period', periodLabel(s.clock.period || 1)), h('div.cb-score', `${sc.us}–${sc.them}`)),
    clockBtn,
  ];
  const right = h('div.cb-right', syncIcon(c.game.tournamentId, c.shared));
  if (c.fs.clockMode === 'stop' && s.clock.phase === 'live' && hasClock) {
    right.append(h('button.btn.stopstart', {
      type: 'button', class: s.clock.running ? 'danger' : 'primary',
      onclick: async () => {
        const st = compute();
        await write('clock', { type: st.clock.running ? 'stop' : 'start', period: st.clock.period, gameClock: r1(st.clock.remaining) });
        await reload();
      },
    }, s.clock.running ? 'Stop' : 'Start'));
  }
  return [h('div.clockbar', parts, right), rolesLine()];
}

// ---- pre-game
function preGame() {
  const c = ctx;
  const plan = planFor(1);
  const missing = missingInPlan(plan);
  return h('div',
    clockBar({ clock: { period: 1, phase: 'pre', remaining: c.L } }),
    h('div.card.stack', { style: { marginTop: '12px' } },
      h('h3', `${periodLabel(1)} starting lineup`),
      lineupPreview(plan),
      missing ? h('div.warnbox', missing) : null,
      h('a.btn.block', { href: `#/g/${c.game.id}` }, 'Edit lineup in Game setup')),
    startButton(1, () => startPeriod(1)),
  );
}

/** Start a period at the horn, or (if the Clock is on another phone) say who will. */
function startButton(p, start, prepare = null) {
  const rs = roleState();
  if (rs.mine.has('Clock')) {
    return [
      h('button.btn.primary.block.go-big', { type: 'button', onclick: start }, `Start ${periodLabel(p)} at the horn`),
      h('p.small.muted.center', 'Tap the moment the game clock starts. The clock runs from then on, even if the phone locks.'),
    ];
  }
  if (prepare) prepare();
  return h('div.card.center.stack', { style: { marginTop: '12px' } },
    h('strong', `${coachName(rs.holders.Clock)}’s Clock phone starts ${periodLabel(p)} at the horn.`),
    h('p.small.muted', { style: { margin: 0 } }, 'This lineup goes on the field the moment it does.'),
    h('button.btn', { type: 'button', onclick: async () => { await takeOver('Clock'); } }, 'Run the clock on this phone instead'));
}

function planFor(p) {
  const c = ctx;
  const l = c.data.lineups[`${c.game.id}:${p}`];
  return normalizeLineup(l || { gameId: c.game.id, period: p, goalieId: null, formation: c.tournament.format === 'sixes' ? '3-2' : 'field', slots: {} }, c.tournament.format);
}

function missingInPlan(plan) {
  const c = ctx;
  const slots = slotsFor(c.tournament.format, plan.formation, c.fs.playersOnField);
  const open = slots.filter((s) => !plan.slots?.[s]);
  const parts = [];
  if (!plan.goalieId) parts.push('no goalie');
  if (open.length) parts.push(`${open.length} open spot${open.length === 1 ? '' : 's'} (${open.join(', ')})`);
  return parts.length ? `This lineup has ${parts.join(' and ')}. You can still start and fill spots with subs.` : null;
}

function lineupPreview(plan) {
  const c = ctx;
  const slots = slotsFor(c.tournament.format, plan.formation, c.fs.playersOnField);
  const name = (id) => (id ? `${jersey(c.byId.get(id))} ${displayName(c.byId.get(id) || {})}` : 'open');
  return h('div.preview', [...slots, 'G'].map((s) => h('div.preview-row', h('b', s === 'G' ? 'Goalie' : s), h('span', name(s === 'G' ? plan.goalieId : plan.slots?.[s])))));
}

async function startPeriod(p, carryOver = null) {
  const c = ctx;
  await reload(); // latest plan
  const batchId = uuid();
  await write('clock', { type: 'periodStart', period: p, gameClock: c.L, batchId });
  await fillStartingLineup(c.game.id, p, { batchId, carryOver });
  if (c.game.status !== 'live') await saveGame({ ...c.game, status: 'live' });
  await reload();
  toast(`${periodLabel(p)} started.`);
}

// ---- live
function liveView(s) {
  const c = ctx;
  const slots = slotsFor(c.tournament.format, c.tournament.format === 'sixes' ? '3-2' : 'field', c.fs.playersOnField);
  const rows = ['A', 'M', 'D', 'F'].map((g) => slots.filter((x) => slotGroup(x) === g)).filter((r) => r.length);
  const bench = benchOrder(s, benchIds(s));
  const pairs = suggestions(s, benchIds(s));
  const queuedIds = new Set(c.queue.flatMap((q) => [q.playerIn, q.playerOut]).filter(Boolean));
  const outPlayers = c.players.filter((p) => !s.players.get(p.id)?.availableNow);
  const lines = c.tournament.lines || [];

  return h('div',
    clockBar(s),
    h('div.balance.small.muted', balanceText(s)),
    h('div.field-area', rows.map((r) => h('div.field-row', r.map((slot) => fieldTile(slot, s.onField[slot], queuedIds)))),
      h('div.field-row', fieldTile('G', s.onField.G, queuedIds))),
    h('div.nextup', h('span.nu-label', 'Next up'),
      pairs.length
        ? pairs.map((p) => h('button.nu-chip', { type: 'button', onclick: () => queuePair(p.in, p.out, p.slot) },
          h('span.in', `${jersey(c.byId.get(p.in))} ${displayName(c.byId.get(p.in))}`), ' for ',
          h('span.out', `${jersey(c.byId.get(p.out))} ${displayName(c.byId.get(p.out))}`)))
        : h('span.small.muted', 'Nobody is due yet.')),
    lines.length ? h('div.line-btns', lines.flatMap((line) => lineGroups(c.tournament.format).map((g) => h('button.line-btn', {
      type: 'button', onclick: () => queueLine(line, g, s),
    }, h('span.line-dot', { style: { background: line.color } }), `${line.name} ${g.label}`)))) : null,
    h('h3.section-title', `Bench · ${bench.length}`),
    h('div.bench-grid', bench.map((id) => benchTile(id, queuedIds))),
    outPlayers.length ? h('p.small.muted', `Out: ${outPlayers.map((p) => `${jersey(p)} ${displayName(p)}`).join(', ')}. Long-press a player to mark them out or back in.`) : h('p.small.muted', 'Long-press a player to mark them out (injured) or back in.'),
    recentList(),
    h('div.bottom-spacer'),
    bottomBar(),
  );
}

function balanceText(s) {
  const c = ctx;
  const counts = { A: 0, M: 0, D: 0, F: 0, G: 0 };
  for (const [slot, id] of Object.entries(s.onField)) {
    if (slot === 'G') continue;
    const p = c.posOf(id);
    counts[p in counts ? p : 'F']++;
  }
  const parts = c.tournament.format === 'sixes' ? ['A', 'D'] : ['A', 'M', 'D'];
  let t = parts.map((k) => `${counts[k]}${k}`).join(' / ');
  if (counts.F) t += ` / ${counts.F} Flex`;
  if (counts.G) t += ` / ${counts.G} G in field`;
  return `On field: ${t}`;
}

function fieldTile(slot, id, queuedIds) {
  const c = ctx;
  const p = id ? c.byId.get(id) : null;
  if (!p) {
    const el = h('button.ftile.empty', { type: 'button' }, h('span.ft-slot', slot === 'G' ? 'Goalie' : slot), h('span.ft-open', 'Empty'));
    el.addEventListener('click', () => tapEmptySlot(slot));
    return el;
  }
  const timer = h('span.ft-timer');
  const total = h('span.ft-total');
  const ahead = h('span.ft-ahead');
  const warn = slot !== 'G' && !slotFits(c.posOf(id), slot);
  const el = h('button.ftile', {
    type: 'button',
    class: `${slot === 'G' ? 'goalie' : ''} ${queuedIds.has(id) ? 'queued' : ''} ${c.selected?.id === id ? 'sel' : ''}`,
    'aria-label': `${slot} ${displayName(p)}`,
  },
  h('span.ft-top', h('span.ft-slot', slot === 'G' ? 'G' : slot, warn ? h('span.warn-mark', ' ⚠') : null), posBadge(c.posOf(id))),
  h('span.ft-jersey', jersey(p)),
  h('span.ft-name', displayName(p)),
  timer,
  h('span.ft-sub', total, ahead));
  c.updaters.push((s) => {
    const pt = s.players.get(id);
    if (!pt) return;
    timer.textContent = mmss(pt.shiftLen);
    const col = slot === 'G' ? 'goalie' : shiftColor(pt.shiftLen, c.team.defaults.rotation);
    timer.className = `ft-timer ${col}`;
    el.classList.toggle('overdue', col === 'red');
    total.textContent = `${mmss(pt.fieldNow + pt.goalieNow)} total`; // field and goal time together
    total.classList.toggle('over', pt.flag === 'ahead'); // well over their fair share
    ahead.textContent = pt.flag === 'ahead' ? ` +${mmss(-pt.deficit)}` : pt.flag === 'amber' || pt.flag === 'red' ? ` −${mmss(pt.deficit)}` : '';
    ahead.className = `ft-ahead ${pt.flag || ''}`;
  });
  pressable(el, () => tapPlayer(id, 'field'), () => playerSheet(id));
  return el;
}

function benchTile(id, queuedIds) {
  const c = ctx;
  const p = c.byId.get(id);
  const rest = h('span.bt-rest');
  const total = h('span.bt-total');
  const badge = h('span.bt-badge');
  const owed = (c.owed || {})[id];
  const el = h('button.btile', {
    type: 'button',
    class: `${queuedIds.has(id) ? 'queued' : ''} ${c.selected?.id === id ? 'sel' : ''}`,
    'aria-label': displayName(p),
  },
  h('span.bt-top', h('span.bt-jersey', jersey(p)), posBadge(c.posOf(id))),
  h('span.bt-name', displayName(p)),
  h('span.bt-line', rest),
  h('span.bt-line', total, owed ? h('span.bt-owed', ` · owed ${mmss(owed)}`) : null),
  badge);
  c.updaters.push((s) => {
    const pt = s.players.get(id);
    if (!pt) return;
    rest.textContent = pt.restLen == null ? 'Not in yet' : `Rest ${mmss(pt.restLen)}`;
    total.textContent = `${mmss(pt.fieldNow + pt.goalieNow)} total`;
    total.classList.toggle('over', pt.flag === 'ahead'); // well over their fair share
    badge.textContent = pt.flag === 'red' || pt.flag === 'amber' ? `−${mmss(pt.deficit)}` : pt.flag === 'ahead' ? `+${mmss(-pt.deficit)}` : '';
    badge.className = `bt-badge ${pt.flag || ''}`;
    el.classList.toggle('flag-red', pt.flag === 'red');
    el.classList.toggle('flag-amber', pt.flag === 'amber');
  });
  pressable(el, () => tapPlayer(id, 'bench'), () => playerSheet(id));
  return el;
}

function bottomBar() {
  const c = ctx;
  return h('div.bottom-bar',
    h('div.queue-row',
      h('div.queue-chips', c.queue.length
        ? c.queue.map((q) => queueChip(q))
        : h('span.small.muted.q-hint', 'Tap a bench player, then the player they replace.')),
      h('button.undo-btn', { type: 'button', onclick: undo, 'aria-label': 'Undo the last sub, goal or play' }, h('span', '↶'), h('span', 'Undo')),
      h('button.go', { type: 'button', disabled: !c.queue.length, onclick: () => activate(c.queue) }, 'GO')),
    (() => {
      const rs = roleState();
      const stats = rs.mine.has('Stats');
      const shot = rs.mine.has('Clock') ? shotClockButton() : null;
      if (!stats && !shot) return h('p.small.muted.center.role-note', `${coachName(rs.holders.Stats)} records goals and plays on their phone.`);
      return h('div.action-row',
        stats ? h('button.btn.opp-btn', { type: 'button', onclick: oppGoal }, 'Opp goal') : null,
        stats ? h('button.goal-btn', { type: 'button', onclick: goalFlow }, 'GOAL') : h('div.small.muted.grow.role-note', `Goals and plays: ${coachName(rs.holders.Stats)}’s phone`),
        shot);
    })(),
    roleState().mine.has('Stats') ? keyPlayRow() : null,
  );
}

// ---------------------------------------------------------------- goals and key plays

const playLabel = (type) => {
  const c = ctx;
  const k = KEY_PLAYS.find((x) => x.id === type);
  if (k) return c.fs.restartLabel === 'Draw' && k.drawLabel ? k.drawLabel : k.label;
  const custom = (c.team.defaults.customPlays || []).find((x) => x.id === type);
  return custom ? custom.label : { goal: 'Goal', assist: 'Assist', oppGoal: 'Opp goal' }[type] || type;
};

function keyPlayRow() {
  const c = ctx;
  if (c.keyPlaysHidden) return null;
  const order = [...KEY_PLAYS.map((k) => k.id), ...(c.team.defaults.customPlays || []).map((x) => x.id)];
  const shown = order.filter((id) => (c.team.defaults.keyPlays || []).includes(id));
  if (!shown.length) return null;
  return h('div.play-row', shown.map((id) => h('button.play-btn', { type: 'button', onclick: () => keyPlay(id) }, playLabel(id))));
}

/** Everyone on the field right now, for goal records (plus/minus). */
function onFieldIds(s) {
  return Object.values(s.onField);
}

/**
 * Pick a player: on-field tiles laid out like the field, plus Other for the
 * full roster. Resolves with a playerId, or a value from extra buttons.
 */
function pickOnField({ title, s, exclude = [], extra = null, autoClose = null }) {
  const c = ctx;
  return sheet(title, (close) => {
    const body = h('div.stack');
    let timer = null;
    const done = (v) => { clearInterval(timer); close(v); };
    const slots = slotsFor(c.tournament.format, c.tournament.format === 'sixes' ? '3-2' : 'field', c.fs.playersOnField);
    const rows = ['A', 'M', 'D', 'F'].map((g) => slots.filter((x) => slotGroup(x) === g)).filter((r) => r.length);
    const tile = (slot) => {
      const id = s.onField[slot];
      if (!id || exclude.includes(id)) return h('div.pick-tile.blank');
      const p = c.byId.get(id);
      return h('button.pick-tile', { type: 'button', onclick: () => done(id) },
        h('span.pk-slot', slot === 'G' ? 'Goalie' : slot), h('span.pk-jersey', jersey(p)), h('span.pk-name', displayName(p)));
    };
    const showField = () => {
      body.replaceChildren(...[
        ...rows.map((r) => h('div.pick-row', r.map(tile))),
        h('div.pick-row', tile('G')),
        extra ? extra(done) : null,
        h('button.btn.block', { type: 'button', onclick: showAll }, 'Other (full roster)'),
      ].filter(Boolean));
    };
    const showAll = () => {
      clearInterval(timer);
      body.replaceChildren(
        h('div.list', c.players.filter((p) => !exclude.includes(p.id)).map((p) => h('button.list-item', { type: 'button', onclick: () => done(p.id) },
          h('span.jersey', p.jersey || '–'), h('div.grow.pname', displayName(p))))),
        h('button.btn.block', { type: 'button', onclick: showField }, 'Back to the field'),
      );
    };
    showField();
    if (autoClose) {
      let left = autoClose.seconds;
      const label = body.querySelector('[data-countdown]');
      timer = setInterval(() => {
        left -= 1;
        if (label) label.textContent = `${autoClose.label} (${left})`;
        if (left <= 0) done(autoClose.value);
      }, 1000);
    }
    return body;
  }, { wide: true });
}

async function goalFlow() {
  const c = ctx;
  const s = compute();
  if (s.clock.phase === 'pre') { toast('Start the period first.'); return; }
  // Stamped at the moment Goal was pressed.
  const stamp = { period: s.clock.period, gameClock: r1(s.clock.remaining), onField: onFieldIds(s), batchId: uuid() };
  const scorer = await pickOnField({ title: 'Goal: who scored?', s });
  if (!scorer) return;
  const goal = await write('stat', { ...stamp, type: 'goal', playerId: scorer });
  await reload();
  const assister = await pickOnField({
    title: `Goal by ${displayName(c.byId.get(scorer))}: assist?`,
    s,
    exclude: [scorer],
    extra: (done) => h('button.btn.primary.block.no-assist', { type: 'button', 'data-countdown': '', onclick: () => done('none') }, 'No assist (5)'),
    autoClose: { seconds: 5, value: 'none', label: 'No assist' },
  });
  if (assister && assister !== 'none') {
    await write('stat', { ...stamp, type: 'assist', playerId: assister, linkedGoalId: goal.id });
    await reload();
  }
  const a = assister && assister !== 'none' ? `, assist ${displayName(c.byId.get(assister))}` : '';
  toast(`Goal ${displayName(c.byId.get(scorer))}${a}. ${score().us}–${score().them}`);
}

async function oppGoal() {
  const s = compute();
  if (s.clock.phase === 'pre') { toast('Start the period first.'); return; }
  await write('stat', { period: s.clock.period, gameClock: r1(s.clock.remaining), type: 'oppGoal', playerId: null, onField: onFieldIds(s), batchId: uuid() });
  await reload();
  const sc = score();
  toast(`Opponent goal. ${sc.us}–${sc.them}`, { actions: [{ label: 'Undo', onClick: undo }] });
}

async function keyPlay(type) {
  const c = ctx;
  const s = compute();
  if (s.clock.phase === 'pre') { toast('Start the period first.'); return; }
  const stamp = { period: s.clock.period, gameClock: r1(s.clock.remaining), onField: onFieldIds(s), batchId: uuid() };
  let pid = null;
  if (type === 'save' && s.onField.G) pid = s.onField.G; // 1 tap: credited to the goalie in net
  else pid = await pickOnField({ title: `${playLabel(type)}: which player?`, s });
  if (!pid) return;
  await write('stat', { ...stamp, type, playerId: pid });
  await reload();
  toast(`${playLabel(type)}: ${displayName(c.byId.get(pid))}`);
}

function describeStat(e) {
  const c = ctx;
  const n = (id) => (id ? `${jersey(c.byId.get(id))} ${displayName(c.byId.get(id) || {})}` : '');
  if (e.type === 'goal') {
    const a = c.events.find((x) => x.kind === 'stat' && x.type === 'assist' && x.linkedGoalId === e.id);
    return `Goal ${n(e.playerId)}${a ? ` (assist ${n(a.playerId)})` : ' (unassisted)'}`;
  }
  if (e.type === 'oppGoal') return 'Opponent goal';
  return `${playLabel(e.type)} ${n(e.playerId)}`;
}

function recentList() {
  const c = ctx;
  const items = c.events.filter((e) => (e.kind === 'stat' && e.type !== 'assist') || e.kind === 'sub')
    .filter((e) => !(e.kind === 'sub' && e.gameClock === c.L && !e.playerOut)) // starting lineups
    .sort((a, b) => b.wallTime - a.wallTime || b.seq - a.seq)
    .slice(0, 5);
  if (!items.length) return null;
  const n = (id) => `${jersey(c.byId.get(id))} ${displayName(c.byId.get(id) || {})}`;
  return h('div.recent',
    h('h3.section-title', 'Recent'),
    h('div.list', items.map((e) => h('button.list-item.recent-item', { type: 'button', onclick: () => (e.kind === 'sub' ? editSub(e) : editStat(e)) },
      h('span.mono.log-time', `${periodLabel(e.period)} ${mmss(e.gameClock)}`),
      h('div.grow', e.kind === 'sub' ? `${n(e.playerIn)} in at ${e.slot}${e.playerOut ? ` for ${n(e.playerOut)}` : ''}` : describeStat(e)),
      h('span.small.muted', 'Fix')))));
}

async function editStat(e) {
  const c = ctx;
  const assist = e.type === 'goal' ? c.events.find((x) => x.kind === 'stat' && x.type === 'assist' && x.linkedGoalId === e.id) : null;
  const opts = (sel, allowNone) => [
    allowNone ? h('option', { value: '' }, 'No assist') : null,
    ...c.players.map((p) => h('option', { value: p.id, selected: p.id === sel }, `${jersey(p)} ${displayName(p)}`)),
  ];
  const r = await sheet(`Fix: ${describeStat(e)}`, (close) => {
    const t = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(e.gameClock), 'data-noautofocus': '' });
    const who = e.type === 'oppGoal' ? null : h('select', { value: e.playerId || '' }, opts(e.playerId, false));
    const ast = e.type === 'goal' ? h('select', { value: assist ? assist.playerId : '' }, opts(assist?.playerId, true)) : null;
    return [
      field('Game clock when it happened', t),
      who ? field(e.type === 'goal' ? 'Scorer' : 'Player', who) : null,
      ast ? field('Assist', ast) : null,
      h('div.row.between',
        h('button.btn.danger', { type: 'button', onclick: () => close({ del: true }) }, 'Delete'),
        h('button.btn.primary', {
          type: 'button',
          onclick: () => {
            const v = parseMmss(t.value);
            if (!Number.isFinite(v) || v < 0 || v > c.L) { t.focus(); return; }
            close({ gameClock: v, playerId: who ? who.value : null, assist: ast ? ast.value : undefined });
          },
        }, 'Save')),
    ];
  });
  if (!r) return;
  if (r.del) {
    if (!(await confirmSheet('Delete?', `${describeStat(e)} will be removed${e.type === 'goal' ? ', with its assist' : ''}.`, { ok: 'Delete', danger: true }))) return;
    await voidEvent(e);
    if (assist) await voidEvent(assist);
  } else {
    const ch = {};
    if (r.gameClock !== e.gameClock) ch.gameClock = r.gameClock;
    if (r.playerId && r.playerId !== e.playerId) ch.playerId = r.playerId;
    if (Object.keys(ch).length) await amendEvent(e, ch);
    if (e.type === 'goal' && r.assist !== undefined) {
      if (assist && !r.assist) await voidEvent(assist);
      else if (assist && r.assist !== assist.playerId) await amendEvent(assist, { playerId: r.assist });
      else if (!assist && r.assist) {
        await write('stat', { period: e.period, gameClock: ch.gameClock ?? e.gameClock, onField: e.onField, batchId: e.batchId, type: 'assist', playerId: r.assist, linkedGoalId: e.id });
      }
    }
  }
  await reload();
}

/**
 * Shot clock: a big button in the bottom bar, in thumb reach. A press anywhere
 * on it resets it, on touch-down so a quick thumb press is enough. Amber at
 * 10 s, red at 5, flashing at 0. Nothing else in the app depends on it.
 */
function shotClockButton() {
  const c = ctx;
  if (!c.fs.shotClockOn || c.shotHidden) return null;
  const digits = h('span.shot-digits');
  const btn = h('button.shot-big', { type: 'button', 'aria-label': 'Shot clock. Press to reset.' },
    h('span.shot-label', 'Shot ⟲'), digits);
  c.updaters.push((st) => {
    const len = c.fs.shotClockSec;
    const left = st.clock.shotT == null ? len : Math.max(0, len - (st.clock.T - st.clock.shotT));
    digits.textContent = String(Math.ceil(left));
    btn.classList.toggle('warn', left <= 10 && left > 5);
    btn.classList.toggle('bad', left <= 5 && left > 0);
    btn.classList.toggle('expired', st.clock.shotT != null && left <= 0);
    btn.classList.toggle('waiting', st.clock.shotT == null);
  });
  let busy = false;
  const reset = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    btn.classList.add('flash');
    setTimeout(() => btn.classList.remove('flash'), 250);
    try {
      const st = compute();
      if (st.clock.phase !== 'live') return;
      await write('clock', { type: 'shotReset', period: st.clock.period, gameClock: r1(st.clock.remaining) });
      await reload();
    } finally {
      busy = false;
    }
  };
  btn.addEventListener('pointerdown', reset);
  btn.addEventListener('click', (e) => e.preventDefault());
  // Keyboard / assistive tech: Enter or Space.
  btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') reset(e); });
  return btn;
}

function queueChip(q) {
  const c = ctx;
  const pin = c.byId.get(q.playerIn);
  const pout = q.playerOut ? c.byId.get(q.playerOut) : null;
  const s = compute();
  const slot = q.playerOut ? Object.entries(s.onField).find(([, id]) => id === q.playerOut)?.[0] : q.slot;
  const warn = slot && slot !== 'G' && !slotFits(c.posOf(q.playerIn), slot);
  const chip = h('div.qchip',
    h('button.q-main', { type: 'button', 'aria-label': `Activate ${displayName(pin)} in now` },
      h('span.in', jersey(pin), ' ', displayName(pin)), ' → ',
      h('span.out', pout ? `${jersey(pout)} ${displayName(pout)}` : `${slot || 'open'}`),
      warn ? h('span.warn-mark', ' ⚠') : null),
    h('button.q-x', { type: 'button', 'aria-label': 'Cancel this sub', onclick: async () => { await deleteQueued(q.id); await reload(); } }, '×'));
  pressable(chip.firstChild, () => activate([q]), () => editQueued(q));
  return chip;
}

// ---- break and final
function breakView(s) {
  const c = ctx;
  const ended = s.clock.period;
  const next = ended + 1;
  const isHalf = c.tournament.format === 'sixes' && c.periods === 2;
  const plan = planFor(next);
  const lastOn = onFieldAtEnd(s, ended);
  const planned = !!(plan.goalieId || Object.keys(plan.slots || {}).length);
  const suggestion = suggestNext(s, next, plan);
  // What's on screen: the plan if there is one, otherwise the suggestion.
  const shown = c.breakShow === 'suggested' || !planned ? suggestion : plan;
  const same = sameLineup(plan, suggestion);
  const slots = slotsFor(c.tournament.format, c.tournament.format === 'sixes' ? '3-2' : 'field', c.fs.playersOnField);
  const rows = ['A', 'M', 'D', 'F'].map((g) => slots.filter((x) => slotGroup(x) === g)).filter((r) => r.length);
  const posNext = (id) => c.lookup.posOf(c.game.id, id, next);
  const tag = (id) => {
    const pt = s.players.get(id);
    if (!pt || pt.par == null) return null;
    if (pt.flag === 'red' || pt.flag === 'amber') return h('span.bk-tag.behind', `−${mmss(pt.deficit)}`);
    if (pt.flag === 'ahead') return h('span.bk-tag.ahead', `+${mmss(-pt.deficit)}`);
    return null;
  };
  const tile = (slot) => {
    const id = slot === 'G' ? shown.goalieId : shown.slots?.[slot];
    const p = id ? c.byId.get(id) : null;
    const warn = p && slot !== 'G' && !slotFits(posNext(id), slot);
    return h('button.slot-tile', {
      type: 'button', class: `${p ? 'filled' : 'empty'}${slot === 'G' ? ' goalie' : ''}`,
      onclick: () => editNextSpot(slot, shown, next, s),
    },
    h('span.slot-name', slot === 'G' ? 'Goalie' : slot, warn ? h('span.warn-mark', ' ⚠') : null),
    p ? [h('span.slot-jersey', jersey(p)), h('span.slot-player', displayName(p)), tag(id)] : h('span.slot-open', 'Tap to fill'));
  };
  // Goalie swap note.
  const prevG = lastOn.goalieId;
  const nextG = shown.goalieId;
  const gNote = !nextG ? 'No goalie set for the next period yet: tap the goalie spot.'
    : nextG === prevG ? `${displayName(c.byId.get(nextG))} stays in goal.`
      : `${displayName(c.byId.get(nextG))} goes in goal${prevG ? `; ${displayName(c.byId.get(prevG))} joins the bench as a field player` : ''}.`;
  const starts = (l) => new Set(Object.values(l.slots || {}));
  const sIn = [...starts(suggestion)].filter((id) => !starts(plan).has(id));
  const sOut = [...starts(plan)].filter((id) => !starts(suggestion).has(id));

  return h('div',
    clockBar(s),
    h('div.card.stack', { style: { marginTop: '12px' } },
      h('h3', isHalf ? 'Halftime' : `End of ${periodLabel(ended)}`),
      h('p.small.muted', { style: { margin: 0 } }, `Minutes so far, and how each player stands against their fair share (${isHalf ? 'first-half' : 'game'} snapshot).`),
      minutesTable(s)),
    c.queue.length ? h('div.card.stack', { style: { marginTop: '10px' } },
      h('strong', `${c.queue.length} sub${c.queue.length === 1 ? '' : 's'} still queued from the last period`),
      h('div.row',
        h('button.btn', { type: 'button', onclick: async () => { await clearQueue(c.game.id); await reload(); } }, 'Clear them'),
        h('span.small.muted', 'or keep them for the next period.'))) : null,
    h('div.card.stack', { style: { marginTop: '10px' } },
      h('div.row.between', h('h3', `${periodLabel(next)} lineup`),
        planned && !same ? segmented([{ value: 'planned', label: 'Planned' }, { value: 'suggested', label: 'Suggested' }], c.breakShow || 'planned',
          (v) => { c.breakShow = v; build(); }, { name: 'Lineup to show' }) : h('span.chip', planned ? (same ? 'Planned = suggested' : 'Planned') : 'Suggested')),
      !planned ? h('p.small.muted', { style: { margin: 0 } }, 'Nothing was planned for this period, so this is the suggested lineup: the players furthest behind start and those furthest ahead sit.')
        : !same ? h('p.small.muted', { style: { margin: 0 } }, 'Suggested changes: ',
          sIn.length ? `start ${sIn.map((id) => displayName(c.byId.get(id))).join(', ')}` : '',
          sIn.length && sOut.length ? '; ' : '',
          sOut.length ? `sit ${sOut.map((id) => displayName(c.byId.get(id))).join(', ')}` : '',
          sIn.length || sOut.length ? '.' : 'positions only.') : null,
      h('div.pitch', rows.map((r) => h('div.pitch-row', r.map(tile))), h('div.pitch-row', tile('G'))),
      h('p.small.muted.center', { style: { margin: 0 } }, gNote),
      planned && !same && (c.breakShow || 'planned') === 'planned'
        ? h('button.btn.primary.block', { type: 'button', onclick: () => acceptSuggestion(suggestion) }, 'Use the suggested lineup')
        : null,
      !planned ? h('button.btn.block', { type: 'button', onclick: () => acceptSuggestion(suggestion) }, 'Save this as the plan') : null,
      h('p.small.muted', { style: { margin: 0 } }, 'Tap any spot to change it. Changes are saved to the game plan.')),
    startButton(next, async () => {
      // Starting with the suggestion on screen saves it as the plan first.
      if (shown === suggestion && !same) await saveLineupRecord(suggestion);
      await startPeriod(next, lastOn);
    }, async () => {
      // The Clock phone will start it: make sure the lineup it starts with is the one on screen.
      if (shown === suggestion && !same) await saveLineupRecord(suggestion);
    }),
  );
}

/** Suggested lineup for the next period: players furthest behind start, those furthest ahead sit. */
function suggestNext(s, next, plan) {
  const c = ctx;
  const key = `${c.game.id}:${next}`;
  const behind = {};
  for (const p of s.players.values()) if (p.par != null) behind[p.id] = p.deficit; // + behind, − ahead
  const lookup = {
    ...c.lookup,
    isAvailable: (gid, pid) => (gid === c.game.id ? !!s.players.get(pid)?.availableNow : c.lookup.isAvailable(gid, pid)),
    posOf: (gid, pid, period) => c.lookup.posOf(gid, pid, period),
  };
  const columns = tournamentColumns(c.tournament, c.data.games);
  const base = { ...plan, id: key, gameId: c.game.id, period: next, slots: {} };
  const out = planLineups({
    columns, lineups: { ...c.data.lineups, [key]: base }, players: c.players, lookup, tournament: c.tournament,
    targets: new Set([key]), mode: 'fill', owed: behind, owedFirst: true,
  });
  return out[key];
}

function sameLineup(a, b) {
  if ((a.goalieId || null) !== (b.goalieId || null)) return false;
  const ka = Object.entries(a.slots || {}).filter(([, v]) => v).sort().join();
  const kb = Object.entries(b.slots || {}).filter(([, v]) => v).sort().join();
  return ka === kb;
}

async function saveLineupRecord(l) {
  await saveLineup({ ...l, id: `${l.gameId}:${l.period}` });
}

async function acceptSuggestion(l) {
  await saveLineupRecord(l);
  ctx.breakShow = 'planned';
  await reload();
  toast('Suggested lineup saved as the plan.');
}

async function editNextSpot(slot, shown, next, s) {
  const c = ctx;
  const pid = await playerPickerSheet({
    title: `${periodLabel(next)} · ${slot === 'G' ? 'Goalie' : slot}`, slot, lineup: shown, players: c.players,
    isAvailable: (id) => !!s.players.get(id)?.availableNow, posOf: (id) => c.lookup.posOf(c.game.id, id, next),
  });
  if (!pid) return;
  const base = { ...shown, gameId: c.game.id, period: next };
  const l = pid === 'clear' ? removePlayer(base, slot === 'G' ? base.goalieId : base.slots[slot]) : assignPlayer(base, pid, slot).lineup;
  await saveLineupRecord(l);
  c.breakShow = 'planned';
  await reload();
}

function onFieldAtEnd(s, period) {
  const end = period * ctx.L;
  const out = { goalieId: null, slots: {} };
  for (const p of s.players.values()) {
    const sh = p.shifts.find((x) => Math.abs(x.end - end) < 0.5 && x.period === period);
    if (!sh) continue;
    if (sh.slot === 'G') out.goalieId = p.id; else out.slots[sh.slot] = p.id;
  }
  return out;
}

function finalView() {
  const c = ctx;
  const sc = score();
  const open = async () => {
    if (c.game.status !== 'final') await saveGame({ ...c.game, status: 'final' });
    go(`#/summary/${c.game.id}`);
  };
  // Straight to the Summary when the game has just ended; a finished game
  // opened again stays here so the log can still be corrected.
  if (c.game.status !== 'final' && !c.goingToSummary) { c.goingToSummary = true; setTimeout(open, 400); }
  return h('div',
    h('div.card.center', { style: { marginTop: '8px' } }, h('div.small.muted', 'Final'), h('div.final-score', `${sc.us}–${sc.them}`)),
    h('button.btn.primary.block.go-big', { type: 'button', onclick: open }, 'Open the game Summary'),
    h('button.btn.block', { type: 'button', style: { marginTop: '10px' }, onclick: eventLog }, 'Event log (fix subs, goals, plays)'),
    h('div.danger-zone', h('button.btn.danger.block', { type: 'button', onclick: resetThisGame }, 'Reset game…'))
  );
}

/** Halftime / break snapshot: minutes so far and standing against fair share. */
function minutesTable(s) {
  const c = ctx;
  const rows = c.players.filter((p) => {
    const t = s.players.get(p.id);
    return t && (t.fieldNow || t.goalieNow || t.availableNow);
  });
  return h('div.table-wrap', h('table.snap-table',
    h('thead', h('tr', ['#', 'Player', 'Time', 'vs par'].map((x) => h('th', x)))),
    h('tbody', rows.map((p) => {
      const t = s.players.get(p.id);
      return h('tr',
        h('td', p.jersey || ''), h('td', displayName(p)), h('td.mono', mmss(t.fieldNow + t.goalieNow)),
        h('td.mono', { class: t.flag || '' }, t.par == null ? '—' : `${t.deficit > 0 ? '−' : '+'}${mmss(Math.abs(t.deficit))}`));
    }))));
}

// ---------------------------------------------------------------- interactions

function tapPlayer(id, where) {
  const c = ctx;
  if (c.queue.some((q) => q.playerIn === id || q.playerOut === id)) {
    toast('Already in a queued sub. Long-press its chip to change it.');
    return;
  }
  const sel = c.selected;
  if (!sel) { c.selected = { id, where }; build(); return; }
  if (sel.id === id) { c.selected = null; build(); return; }
  if (sel.where === 'bench' && where === 'field') { c.selected = null; queuePair(sel.id, id); return; }
  if (sel.where === 'field' && where === 'bench') { c.selected = null; queuePair(id, sel.id); return; }
  if (sel.where === 'field' && where === 'field') { c.selected = null; swap(sel.id, id); return; }
  c.selected = { id, where }; // bench then bench: switch selection
  build();
}

async function tapEmptySlot(slot) {
  const c = ctx;
  if (c.selected?.where === 'bench') {
    const id = c.selected.id;
    c.selected = null;
    await addQueued({ gameId: c.game.id, playerIn: id, playerOut: null, slot });
    await reload();
  } else {
    toast('Tap a bench player first, then this empty spot.');
  }
}

async function queuePair(inId, outId, slot = null) {
  const c = ctx;
  if (c.queue.some((q) => [q.playerIn, q.playerOut].includes(inId) || [q.playerIn, q.playerOut].includes(outId))) {
    toast('One of those players is already in a queued sub.');
    return;
  }
  await addQueued({ gameId: c.game.id, playerIn: inId, playerOut: outId, slot });
  await reload();
}

async function queueLine(line, group, s) {
  const c = ctx;
  const unit = (line.units || {})[group.group] || {};
  const slots = slotsFor(c.tournament.format, c.tournament.format === 'sixes' ? '3-2' : 'field', c.fs.playersOnField).filter((x) => slotGroup(x) === group.group);
  const busy = new Set(c.queue.flatMap((q) => [q.playerIn, q.playerOut]).filter(Boolean));
  const onField = new Set(Object.values(s.onField));
  let added = 0;
  const skipped = [];
  for (const slot of slots) {
    const inId = unit[slot];
    if (!inId) continue;
    const outId = s.onField[slot] || null;
    if (outId === inId) continue;
    if (onField.has(inId) || busy.has(inId) || (outId && busy.has(outId)) || !s.players.get(inId)?.availableNow) { skipped.push(inId); continue; }
    await addQueued({ gameId: c.game.id, playerIn: inId, playerOut: outId, slot });
    busy.add(inId); if (outId) busy.add(outId);
    added++;
  }
  await reload();
  const names = skipped.map((id) => displayName(c.byId.get(id) || {})).join(', ');
  toast(added
    ? `${line.name} ${group.label.toLowerCase()} queued (${added}). Tap GO at the change.${names ? ` Skipped: ${names}.` : ''}`
    : `Nothing to queue: ${line.name} ${group.label.toLowerCase()} is already on${names ? ` or unavailable (${names})` : ''}.`, { ms: 4500 });
}

async function swap(a, b) {
  const s = compute();
  const sa = Object.entries(s.onField).find(([, id]) => id === a)?.[0];
  const sb = Object.entries(s.onField).find(([, id]) => id === b)?.[0];
  if (!sa || !sb) return;
  if (sa === 'G' || sb === 'G') { toast('To change the goalie, queue a sub into the goalie tile.'); build(); return; }
  await write('slotChange', { period: s.clock.period, gameClock: r1(s.clock.remaining), assignments: { [sa]: b, [sb]: a }, batchId: uuid() });
  await reload();
  toast(`Swapped ${sa} and ${sb}. Playing time is unchanged.`);
}

async function activate(items) {
  const c = ctx;
  if (!items.length) return;
  const s = compute();
  if (s.clock.phase !== 'live') { toast('Start the period first.'); return; }
  const batchId = uuid();
  const written = [];
  const now = Date.now();
  for (const q of items) {
    const slot = q.playerOut ? Object.entries(s.onField).find(([, id]) => id === q.playerOut)?.[0] : q.slot;
    const inOnField = Object.values(s.onField).includes(q.playerIn);
    if (!slot || inOnField || (!q.playerOut && s.onField[slot])) {
      toast(`Skipped ${displayName(c.byId.get(q.playerIn) || {})}: the field changed since it was queued.`);
      await deleteQueued(q.id);
      continue;
    }
    written.push(await write('sub', {
      period: s.clock.period, gameClock: r1(s.clock.remaining), playerIn: q.playerIn, playerOut: q.playerOut || null, slot,
      queuedAt: q.createdAt, activatedAt: now, batchId,
    }));
    await deleteQueued(q.id);
  }
  await reload();
  if (!written.length) return;
  toast(written.length === 1 ? 'Sub made.' : `${written.length} subs made.`, {
    ms: 6000,
    actions: [5, 10, 15].map((n) => ({ label: `−${n}s`, onClick: () => backdate(written, n) })),
  });
}

async function backdate(evs, n) {
  for (const e of evs) await amendEvent(e, { gameClock: Math.min(ctx.L, e.gameClock + n) });
  await reload();
  toast(`Moved ${n} seconds earlier.`);
}

async function undo() {
  const c = ctx;
  const rs = roleState();
  const own = c.events.filter((e) => (e.kind === 'stat' ? rs.mine.has('Stats') : e.kind === 'clock' ? rs.mine.has('Clock') : true));
  const batch = lastUndoable(own);
  if (!batch.length) { toast('Nothing to undo.'); return; }
  for (const e of batch) await voidEvent(e);
  await reload();
  const e = batch[0];
  const what = e.kind === 'stat' ? describeStat(e)
    : e.kind === 'clock' ? `${periodLabel(e.period)} start`
    : e.kind === 'slotChange' ? 'swap'
      : e.kind === 'availability' ? 'availability change'
        : batch.length === 1 ? `sub (${displayName(c.byId.get(e.playerIn) || {})} in)` : `${batch.length} subs`;
  toast(`Undone: ${what}.`);
}

async function editQueued(q) {
  const c = ctx;
  const s = compute();
  const onField = Object.values(s.onField);
  const r = await sheet('Change queued sub', (close) => [
    h('p.small.muted', 'Pick who comes in and who goes out.'),
    field('Coming in', h('select', {
      onchange: (e) => { q.playerIn = e.target.value; }, value: q.playerIn,
    }, c.players.filter((p) => !onField.includes(p.id) && s.players.get(p.id)?.availableNow).map((p) => h('option', { value: p.id }, `${jersey(p)} ${displayName(p)}`)))),
    q.playerOut ? field('Going out', h('select', {
      onchange: (e) => { q.playerOut = e.target.value; }, value: q.playerOut,
    }, Object.entries(s.onField).map(([slot, id]) => h('option', { value: id }, `${slot}: ${jersey(c.byId.get(id))} ${displayName(c.byId.get(id))}`)))) : null,
    h('div.row.between',
      h('button.btn.danger', { type: 'button', onclick: () => close('cancel') }, 'Cancel sub'),
      h('button.btn.primary', { type: 'button', onclick: () => close('save') }, 'Save')),
  ]);
  if (r === 'cancel') await deleteQueued(q.id);
  if (r === 'save') {
    const clash = c.queue.some((o) => o.id !== q.id && [o.playerIn, o.playerOut].some((x) => x && (x === q.playerIn || x === q.playerOut)));
    if (clash) toast('That player is already in another queued sub.');
    else await saveQueued(q);
  }
  await reload();
}

async function playerSheet(id) {
  const c = ctx;
  const p = c.byId.get(id);
  const s = compute();
  const pt = s.players.get(id);
  const r = await sheet(`${jersey(p)} ${displayName(p)}`, (close) => [
    h('div.small.muted', `${mmss(pt.fieldNow + pt.goalieNow)} played · ${pt.shifts.length + (pt.slot ? 1 : 0)} shifts`),
    pt.availableNow
      ? h('button.btn.danger.block', { type: 'button', onclick: () => close('out') }, 'Mark out (injured / left)')
      : h('button.btn.primary.block', { type: 'button', onclick: () => close('in') }, 'Mark available again'),
    h('p.small.muted', 'Players marked out drop out of the fair-share calculation and don’t build owed time while out.', pt.slot ? ' They stay on the field until you sub them off.' : ''),
  ]);
  if (r === 'out' || r === 'in') {
    await write('availability', { playerId: id, available: r === 'in', period: s.clock.period, gameClock: r1(s.clock.remaining), batchId: uuid() });
    await reload();
  }
}

function clockSheet() {
  const c = ctx;
  const s = compute();
  if (s.clock.phase !== 'live') return;
  return sheet('Game clock', (close) => {
    const input = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', placeholder: mmss(Math.ceil(s.clock.remaining)), 'data-noautofocus': '' });
    const set = async (value) => {
      const st = compute();
      await write('clock', { type: 'sync', period: st.clock.period, gameClock: r1(Math.max(0, Math.min(c.L, value))) });
      close();
      await reload();
    };
    return [
      h('p.small.muted', 'Keep the app in step with the horn. The app follows the official clock; it isn’t the official timer.'),
      h('div.row',
        h('button.btn.grow', { type: 'button', onclick: () => set(compute().clock.remaining + 5) }, '+5 s'),
        h('button.btn.grow', { type: 'button', onclick: () => set(compute().clock.remaining - 5) }, '−5 s')),
      field('Or type the exact time on the scoreboard', input),
      h('button.btn.primary.block', {
        type: 'button',
        onclick: () => { const v = parseMmss(input.value); if (Number.isFinite(v)) set(v); else input.focus(); },
      }, 'Set clock'),
    ];
  });
}

async function endPeriod(s, early) {
  const c = ctx;
  if (early) await write('clock', { type: 'sync', period: s.clock.period, gameClock: 0 });
  await write('clock', { type: 'periodEnd', period: s.clock.period, gameClock: 0 });
  await reload();
  if (c.queue && c.queue.length) toast('Period over. Your queued subs are kept; clear them on this screen if you don’t need them.', { ms: 5000 });
}

async function menu() {
  const c = ctx;
  if (!c) return;
  const s = compute();
  const r = await sheet('Game', (close) => [
    syncConfigured() ? h('button.btn.block', { type: 'button', onclick: () => close('share') }, c.shared ? `Share ${c.tournament.kind === 'season' ? 'season' : 'tournament'} (QR) · shared` : `Share ${c.tournament.kind === 'season' ? 'season' : 'tournament'} (QR) with coaches’ phones`) : null,
    h('button.btn.block', { type: 'button', onclick: () => close('notes') }, 'Game notes'),
    h('button.btn.block', { type: 'button', onclick: () => close('log') }, 'Event log (edit or delete subs, goals, plays)'),
    h('button.btn.block', { type: 'button', onclick: () => close('plays') }, c.keyPlaysHidden ? 'Show key-play buttons' : 'Hide key-play buttons'),
    s.clock.phase === 'live' ? h('button.btn.block', { type: 'button', onclick: () => close('end') }, `End ${periodLabel(s.clock.period)} now`) : null,
    c.shared ? h('button.btn.block', { type: 'button', onclick: () => close('here') }, 'Who’s here') : null,
    c.fs.shotClockOn ? h('button.btn.block', { type: 'button', onclick: () => close('shot') }, c.shotHidden ? 'Show shot clock' : 'Hide shot clock (this game)') : null,
    h('a.btn.block', { href: `#/g/${c.game.id}` }, 'Game setup (plan next period)'),
    s.clock.phase !== 'pre' ? h('button.btn.danger.block', { type: 'button', onclick: () => close('reset') }, 'Reset game…') : null,
    h('p.small.muted', c.wakeLockOk === false ? 'This phone didn’t allow keeping the screen awake; set Auto-Lock to Never in iPhone Settings during games.' : 'The screen stays awake on this page.'),
  ]);
  if (r === 'share') {
    await openShareSheet(c.game.tournamentId);
    if (ctx === c) { c.shared = !!(await getShare(c.game.tournamentId)); build(); }
  }
  if (r === 'notes') hostNotes(c.game.id, { team: c.team, tournament: c.tournament });
  if (r === 'log') eventLog();
  if (r === 'reset') resetThisGame();
  if (r === 'plays') { c.keyPlaysHidden = !c.keyPlaysHidden; writePref('keyPlaysHidden', c.keyPlaysHidden); build(); }
  if (r === 'here') await hereSheet();
  if (r === 'shot') { c.shotHidden = !c.shotHidden; writePref(`shotHidden:${c.game.id}`, c.shotHidden); build(); }
  if (r === 'end' && await confirmSheet(`End ${periodLabel(s.clock.period)}?`, 'Use this if the horn went before the app’s clock reached 0:00. The clock is set to 0:00 and every shift closes.', { ok: 'End period' })) {
    await endPeriod(compute(), true);
  }
}

/** An event recorded on a phone after its role was handed to another phone. */
function afterMove(e) {
  if (!e.coachId || !['stat', 'clock'].includes(e.kind)) return false;
  const at = roleMovedAt(ctx.raw || [], e.kind === 'stat' ? 'Stats' : 'Clock', e.coachId);
  return at != null && e.wallTime > at;
}

async function eventLog() {
  const c = ctx;
  const list = c.events.filter((e) => ['sub', 'slotChange', 'availability', 'clock', 'stat'].includes(e.kind)
    && !(e.kind === 'clock' && e.type === 'shotReset') && !(e.kind === 'stat' && e.type === 'assist'));
  const name = (id) => (id ? `${jersey(c.byId.get(id))} ${displayName(c.byId.get(id) || {})}` : '—');
  const describe = (e) => {
    if (e.kind === 'clock') return { periodStart: 'Period start', periodEnd: 'Period end', sync: `Clock set to ${mmss(e.gameClock)}`, stop: 'Clock stopped', start: 'Clock started' }[e.type] || e.type;
    if (e.kind === 'slotChange') return `Swap: ${Object.entries(e.assignments).map(([s, id]) => `${name(id)} → ${s}`).join(', ')}`;
    if (e.kind === 'availability') return `${name(e.playerId)} marked ${e.available ? 'available' : 'out'}`;
    if (e.kind === 'stat') return describeStat(e);
    return `${name(e.playerIn)} in at ${e.slot}${e.playerOut ? `, ${name(e.playerOut)} out` : ''}`;
  };
  const sorted = [...list].sort((a, b) => (b.period - a.period) || (a.gameClock - b.gameClock) || (b.wallTime - a.wallTime));
  const r = await sheet('Event log', (close) => [
    sorted.length ? h('div.list', sorted.map((e) => h(['sub', 'stat'].includes(e.kind) ? 'button.list-item' : 'div.list-item', {
      type: ['sub', 'stat'].includes(e.kind) ? 'button' : null,
      onclick: ['sub', 'stat'].includes(e.kind) ? () => close(e) : null,
    },
    h('span.mono.log-time', `${periodLabel(e.period)} ${mmss(e.gameClock ?? 0)}`),
    h('div.grow', h('div', describe(e)),
      e.amended ? h('div.small.muted', 'edited') : null,
      e.coachId && e.coachId !== c.myCoachId ? h('div.small.muted', `from ${coachName(e.coachId)}’s phone`) : null,
      afterMove(e) ? h('div.small.dup-flag', `Recorded after ${e.kind === 'stat' ? 'Stats' : 'Clock'} moved to another phone: check for a duplicate`) : null),
    ['sub', 'stat'].includes(e.kind) ? h('span.small.muted', 'Edit') : null))) : h('p.muted', 'No events yet.'),
    h('p.small.muted', 'Tap a sub, goal or play to change its time or player, or delete it. Everything recalculates immediately.'),
    h('button.btn.primary.block', { type: 'button', onclick: () => close() }, 'Close'),
  ]);
  if (r && r.kind === 'sub') editSub(r);
  if (r && r.kind === 'stat') editStat(r);
}

async function editSub(e) {
  const c = ctx;
  const r = await sheet(`Edit sub · ${periodLabel(e.period)}`, (close) => {
    const t = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(e.gameClock), 'data-noautofocus': '' });
    const who = h('select', { value: e.playerIn }, c.players.map((p) => h('option', { value: p.id }, `${jersey(p)} ${displayName(p)}`)));
    return [
      field('Game clock when it happened', t),
      field(`Coming in at ${e.slot}`, who),
      h('div.row.between',
        h('button.btn.danger', { type: 'button', onclick: () => close({ del: true }) }, 'Delete'),
        h('button.btn.primary', {
          type: 'button',
          onclick: () => {
            const v = parseMmss(t.value);
            if (!Number.isFinite(v) || v < 0 || v > c.L) { t.focus(); return; }
            close({ gameClock: v, playerIn: who.value });
          },
        }, 'Save')),
    ];
  });
  if (!r) return;
  if (r.del) {
    if (await confirmSheet('Delete this sub?', 'Times recalculate as if it never happened.', { ok: 'Delete', danger: true })) await voidEvent(e);
  } else {
    const changes = {};
    if (r.gameClock !== e.gameClock) changes.gameClock = r.gameClock;
    if (r.playerIn !== e.playerIn) changes.playerIn = r.playerIn;
    if (Object.keys(changes).length) await amendEvent(e, changes);
  }
  await reload();
}

async function resetThisGame() {
  const c = ctx;
  if (!c) return;
  if (await confirmAndResetGame(c.game, gameLabel(c.game, c.gi))) {
    c.goingToSummary = false;
    c.game = { ...c.game, status: 'planned' };
    await reload();
    toast('Game reset. Tap Start at the horn to play it again.');
  }
}

// ---------------------------------------------------------------- period alert

/**
 * Pop-up (and vibration where the phone allows it) when the set amount of
 * time is left in a period, once per period. It only fires as the clock
 * crosses the mark, not when the app is reopened later in the period.
 */
function periodAlert(s) {
  const c = ctx;
  const a = c.team.defaults.alerts || {};
  const at = a.periodLeftSec || 0;
  if (!at || s.clock.phase !== 'live') return;
  const left = s.clock.remaining;
  const key = `alert:${c.game.id}:${s.clock.period}`;
  if (left > at || left <= 0 || left < at - 10) return;
  if (c.alerted?.[key] || readPref(key, false)) return;
  c.alerted = { ...(c.alerted || {}), [key]: true };
  writePref(key, true);
  showAlert(`${mmss(at)} left in ${periodLabel(s.clock.period)}`, a.vibrate !== false);
}

function showAlert(text, vibrate) {
  const old = document.querySelector('.period-alert');
  if (old) old.remove();
  const el = h('div.period-alert', { role: 'alert' },
    h('div.pa-text', text),
    h('button.pa-ok', { type: 'button', onclick: () => el.remove() }, 'OK'));
  document.body.append(el);
  setTimeout(() => el.remove(), 10000);
  if (vibrate) buzz();
}

/** Vibrate: Android via navigator.vibrate; on iPhone (no vibrate API) try the iOS 18 switch-haptic trick. */
function buzz() {
  try {
    if (typeof navigator.vibrate === 'function' && navigator.vibrate([400, 150, 400, 150, 400])) return;
  } catch { /* not allowed */ }
  try {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    label.append(input);
    label.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.append(label);
    [0, 200, 400].forEach((ms) => setTimeout(() => label.click(), ms));
    setTimeout(() => label.remove(), 1000);
  } catch { /* no haptics */ }
}

// ---------------------------------------------------------------- helpers

/** Event times are kept to a tenth of a second. */
const r1 = (x) => Math.round(x * 10) / 10;

/** Tap vs long-press (500 ms) without losing the tap. */
function pressable(el, onTap, onLong) {
  let timer = null;
  let long = false;
  el.addEventListener('pointerdown', () => {
    long = false;
    timer = setTimeout(() => { long = true; onLong(); }, 500);
  });
  const cancel = () => clearTimeout(timer);
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointerleave', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    if (long) { long = false; return; }
    onTap();
  });
}

async function keepAwake() {
  if (!ctx) return;
  try {
    if ('wakeLock' in navigator) {
      ctx.wakeLock = await navigator.wakeLock.request('screen');
      ctx.wakeLockOk = true;
    } else ctx.wakeLockOk = false;
  } catch {
    if (ctx) ctx.wakeLockOk = false;
  }
}

function readPref(key, fallback) {
  try { const v = localStorage.getItem(`lax:${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(`lax:${key}`, JSON.stringify(value)); } catch { /* private mode */ }
}
