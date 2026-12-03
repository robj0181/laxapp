// Service worker: caches the whole app so it runs with no signal at the field.
// Bump VERSION whenever any file changes. A new version waits and only takes
// over when the coach taps "Update" (never in the middle of a game).
const VERSION = 'lax-v0.12.0';
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/db.js',
  'js/ids.js',
  'js/events.js',
  'js/data.js',
  'js/defaults.js',
  'js/theme.js',
  'js/backup.js',
  'js/ui.js',
  'js/format.js',
  'js/screens/home.js',
  'js/screens/settings.js',
  'js/screens/roster.js',
  'js/screens/tournaments.js',
  'js/screens/tournament.js',
  'js/screens/game.js',
  'js/screens/common.js',
  'js/lineup.js',
  'js/engine.js',
  'js/screens/live.js',
  'js/screens/summary.js',
  'js/screens/reports.js',
  'js/report.js',
  'js/export.js',
  'js/owed.js',
  'js/qr.js',
  'js/crypto.js',
  'js/cloud-config.js',
  'js/cloud.js',
  'js/share.js',
  'js/viewer.js',
  'js/screens/sharing.js',
  'js/screens/view.js',
  'js/screens/notes.js',
  'js/roles.js',
  'js/gameops.js',
  'js/presence.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

// Cache first, then network. Navigations fall back to the cached index.html.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req).catch(() => {
        if (req.mode === 'navigate') return caches.match('index.html');
        return Response.error();
      });
    })
  );
});
