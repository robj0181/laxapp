// Seasons and tournaments: the list, "New season" and "New tournament".
// A season is a set of single games on separate days (no owed time carried
// between games); a tournament is several games close together.
import { h, setHeader, field, segmented, sheet } from '../ui.js';
import { getTournaments, newTournament, saveTournament, getTeam, isSeason } from '../data.js';
import { FORMATS } from '../defaults.js';
import { go } from '../app.js';
import { dateRange } from '../format.js';

function row(t) {
  return h('a.list-item', { href: `#/t/${t.id}` },
    h('div.grow',
      h('div.pname', t.name || (isSeason(t) ? 'Untitled season' : 'Untitled tournament')),
      h('div.psub', [dateRange(t.startDate, t.endDate), t.location].filter(Boolean).join(' · ') || 'No dates yet')),
    h('span.chip', FORMATS[t.format].label),
    h('span.chip', `${(t.gameIds || []).length} game${(t.gameIds || []).length === 1 ? '' : 's'}`));
}

export async function render() {
  setHeader({ title: 'Seasons & tournaments', back: '#/' });
  const list = await getTournaments();
  const seasons = list.filter(isSeason);
  const tournaments = list.filter((t) => !isSeason(t));
  return h('div',
    h('div.row',
      h('button.btn.primary.grow.big', { type: 'button', onclick: () => createTournament('season') }, '+ New season'),
      h('button.btn.primary.grow.big', { type: 'button', onclick: () => createTournament('tournament') }, '+ New tournament')),
    h('p.small.muted', 'Season: single games on different days; each game is judged on its own. Tournament: several games close together; time a player is owed carries to the next game.'),
    seasons.length ? [h('h3.section-title', 'Seasons'), h('div.list', seasons.map(row))] : null,
    tournaments.length ? [h('h3.section-title', 'Tournaments'), h('div.list', tournaments.map(row))] : null,
    !list.length ? h('div.card.empty', h('p', 'Set up a season or a tournament ahead of time: its games, who’s available, and a starting lineup for every period.')) : null,
  );
}

export async function createTournament(kind = 'tournament') {
  const team = await getTeam();
  const season = kind === 'season';
  const draft = newTournament(team, 'sixes', kind);
  const ok = await sheet(season ? 'New season' : 'New tournament', (close) => {
    const name = h('input', { type: 'text', placeholder: season ? 'e.g. Spring 2027' : 'e.g. Summer Sixes Classic', maxlength: 50, autocomplete: 'off', autocapitalize: 'words' });
    const start = h('input', { type: 'date', 'data-noautofocus': '' });
    const end = h('input', { type: 'date', 'data-noautofocus': '' });
    const loc = h('input', { type: 'text', placeholder: 'Location (optional)', maxlength: 60, autocomplete: 'off', 'data-noautofocus': '' });
    return [
      field('Name', name),
      field('Format', segmented(Object.entries(FORMATS).map(([value, f]) => ({ value, label: f.label })), draft.format,
        (v) => { Object.assign(draft, { format: v, formatSettings: { ...team.defaults.formats[v] } }); }, { name: 'Format' }),
      `Sets players on field, positions, periods, clock and shot clock for every game. You can adjust them in the ${season ? 'season' : 'tournament'}’s Settings tab.`),
      h('div.grid2', field(season ? 'Season starts' : 'Start date', start), field(season ? 'Season ends' : 'End date', end)),
      field('Location', loc),
      h('div.row.end',
        h('button.btn', { type: 'button', onclick: () => close(false) }, 'Cancel'),
        h('button.btn.primary', {
          type: 'button',
          onclick: () => {
            draft.name = name.value.trim();
            if (!draft.name) { name.focus(); return; }
            draft.startDate = start.value;
            draft.endDate = end.value || start.value;
            draft.location = loc.value.trim();
            close(true);
          },
        }, 'Create')),
    ];
  });
  if (ok) {
    const t = await saveTournament(draft);
    go(`#/t/${t.id}/games`);
  }
}
