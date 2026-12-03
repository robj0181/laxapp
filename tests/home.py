"""Home: active and upcoming seasons/tournaments with their games; a live game is one tap away.
Usage: python3 tests/home.py <app_dir>"""
import sys, os, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright
APP = os.path.abspath(sys.argv[1])
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(H, directory=APP))
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{srv.server_address[1]}/'
errors = []
def check(c, m):
    print(('PASS ' if c else 'FAIL ') + m)
    if not c: errors.append(m)
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_context(viewport={'width': 393, 'height': 852}).new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(URL); pg.wait_for_selector('.nav-grid')
    ids = pg.evaluate("""async () => {
      const d = await import('./js/data.js'); const team = await d.getTeam();
      const iso = (dd) => { const x = new Date(Date.now() + dd * 864e5); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
      const season = await d.saveTournament({ ...d.newTournament(team, 'sixes', 'season'), name: 'Spring', startDate: iso(1), endDate: iso(90) });
      for (const k of [7, 14, 21]) { const x = await d.loadTournament(season.id); await d.addGame(x.tournament, { opponent: `Opp${k}`, startTime: iso(k) + 'T10:00' }); }
      const t = await d.saveTournament({ ...d.newTournament(team, 'sixes'), name: 'Today Cup', startDate: iso(0), endDate: iso(0) });
      for (const [o, hh] of [['A', '09:00'], ['B', '11:00'], ['C', '15:00']]) { const x = await d.loadTournament(t.id); await d.addGame(x.tournament, { opponent: o, startTime: iso(0) + 'T' + hh }); }
      let x = await d.loadTournament(t.id);
      await d.saveGame({ ...x.games[0], status: 'final' }); await d.saveGame({ ...x.games[1], status: 'live' });
      const old = await d.saveTournament({ ...d.newTournament(team, 'sixes'), name: 'Old Cup', startDate: '2025-06-01', endDate: '2025-06-01' });
      x = await d.loadTournament(old.id); await d.addGame(x.tournament, { opponent: 'Past' });
      const done = await d.saveTournament({ ...d.newTournament(team, 'sixes'), name: 'Done Cup', startDate: iso(0), endDate: iso(0) });
      x = await d.loadTournament(done.id); const g = await d.addGame(x.tournament, { opponent: 'Z' }); await d.saveGame({ ...g, status: 'final' });
      return { live: x && (await d.loadTournament(t.id)).games[1].id };
    }""")
    pg.goto(URL + '#/roster'); pg.wait_for_selector('#view'); pg.goto(URL + '#/'); pg.wait_for_selector('.home-group')
    names = pg.locator('.home-group-head strong').all_inner_texts()
    check(names == ['Today Cup', 'Spring'], f'active/upcoming only, live first ({names})')
    first = pg.inner_text('.home-group >> nth=0')
    check('In progress' in first and 'Enter game' in first and 'Start game' in first and 'Summary' in first, 'games listed under their tournament with actions')
    check(pg.locator('.home-group >> nth=1 >> .home-game').count() == 2 and '+1 more game' in pg.inner_text('.home-group >> nth=1'), 'season shows its next 2 games')
    pg.click('.home-game.is-live a:has-text("Enter game")'); pg.wait_for_url('**/live/**')
    check(ids['live'] in pg.url, 'Enter game opens the live game in one tap')
    b.close()
print(f'{len(errors)} problem(s)'); sys.exit(1 if errors else 0)
