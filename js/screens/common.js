// Pieces shared by the Tournament and Game setup screens.
import { h, field, sheet, confirmSheet } from '../ui.js';
import { displayName } from '../data.js';
import { slotsFor, slotFits, slotGroup } from '../lineup.js';
import { mmss, parseMmss } from '../format.js';
import { POSITION_NAMES } from '../defaults.js';

export const jersey = (p) => (p && p.jersey ? `#${p.jersey}` : '#–');
export const playerLabel = (p) => (p ? `${jersey(p)} ${displayName(p)}` : '—');

/**
 * Detail line made of parts ("Sun, Dec 6 · 1:15 PM", "Field 3", "Final"):
 * each part stays on one line; a wrap can only happen between parts.
 */
export function metaParts(parts) {
  const list = parts.filter(Boolean);
  return list.flatMap((p, i) => [i ? ' · ' : null, h('span.nowrap', p)]).filter(Boolean);
}

export function gameLabel(game, index) {
  return `Game ${index + 1}${game.opponent ? ` vs ${game.opponent}` : ''}`;
}

export function posBadge(pos, { changed = false, onClick = null } = {}) {
  const el = h(onClick ? 'button.pos' : 'span.pos', {
    type: onClick ? 'button' : null,
    class: `pos-${pos}${changed ? ' changed' : ''}`,
    title: POSITION_NAMES[pos] + (changed ? ' (changed for this game)' : ''),
    'aria-label': `Position ${POSITION_NAMES[pos]}${changed ? ', changed for this game' : ''}`,
    onclick: onClick,
  }, pos === 'F' ? 'Flex' : pos);
  return el;
}

/** Add or edit a game. Resolves with {action:'save', game} | {action:'delete'} | undefined. */
export function editGameSheet(tournament, game) {
  const isNew = !game;
  const draft = { ...(game || { opponent: '', startTime: '', field: '', periodLengthSec: tournament.formatSettings.periodLengthSec }) };
  return sheet(isNew ? 'Add game' : 'Edit game', (close) => {
    const opp = h('input', { type: 'text', value: draft.opponent, placeholder: 'Opponent', maxlength: 40, autocomplete: 'off', autocapitalize: 'words' });
    const start = h('input', { type: 'datetime-local', value: draft.startTime || '', 'data-noautofocus': '' });
    const fld = h('input', { type: 'text', value: draft.field || '', placeholder: 'e.g. Field 3', maxlength: 30, autocomplete: 'off', 'data-noautofocus': '' });
    const len = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(draft.periodLengthSec), 'data-noautofocus': '' });
    const msg = h('div');
    return [
      field('Opponent', opp),
      field('Date and start time', start),
      h('div.grid2', field('Field', fld), field(`${tournament.format === 'sixes' && tournament.formatSettings.periods === 2 ? 'Half' : 'Period'} length`, len)),
      msg,
      h('div.row.between',
        isNew ? h('span') : h('button.btn.danger', { type: 'button', onclick: () => close({ action: 'delete' }) }, 'Delete'),
        h('div.row',
          h('button.btn', { type: 'button', onclick: () => close() }, 'Cancel'),
          h('button.btn.primary', {
            type: 'button',
            onclick: () => {
              const sec = parseMmss(len.value);
              if (!Number.isFinite(sec) || sec < 60) { msg.replaceChildren(h('div.errbox', 'Enter a length like 17:00.')); return; }
              Object.assign(draft, { opponent: opp.value.trim(), startTime: start.value, field: fld.value.trim(), periodLengthSec: sec });
              close({ action: 'save', game: draft });
            },
          }, isNew ? 'Add' : 'Save'))),
    ];
  });
}

/** Confirm deleting a game, warning if it has been played. */
export function confirmDeleteGame(label, hasEvents) {
  return confirmSheet('Delete game?',
    hasEvents
      ? `${label} has been played. Deleting it removes its plan and its whole game log (subs, goals, stats). Back up first if you might need it.`
      : `Delete ${label} and its lineups?`,
    { ok: 'Delete', danger: true });
}

/**
 * Pick where a player goes in one lineup: a slot, goal or the bench.
 * Resolves with 'G' | 'bench' | slot name | undefined.
 */
