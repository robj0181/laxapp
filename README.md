# Lacrosse Rotation Tracker

Offline-first web app (PWA) for running substitutions and playing time at lacrosse seasons and tournaments, sixes or field.

## What it does

- **Setup:** team, colors, coaches, format presets, playing-time settings, key-play buttons, roster with positions.
- **Planning:** seasons and tournaments, game schedule, availability, lines, lineup grid, Auto-plan, owed time.
- **Live game:** game and shot clock, shift timers, next-up suggestions, sub queue, goalie subs, line changes, goals and key plays (a goal counts as a shot), notes, undo and event log.
- **After the game:** summary, reports (minutes, alerts, positions, stats, shift chart), CSV, image or PDF sharing.
- **Everything works on one phone with no signal.**

## Coaches' phones

- Tap **Share** once for a season or tournament. Coaches scan the QR code or open the link.
- Roles (Subs, Stats, Clock, Viewer) are set per game. Subs stays on the host phone.
- Before a game, coaches with a role can preview the roster and planned lineups. During it, they follow live, and Stats and Clock record from their own phones. **Who's here** is a link (coaches) or in the ⋯ menu (host).
- The cloud copy stays until 7 days after the season or tournament end date (no end date: until **Stop sharing**). Open the host app with signal at least every 60 days.
- Game data is encrypted on the phone. Player, team, opponent and tournament names travel only in the link; coach names (Who's here) and note text are uploaded encrypted. After adding players or coaches or changing opponents, send the latest link.
- The link holds the key and player names: send it only to coaches.
- Setup needs Firebase (settings in `js/cloud-config.js`, rules in `firebase-rules.json`).

## Tests

- `node --test tests/*.test.mjs`: lineup, Auto-plan and time-engine logic.
- `python3 tests/smoke.py .`, `python3 tests/step2.py .`, `python3 tests/step3.py .`, `python3 tests/step4.py .`, `python3 tests/step5.py .` and `python3 tests/step6.py .`: browser tests; `tests/stage2_e2e.py` and `tests/stage3_e2e.py` cover multi-phone against a simulated cloud (need Playwright with Chromium; step 3 uses a simulated clock).

## Putting it on GitHub Pages (from Windows)

1. Create a new **public** repository on github.com (for example `lax-tracker`).
2. On the repo page, choose **Add file → Upload files** and drag in everything inside this folder (`index.html`, `sw.js`, `manifest.webmanifest`, and the `css`, `js` and `icons` folders). Commit.
3. Go to **Settings → Pages**. Under "Build and deployment," set Source to **Deploy from a branch**, Branch **main**, folder **/ (root)**, then Save.
4. After about a minute the address appears there, e.g. `https://yourname.github.io/lax-tracker/`.
5. On the iPhone, open that address in **Safari**, then tap **Share → Add to Home Screen**. From then on, always open the app from the home-screen icon.

**Keep the same address forever.** The data is tied to it. Moving the app to a new address means starting with empty storage (restore from a backup to bring the data across).

## Updating to a new build

Upload the new files over the old ones in the same repo. The next time the app is opened with signal, it downloads the update in the background and shows **"An app update is ready → Update."** Your data isn't touched by an update.

## Backups

Once anything is shared, the backup file also holds the key and cloud sign-in needed to keep updating it, so keep it private.

Settings → **Back up now** opens the share sheet. Choose **Save to Files → iCloud Drive**. **Import a backup…** replaces everything on the phone with the chosen backup file (you're asked to confirm first).

## Roster import format

Either one player per line:

```
12 Ava
#7 Mia
Sam 8
```

or CSV with a header row (columns can be in any order; only a name is required):

```
jersey,first name,nickname,sixes,field,goalie
12,Ava,,A,M,
3,Jo,JoJo,D,D,yes
```

Positions accept A/Attack, M/Mid/Midfield, D/Defense. Players already on the roster (same jersey and name) are skipped.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `manifest.webmanifest`, `icons/` | App shell and home-screen install info |
| `sw.js` | Service worker (offline cache). Bump `VERSION` whenever any file changes |
| `js/db.js` | IndexedDB wrapper; all stores are created in version 1 |
| `js/events.js` | Append-only event log: ids, device id, sequence numbers, corrections |
| `js/data.js` | Setup records (team, players, …) |
| `js/backup.js` | JSON backup and restore |
| `js/defaults.js` | Format presets, named slots, default settings |
| `js/screens/` | One file per screen |
