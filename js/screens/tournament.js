// Tournament: Games, Lineups (planning grid), Lines, Players (availability +
// owed time) and Settings tabs.
import { h, clear, setHeader, field, segmented, toggle, sheet, confirmSheet, toast } from '../ui.js';
import {
  loadTournament, saveTournament, addGame, saveGame, deleteGame, deleteTournament, gameHasEvents,
  saveLineup, saveLineups, emptyLineup, displayName, fullName, periodShort, setRosterEntry, getTeam, isSeason, kindWord,
} from '../data.js';
import {
  makeRosterLookup, tournamentColumns, countStarts, startOutliers, slotsFor,
  slotFits, assignPlayer, planLineups, planWithLines, lineGroups, LINE_COLORS, nextPosition,
  defaultPosition,
} from '../lineup.js';
import { setPeriodPosition } from '../data.js';
import { tournamentOwed, owedEdits, nextUnplayedGameId } from '../owed.js';
import { FORMATS } from '../defaults.js';
import { mmss, parseMmss, dateRange, gameTime } from '../format.js';
import { refresh, go } from '../app.js';
import {
  jersey, playerLabel, gameLabel, metaParts, posBadge, editGameSheet, confirmDeleteGame,
  slotPickerSheet, playerPickerSheet, owedSheet,
} from './common.js';
import { uuid } from '../ids.js';
import { openShareSheet } from './sharing.js';
import { syncConfigured } from '../share.js';

const TABS = [
  { id: 'games', label: 'Games' },
  { id: 'lineups', label: 'Lineups' },
  { id: 'lines', label: 'Lines' },
  { id: 'players', label: 'Players' },
  { id: 'settings', label: 'Settings' },
];
let gridMode = 'lineups'; // or 'positions'

export async function render({ params }) {
  const [id, tabParam] = params;
  const data = await loadTournament(id);
  if (!data) {
    setHeader({ title: 'Season or tournament', back: '#/tournaments' });
    return h('div.card.empty', 'This season or tournament no longer exists.');
  }
  const { tournament } = data;
  const tab = TABS.some((t) => t.id === tabParam) ? tabParam : 'games'; // always open on Games
  setHeader({
    title: tournament.name || (isSeason(tournament) ? 'Season' : 'Tournament'),
    back: '#/tournaments',
    actions: [
      syncConfigured() ? h('button.btn.share-btn', { type: 'button', onclick: () => openShareSheet(tournament.id) }, 'Share') : null,
      h('a.icon-btn', { href: `#/report/t/${tournament.id}`, 'aria-label': `${isSeason(tournament) ? 'Season' : 'Tournament'} report` }, 'Report'),
    ],
  });
  data.lookup = makeRosterLookup(data);
  data.columns = tournamentColumns(tournament, data.games);
  data.owed = await tournamentOwed(data);
  const allFinal = data.games.length && data.games.every((g) => g.status === 'final');

  const body = {
    games: gamesTab, lineups: lineupsTab, lines: linesTab, players: playersTab, settings: settingsTab,
  }[tab](data);

  return h('div',
    h('p.small.muted.center', { style: { margin: '0 0 10px' } },
      [isSeason(tournament) ? 'Season' : null, FORMATS[tournament.format].label, dateRange(tournament.startDate, tournament.endDate), tournament.location].filter(Boolean).join(' · ')),
    allFinal && !isSeason(tournament) ? h('div.banner', h('span', 'Tournament complete. Back up now so its games and minutes are safe.'),
      h('button.btn.primary', { type: 'button', onclick: backupNow }, 'Back up')) : null,
    h('nav.tabs', { role: 'tablist' }, TABS.map((t) => h('a.tab', {
      href: `#/t/${tournament.id}/${t.id}`, role: 'tab', 'aria-selected': String(t.id === tab), class: t.id === tab ? 'on' : '',
    }, t.label))),
    body,
  );
}

