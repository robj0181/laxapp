// Game setup: availability, per-game positions, goalies, and the starting
// lineup for each period (by named slot), with Copy from last game, Suggest
// lineup, Apply lines and templates.
import { h, clear, setHeader, field, segmented, sheet, confirmSheet, toast } from '../ui.js';
import { openShareSheet } from './sharing.js';
import { hostNotes } from './notes.js';
import { syncConfigured } from '../share.js';
import { gameRoles, toggleRole } from '../roles.js';
import { ROLES } from '../defaults.js';
import {
  loadTournament, saveLineup, emptyLineup, setRosterEntry, displayName, fullName, periodShort, saveGame,
  getTemplates, saveTemplate, deleteRecord, gameHasEvents, deleteGame, setPeriodPosition,
} from '../data.js';
import { get } from '../db.js';
import {
  makeRosterLookup, slotsFor, slotGroup, slotFits, assignPlayer, removePlayer, planLineups,
  tournamentColumns, nextPosition, normalizeLineup, defaultPosition, balanceLabel, lineGroups, applyLineUnit, countStarts,
} from '../lineup.js';
import { mmss, gameTime } from '../format.js';
import { refresh, go } from '../app.js';
import { jersey, gameLabel, posBadge, playerPickerSheet, editGameSheet, confirmDeleteGame } from './common.js';
import { tournamentOwed } from '../owed.js';

const selectedPeriod = new Map(); // gameId -> period shown

