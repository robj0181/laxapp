// Reports. Main view: minutes by player, game by game, with the tournament
// total. Alerts: who is meaningfully under or over their fair share. Tap a
// player for their minutes by game and by position. Also minutes by
// position, stats, and (per game) the shift chart. Share as CSV, image or PDF.
import { h, setHeader, sheet, toast } from '../ui.js';
import { getTournaments, periodShort } from '../data.js';
import { get as dbGet } from '../db.js';
import { dateRange, mmss } from '../format.js';
import { FORMATS } from '../defaults.js';
import {
  loadReport, minutesMatrix, gameMinutes, positionMatrix, playerPositions, gameTable, tournamentTable,
  alertsSummary, chartData, toCsv, teamStatsByPeriod, dropColumns,
} from '../report.js';
import { isSeason, kindWord } from '../data.js';
import { shareCsv, shareFile, reportImage, reportPdf, safeName, chartColor } from '../export.js';
import { gameLabel } from './common.js';
import { notesList, notesOf, noteWhen, deleteNote } from './notes.js';
import { refresh } from '../app.js';

// ---------------------------------------------------------------- list
async function listView() {
  setHeader({ title: 'Reports', back: '#/' });
  const list = await getTournaments();
  return h('div',
    list.length
      ? h('div.list', list.map((t) => h('a.list-item', { href: `#/report/t/${t.id}` },
        h('div.grow', h('div.pname', t.name || (isSeason(t) ? 'Untitled season' : 'Untitled tournament')),
          h('div.psub', [isSeason(t) ? 'Season' : 'Tournament', dateRange(t.startDate, t.endDate), FORMATS[t.format].label, `${(t.gameIds || []).length} games`].filter(Boolean).join(' · '))),
        h('span.small.muted', 'Open →'))))
      : h('div.card.empty', 'No seasons or tournaments yet. Reports appear once games have been played.'),
  );
}

// ---------------------------------------------------------------- shared bits
function renderTable(table, { onRow, highlight } = {}) {
  const nameIdx = table.columns.findIndex((c) => c.key === 'name' || c.key === 'game');
  return h('div.grid-wrap', h('table.plan.report-table',
    h('thead', h('tr', table.columns.map((c, i) => h(i === nameIdx ? 'th.sticky' : 'th',
      c.short ? [c.short, c.sub ? h('span.th-sub', c.sub) : null] : c.label)))),
    h('tbody',
      table.rows.map((r) => h('tr', {
        class: `${onRow ? 'tappable' : ''} ${highlight ? highlight(r) : ''}`,
        onclick: onRow ? () => onRow(r) : null,
      }, r.cells.map((c, i) => (i === nameIdx ? h('th.sticky.pcell', { scope: 'row' }, c) : h('td.mono', c))))),
      table.total ? h('tr.total-row', table.total.map((c, i) => (i === nameIdx ? h('th.sticky.pcell', { scope: 'row' }, c) : h('td.mono', c)))) : null)));
}

function shareBar({ csv, image, pdf, fileBase, title }) {
  return h('div.share-bar.no-print',
    h('span.small.muted', 'Share:'),
    h('button.btn', {
      type: 'button',
      onclick: async () => { try { await shareCsv(csv(), fileBase, title); } catch (e) { toast(`Couldn’t share: ${e.message || e}`); } },
    }, 'CSV'),
    h('button.btn', {
      type: 'button',
      onclick: async () => {
        try {
          const blob = await image();
          await shareFile(blob, `${safeName(fileBase)}.png`, title);
        } catch (e) { toast(`Couldn’t make the image: ${e.message || e}`); }
      },
    }, 'Image'),
    h('button.btn', {
      type: 'button',
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const blob = await pdf();
          await shareFile(blob, `${safeName(fileBase)}.pdf`, title);
        } catch (err) { toast(`Couldn’t make the PDF: ${err.message || err}`); } finally { btn.disabled = false; }
      },
    }, 'PDF'));
}

function tabs(base, current, list) {
  return h('nav.tabs.no-print', { role: 'tablist' }, list.map((t) => h('a.tab', {
    href: `${base}/${t.id}`, role: 'tab', 'aria-selected': String(t.id === current), class: t.id === current ? 'on' : '',
  }, t.label)));
}