// ================================================================= Games
// Always in date order. Each tile: opponent, date and time, field, status,
// and the next step: Start game (not started), Enter game (in progress) or
// Summary (final). Tap the tile itself for Game setup.
function gamesTab({ tournament, games }) {
  const add = async () => {
    const r = await editGameSheet(tournament, null);
    if (r?.action === 'save') { await addGame(tournament, r.game); toast('Game added.'); refresh(); }
  };
  const edit = async (game, i) => {
    const r = await editGameSheet(tournament, game);
    if (r?.action === 'save') { await saveGame({ ...game, ...r.game }); refresh(); }
    if (r?.action === 'delete') {
      const label = gameLabel(game, i);
      if (await confirmDeleteGame(label, await gameHasEvents(game.id))) { await deleteGame(tournament, game.id); toast('Game deleted.'); refresh(); }
    }
  };
  const statusWord = { planned: null, live: 'In progress', final: 'Final' };
  const action = (g) => (g.status === 'final'
    ? h('a.btn.tile-btn', { href: `#/summary/${g.id}` }, 'Summary')
    : g.status === 'live'
      ? h('a.btn.primary.tile-btn', { href: `#/live/${g.id}` }, 'Enter game')
      : h('a.btn.primary.tile-btn', { href: `#/live/${g.id}` }, 'Start game'));
  return h('div',
    games.length
      ? h('div.list', games.map((g, i) => h('div.list-item.game-row', { class: g.status === 'live' ? 'is-live' : '' },
        h('a.grow.game-link', { href: g.status === 'final' ? `#/summary/${g.id}` : `#/g/${g.id}` },
          h('div.pname', gameLabel(g, i)),
          h('div.psub', metaParts([gameTime(g.startTime) || 'No date yet', g.field, statusWord[g.status]]))),
        action(g),
        h('button.icon-btn', { type: 'button', 'aria-label': `Edit ${gameLabel(g, i)}`, onclick: () => edit(g, i) }, '✎'))))
      : h('div.card.empty', h('p', `Add the ${isSeason(tournament) ? 'season' : 'tournament'}’s games: opponent, date and time, and field. They’re listed by date.`)),
    h('button.btn.primary.block', { type: 'button', style: { marginTop: '12px' }, onclick: add }, '+ Add game'),
    games.length ? h('p.small.muted', 'Games are listed by date. Tap a game for its availability, positions, goalies, coach roles and starting lineups.') : null,
  );
}

function periodWord(t) {
  return t.format === 'sixes' && t.formatSettings.periods === 2 ? 'half' : 'period';
}

