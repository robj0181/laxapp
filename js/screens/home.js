// Home: team header and the way into every other screen.
import { h, setHeader } from '../ui.js';
import { getPlayers, getTournaments, getLiveGame, loadTournament, isSeason } from '../data.js';
import { getMeta } from '../db.js';
import { formatDateTime, gameTime, dateRange } from '../format.js';
import { gameLabel, metaParts } from './common.js';
import { appState } from '../app.js';
import { getRooms } from '../viewer.js';

function isStandalone() {
  return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

export async function render({ team }) {
  setHeader({
    title: [team.logo ? h('img.logo', { src: team.logo, alt: '' }) : null, team.name],
    actions: [h('a.icon-btn', { href: '#/settings', 'aria-label': 'Settings' }, '⚙︎')],
  });

  const [players, lastBackupAt, tournaments, liveGame, rooms] = await Promise.all([getPlayers(), getMeta('lastBackupAt'), getTournaments(), getLiveGame(), getRooms().catch(() => [])]);
  const banners = [];

  if (!isStandalone() && /iPhone|iPad/.test(navigator.userAgent)) {
    banners.push(h('div.banner.warn', h('span', 'For offline use and safe storage, open this app from its home-screen icon. In Safari: Share → Add to Home Screen.')));
  }
  if (appState.updateReady) {
    banners.push(h('div.banner', h('span', 'An app update is ready.'),
      h('button.btn.primary', { type: 'button', onclick: appState.updateReady }, 'Update')));
  }
  if (players.length && !lastBackupAt) {
    banners.push(h('div.banner', h('span', 'No backup yet.'),
      h('a.btn', { href: '#/settings' }, 'Back up')));
  }

  const groups = await activeGroups(tournaments, liveGame);
  return h('div',
    banners,
    groups.map(groupCard),
    !groups.length && tournaments.length ? h('a.card.latest', { href: '#/tournaments' },
      h('strong', 'No upcoming games'), h('div.small.muted', 'Add games to a season or tournament →')) : null,
    h('div.nav-grid',
      h('a.nav-tile', { href: '#/roster' }, h('strong', 'Roster'), h('span', `${players.length} player${players.length === 1 ? '' : 's'}`)),
      h('a.nav-tile', { href: '#/tournaments' }, h('strong', 'Seasons & tournaments'), h('span', tournaments.length ? `${tournaments.length} set up` : 'Plan games and lineups')),
      h('a.nav-tile', { href: '#/reports' }, h('strong', 'Reports'), h('span', 'Minutes, alerts, shift charts')),
      h('a.nav-tile', { href: '#/settings' }, h('strong', 'Settings'), h('span', `Last backup: ${formatDateTime(lastBackupAt)}`)),
      rooms.length ? h('a.nav-tile', { href: '#/view' }, h('strong', 'Shared with me'), h('span', `${rooms.length} game${rooms.length === 1 ? '' : 's'} from other coaches`)) : null,
    ),
  );
}

// ---------------------------------------------------------------- active and upcoming games

// Games listed per card on Home (live games always shown); the rest are one tap away.
const MAX_GAMES = { tournament: 4, season: 2 };

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Seasons and tournaments with a game in progress or still to play (and not
 * ended before today), each with its games: in progress first, then the next
 * ones by date. Games finished today stay listed so their Summary is close.
 */
async function activeGroups(tournaments, liveGame) {
  const today = todayIso();
  const out = [];
  for (const t of tournaments) {
    if (t.endDate && t.endDate < today && !(liveGame && liveGame.tournamentId === t.id)) continue;
    const data = await loadTournament(t.id);
    if (!data) continue;
    const games = data.games.map((g, index) => ({ g, index }));
    const open = games.filter(({ g }) => g.status !== 'final');
    if (!open.length) continue;
    const doneToday = games.filter(({ g }) => g.status === 'final' && (g.startTime || '').slice(0, 10) === today);
    const live = open.filter(({ g }) => g.status === 'live');
    const next = open.filter(({ g }) => g.status !== 'live');
    const shown = [...live, ...next.slice(0, Math.max(0, (isSeason(t) ? MAX_GAMES.season : MAX_GAMES.tournament) - live.length))];
    out.push({
      t: data.tournament, shown, doneToday, more: open.length - shown.length,
      hasLive: live.length > 0, nextTime: (next[0]?.g.startTime) || '9999',
    });
  }
  // A game in progress first, then the soonest next game.
  return out.sort((a, b) => (b.hasLive - a.hasLive) || (a.nextTime < b.nextTime ? -1 : a.nextTime > b.nextTime ? 1 : 0));
}

function groupCard({ t, shown, doneToday, more }) {
  const row = ({ g, index }) => {
    const live = g.status === 'live';
    const done = g.status === 'final';
    return h('div.home-game', { class: live ? 'is-live' : '' },
      h('a.grow.home-game-link', { href: done ? `#/summary/${g.id}` : `#/g/${g.id}` },
        h('div.home-game-name', gameLabel(g, index)),
        live ? h('div.live-tag', '● In progress') : null,
        h('div.psub', metaParts([gameTime(g.startTime) || 'No date yet', g.field, done ? 'Final' : null]))),
      done ? h('a.btn.tile-btn', { href: `#/summary/${g.id}` }, 'Summary')
        : h('a.btn.primary.tile-btn', { href: `#/live/${g.id}` }, live ? 'Enter game' : 'Start game'));
  };
  return h('section.card.home-group',
    h('a.home-group-head', { href: `#/t/${t.id}/games` },
      h('div.grow',
        h('div.small.muted', isSeason(t) ? 'Season' : 'Tournament'),
        h('strong', t.name || 'Untitled'),
        dateRange(t.startDate, t.endDate) || t.location ? h('div.small.muted', metaParts([dateRange(t.startDate, t.endDate), t.location])) : null),
      h('span.small.muted', 'Open →')),
    h('div.home-games', doneToday.map(row), shown.map(row)),
    more > 0 ? h('a.small.home-more', { href: `#/t/${t.id}/games` }, `+${more} more game${more === 1 ? '' : 's'} →`) : null);
}