function alertsView(alerts, onPlayer, { scope }) {
  const item = (a) => h('button.list-item.alert-item', { type: 'button', class: `lvl-${a.level}`, onclick: () => onPlayer(a.id) },
    h('span.jersey', a.jersey || '–'),
    h('div.grow',
      h('div.pname', a.name),
      h('div.psub', `${mmss(a.field)} on the field vs ${mmss(a.par)} fair share · ${Math.round(a.ratio * 100)}%${a.games > 1 ? ` · ${a.games} games` : ''}${a.owed ? ` · owed ${mmss(a.owed)}` : ''}`)),
    h('span.alert-gap', a.gap < 0 ? `−${mmss(-a.gap)}` : `+${mmss(a.gap)}`));
  return h('div',
    h('p.small.muted', { style: { marginTop: 0 } }, `Players meaningfully under or over their fair share of field time ${scope}. Same thresholds as the live flags (Settings → Playing time). Tap a player for their minutes by game and position.`),
    h('h3.section-title', `Under · ${alerts.under.length}`),
    alerts.under.length ? h('div.list', alerts.under.map(item)) : h('div.card.empty', 'Nobody is meaningfully under.'),
    h('h3.section-title', `Over · ${alerts.over.length}`),
    alerts.over.length ? h('div.list', alerts.over.map(item)) : h('div.card.empty', 'Nobody is meaningfully over.'));
}

/** Drill-down: one player's minutes by game, and by position in each game. */
function playerSheet(r, playerId, results) {
  const p = r.players.find((x) => x.id === playerId);
  const byGame = minutesMatrix({ players: [p], results, owedNow: r.owed.next });
  const pos = playerPositions({ playerId, results });
  const cells = byGame.rows[0]?.cells || [];
  return sheet(`${p.jersey ? `#${p.jersey} ` : ''}${p.nickname || p.firstName}`, (close) => [
    h('h3.section-title', 'Minutes by game'),
    h('div.list', results.map((res, i) => h('div.list-item',
      h('div.grow', gameLabel(res.game, res.index)),
      h('strong.mono', cells[2 + i] || '')))),
    h('div.row.between', { style: { padding: '0 4px' } }, h('strong', 'Total'), h('strong.mono', cells[2 + results.length] || '0:00')),
    r.owed.next[playerId] ? h('p.small', `Owed going into the next game: ${mmss(r.owed.next[playerId])}`) : null,
    h('h3.section-title', 'Minutes by position'),
    pos.rows.length ? renderTable(pos) : h('p.muted', 'No time played yet.'),
    h('button.btn.primary.block', { type: 'button', onclick: () => close() }, 'Close'),
  ], { wide: true });
}

// ---------------------------------------------------------------- tournament report
const T_TABS = [
  { id: 'minutes', label: 'Minutes' }, { id: 'alerts', label: 'Alerts' }, { id: 'positions', label: 'By position' }, { id: 'stats', label: 'Stats' },
];

// Where report data comes from: this phone's own database, or (on a Viewer
// phone) the games a host shared. Same screens either way.
export const LOCAL_SOURCE = {
  loadTournament: (tid) => loadReport(tid),
  async loadGame(gid) {
    const game = await dbGet('games', gid);
    return game ? { game, r: await loadReport(game.tournamentId) } : null;
  },
  tournamentHref: (tid) => `#/report/t/${tid}`,
  gameHref: (gid) => `#/report/g/${gid}`,
  listHref: '#/reports',
};