// ================================================================= Lineups grid
function lineupsTab(data) {
  const { tournament, games, players, lineups, lookup, columns } = data;
  if (!games.length) return h('div.card.empty', h('p', 'Add games first, then plan a starting lineup for every period here.'), h('a.btn', { href: `#/t/${tournament.id}/games` }, 'Add games'));
  if (!players.length) return h('div.card.empty', h('p', 'Add players to the roster first.'), h('a.btn', { href: '#/roster' }, 'Roster'));

  const nSlots = slotsFor(tournament.format, '3-2', tournament.formatSettings.playersOnField).length;
  const { field: fStarts, goalie: gStarts } = countStarts(Object.values(lineups));
  const eligible = players.filter((p) => !(tournament.tournamentAvailability || {})[p.id] && !(gStarts[p.id] > 0)).map((p) => p.id);
  const outliers = startOutliers(fStarts, eligible);

  const toolbar = h('div.row.between', { style: { marginBottom: '10px' } },
    segmented([{ value: 'lineups', label: 'Lineups' }, { value: 'positions', label: 'Positions' }], gridMode,
      (v) => { gridMode = v; refresh(); }, { name: 'Grid mode' }),
    gridMode === 'lineups' ? h('button.btn.primary', { type: 'button', onclick: () => autoPlan(data) }, 'Auto-plan') : null);

  return h('div',
    toolbar,
    gridMode === 'lineups' ? lineupGrid() : positionGrid(data),
    gridMode === 'lineups' ? h('p.small.muted', 'Tap a cell to place that player; tap the goalie row to pick the goalie. The number after each name is field starts; ',
      h('span.start-low', 'amber'), ' = far fewer than the rest, ', h('span.start-high', 'gray'), ' = far more. G = periods in goal. ⚠ = position mismatch (allowed).') : null,
  );

  function lineupGrid() {
    const gameIndex = new Map(games.map((g, i) => [g.id, i]));
    return h('div.grid-wrap', h('table.plan',
      h('thead',
        h('tr',
          h('th.sticky', { rowspan: 2 }, 'Player'),
          games.map((g, i) => h('th.game-head', { colspan: tournament.formatSettings.periods },
            h('a', { href: `#/g/${g.id}` }, `G${i + 1}`), g.opponent ? h('span.opp', g.opponent) : null))),
        h('tr', columns.map((c) => {
          const l = lineups[c.key];
          return h('th.col-head', { class: c.period === 1 ? 'first' : '' }, periodShort(tournament, c.period));
        })),
        h('tr.goalie-row',
          h('th.sticky', 'Goalie'),
          columns.map((c) => {
            const l = lineups[c.key];
            const gk = l && l.goalieId ? players.find((p) => p.id === l.goalieId) : null;
            return h('td', { class: c.period === 1 ? 'first' : '' }, h('button.cell.gk', {
              type: 'button', class: gk ? 'filled' : 'empty',
              'aria-label': `Goalie for G${gameIndex.get(c.gameId) + 1} ${periodShort(tournament, c.period)}: ${gk ? displayName(gk) : 'none'}`,
              onclick: () => pickGoalie(c),
            }, gk ? jersey(gk) : '+'));
          }))),
      h('tbody',
        players.map((p) => {
          const out = (tournament.tournamentAvailability || {})[p.id];
          const flag = outliers[p.id];
          return h('tr', { class: out ? 'out-row' : '' },
            h('th.sticky.pcell', { scope: 'row' },
              h('span.pj', jersey(p)), ' ', h('span.pn', displayName(p)),
              h('span.starts', { class: flag ? `start-${flag}` : '' }, String(fStarts[p.id] || 0)),
              gStarts[p.id] ? h('span.gstarts', `G${gStarts[p.id]}`) : null),
            columns.map((c) => cell(p, c)));
        }),
        h('tr.count-row',
          h('th.sticky', 'Filled'),
          columns.map((c) => {
            const l = lineups[c.key];
            const n = l ? Object.values(l.slots || {}).filter(Boolean).length : 0;
            const ok = n === nSlots && l && l.goalieId;
            return h('td', { class: `${c.period === 1 ? 'first' : ''} ${ok ? 'ok' : 'short'}` }, `${n}/${nSlots}${l && l.goalieId ? '' : ' ·no G'}`);
          }))),
    ));
  }

  function cell(p, c) {
    const l = lineups[c.key];
    const avail = lookup.isAvailable(c.gameId, p.id);
    let content = '';
    let cls = 'bench';
    let warn = false;
    if (!avail) { content = 'out'; cls = 'out'; }
    else if (l && l.goalieId === p.id) { content = 'G'; cls = 'in gk'; }
    else if (l) {
      const slot = Object.entries(l.slots || {}).find(([, pid]) => pid === p.id);
      if (slot) { content = slot[0]; cls = 'in'; warn = !slotFits(lookup.posOf(c.gameId, p.id, c.period), slot[0]); }
    }
    return h('td', { class: c.period === 1 ? 'first' : '' }, h('button.cell', {
      type: 'button', class: cls,
      'aria-label': `${displayName(p)}, ${periodShort(tournament, c.period)} of game ${games.findIndex((g) => g.id === c.gameId) + 1}: ${content || 'bench'}`,
      onclick: () => cellTap(p, c),
    }, content, warn ? h('span.warn-dot', { 'aria-hidden': 'true' }, '⚠') : null));
  }

  async function cellTap(p, c) {
    const gi = games.findIndex((g) => g.id === c.gameId);
    const title = `${playerLabel(p)} · G${gi + 1} ${periodShort(tournament, c.period)}`;
    if (!lookup.isAvailable(c.gameId, p.id)) {
      const ok = await confirmSheet(title, `${displayName(p)} is marked out for ${gameLabel(games[gi], gi)}. Mark them available for this game?`, { ok: 'Mark available' });
      if (ok) { await setRosterEntry(c.gameId, p.id, { available: true }); refresh(); }
      return;
    }
    const lineup = lineups[c.key] || emptyLineup(tournament, c.gameId, c.period);
    const target = await slotPickerSheet({
      title, subtitle: gameLabel(games[gi], gi), tournament, lineup, player: p, players, position: lookup.posOf(c.gameId, p.id, c.period),
    });
    if (!target) return;
    const r = assignPlayer(lineup, p.id, target);
    await saveLineup(r.lineup);
    if (r.displaced && !r.swappedTo) toast(`${displayName(players.find((x) => x.id === r.displaced))} moved to the bench.`);
    refresh();
  }

  async function pickGoalie(c) {
    const gi = games.findIndex((g) => g.id === c.gameId);
    const lineup = lineups[c.key] || emptyLineup(tournament, c.gameId, c.period);
    const pid = await playerPickerSheet({
      title: `Goalie · G${gi + 1} ${periodShort(tournament, c.period)}`, slot: 'G', lineup, players,
      isAvailable: (id) => lookup.isAvailable(c.gameId, id), posOf: (id) => lookup.posOf(c.gameId, id, c.period),
    });
    if (!pid) return;
    if (pid === 'clear') { await saveLineup({ ...lineup, goalieId: null }); refresh(); return; }
    const r = assignPlayer(lineup, pid, 'G');
    await saveLineup(r.lineup);
    // The next period's goalie defaults to the other Goalie-position player.
    const nextKey = `${c.gameId}:${c.period + 1}`;
    const next = lineups[nextKey];
    if (c.period < tournament.formatSettings.periods && !(next && next.goalieId)) {
      const other = players.find((p) => p.id !== pid && lookup.posOf(c.gameId, p.id, c.period + 1) === 'G' && lookup.isAvailable(c.gameId, p.id)
        && !Object.values(next?.slots || {}).includes(p.id));
      if (other) {
        await saveLineup({ ...(next || emptyLineup(tournament, c.gameId, c.period + 1)), goalieId: other.id });
        toast(`${displayName(other)} set as goalie for ${periodShort(tournament, c.period + 1)}.`);
      }
    }
    refresh();
  }
}

