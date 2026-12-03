// Home: team header and the way into every other screen.
import { h, setHeader } from '../ui.js';
import { getPlayers, getTournaments, getLiveGame } from '../data.js';
import { getMeta } from '../db.js';
import { formatDateTime } from '../format.js';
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

  if (liveGame) {
    banners.unshift(h('a.banner.live-banner', { href: `#/live/${liveGame.id}` },
      h('strong', `Live: ${liveGame.opponent ? `vs ${liveGame.opponent}` : 'game in progress'}`), h('span', 'Open →')));
  }
  const latest = tournaments[0];
  return h('div',
    banners,
    latest ? h('a.card.latest', { href: `#/t/${latest.id}` },
      h('div.small.muted', latest.kind === 'season' ? 'Latest season' : 'Latest tournament'),
      h('strong', latest.name || 'Untitled'),
      h('div.small.muted', `${(latest.gameIds || []).length} games · open lineups →`)) : null,
    h('div.nav-grid',
      h('a.nav-tile', { href: '#/roster' }, h('strong', 'Roster'), h('span', `${players.length} player${players.length === 1 ? '' : 's'}`)),
      h('a.nav-tile', { href: '#/tournaments' }, h('strong', 'Seasons & tournaments'), h('span', tournaments.length ? `${tournaments.length} set up` : 'Plan games and lineups')),
      h('a.nav-tile', { href: '#/reports' }, h('strong', 'Reports'), h('span', 'Minutes, alerts, shift charts')),
      h('a.nav-tile', { href: '#/settings' }, h('strong', 'Settings'), h('span', `Last backup: ${formatDateTime(lastBackupAt)}`)),
      rooms.length ? h('a.nav-tile', { href: '#/view' }, h('strong', 'Shared with me'), h('span', `${rooms.length} game${rooms.length === 1 ? '' : 's'} from other coaches`)) : null,
    ),
  );
}
