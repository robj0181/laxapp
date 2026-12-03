# Lacrosse Rotation Tracker

Offline-first web app (PWA) for running substitutions and playing time at lacrosse tournaments. Stage 1: single phone.

**This build: steps 0–1 of the Stage 1 plan**
- Foundation: IndexedDB storage, append-only game event log (not used by any screen yet), service worker for offline use, JSON backup and import.
- Settings: team name, logo, colors, dark and high-contrast modes, coaches, format presets (Sixes/Field), playing-time flag settings, rotation window, key-play buttons, backup and restore.
- Roster: add, edit and delete players; a default position for each format; goalie-capable flag; bulk import from a pasted list or a CSV file.

Next: step 2 (tournament setup and lineup grid).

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