// Positions for each game and period (defaults from the roster; never saved back to it).
function positionGrid({ tournament, games, players, lookup, columns }) {
  return h('div',
    h('div.grid-wrap', h('table.plan.pos-grid',
      h('thead',
        h('tr', h('th.sticky', { rowspan: 2 }, 'Player'), games.map((g, i) => h('th.game-head', { colspan: tournament.formatSettings.periods },
          h('a', { href: `#/g/${g.id}` }, `G${i + 1}`), g.opponent ? h('span.opp', g.opponent) : null))),
        h('tr', columns.map((c) => h('th.col-head', { class: c.period === 1 ? 'first' : '' }, periodShort(tournament, c.period))))),
      h('tbody', players.map((p) => h('tr',
        h('th.sticky.pcell', { scope: 'row' }, h('span.pj', jersey(p)), ' ', h('span.pn', displayName(p))),
        columns.map((c) => {
          const avail = lookup.isAvailable(c.gameId, p.id);
          const pos = lookup.posOf(c.gameId, p.id, c.period);
          return h('td', { class: c.period === 1 ? 'first' : '' }, avail
            ? posBadge(pos, {
              changed: lookup.positionChanged(c.gameId, p.id, c.period),
              onClick: async () => {
                await setPeriodPosition(c.gameId, p, c.period, nextPosition(pos, tournament.format),
                  { periods: tournament.formatSettings.periods, format: tournament.format });
                refresh();
              },
            })
            : h('span.muted.small', 'out'));
        })))))),
    h('p.small.muted', 'Tap a badge to change that player’s position for one ', periodWord(tournament), ' of one game: ',
      tournament.format === 'sixes' ? 'Attack → Defense → Goalie → Flex.' : 'Attack → Midfield → Defense → Goalie → Flex.',
      ' A dot means it differs from the roster default. The roster isn’t changed.'));
}

async function autoPlan(data) {
  const { tournament, players, lineups, lookup, columns } = data;
  const lines = tournament.lines || [];
  const noGoalies = !players.some((p) => columns.some((c) => lookup.posOf(c.gameId, p.id, c.period) === 'G'));
  let useLines = lines.length > 0;
  const mode = await sheet('Auto-plan', (close) => [
    h('p.sheet-msg', 'Fills every period of every game, rotating starts evenly and keeping your attack/defense balance. Goalies rotate among players whose position is Goalie.'),
    noGoalies ? h('div.warnbox', 'No players have Goalie as their position, so goalies are left for you to pick.') : null,
    lines.length ? toggle(`Use lines (${lines.map((l) => l.name).join(', ')} take turns)`, useLines, (v) => { useLines = v; }) : null,
    h('button.btn.primary.block', { type: 'button', onclick: () => close('fill') }, 'Fill empty spots (keep my picks)'),
    h('button.btn.block', { type: 'button', onclick: () => close('replace') }, 'Re-plan everything'),
  ]);
  if (!mode) return;
  if (mode === 'replace' && Object.keys(lineups).length
    && !(await confirmSheet('Re-plan everything?', `This replaces every starting lineup and goalie in this ${kindWord(tournament)}.`, { ok: 'Re-plan', danger: true }))) return;
  const owed = data.owed.next;
  const args = { columns, lineups, players, lookup, tournament, targets: new Set(columns.map((c) => c.key)), mode, owed };
  const plan = useLines && lines.length ? planWithLines({ ...args, lines }) : planLineups(args);
  await saveLineups(Object.values(plan));
  const short = Object.values(plan).filter((l) => Object.keys(l.slots).length < slotsFor(tournament.format, l.formation, tournament.formatSettings.playersOnField).length).length;
  toast(short ? `Planned. ${short} period${short === 1 ? '' : 's'} couldn’t be filled (not enough available players).` : 'Lineups planned.', { ms: 5000 });
  refresh();
}

