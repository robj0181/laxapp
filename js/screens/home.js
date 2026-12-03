// Home: team header and the way into every other screen.
import { h, setHeader } from '../ui.js';
import { getPlayers } from '../data.js';
import { getMeta } from '../db.js';
import { formatDateTime } from '../format.js';
import { appState } from '../app.js';

function isStandalone() {
  return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

export async function render({ team }) {
  setHeader({
    title: [team.logo ? h('img.logo', { src: team.logo, alt: '' }) : null, team.name],
    actions: [h('a.icon-btn', { href: '#/settings', 'aria-label': 'Settings' }, '⚙︎')],
  });

  const [players, lastBackupAt] = await Promise.all([getPlayers(), getMeta('lastBackupAt')]);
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

  return h('div',
    banners,
    h('div.nav-grid',
      h('a.nav-tile', { href: '#/roster' }, h('strong', 'Roster'), h('span', `${players.length} player${players.length === 1 ? '' : 's'}`)),
      h('div.nav-tile.soon', { 'aria-disabled': 'true' }, h('strong', 'Tournaments'), h('span', 'Coming in step 2')),
      h('div.nav-tile.soon', { 'aria-disabled': 'true' }, h('strong', 'Reports'), h('span', 'Coming in step 6')),
      h('a.nav-tile', { href: '#/settings' }, h('strong', 'Settings'), h('span', `Last backup: ${formatDateTime(lastBackupAt)}`)),
    ),
  );
}
