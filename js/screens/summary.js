// Game Summary: score by period, and for every player minutes, shifts,
// fair-share result, owed time carried to the next game, stats and
// plus/minus. Prompts for a backup at the end of each game.
import { h, setHeader, toast } from '../ui.js';
import { loadTournament, displayName, periodShort } from '../data.js';
import { get as dbGet, getMeta } from '../db.js';
import { getGameEvents, resolveEvents } from '../events.js';
import { clockAt, computeGame, computeStats } from '../engine.js';
import { makeRosterLookup } from '../lineup.js';
import { tournamentOwed } from '../owed.js';
import { mmss } from '../format.js';
import { shareBackup } from '../backup.js';
import { refresh } from '../app.js';
import { jersey, gameLabel, confirmAndResetGame } from './common.js';
import { go } from '../app.js';

/** Everything the Summary (and later the reports) need for one game. */
export async function gameResult(gameId) {
  const game = await dbGet('games', gameId);
  if (!game) return null;
  const data = await loadTournament(game.tournamentId);
  const { tournament, games, players, team } = data;
  const lookup = makeRosterLookup(data);
  const owed = await tournamentOwed(data);
  const raw = await getGameEvents(gameId);
  const events = resolveEvents(raw);
  const periods = tournament.formatSettings.periods;
  const clock = clockAt(events, { L: game.periodLengthSec, periods }, Date.now());
  const designatedGoalies = new Set(Object.values(data.lineups).filter((l) => l.gameId === gameId && l.goalieId).map((l) => l.goalieId));
  const state = computeGame({
    events, clock, players, isAvailableBase: (id) => lookup.isAvailable(gameId, id),
    designatedGoalies, owed: owed.before[gameId] || {}, settings: team.defaults,
  });
  const stats = computeStats(events);
  const lastWall = raw.reduce((m, e) => Math.max(m, e.wallTime), 0);
  return { game, data, tournament, games, players, team, lookup, owed, events, clock, state, stats, periods, lastWall };
}