// ================================================================= Lines
function linesTab({ tournament, players }) {
  const lines = tournament.lines || [];
  const groups = lineGroups(tournament.format);
  const byId = new Map(players.map((p) => [p.id, p]));
  const save = async () => { await saveTournament(tournament); refresh(); };

  const addLine = async () => {
    const used = new Set(lines.map((l) => l.name));
    const preset = LINE_COLORS.find((c) => !used.has(c.name)) || LINE_COLORS[0];
    const line = { id: uuid(), name: preset.name, color: preset.color, units: {} };
    if (await editLine(tournament, line, players, true)) { tournament.lines = [...lines, line]; await save(); }
  };

  return h('div',
    h('p.small.muted', { style: { marginTop: 0 } },
      'Set lines once for the whole tournament, e.g. Blue and Gold, with an attack and a defense unit for each',
      tournament.format === 'field' ? ' (plus midfield)' : '',
      '. Mix them when filling a lineup (Blue attack with Gold defense), let Auto-plan rotate them, and change a whole unit in one tap during a game.'),
    lines.map((line) => h('button.card.line-card', {
      type: 'button',
      onclick: async () => {
        const draft = structuredClone(line);
        const r = await editLine(tournament, draft, players, false);
        if (r === 'delete') {
          if (await confirmSheet('Delete line?', `Delete the ${line.name} line? Lineups already planned stay as they are.`, { ok: 'Delete', danger: true })) {
            tournament.lines = lines.filter((l) => l.id !== line.id);
            await save();
          }
        } else if (r) {
          tournament.lines = lines.map((l) => (l.id === line.id ? draft : l));
          await save();
        }
      },
    },
    h('div.row', h('span.line-dot', { style: { background: line.color } }), h('strong', line.name)),
    groups.map((g) => h('div.line-unit',
      h('span.unit-label', g.label),
      h('div.unit-players', g.slots.map((s) => {
        const p = byId.get((line.units?.[g.group] || {})[s]);
        return h('span.unit-chip', { class: p ? '' : 'empty' }, h('b', s), ' ', p ? `${jersey(p)} ${displayName(p)}` : '—');
      })))))),
    h('button.btn.primary.block', { type: 'button', style: { marginTop: '12px' }, onclick: addLine }, '+ Add line'),
  );
}