export async function render({ params }) {
  const game = await get('games', params[0]);
  if (!game) {
    setHeader({ title: 'Game', back: '#/tournaments' });
    return h('div.card.empty', 'This game no longer exists.');
  }
  const data = await loadTournament(game.tournamentId);
  const { tournament, games, players, lineups } = data;
  const gi = games.findIndex((g) => g.id === game.id);
  const lookup = makeRosterLookup(data);
  const fs = tournament.formatSettings;
  const period = Math.min(selectedPeriod.get(game.id) || 1, fs.periods);
  const key = `${game.id}:${period}`;
  const lineup = lineups[key] || emptyLineup(tournament, game.id, period);
  const slots = slotsFor(tournament.format, lineup.formation, fs.playersOnField);
  const byId = new Map(players.map((p) => [p.id, p]));
  const isAvail = (pid) => lookup.isAvailable(game.id, pid);
  const posOf = (pid) => lookup.posOf(game.id, pid, period);
  const gameLineups = Array.from({ length: fs.periods }, (_, i) => lineups[`${game.id}:${i + 1}`]).filter(Boolean);
  const startsInGame = countStarts(gameLineups).field;
  const owedIn = (await tournamentOwed(data)).before[game.id] || {};
  const owedList = players.filter((p) => owedIn[p.id] > 0 && isAvail(p.id)).sort((a, b) => owedIn[b.id] - owedIn[a.id]);

  setHeader({
    title: gameLabel(game, gi),
    back: `#/t/${tournament.id}/games`,
    actions: [
      h('button.btn.share-btn', { type: 'button', onclick: () => hostNotes(game.id, { team: data.team, tournament }) }, 'Notes'),
      syncConfigured() ? h('button.btn.share-btn', { type: 'button', onclick: () => openShareSheet(game.tournamentId) }, 'Share') : null,
    ],
  });

  // ---- actions
  const saveAndRefresh = async (l, msg) => { await saveLineup(l); if (msg) toast(msg); refresh(); };

  const pickFor = async (slot) => {
    const pid = await playerPickerSheet({
      title: `${periodShort(tournament, period)} · ${slot === 'G' ? 'Goalie' : slot}`, slot, lineup, players, isAvailable: isAvail, posOf, startsInGame,
    });
    if (!pid) return;
    if (pid === 'clear') {
      const occ = slot === 'G' ? lineup.goalieId : lineup.slots[slot];
      return saveAndRefresh(removePlayer(lineup, occ));
    }
    const r = assignPlayer(lineup, pid, slot);
    await saveLineup(r.lineup);
    if (r.displaced && !r.swappedTo) toast(`${displayName(byId.get(r.displaced))} moved to the bench.`);
    if (slot === 'G') await defaultNextGoalie(pid);
    refresh();
  };

  // Second-period (next-period) goalie defaults to the other Goalie-position player.
  const defaultNextGoalie = async (pid) => {
    if (period >= fs.periods) return;
    const nk = `${game.id}:${period + 1}`;
    const next = lineups[nk];
    if (next && next.goalieId) return;
    const other = players.find((p) => p.id !== pid && lookup.posOf(game.id, p.id, period + 1) === 'G' && isAvail(p.id) && !Object.values(next?.slots || {}).includes(p.id));
    if (other) {
      await saveLineup({ ...(next || emptyLineup(tournament, game.id, period + 1)), goalieId: other.id });
      toast(`${displayName(other)} set as goalie for ${periodShort(tournament, period + 1)}.`);
    }
  };

  const suggest = async () => {
    const columns = tournamentColumns(tournament, games);
    const base = { ...lineup, slots: {} };
    const plan = planLineups({
      columns, lineups: { ...lineups, [key]: base }, players, lookup, tournament, targets: new Set([key]),
      mode: 'fill', owed: owedIn, owedFirst: true,
    });
    await saveAndRefresh(plan[key], 'Suggested lineup filled in. Tap any spot to change it.');
  };

  const copyLast = async () => {
    if (gi <= 0) { toast('This is the first game, so there’s nothing to copy.'); return; }
    const prevGame = games[gi - 1];
    const src = lineups[`${prevGame.id}:${period}`];
    if (!src) { toast(`${gameLabel(prevGame, gi - 1)} has no ${periodShort(tournament, period)} lineup.`); return; }
    const l = emptyLineup(tournament, game.id, period);
    let dropped = 0;
    if (src.goalieId) { if (isAvail(src.goalieId)) l.goalieId = src.goalieId; else dropped++; }
    for (const [s, pid] of Object.entries(normalizeLineup(src, tournament.format).slots || {})) {
      if (!slots.includes(s)) continue;
      if (isAvail(pid)) l.slots[s] = pid; else dropped++;
    }
    await saveAndRefresh(l, dropped ? `Copied. ${dropped} player${dropped === 1 ? ' isn’t' : 's aren’t'} available, so those spots are open.` : 'Copied from the last game.');
  };

  const applyLines = async () => {
    const lines = tournament.lines || [];
    const groups = lineGroups(tournament.format);
    const choice = {};
    const ok = await sheet(`Apply lines · ${periodShort(tournament, period)}`, (close) => [
      groups.map((g) => field(g.label, segmented([{ value: '', label: 'Keep' }, ...lines.map((l) => ({ value: l.id, label: l.name }))], '',
        (v) => { choice[g.group] = v; }, { name: g.label }))),
      h('button.btn.primary.block', { type: 'button', onclick: () => close(true) }, 'Apply'),
    ]);
    if (!ok) return;
    let l = lineup;
    const skipped = [];
    for (const g of groups) {
      const line = lines.find((x) => x.id === choice[g.group]);
      if (!line) continue;
      const r = applyLineUnit(l, line, g.group, { slots, isAvailable: isAvail });
      l = r.lineup;
      skipped.push(...r.skipped);
    }
    await saveAndRefresh(l, skipped.length ? `Lines applied. Open spots: ${skipped.map((pid) => displayName(byId.get(pid) || {})).join(', ')} not available or already placed.` : 'Lines applied.');
  };

  const templates = async () => {
    const list = await getTemplates(tournament.format);
    const r = await sheet('Lineup templates', (close) => [
      list.length
        ? h('div.list', list.map((t) => h('div.list-item',
          h('button.grow.linkish.big-link', { type: 'button', onclick: () => close({ apply: t }) }, t.name),
          h('button.icon-btn', { type: 'button', 'aria-label': `Delete ${t.name}`, onclick: () => close({ remove: t }) }, '✕'))))
        : h('p.muted', 'No templates yet.'),
      h('button.btn.primary.block', { type: 'button', onclick: () => close({ save: true }) }, `Save ${periodShort(tournament, period)} lineup as a template`),
    ]);
    if (!r) return;
    if (r.apply) {
      const t = r.apply;
      const l = emptyLineup(tournament, game.id, period);
      let dropped = 0;
      if (t.goalieId) { if (byId.has(t.goalieId) && isAvail(t.goalieId)) l.goalieId = t.goalieId; else dropped++; }
      for (const [s, pid] of Object.entries(normalizeLineup(t, tournament.format).slots || {})) {
        if (!slots.includes(s)) continue;
        if (byId.has(pid) && isAvail(pid)) l.slots[s] = pid; else dropped++;
      }
      await saveAndRefresh(l, dropped ? `“${t.name}” applied; ${dropped} spot${dropped === 1 ? '' : 's'} open.` : `“${t.name}” applied.`);
    } else if (r.remove) {
      if (await confirmSheet('Delete template?', `Delete “${r.remove.name}”?`, { ok: 'Delete', danger: true })) { await deleteRecord('templates', r.remove.id); toast('Template deleted.'); }
    } else if (r.save) {
      const name = await sheet('Template name', (close) => {
        const input = h('input', { type: 'text', placeholder: 'e.g. Balanced A', maxlength: 30, autocomplete: 'off' });
        return [input, h('button.btn.primary.block', { type: 'button', onclick: () => input.value.trim() && close(input.value.trim()) }, 'Save')];
      });
      if (name) {
        await saveTemplate({ name, format: tournament.format, formation: lineup.formation, goalieId: lineup.goalieId, slots: { ...lineup.slots } });
        toast(`Saved “${name}”.`);
      }
    }
  };

  const clearLineup = async () => {
    if (await confirmSheet('Clear lineup?', `Clear the ${periodShort(tournament, period)} goalie and starters?`, { ok: 'Clear', danger: true })) {
      await saveAndRefresh({ ...lineup, goalieId: null, slots: {} });
    }
  };

  const toggleAvail = async (p) => {
    const nowAvail = !isAvail(p.id);
    await setRosterEntry(game.id, p.id, { available: nowAvail });
    if (!nowAvail) {
      let removed = 0;
      for (const l of gameLineups) {
        if (l.goalieId === p.id || Object.values(l.slots || {}).includes(p.id)) { await saveLineup(removePlayer(l, p.id)); removed++; }
      }
      if (removed) toast(`${displayName(p)} removed from ${removed} lineup${removed === 1 ? '' : 's'} in this game.`);
    }
    refresh();
  };

  const cyclePos = async (p) => {
    await setPeriodPosition(game.id, p, period, nextPosition(posOf(p.id), tournament.format), { periods: fs.periods, format: tournament.format });
    refresh();
  };

  const editGame = async () => {
    const r = await editGameSheet(tournament, game);
    if (r?.action === 'save') { await saveGame({ ...game, ...r.game }); refresh(); }
    if (r?.action === 'delete' && await confirmDeleteGame(gameLabel(game, gi), await gameHasEvents(game.id))) {
      await deleteGame(tournament, game.id);
      toast('Game deleted.');
      go(`#/t/${tournament.id}/games`);
    }
  };

  // ---- view
  const tile = (slot) => {
    const pid = slot === 'G' ? lineup.goalieId : lineup.slots[slot];
    const p = pid ? byId.get(pid) : null;
    const warn = p && !slotFits(posOf(pid), slot);
    return h('button.slot-tile', { type: 'button', class: `${p ? 'filled' : 'empty'}${slot === 'G' ? ' goalie' : ''}`, onclick: () => pickFor(slot) },
      h('span.slot-name', slot === 'G' ? 'Goalie' : slot, warn ? h('span.warn-mark', { title: 'Position mismatch (allowed)' }, ' ⚠') : null),
      p ? [h('span.slot-jersey', jersey(p)), h('span.slot-player', displayName(p))] : h('span.slot-open', 'Tap to fill'));
  };
  const rows = ['A', 'M', 'D', 'F'].map((g) => slots.filter((s) => slotGroup(s) === g)).filter((r) => r.length);
  const filled = Object.values(lineup.slots).filter(Boolean).length;
  const availCount = players.filter((p) => isAvail(p.id)).length;

  return h('div',
    h('button.card.game-info', { type: 'button', onclick: editGame },
      h('div.row.between',
        h('div', h('strong', gameLabel(game, gi)),
          h('div.small.muted', [gameTime(game.startTime), game.field, `${mmss(game.periodLengthSec)} ${tournament.format === 'sixes' && fs.periods === 2 ? 'halves' : 'periods'}`].filter(Boolean).join(' · '))),
        h('span.small.muted', 'Edit ✎'))),

    owedList.length ? h('div.banner.warn', h('span', `Owed from earlier games: ${owedList.map((p) => `${jersey(p)} ${displayName(p)} ${mmss(owedIn[p.id])}`).join(', ')}. Suggest lineup starts them first; in the game their par is raised so the flags show whether they catch up.`)) : null,
    h('h3.section-title', 'Starting lineups'),
    segmented(Array.from({ length: fs.periods }, (_, i) => {
      const l = lineups[`${game.id}:${i + 1}`];
      const n = l ? Object.values(l.slots || {}).filter(Boolean).length : 0;
      return { value: i + 1, label: `${periodShort(tournament, i + 1)} ${n}/${slots.length}${l?.goalieId ? '+G' : ''}` };
    }), period, (v) => { selectedPeriod.set(game.id, v); refresh(); }, { name: 'Period' }),
    h('div.card.stack', { style: { marginTop: '10px' } },
      h('div.row.between',
        h('span.chip', tournament.format === 'sixes' ? 'Sixes: 3 attack, 2 defense' : 'Field'),
        h('span.chip', { title: 'Position balance on the field' }, balanceLabel(lineup, game.id, lookup, tournament.format))),
      h('div.pitch',
        rows.map((r) => h('div.pitch-row', r.map(tile))),
        h('div.pitch-row', tile('G'))),
      h('p.small.muted.center', { style: { margin: 0 } }, `${filled} of ${slots.length} field spots filled${lineup.goalieId ? ', goalie set' : ', no goalie yet'}. Tap a spot, then a player. ⚠ = position mismatch (allowed).`),
      h('div.btn-grid',
        h('button.btn', { type: 'button', onclick: suggest }, 'Suggest lineup'),
        h('button.btn', { type: 'button', onclick: copyLast }, 'Copy from last game'),
        (tournament.lines || []).length ? h('button.btn', { type: 'button', onclick: applyLines }, 'Apply lines') : null,
        h('button.btn', { type: 'button', onclick: templates }, 'Templates'),
        h('button.btn', { type: 'button', onclick: clearLineup }, 'Clear')),
    ),

    h('h3.section-title', `Players for this game · ${availCount} available · positions for ${periodShort(tournament, period)}`),
    h('div.list', players.map((p) => {
      const avail = isAvail(p.id);
      const startsIn = gameLineups.filter((l) => Object.values(l.slots || {}).includes(p.id)).map((l) => periodShort(tournament, l.period));
      const inGoal = gameLineups.filter((l) => l.goalieId === p.id).map((l) => periodShort(tournament, l.period));
      return h('div.list-item', { class: avail ? '' : 'dim' },
        h('span.jersey', p.jersey || '–'),
        h('div.grow',
          h('div.pname', p.nickname || fullName(p)),
          h('div.psub', avail
            ? [startsIn.length ? `Starts ${startsIn.join(', ')}` : 'Not starting', inGoal.length ? `In goal ${inGoal.join(', ')}` : null].filter(Boolean).join(' · ')
            : 'Out for this game')),
        avail ? posBadge(posOf(p.id), { changed: lookup.positionChanged(game.id, p.id, period), onClick: () => cyclePos(p) }) : null,
        h('button.avail-btn', { type: 'button', class: avail ? 'is-in' : 'is-out', 'aria-pressed': String(avail), onclick: () => toggleAvail(p) }, avail ? 'In' : 'Out'));
    })),
    h('p.small.muted', `Tap a position badge to change it for ${periodShort(tournament, period)} of this game only (a dot marks a change). Pick another ${tournament.format === 'sixes' && fs.periods === 2 ? 'half' : 'period'} above to change that one. The roster isn’t changed.`),

    coachesCard(game, data.team),

    h('div.card.center', { style: { marginTop: '18px' } },
      h('a.btn.primary.big.block', { href: game.status === 'final' ? `#/summary/${game.id}` : `#/live/${game.id}` },
        game.status === 'live' ? 'Back to live game' : game.status === 'final' ? 'Game over: open the Summary' : 'Go to game screen'),
      h('p.small.muted', { style: { marginBottom: 0 } }, game.status === 'planned' ? 'The clock starts only when you tap Start at the horn.' : '')),
  );
}