export async function render({ params }) {
  const r = await gameResult(params[0]);
  if (!r) {
    setHeader({ title: 'Summary', back: '#/tournaments' });
    return h('div.card.empty', 'This game no longer exists.');
  }
  const { game, tournament, games, players, state, stats, clock, periods, owed, lastWall, team } = r;
  const gi = games.findIndex((g) => g.id === game.id);
  setHeader({ title: `Summary · ${gameLabel(game, gi)}`, back: `#/t/${tournament.id}/games` });
  const lastBackupAt = await getMeta('lastBackupAt');
  const needsBackup = lastWall && (!lastBackupAt || lastBackupAt < lastWall);
  const sc = stats.score;
  const draw = tournament.formatSettings.restartLabel === 'Draw';
  const owedNext = owed.after[game.id] || {};
  const nextGame = games[gi + 1];
  const customs = (team.defaults.customPlays || []);

  const rows = players
    .map((p) => ({ p, t: state.players.get(p.id), st: stats.players.get(p.id) || {} }))
    .filter(({ t, st }) => t && (t.fieldNow || t.goalieNow || t.availableNow || st.goals || st.assists));
  const fieldShifts = (t) => t.shifts.filter((x) => !x.goalie);
  const pm = (v) => (!v ? '0' : v > 0 ? `+${v}` : `−${-v}`);
  const n = (v) => (v ? String(v) : '');

  // Bottom line: team totals (field and goal minutes, shifts, stats).
  const sum = (f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
  const totalRow = () => {
    const fieldMin = sum(({ t }) => t.fieldNow);
    const goalMin = sum(({ t }) => t.goalieNow);
    const shiftsN = sum(({ t }) => fieldShifts(t).length);
    const longest = rows.reduce((m, { t }) => Math.max(m, ...fieldShifts(t).map((x) => x.end - x.start), 0), 0);
    const fw = sum(({ st }) => st.foWon);
    const fl = sum(({ st }) => st.foLost);
    return h('tr.total-row',
      h('td', ''),
      h('th.sticky.pcell', { scope: 'row' }, 'Total'),
      h('td.mono', mmss(fieldMin)),
      h('td.mono', goalMin ? mmss(goalMin) : ''),
      h('td.mono', n(shiftsN)),
      h('td.mono', shiftsN ? mmss(fieldMin / shiftsN) : ''),
      h('td.mono', longest ? mmss(longest) : ''),
      h('td.mono', ''),
      h('td.mono', (() => { const o = sum(({ p }) => owedNext[p.id]); return o ? mmss(o) : ''; })()),
      h('td.mono', n(sum(({ st }) => st.goals))), h('td.mono', n(sum(({ st }) => st.assists))), h('td.mono', n(sum(({ st }) => st.points))),
      h('td.mono', n(sum(({ st }) => st.shots))),
      h('td.mono', fw || fl ? `${fw}-${fl}` : ''),
      h('td.mono', n(sum(({ st }) => st.gb))), h('td.mono', n(sum(({ st }) => st.takeaway))), h('td.mono', n(sum(({ st }) => st.causedTO))),
      h('td.mono', n(sum(({ st }) => st.turnover))), h('td.mono', n(sum(({ st }) => st.save))),
      customs.map((c) => h('td.mono', n(sum(({ st }) => st.custom?.[c.id])))),
      h('td.mono', ''));
  };

  const head = ['#', 'Player', 'Field', 'Goal', 'Shifts', 'Avg', 'Long', 'vs par', 'Owed next',
    'G', 'A', 'Pts', 'Sh', draw ? 'Draw W-L' : 'FO W-L', 'GB', 'TA', 'CT', 'TO', 'Sv', ...customs.map((c) => c.label), '+/−'];

  return h('div',
    clock.phase !== 'final' ? h('div.banner.warn', h('span', 'This game isn’t finished yet; numbers are as of now.'), h('a.btn', { href: `#/live/${game.id}` }, 'Back to game')) : null,
    needsBackup ? h('div.banner', h('span', 'Back up now so this game is safe.'),
      h('button.btn.primary', {
        type: 'button',
        onclick: async () => {
          try { if (await shareBackup()) { toast('Backup ready. Choose “Save to Files” → iCloud Drive.'); refresh(); } } catch (err) { toast(`Backup failed: ${err.message || err}`); }
        },
      }, 'Back up')) : null,

    h('div.card.center',
      h('div.small.muted', [game.opponent ? `vs ${game.opponent}` : '', clock.phase === 'final' ? 'Final' : 'In progress'].filter(Boolean).join(' · ')),
      h('div.final-score', `${sc.us}–${sc.them}`),
      h('div.table-wrap.score-table', h('table',
        h('thead', h('tr', h('th', ''), Array.from({ length: periods }, (_, i) => h('th', periodShort(tournament, i + 1))), h('th', 'Final'))),
        h('tbody',
          h('tr', h('th', 'Us'), Array.from({ length: periods }, (_, i) => h('td.mono', String(sc.byPeriod[i + 1]?.us || 0))), h('td.mono', h('b', String(sc.us)))),
          h('tr', h('th', 'Them'), Array.from({ length: periods }, (_, i) => h('td.mono', String(sc.byPeriod[i + 1]?.them || 0))), h('td.mono', h('b', String(sc.them)))))))),

    h('h3.section-title', 'Players'),
    h('div.grid-wrap', h('table.plan.summary-table',
      h('thead', h('tr', head.map((x, i) => h(i === 1 ? 'th.sticky' : 'th', x)))),
      h('tbody', rows.map(({ p, t, st }) => {
        const fs = fieldShifts(t);
        const avg = fs.length ? t.fieldNow / fs.length : 0;
        const longest = fs.reduce((m, x) => Math.max(m, x.end - x.start), 0);
        const vs = t.par == null ? '—' : `${t.deficit > 0 ? '−' : '+'}${mmss(Math.abs(t.deficit))}`;
        return h('tr',
          h('td', p.jersey || ''),
          h('th.sticky.pcell', { scope: 'row' }, displayName(p)),
          h('td.mono', mmss(t.fieldNow)),
          h('td.mono', t.goalieNow ? mmss(t.goalieNow) : ''),
          h('td.mono', n(fs.length)),
          h('td.mono', fs.length ? mmss(avg) : ''),
          h('td.mono', fs.length ? mmss(longest) : ''),
          h('td.mono', { class: t.flag === 'red' || t.flag === 'amber' ? t.flag : '' }, vs),
          h('td.mono', owedNext[p.id] ? h('b', mmss(owedNext[p.id])) : ''),
          h('td.mono', n(st.goals)), h('td.mono', n(st.assists)), h('td.mono', n(st.points)), h('td.mono', n(st.shots)),
          h('td.mono', st.foWon || st.foLost ? `${st.foWon || 0}-${st.foLost || 0}` : ''),
          h('td.mono', n(st.gb)), h('td.mono', n(st.takeaway)), h('td.mono', n(st.causedTO)), h('td.mono', n(st.turnover)), h('td.mono', n(st.save)),
          customs.map((c) => h('td.mono', n(st.custom?.[c.id]))),
          h('td.mono', pm(st.plusMinus)));
      }), totalRow()))),
    h('p.small.muted', 'vs par: field time against each player’s fair share at the final horn (− behind, + ahead). Owed next: the shortfall carried into the next game of this tournament, where it raises that player’s par and moves them up in lineup suggestions. Goalies aren’t judged on par.'),

    h('div.row', { style: { marginTop: '12px' } },
      h('a.btn.grow', { href: `#/t/${tournament.id}/games` }, 'Tournament'),
      nextGame ? h('a.btn.primary.grow', { href: `#/g/${nextGame.id}` }, `Next: ${gameLabel(nextGame, gi + 1)}`) : null),
    h('div.row', { style: { marginTop: '8px' } },
      h('a.btn.grow', { href: `#/live/${game.id}` }, 'Game screen and event log')),
    h('div.danger-zone',
      h('button.btn.danger.block', {
        type: 'button',
        onclick: async () => {
          if (await confirmAndResetGame(game, gameLabel(game, gi))) { toast('Game reset.'); go(`#/live/${game.id}`); }
        },
      }, 'Reset game…'),
      h('p.small.muted', 'Clears this game’s record so it can be started over. Asks twice.')),
    h('p.small.muted', 'Sharing and CSV export come with Reports (step 6).'),
  );
}