/** Edit a line in place. Resolves true (save), 'delete', or undefined. */
function editLine(tournament, line, players, isNew) {
  const groups = lineGroups(tournament.format);
  const out = tournament.tournamentAvailability || {};
  const posOf = (pid) => defaultPosition(players.find((p) => p.id === pid), tournament.format);
  return sheet(isNew ? 'New line' : `Edit ${line.name} line`, (close) => {
    const body = h('div.stack');
    const name = h('input', { type: 'text', value: line.name, maxlength: 20, autocomplete: 'off', 'data-noautofocus': '' });
    const draw = () => {
      clear(body).append(
        field('Name', name),
        h('div.swatches', LINE_COLORS.map((c) => h('button.swatch', {
          type: 'button', class: line.color === c.color ? 'on' : '',
          onclick: () => { line.color = c.color; if (!name.value.trim() || LINE_COLORS.some((x) => x.name === name.value.trim())) name.value = c.name; draw(); },
        }, h('i', { style: { background: c.color } }), c.name))),
        ...groups.map((g) => {
          const unit = (line.units || {})[g.group] || {};
          return h('div.field',
            h('span.field-label', `${g.label} unit`),
            h('div.slot-row', g.slots.map((s) => {
              const p = players.find((x) => x.id === unit[s]);
              const warn = p && !slotFits(posOf(p.id), s);
              return h('button.slotbtn', {
                type: 'button',
                onclick: async () => {
                  const pid = await playerPickerSheet({
                    title: `${line.name || 'Line'} ${g.label} · ${s}`, slot: s, lineup: { slots: unit, goalieId: null }, players,
                    isAvailable: (id) => !out[id], posOf,
                  });
                  if (!pid) return;
                  const u = { ...unit };
                  if (pid === 'clear') delete u[s];
                  else {
                    for (const [k, v] of Object.entries(u)) if (v === pid) delete u[k];
                    u[s] = pid;
                  }
                  line.units = { ...(line.units || {}), [g.group]: u };
                  draw();
                },
              }, h('strong', s, warn ? h('span.warn-mark', ' ⚠') : null), h('span', p ? `${jersey(p)} ${displayName(p)}` : 'open'));
            })));
        }),
        h('div.row.between',
          isNew ? h('span') : h('button.btn.danger', { type: 'button', onclick: () => close('delete') }, 'Delete'),
          h('div.row',
            h('button.btn', { type: 'button', onclick: () => close() }, 'Cancel'),
            h('button.btn.primary', {
              type: 'button',
              onclick: () => { line.name = name.value.trim() || 'Line'; close(true); },
            }, 'Save'))),
      );
    };
    draw();
    return body;
  });
}

async function backupNow() {
  const { shareBackup } = await import('../backup.js');
  try { if (await shareBackup()) toast('Backup ready. Choose “Save to Files” → iCloud Drive.'); } catch (err) { toast(`Backup failed: ${err.message || err}`); }
}

// ================================================================= Players
function playersTab({ tournament, players, games, owed: owedData }) {
  const out = tournament.tournamentAvailability || {};
  const nextGameId = nextUnplayedGameId(tournament, games);
  const nextIdx = games.findIndex((g) => g.id === nextGameId);
  const owed = nextGameId ? (owedData.before[nextGameId] || {}) : owedData.next;
  const outCount = players.filter((p) => out[p.id]).length;
  const season = isSeason(tournament);
  return h('div',
    h('p.small.muted', { style: { marginTop: 0 } }, `Mark anyone out for the whole ${kindWord(tournament)} here, then adjust game by game in each game’s setup. `,
      season ? 'In a season each game is judged on its own: no owed time carries between games.'
        : `Owed time shown is what each player is owed going into ${nextIdx >= 0 ? gameLabel(games[nextIdx], nextIdx) : 'the next game'}; it builds up from shortfalls in finished games, and you can change it by hand.`),
    h('div.list', players.map((p) => h('div.list-item',
      h('span.jersey', p.jersey || '–'),
      h('div.grow',
        h('div.pname', p.nickname || fullName(p)),
        season ? null : h('button.linkish', {
          type: 'button',
          onclick: async () => {
            const v = await owedSheet(displayName(p), owed[p.id] || 0);
            if (v === undefined) return;
            // Edits apply before the next game not yet played; older single values become edits.
            const edits = owedEdits(tournament).filter((e) => !(e.playerId === p.id && e.beforeGameId === nextGameId)).map(({ legacy, ...e }) => e);
            tournament.owedEdits = [...edits, { playerId: p.id, beforeGameId: nextGameId, seconds: v }];
            tournament.owedAdjustments = {};
            await saveTournament(tournament);
            refresh();
          },
        }, owed[p.id] ? `Owed ${mmss(owed[p.id])}` : 'Owed 0:00')),
      h('button.avail-btn', {
        type: 'button', class: out[p.id] ? 'is-out' : 'is-in', 'aria-pressed': String(!out[p.id]),
        onclick: async () => {
          tournament.tournamentAvailability = { ...out, [p.id]: !out[p.id] };
          if (!tournament.tournamentAvailability[p.id]) delete tournament.tournamentAvailability[p.id];
          await saveTournament(tournament);
          refresh();
        },
      }, out[p.id] ? 'Out' : 'In')))),
    h('p.small.muted', `${players.length - outCount} in, ${outCount} out for the ${kindWord(tournament)}.`),
  );
}