export async function tournamentView(tid, tab, src = LOCAL_SOURCE) {
  const r = await src.loadTournament(tid);
  if (!r) { setHeader({ title: 'Report', back: src.listHref }); return h('div.card.empty', 'This season or tournament no longer exists.'); }
  const t = r.tournament;
  setHeader({ title: `${t.name || (isSeason(t) ? 'Season' : 'Tournament')} report`, back: src.listHref });
  const current = T_TABS.some((x) => x.id === tab) ? tab : 'minutes';
  const results = r.results;
  const base = src.tournamentHref(tid);
  const subtitle = [dateRange(t.startDate, t.endDate), `${results.length} of ${r.games.length} games played`, 'Time = field + goal'].filter(Boolean).join(' · ');
  if (!results.length) {
    return h('div', h('div.card.empty', `No games have been played in this ${kindWord(t)} yet.`));
  }
  const alerts = alertsSummary({ players: r.players, results, flags: r.team.defaults.flags, owedNow: r.owed.next });
  const open = (id) => playerSheet(r, id, results);
  const season = isSeason(t);
  const noOwed = (tb) => (season ? dropColumns(tb, ['owed', 'owedNext']) : tb);

  let table = null;
  let body;
  let label = '';
  if (current === 'minutes') {
    label = 'Minutes by game';
    table = noOwed(minutesMatrix({ players: r.players, results, owedNow: r.owed.next }));
    body = [
      renderTable(table, { onRow: (row) => open(row.id) }),
      h('p.small.muted', season
        ? 'Minutes per game (field and goal together) and the season total. Each game is judged on its own; no owed time carries between games. “out” = not available. Tap a player for their minutes by position.'
        : 'Minutes per game (field and goal together), the tournament total, and owed time going into the next game. “out” = not available. Tap a player for their minutes by position.'),
      h('h3.section-title.no-print', 'Game reports'),
      h('div.list.no-print', results.map((res) => h('a.list-item', { href: src.gameHref(res.game.id) },
        h('div.grow', h('div.pname', gameLabel(res.game, res.index)), h('div.psub', res.clock.phase === 'final' ? 'Final' : 'In progress')),
        h('strong.mono', `${res.stats.score.us}–${res.stats.score.them}`)))),
    ];
  } else if (current === 'alerts') {
    label = 'Alerts';
    body = [alertsView(alerts, open, { scope: `across ${results.length} game${results.length === 1 ? '' : 's'}` })];
    table = season ? dropColumns(alertsTable(alerts), ['c7']) : alertsTable(alerts);
  } else if (current === 'positions') {
    label = 'Minutes by position';
    table = positionMatrix({ players: r.players, results });
    body = [renderTable(table, { onRow: (row) => open(row.id) }), h('p.small.muted', season ? 'Season minutes at each position (G = goal). Tap a player to see each game.' : 'Tournament minutes at each position (G = goal). Tap a player to see each game.')];
  } else {
    label = 'Stats';
    table = noOwed(tournamentTable({ players: r.players, results, owedNow: r.owed.next, customs: r.customs, draw: r.draw }));
    body = [renderTable(table, { onRow: (row) => open(row.id) })];
  }
  const fileBase = `${t.name || (season ? 'Season' : 'Tournament')} ${label}`;
  return h('div',
    h('p.small.muted.center', { style: { margin: '0 0 10px' } }, subtitle),
    tabs(base, current, T_TABS.map((x) => (x.id === 'alerts' ? { ...x, label: `Alerts${alerts.under.length + alerts.over.length ? ` (${alerts.under.length + alerts.over.length})` : ''}` } : x))),
    h('h2.print-title', `${r.team.name} · ${t.name} · ${label}`),
    body,
    table ? shareBar({
      fileBase, title: `${t.name} ${label}`,
      csv: () => toCsv([{ title: `${r.team.name} · ${t.name} · ${label}`, lines: [[subtitle]], table }]),
      image: () => reportImage({ team: r.team, title: `${t.name} · ${label}`, subtitle, table }),
      pdf: () => reportPdf({ team: r.team, title: `${t.name} · ${label}`, subtitle, table }),
    }) : null,
  );
}

function alertsTable(alerts) {
  const rowOf = (a, kind) => ({ id: a.id, cells: [a.jersey, a.name, kind, a.gap < 0 ? `−${mmss(-a.gap)}` : `+${mmss(a.gap)}`, `${Math.round(a.ratio * 100)}%`, mmss(a.field), mmss(a.par), a.owed ? mmss(a.owed) : ''] });
  return {
    columns: ['#', 'Player', 'Alert', 'Gap', '% of share', 'Field', 'Fair share', 'Owed'].map((label, i) => ({ key: i === 1 ? 'name' : `c${i}`, label })),
    rows: [
      ...alerts.under.map((a) => rowOf(a, a.level === 'red' ? 'Well behind' : 'Behind')),
      ...alerts.over.map((a) => rowOf(a, 'Ahead')),
    ],
  };
}

// ---------------------------------------------------------------- game report
const G_TABS = [
  { id: 'minutes', label: 'Minutes' }, { id: 'alerts', label: 'Alerts' }, { id: 'shifts', label: 'Shift chart' },
  { id: 'positions', label: 'By position' }, { id: 'stats', label: 'Stats' }, { id: 'notes', label: 'Notes' },
];

