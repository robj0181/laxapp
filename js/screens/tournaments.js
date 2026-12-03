// Tournament list and "New tournament".
import { h, setHeader, field, segmented, sheet } from '../ui.js';
import { getTournaments, newTournament, saveTournament, getTeam } from '../data.js';
import { FORMATS } from '../defaults.js';
import { go } from '../app.js';
import { dateRange } from '../format.js';

export async function render() {
  setHeader({ title: 'Tournaments', back: '#/' });
  const list = await getTournaments();
  return h('div',
    h('button.btn.primary.block.big', { type: 'button', onclick: createTournament }, '+ New tournament'),
    h('h3.section-title', list.length ? 'Your tournaments' : 'No tournaments yet'),
    list.length
      ? h('div.list', list.map((t) => h('a.list-item', { href: `#/t/${t.id}` },
        h('div.grow',
          h('div.pname', t.name || 'Untitled tournament'),
          h('div.psub', [dateRange(t.startDate, t.endDate), t.location].filter(Boolean).join(' · ') || 'No dates yet')),
        h('span.chip', FORMATS[t.format].label),
        h('span.chip', `${(t.gameIds || []).length} game${(t.gameIds || []).length === 1 ? '' : 's'}`))))
      : h('div.card.empty', h('p', 'Set up a whole tournament ahead of time: its games, who’s available, and a starting lineup for every period.')),
  );
}

export async function createTournament() {
  const team = await getTeam();
  const draft = newTournament(team, 'sixes');
  const ok = await sheet('New tournament', (close) => {
    const name = h('input', { type: 'text', placeholder: 'e.g. Summer Sixes Classic', maxlength: 50, autocomplete: 'off', autocapitalize: 'words' });
    const start = h('input', { type: 'date', 'data-noautofocus': '' });
    const end = h('input', { type: 'date', 'data-noautofocus': '' });
    const loc = h('input', { type: 'text', placeholder: 'Location (optional)', maxlength: 60, autocomplete: 'off', 'data-noautofocus': '' });
    return [
      field('Name', name),
      field('Format', segmented(Object.entries(FORMATS).map(([value, f]) => ({ value, label: f.label })), draft.format,
        (v) => { Object.assign(draft, { format: v, formatSettings: { ...team.defaults.formats[v] } }); }, { name: 'Format' }),
      'Sets players on field, positions, periods, clock and shot clock for every game. You can adjust them in the tournament’s Settings tab.'),
      h('div.grid2', field('Start date', start), field('End date', end)),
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