// ================================================================= Settings
function settingsTab({ tournament, games, lineups }) {
  const fs = tournament.formatSettings;
  const save = async (rerender = false) => { await saveTournament(tournament); if (rerender) refresh(); };
  const text = (key, opts = {}) => h('input', {
    type: opts.type || 'text', value: tournament[key] || '', maxlength: opts.max || 60, autocomplete: 'off',
    onchange: async (e) => { tournament[key] = e.target.value.trim(); await save(true); },
  });
  const num = (key, min, max) => h('input', {
    type: 'text', inputmode: 'numeric', value: String(fs[key]),
    onchange: async (e) => {
      const v = Math.round(+e.target.value);
      if (!Number.isFinite(v) || v < min || v > max) { e.target.value = String(fs[key]); toast(`Enter a number from ${min} to ${max}.`); return; }
      fs[key] = v;
      await save(true);
    },
  });
  const planned = Object.values(lineups).some((l) => l.goalieId || Object.keys(l.slots || {}).length);
  return h('div',
    h('div.card.stack',
      field('Name', text('name', { max: 50 })),
      h('div.grid2', field('Start date', text('startDate', { type: 'date' })), field('End date', text('endDate', { type: 'date' }))),
      field('Location', text('location'))),
    h('h3.section-title', 'Format'),
    h('div.card.stack',
      field('Format', segmented(Object.entries(FORMATS).map(([value, f]) => ({ value, label: f.label })), tournament.format, async (v) => {
        if (v === tournament.format) return;
        if (planned && !(await confirmSheet('Change format?', 'Lineups already planned use the other format’s slots and will be cleared. Lines are cleared too.', { ok: 'Change and clear', danger: true }))) { refresh(); return; }
        const team = await getTeam();
        tournament.format = v;
        tournament.formatSettings = { ...team.defaults.formats[v] };
        tournament.lines = [];
        await saveLineups(Object.values(lineups).map((l) => ({ ...l, goalieId: null, formation: v === 'sixes' ? '3-2' : 'field', slots: {} })));
        await save(true);
      }, { name: 'Format' }), `Every game in the ${kindWord(tournament)} uses this format.`),
      h('div.grid2',
        field('Players on field (incl. goalie)', num('playersOnField', 3, 12)),
        field('Number of periods', num('periods', 1, 6))),
      field('Length of each period', h('input', {
        type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(fs.periodLengthSec),
        onchange: async (e) => {
          const v = parseMmss(e.target.value);
          if (!Number.isFinite(v) || v < 60) { e.target.value = mmss(fs.periodLengthSec); toast('Enter a time like 17:00.'); return; }
          fs.periodLengthSec = v;
          for (const g of games) if (g.status === 'planned') await saveGame({ ...g, periodLengthSec: v });
          await save(true);
        },
      }), 'Changing it updates every game not yet played.'),
      field('Clock', segmented([{ value: 'running', label: 'Running' }, { value: 'stop', label: 'Stop-clock' }], fs.clockMode, async (v) => { fs.clockMode = v; await save(); }, { name: 'Clock' })),
      toggle('Shot clock panel', fs.shotClockOn, async (v) => { fs.shotClockOn = v; await save(true); }),
      fs.shotClockOn ? field('Shot clock length', h('input', {
        type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(fs.shotClockSec),
        onchange: async (e) => { const v = parseMmss(e.target.value); if (Number.isFinite(v) && v >= 5) { fs.shotClockSec = v; await save(); } else e.target.value = mmss(fs.shotClockSec); },
      })) : null,
      field('Restart stat', segmented([{ value: 'Faceoff', label: 'Faceoff' }, { value: 'Draw', label: 'Draw' }], fs.restartLabel, async (v) => { fs.restartLabel = v; await save(); }, { name: 'Restart stat' })),
    ),
    h('h3.section-title', 'Delete'),
    h('button.btn.danger.block', {
      type: 'button',
      onclick: async () => {
        let played = false;
        for (const g of games) if (await gameHasEvents(g.id)) played = true;
        const ok = await confirmSheet(`Delete ${kindWord(tournament)}?`,
          `Delete “${tournament.name}”, its ${games.length} game${games.length === 1 ? '' : 's'} and all plans${played ? ', including played game logs. Back up first if you might need them' : ''}?`,
          { ok: 'Delete', danger: true });
        if (!ok) return;
        await deleteTournament(tournament);
        toast(isSeason(tournament) ? 'Season deleted.' : 'Tournament deleted.');
        go('#/tournaments');
      },
    }, `Delete ${kindWord(tournament)}`),
  );
}