export function slotPickerSheet({ title, subtitle, tournament, lineup, player, players, position }) {
  const slots = slotsFor(tournament.format, lineup.formation, tournament.formatSettings.playersOnField);
  const byId = new Map(players.map((p) => [p.id, p]));
  const where = lineup.goalieId === player.id ? 'G' : (Object.entries(lineup.slots || {}).find(([, pid]) => pid === player.id) || [])[0] || 'bench';
  const groups = [...new Set(slots.map(slotGroup))];
  return sheet(title, (close) => [
    subtitle ? h('p.sheet-msg.muted', subtitle) : null,
    groups.map((g) => h('div.slot-row', slots.filter((s) => slotGroup(s) === g).map((s) => slotButton(s, lineup.slots?.[s], () => close(s))))),
    h('div.slot-row', slotButton('G', lineup.goalieId, () => close('G'), 'Goalie'), h('button.slotbtn.bench', {
      type: 'button', class: where === 'bench' ? 'here' : '', onclick: () => close('bench'),
    }, h('strong', 'Bench'), h('span', where === 'bench' ? 'here now' : 'not starting'))),
    h('p.small.muted', '⚠ marks a slot that doesn’t match this player’s position for this game. It’s allowed.'),
  ]);
  function slotButton(s, occupantId, onClick, label = s) {
    const occ = occupantId ? byId.get(occupantId) : null;
    const isHere = occupantId === player.id;
    const warn = !isHere && !slotFits(position, s);
    return h('button.slotbtn', { type: 'button', class: isHere ? 'here' : '', onclick: onClick },
      h('strong', label, warn ? h('span.warn-mark', { title: 'Position mismatch' }, ' ⚠') : null),
      h('span', isHere ? 'here now' : occ ? playerLabel(occ) : 'open'));
  }
}

/**
 * Pick a player for one slot (or goal). Lists available players, those that
 * fit the slot first. Resolves with playerId | 'clear' | undefined.
 */
export function playerPickerSheet({ title, slot, lineup, players, isAvailable, posOf, startsInGame = {} }) {
  const whereOf = (pid) => (lineup.goalieId === pid ? 'G' : (Object.entries(lineup.slots || {}).find(([, x]) => x === pid) || [])[0]);
  const avail = players.filter((p) => isAvailable(p.id));
  const fits = (p) => slotFits(posOf(p.id), slot);
  avail.sort((a, b) => (fits(b) - fits(a)) || (!!whereOf(a.id) - !!whereOf(b.id)) || ((startsInGame[a.id] || 0) - (startsInGame[b.id] || 0)));
  const current = slot === 'G' ? lineup.goalieId : lineup.slots?.[slot];
  return sheet(title, (close) => [
    h('div.list', avail.map((p) => {
      const at = whereOf(p.id);
      return h('button.list-item', { type: 'button', class: p.id === current ? 'selected' : '', onclick: () => close(p.id) },
        h('span.jersey', p.jersey || '–'),
        h('div.grow', h('div.pname', displayName(p)),
          h('div.psub', [
            at ? (at === 'G' ? 'in goal' : `in ${at}`) : 'bench',
            startsInGame[p.id] ? `${startsInGame[p.id]} start${startsInGame[p.id] === 1 ? '' : 's'} this game` : null,
          ].filter(Boolean).join(' · '))),
        fits(p) ? null : h('span.warn-mark', { title: 'Position mismatch' }, '⚠'),
        posBadge(posOf(p.id)));
    })),
    current ? h('button.btn.block', { type: 'button', onclick: () => close('clear') }, 'Leave this spot empty') : null,
  ]);
}

/** Edit owed time (mm:ss). Resolves with seconds, 0 to clear, or undefined. */
export function owedSheet(name, seconds) {
  return sheet(`Owed time: ${name}`, (close) => {
    const input = h('input', { type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(seconds) });
    return [
      field('Owed (min:sec)', input, 'Added to this player’s par in the next game so they can catch up. Resets with each new tournament.'),
      h('div.row.between',
        h('button.btn', { type: 'button', onclick: () => close(0) }, 'Clear'),
        h('button.btn.primary', {
          type: 'button',
          onclick: () => {
            const v = parseMmss(input.value);
            if (Number.isFinite(v) && v >= 0) close(v); else input.focus();
          },
        }, 'Save')),
    ];
  });
}

/**
 * Reset a game, with two separate confirmations (and a backup offer) so it
 * can't happen by accident. Resolves true if the game was reset.
 */
export async function confirmAndResetGame(game, label) {
  const { sheet: openSheet } = await import('../ui.js');
  const { resetGame } = await import('../data.js');
  const { shareBackup } = await import('../backup.js');
  const step1 = await openSheet('Reset this game?', (close) => [
    h('p.sheet-msg', `This clears everything recorded in ${label}: the clock, every sub, goal and play, and all minutes. The game goes back to "not started" so you can start it over. The lineup plan is kept.`),
    h('div.warnbox', 'Owed time for later games is recalculated without this game.'),
    h('button.btn.block', { type: 'button', onclick: async () => { try { await shareBackup(); } catch { /* cancelled */ } } }, 'Back up first (recommended)'),
    h('div.row.between',
      h('button.btn', { type: 'button', onclick: () => close(false) }, 'Cancel'),
      h('button.btn.danger', { type: 'button', onclick: () => close(true) }, 'Continue…')),
  ]);
  if (!step1) return false;
  const step2 = await openSheet('Are you sure?', (close) => [
    h('p.sheet-msg', h('strong', `Reset ${label}?`), ' The app can’t bring this game’s record back afterwards (only a backup can).'),
    h('div.row.between',
      h('button.btn.primary', { type: 'button', onclick: () => close(false) }, 'No, keep it'),
      h('button.btn.danger', { type: 'button', onclick: () => close(true) }, 'Yes, reset the game')),
  ]);
  if (!step2) return false;
  await resetGame(game.id);
  return true;
}
