# Lacrosse Rotation Tracker

Offline-first web app (PWA) for running substitutions and playing time at lacrosse tournaments. Stage 1: single phone.

**Built so far (Stage 1, steps 0–6: complete)**
- Foundation: IndexedDB storage, append-only game event log, offline service worker, JSON backup and import.
- Settings and Roster: team, colors, coaches, format presets, playing-time settings, key-play buttons; players with first/last name, nickname, jersey and a default position per format (Goalie included).
- Tournaments: games (add, edit, reorder), tournament availability, owed time, format settings, a lineup grid for every period of every game, per-game positions, start counts with outliers, Auto-plan, and Blue/Gold-style lines (attack, defense and midfield units set once per tournament).
- Game setup: availability, positions for that game, goalies, starting lineup by named slot (3-2 / 2-3 or field), Suggest lineup, Copy from last game, Apply lines, templates.

- Live Game screen: Start at the horn, game clock from timestamps (nudge ±5 s, type the exact time, stop-clock Start/Stop), optional shot clock, field tiles with shift timers (green/amber/red, pulsing when overdue), bench sorted by who is furthest behind, Next up suggestions, sub queue with GO (or one chip at a time), one-tap line changes, goalie subs, swaps, mark a player out, Undo, late-tap backdating, editable event log, automatic end of each period, a simple break screen and final minutes.

- Goals and key plays: GOAL (scorer, then assist or No assist; closes itself after 5 s), Opp goal in one tap, key-play buttons (FO won/lost or Draw won/lost, GB, Shot, Takeaway, Caused turnover, Turnover, Save to the goalie in net, custom plays), a Recent list of the last 5 events to fix, Undo, and the event log. Goals record who was on the field, so plus/minus is automatic.
- Shot clock: a big bottom-bar button, reset with a thumb press.

Positions are defaults only: any player can be put in any slot, or in goal, for a game, and positions can differ by half.

- Halftime / quarter breaks: minutes so far against fair share, the next period's lineup (tap any spot to change it), a suggested lineup that starts the players furthest behind and sits those furthest ahead (one tap to use it), the goalie swap, and keep/clear for queued subs.
- Summary after each game: score by period; per player field and goal time, shifts, average and longest shift, result against fair share, owed time carried to the next game, goals, assists, points, shots, faceoffs, GB, takeaways, caused turnovers, turnovers, saves, custom plays and plus/minus; backup prompt at the end of each game and tournament.
- Owed time: shortfalls carry from game to game within a tournament (raising par and lineup priority), can be edited by hand, and reset with each new tournament.

- Reports: **minutes by player, game by game, with the tournament total and owed time** (the main report); **Alerts** listing players meaningfully under or over their fair share (tap one for their minutes); tap any player for minutes by game and by position; minutes by position; stats; per game, the minutes table and a shift chart. Share any report as CSV, image (PNG) or PDF (print sheet).

Next: Stage 2 (sync and Viewer phones), when you're ready.

## Tests

- `node --test tests/*.test.mjs`: lineup, Auto-plan and time-engine logic.
- `python3 tests/smoke.py .`, `python3 tests/step2.py .`, `python3 tests/step3.py .`, `python3 tests/step4.py .`, `python3 tests/step5.py .` and `python3 tests/step6.py .`: browser tests (need Playwright with Chromium; step 3 uses a simulated clock).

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