export async function gameView(gid, tab, src = LOCAL_SOURCE) {
  const loaded = await src.loadGame(gid);
  if (!loaded) { setHeader({ title: 'Report', back: src.listHref }); return h('div.card.empty', 'This game no longer exists.'); }
  const { game, r } = loaded;
  const res = r.results.find((x) => x.game.id === gid);
  const gi = game.viewIndex ?? r.games.findIndex((g) => g.id === gid);
  const t = r.tournament;
  setHeader({ title: `${gameLabel(game, gi)} report`, back: src.tournamentHref(t.id) });
  if (!res) return h('div.card.empty', 'This game hasn’t started yet.');
  const current = G_TABS.some((x) => x.id === tab) ? tab : 'minutes';
  const sc = res.stats.score;
  const periods = t.formatSettings.periods;
  const byPeriod = Array.from({ length: periods }, (_, i) => `${periodShort(t, i + 1)} ${sc.byPeriod[i + 1]?.us || 0}–${sc.byPeriod[i + 1]?.them || 0}`).join(', ');
  const subtitle = `${res.clock.phase === 'final' ? 'Final' : 'In progress'} ${sc.us}–${sc.them} (${byPeriod}) · Time = field + goal`;
  const owedNext = r.owed.after[gid] || {};
  const alerts = alertsSummary({ players: r.players, results: [res], flags: r.team.defaults.flags, owedNow: owedNext });
  const season = isSeason(t);
  const noOwed = (tb) => (season ? dropColumns(tb, ['owed', 'owedNext']) : tb);
  const open = (id) => playerSheet(r, id, [res]);

  const periodLabels = Array.from({ length: periods }, (_, i) => periodShort(t, i + 1));
  let table = null;
  let teamTable = null;
  let imgTable = null; // a version of the table for images and PDFs, if it differs
  let chart = null;
  let body;
  let label;
  if (current === 'minutes') {
    label = 'Minutes';
    table = noOwed(gameMinutes({ players: r.players, state: res.state, owedNext }));
    body = [renderTable(table, { onRow: (row) => open(row.id), highlight: (row) => (row.flag === 'red' || row.flag === 'amber' ? `flag-${row.flag}` : '') }),
      h('p.small.muted', season ? 'vs par: field time against fair share (− behind, + ahead). Each game of a season is judged on its own.' : 'vs par: field time against fair share (− behind, + ahead). Owed next: carried into the next game.')];
  } else if (current === 'alerts') {
    label = 'Alerts';
    table = season ? dropColumns(alertsTable(alerts), ['c7']) : alertsTable(alerts);
    body = [alertsView(alerts, open, { scope: 'in this game' })];
  } else if (current === 'shifts') {
    label = 'Shift chart';
    chart = chartData({ players: r.players, state: res.state, clock: res.clock });
    body = [shiftChartSvg(chart, t), h('p.small.muted', 'Each bar is a shift, colored by position. Gaps are rest. Long bars are long shifts.')];
  } else if (current === 'positions') {
    label = 'Minutes by position';
    table = positionMatrix({ players: r.players, results: [res] });
    body = [renderTable(table, { onRow: (row) => open(row.id) })];
  } else if (current === 'notes') {
    label = 'Notes';
    const notes = notesOf(res.events);
    table = {
      columns: [{ key: 'when', label: 'When' }, { key: 'name', label: 'From' }, { key: 'note', label: 'Note' }],
      rows: notes.map((n) => ({ id: n.id, cells: [noteWhen(n, t), n.author || (n.role === 'Viewer' ? 'Viewer' : 'Host phone'), n.text] })),
    };
    // Images and PDFs: wrap long notes onto extra rows so the page stays readable.
    imgTable = { ...table, rows: table.rows.flatMap((r) => wrapText(r.cells[2], 64).map((line, i) => ({ id: `${r.id}:${i}`, cells: i ? ['', '', line] : [r.cells[0], r.cells[1], line] }))) };
    // Only the host phone (its own database) can delete notes; viewers can't.
    body = [notesList(notes, t, { empty: 'No notes for this game.', onDelete: src === LOCAL_SOURCE ? async (n) => { if (await deleteNote(n)) refresh(); } : null })];
  } else {
    label = 'Stats';
    teamTable = teamStatsByPeriod({ events: res.events, periods, periodLabels, draw: r.draw, customs: r.customs, shownPlays: r.team.defaults.keyPlays });
    table = noOwed(gameTable({ players: r.players, state: res.state, stats: res.stats, owedNext, customs: r.customs, draw: r.draw }));
    body = [
      h('h3.section-title', 'Team, by period'), renderTable(teamTable),
      h('h3.section-title', 'Players'), renderTable(table, { onRow: (row) => open(row.id) }),
    ];
  }
  const fileBase = `${t.name || 'Tournament'} ${gameLabel(game, gi)} ${label}`;
  return h('div',
    h('div.card.center.score-card',
      h('div.small.muted', `${t.name} · ${gameLabel(game, gi)}`),
      h('div.final-score', `${sc.us}–${sc.them}`),
      h('div.small.muted', byPeriod)),
    tabs(src.gameHref(gid), current, G_TABS.map((x) => (x.id === 'alerts' ? { ...x, label: `Alerts${alerts.under.length + alerts.over.length ? ` (${alerts.under.length + alerts.over.length})` : ''}` } : x))),
    h('h2.print-title', `${r.team.name} · ${gameLabel(game, gi)} · ${label}`),
    body,
    shareBar({
      fileBase, title: `${gameLabel(game, gi)} ${label}`,
      csv: () => toCsv([
        { title: `${r.team.name} · ${t.name} · ${gameLabel(game, gi)} · ${label}`, lines: [[subtitle]] },
        ...(teamTable ? [{ title: 'Team, by period', table: teamTable }] : []),
        ...(table ? [{ title: teamTable ? 'Players' : '', table }] : []),
        ...(chart ? [{ title: 'Shifts (period, player, from, to, slot)', lines: chart.rows.flatMap((row) => row.bars.map((b) => [periodLabels[b.period - 1], row.label, mmss(b.from * game.periodLengthSec), mmss(b.to * game.periodLengthSec), b.slot])) }] : []),
      ]),
      image: () => reportImage({ team: r.team, title: `${gameLabel(game, gi)} · ${label}`, subtitle, tables: [teamTable, imgTable || table], chart, periodLabels, format: t.format }),
      pdf: () => reportPdf({ team: r.team, title: `${gameLabel(game, gi)} · ${label}`, subtitle, tables: [teamTable, imgTable || table], chart, periodLabels, format: t.format }),
    }),
  );
}

