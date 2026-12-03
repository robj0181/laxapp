// App shell: boots the database, applies the theme, routes between screens
// and registers the service worker.
import { openDB, requestPersistence, setMeta, getMeta } from './db.js';
import { getDeviceId } from './events.js';
import { getTeam } from './data.js';
import { applyTheme } from './theme.js';
import { h, clear, toast } from './ui.js';
import { digitsToMmss } from './format.js';
import * as home from './screens/home.js';
import * as settings from './screens/settings.js';
import * as roster from './screens/roster.js';
import * as tournaments from './screens/tournaments.js';
import * as tournament from './screens/tournament.js';
import * as game from './screens/game.js';
import * as live from './screens/live.js';
import * as summary from './screens/summary.js';
import * as reports from './screens/reports.js';
import * as view from './screens/view.js';
import { startOutbox } from './share.js';

export const APP_VERSION = '0.12.0';

const ROUTES = {
  '': home,
  settings,
  roster,
  tournaments,
  t: tournament,
  g: game,
  live,
  summary,
  reports,
  report: reports,
  view,
  join: { render: view.renderJoin },
};

export const appState = {
  updateReady: null, // function that applies a waiting service-worker update
};

let renderToken = 0;

export async function render() {
  const token = ++renderToken;
  const path = (location.hash.replace(/^#\/?/, '').split('?')[0] || '').split('/');
  const screen = ROUTES[path[0]] || home;
  const view = document.getElementById('view');
  // Let the previous screen stop its timers (the live game's clock tick).
  for (const s of Object.values(ROUTES)) if (s !== screen && typeof s.cleanup === 'function') s.cleanup();
  try {
    const team = await getTeam();
    applyTheme(team);
    const content = await screen.render({ params: path.slice(1), team });
    if (token !== renderToken) return; // a newer navigation won
    clear(view).append(content);
    view.focus({ preventScroll: true });
  } catch (err) {
    console.error(err);
    clear(view).append(h('div.errbox', `Something went wrong: ${err.message || err}`));
  }
}

/** Re-render the current screen and keep the scroll position. */
export async function refresh() {
  const y = window.scrollY;
  await render();
  window.scrollTo(0, y);
}

export function go(hash) {
  if (location.hash === hash) refresh();
  else location.hash = hash;
}

// Time boxes (minutes:seconds): the number pad has no ":" key, so digits fill
// from the right (5-3-0 -> 5:30). Tapping a box selects it to type over.
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !el.dataset.time) return;
  let v = el.value;
  // The first digit typed after tapping starts a new time, even if the old one wasn't selected yet.
  if (el.dataset.fresh && v.startsWith(el.dataset.fresh) && v.length > el.dataset.fresh.length) v = v.slice(el.dataset.fresh.length);
  delete el.dataset.fresh;
  el.value = digitsToMmss(v);
});
document.addEventListener('focusin', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !el.dataset.time) return;
  el.dataset.fresh = el.value;
  try { el.select(); } catch { /* ignore */ }
  setTimeout(() => { try { el.select(); } catch { /* ignore */ } }, 0);
});

window.addEventListener('hashchange', () => { render().then(() => window.scrollTo(0, 0)); });

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    // On the very first launch the worker takes control without a reload;
    // only a real update (an old worker was in charge) reloads the page.
    const hadController = !!navigator.serviceWorker.controller;
    const reg = await navigator.serviceWorker.register('sw.js');
    const offerUpdate = (worker) => {
      appState.updateReady = () => {
        worker.postMessage('skipWaiting');
      };
      // Only mention it on screens that aren't a live game (no games yet in this build).
      toast('An app update is ready.', { actions: [{ label: 'Update', onClick: appState.updateReady }], ms: 8000 });
      render();
    };
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(nw);
      });
    });
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading || !hadController) return;
      reloading = true;
      location.reload();
    });
    // Check for a new version each time the app comes back to the foreground.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  } catch (err) {
    console.warn('Service worker registration failed', err);
  }
}

async function boot() {
  try {
    await openDB();
    await getDeviceId();
    if (!(await getMeta('firstRunAt'))) await setMeta('firstRunAt', Date.now());
    await setMeta('persisted', await requestPersistence());
  } catch (err) {
    clear(document.getElementById('view')).append(
      h('div.errbox', 'This phone’s storage couldn’t be opened. If you are in a Private Browsing tab, open the app from its home-screen icon instead. ',
        `(${err.message || err})`));
    return;
  }
  await render();
  registerServiceWorker();
  startOutbox();
}

boot();
