"""Seasons: single games on different days, no owed time carried between games.
Usage: python3 tests/season.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright
APP = os.path.abspath(sys.argv[1])
SHOTS = sys.argv[2] if len(sys.argv) > 2 else None
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(H, directory=APP))
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{srv.server_address[1]}/'
errors = []
def check(c, m):
    print(('PASS ' if c else 'FAIL ') + m)
    if not c: errors.append(m)

ROSTER = '''async () => {
  const d = await import('./js/data.js');
  const roster = [['1','Gia','G'],['2','Ava','A'],['3','Bea','A'],['4','Cal','A'],['5','Dee','A'],['7','Fay','D'],['8','Gus','D'],['9','Hal','D']];
  for (const [j, n, pos] of roster) await d.savePlayer({ firstName: n, lastName: '', nickname: '', jersey: j, defaultSixesPos: pos, defaultFieldPos: pos });
}'''

with sync_playwright() as p:
    b = p.chromium.launch()
    page = b.new_context(viewport={'width': 393, 'height': 852}).new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text}'))
    page.goto(URL); page.wait_for_selector('.nav-grid')
    page.evaluate(ROSTER)
    check('Seasons & tournaments' in page.inner_text('.nav-grid'), 'home tile says Seasons & tournaments')

    # Create a season through the UI
    page.goto(URL + '#/tournaments'); page.wait_for_selector('text=+ New season')
    page.click('text=+ New season'); page.wait_for_selector('.sheet')
    check('New season' in page.inner_text('.sheet h2'), 'New season sheet')
    page.fill('.sheet input[type=text] >> nth=0', 'Spring 2027')
    page.fill('.sheet input[type=date] >> nth=0', '2027-03-01')
    page.fill('.sheet input[type=date] >> nth=1', '2027-06-15')
    page.click('.sheet button:has-text("Create")')
    page.wait_for_url('**/games')
    tid = page.url.split('#/t/')[1].split('/')[0]
    kind = page.evaluate(f"async () => (await (await import('./js/db.js')).get('tournaments', '{tid}')).kind")
    check(kind == 'season', 'saved as a season')

    # Add games out of date order: they are kept in date order
    ids = page.evaluate(f"""async () => {{
      const d = await import('./js/data.js');
      let x = await d.loadTournament('{tid}');
      const late = await d.addGame(x.tournament, {{ opponent: 'Late Opp', startTime: '2027-04-20T10:00' }});
      x = await d.loadTournament('{tid}');
      const early = await d.addGame(x.tournament, {{ opponent: 'Early Opp', startTime: '2027-04-06T10:00' }});
      x = await d.loadTournament('{tid}');
      return {{ order: x.tournament.gameIds, early: early.id, late: late.id }};
    }}""")
    check(ids['order'] == [ids['early'], ids['late']], 'season games kept in date order')
    page.goto(URL + '#/'); page.wait_for_selector('.nav-grid')
    page.goto(URL + f'#/t/{tid}/games'); page.wait_for_selector('.game-row')
    check('Early Opp' in page.inner_text('.game-row >> nth=0'), 'games tab lists the earliest game first')
    page.goto(URL + f'#/t/{tid}/players'); page.wait_for_selector('.avail-btn')
    check(page.locator('button.linkish:has-text("Owed")').count() == 0, 'season players tab has no owed time')
    check('judged on its own' in page.inner_text('#view'), 'players tab explains each game stands alone')

    # Play game 1 with only some players getting time, then finish it
    gid = ids['early']
    page.evaluate(f"""async () => {{
      const d = await import('./js/data.js');
      const x = await d.loadTournament('{tid}');
      const id = (n) => x.players.find((p) => p.firstName === n).id;
      for (const per of [1, 2]) await d.saveLineup({{ ...d.emptyLineup(x.tournament, '{gid}', per), goalieId: id('Gia'), slots: {{ LA: id('Ava'), CA: id('Bea'), RA: id('Cal'), LD: id('Fay'), RD: id('Gus') }} }});
    }}""")
    page.goto(URL + f'#/live/{gid}'); page.wait_for_selector('.go-big')
    page.click('.go-big'); page.wait_for_selector('.ftile')
    page.wait_for_timeout(1500)
    for _ in range(2):
        page.click('button[aria-label="More"]'); page.click('.sheet button:has-text("now")')
        page.click('.sheet button:has-text("End period")')
        page.wait_for_timeout(500)
        if page.locator('.go-big').count():
            page.click('.go-big'); page.wait_for_selector('.ftile'); page.wait_for_timeout(1500)
    page.wait_for_url('**/summary/**', timeout=8000)
    page.wait_for_selector('.summary-table')
    heads = page.locator('.summary-table:not(.team-stats) thead th').all_inner_texts()
    check('Owed next' not in heads, f'season summary has no Owed next column ({heads[:7]})')
    cells = page.locator('.summary-table:not(.team-stats) tbody tr >> nth=0').locator('td, th').count()
    check(cells == len(heads), f'summary rows line up with the header ({cells} vs {len(heads)})')
    check(page.locator('a.btn:has-text("Season")').count() == 1, 'summary links back to the season')
    if SHOTS: page.screenshot(path=os.path.join(SHOTS, 'season_summary.png'), full_page=True)

    # Owed: nothing carried into game 2 (Dee and Hal never played)
    owed = page.evaluate(f"""async () => {{
      const d = await import('./js/data.js'); const o = await import('./js/owed.js');
      const x = await d.loadTournament('{tid}'); const r = await o.tournamentOwed(x);
      return [r.before['{ids['late']}'], r.next];
    }}""")
    check(owed == [{}, {}], f'nothing owed going into the next game ({owed})')
    page.goto(URL + f"#/g/{ids['late']}"); page.wait_for_selector('.pitch')
    check('Owed from earlier games' not in page.inner_text('#view'), 'next game setup shows no owed banner')

    # Reports by game and by season
    page.goto(URL + f'#/report/t/{tid}'); page.wait_for_selector('.report-table')
    th = page.locator('.report-table thead th').all_inner_texts()
    check('Owed now' not in ' '.join(th) and 'TOTAL' in ' '.join(th).upper(), f'season minutes report: per game + total, no owed ({th})')
    check('Spring 2027 report' in page.inner_text('.appbar-title'), 'season report title')
    page.goto(URL + f'#/report/t/{tid}/stats'); page.wait_for_selector('.report-table')
    check('Owed' not in page.inner_text('.report-table thead'), 'season stats report has no owed column')
    page.goto(URL + f'#/report/g/{gid}'); page.wait_for_selector('.report-table')
    check('Owed' not in page.inner_text('.report-table thead'), 'game report in a season has no owed column')
    page.goto(URL + '#/reports'); page.wait_for_selector('.list-item')
    check('Season' in page.inner_text('.list-item >> nth=0'), 'reports list labels the season')
    page.goto(URL + '#/tournaments'); page.wait_for_selector('.list-item')
    check('SEASONS' in page.inner_text('#view').upper(), 'list has a Seasons section')
    if SHOTS: page.screenshot(path=os.path.join(SHOTS, 'season_list.png'))
    b.close()
print(f'{len(errors)} problem(s)')
for e in errors: print(' -', e)
sys.exit(1 if errors else 0)