function wrapText(text, width) {
  const lines = [];
  for (const para of String(text).split(/\n+/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && (line + ' ' + word).length > width) { lines.push(line); line = ''; }
      line = line ? `${line} ${word}` : word;
      while (line.length > width) { lines.push(line.slice(0, width)); line = line.slice(width); }
    }
    if (line) lines.push(line);
  }
  return lines.length ? lines : [''];
}

/** Shift chart as SVG: one row per player, one panel per period. */
function shiftChartSvg(chart, tournament) {
  const NS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs = {}, text) => {
    const e = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text != null) e.textContent = text;
    return e;
  };
  // Sized for a phone screen; the SVG scales to the width available.
  const rowH = 24;
  const labelW = 74;
  const W = 360;
  const gap = 6;
  const periods = chart.periods;
  const pw = (W - labelW - gap * (periods - 1)) / periods;
  const H = 28 + chart.rows.length * rowH + 34;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'shift-chart', role: 'img', 'aria-label': 'Shift chart' });
  for (let p = 0; p < periods; p++) {
    svg.append(el('text', { x: labelW + p * (pw + gap), y: 16, class: 'sc-head' }, periodShort(tournament, p + 1)));
  }
  chart.rows.forEach((row, i) => {
    const y = 26 + i * rowH;
    svg.append(el('text', { x: 0, y: y + rowH / 2 + 4, class: 'sc-label' }, row.label.length > 11 ? `${row.label.slice(0, 10)}…` : row.label));
    for (let p = 0; p < periods; p++) {
      const px = labelW + p * (pw + gap);
      svg.append(el('rect', { x: px, y: y + 4, width: pw, height: rowH - 8, rx: 3, class: 'sc-track' }));
      for (const b of row.bars.filter((bb) => bb.period === p + 1)) {
        const r = el('rect', { x: px + b.from * pw, y: y + 4, width: Math.max(1.5, (b.to - b.from) * pw), height: rowH - 8, rx: 3, fill: chartColor(b.group) });
        r.append(el('title', {}, `${row.label}: ${b.slot}`));
        svg.append(r);
      }
    }
  });
  const ly = 26 + chart.rows.length * rowH + 14;
  const legend = tournament.format === 'sixes' ? [['A', 'Attack'], ['D', 'Defense'], ['G', 'Goal']] : [['A', 'Attack'], ['M', 'Mid'], ['D', 'Defense'], ['G', 'Goal']];
  legend.forEach(([g, name], i) => {
    svg.append(el('rect', { x: i * 70, y: ly - 10, width: 11, height: 11, rx: 2, fill: chartColor(g) }));
    svg.append(el('text', { x: i * 70 + 16, y: ly, class: 'sc-label' }, name));
  });
  return h('div.chart-wrap', svg);
}

// ---------------------------------------------------------------- router entry
export async function render({ params }) {
  const [kind, id, tab] = params;
  if (kind === 't' && id) return tournamentView(id, tab);
  if (kind === 'g' && id) return gameView(id, tab);
  return listView();
}