// ---------------------------------------------------------------- Coaches for this game
// Each coach's roles for this game (defaults come from Settings). A coach with
// no role can't open this game on their phone. Stage 2: shown to the coach;
// Stats and Clock phones that record events arrive in Stage 3.
function coachesCard(game, team) {
  const coaches = team.coaches || [];
  if (!coaches.length) {
    return h('div', h('h3.section-title', 'Coaches for this game'),
      h('p.small.muted', 'Add coaches in Settings to give them roles for each game.'));
  }
  // One coach per recording role (Subs, Stats, Clock) in a game; any number of Viewers.
  const setRoles = async (coach, roles) => {
    const fresh = await get('games', game.id);
    const next = { ...(fresh.coachRoles || {}), [coach.id]: roles };
    const moved = [];
    for (const r of roles.filter((x) => x !== 'Viewer')) {
      for (const other of coaches) {
        if (other.id === coach.id) continue;
        const theirs = gameRoles({ ...fresh, coachRoles: next }, other);
        if (theirs.includes(r)) {
          const left = theirs.filter((x) => x !== r);
          next[other.id] = left.length ? left : ['Viewer'];
          moved.push(`${r} from ${other.name}`);
        }
      }
    }
    await saveGame({ ...fresh, coachRoles: next });
    if (moved.length) toast(`Moved ${moved.join(', ')}.`);
    refresh();
  };
  return h('div',
    h('h3.section-title', 'Coaches for this game'),
    h('div.list', coaches.map((c) => {
      const roles = gameRoles(game, c);
      const changed = Array.isArray(game.coachRoles?.[c.id]);
      return h('div.list-item.coach-row',
        h('div.grow',
          h('div.pname', c.name),
          h('div.psub', roles.length ? `${roles.join(' + ')}${changed ? ' (this game)' : ''}` : 'No access to this game')),
        h('div.role-chips', { role: 'group', 'aria-label': `${c.name}’s roles for this game` }, ROLES.map((r) => {
          const on = roles.includes(r);
          return h('button.role-chip', {
            type: 'button', class: on ? 'on' : '', 'aria-pressed': String(on),
            onclick: () => setRoles(c, toggleRole(roles, r)),
          }, on ? `✓ ${r}` : r);
        })));
    })),
    h('p.small.muted', 'Roles start from each coach’s defaults in Settings. One coach per role (Subs, Stats, Clock); any number of Viewers. A coach needs a role to open this game on their phone. Subs stays on the phone that shares the game; Stats and Clock record from their own phones once the game is shared, and this phone covers any role whose coach hasn’t joined.'),
  );
}
