"""Step 6 browser test: reports (minutes by game, alerts, positions, stats, shift chart) and exports.
Usage: python3 tests/step6.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver, datetime, csv, io
from playwright.sync_api import sync_playwright

APP = os.path.abspath(sys.argv[1])
SHOTS = sys.argv[2] if len(sys.argv) > 2 else None
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(H, directory=APP))
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{srv.server_address[1]}/'

errors = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

SETUP = open(os.path.join(os.path.dirname(__file__), 'step3.py')).read().split("SETUP = '''")[1].split("'''")[0]

# Plays two full games straight into the event log (17:00 halves).
PLAY = '''async ({ tid, gid }) => {
  const d = await import('./js/data.js'); const ev = await import('./js/events.js');
  const x = await d.loadTournament(tid);
  const id = (n) => x.players.find((p) => p.firstName === n).id;
  const L = 1020;
  const g2 = await d.addGame(x.tournament, { opponent: 'Smithtown' });
  // Jay out for game 2
  await d.setRosterEntry(g2.id, id('Jay'), { available: false });
  const W = (g, kind, p) => ev.appendEvent(g, kind, p);
  async function half(g, period, goalie, five, subs) {
    await W(g, 'clock', { type: 'periodStart', period, gameClock: L });
    await W(g, 'sub', { period, gameClock: L, playerIn: id(goalie), playerOut: null, slot: 'G' });
    const slots = ['LA', 'CA', 'RA', 'LD', 'RD'];
    for (let i = 0; i < 5; i++) await W(g, 'sub', { period, gameClock: L, playerIn: id(five[i]), playerOut: null, slot: slots[i] });
    for (const [clock, inN, outN, slot] of subs) await W(g, 'sub', { period, gameClock: clock, playerIn: id(inN), playerOut: id(outN), slot });
    await W(g, 'clock', { type: 'periodEnd', period, gameClock: 0 });
  }
  // Game 1: Ava plays everything (way over), Hal/Ivy never (way under).
  await half(gid, 1, 'Gia', ['Ava', 'Bea', 'Cal', 'Fay', 'Gus'], [[510, 'Dee', 'Bea', 'CA'], [510, 'Jay', 'Gus', 'RD']]);
  await W(gid, 'stat', { period: 1, gameClock: 600, type: 'goal', playerId: id('Ava'), onField: [] });
  await half(gid, 2, 'Gabe', ['Ava', 'Eli', 'Dee', 'Fay', 'Jay'], [[600, 'Cal', 'Eli', 'CA']]);
  await W(gid, 'stat', { period: 2, gameClock: 300, type: 'oppGoal', playerId: null, onField: [] });
  await d.saveGame({ ...(await (await import('./js/db.js')).get('games', gid)), status: 'final' });
  // Game 2
  await half(g2.id, 1, 'Gabe', ['Hal', 'Ivy', 'Eli', 'Fay', 'Gus'], [[510, 'Bea', 'Eli', 'RA']]);
  await half(g2.id, 2, 'Gia', ['Hal', 'Ivy', 'Cal', 'Dee', 'Gus'], []);
  await d.saveGame({ ...(await (await import('./js/db.js')).get('games', g2.id)), status: 'final' });
  return g2.id;
}'''

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 393, 'height': 852}, device_scale_factor=3, is_mobile=True, has_touch=True, accept_downloads=True)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text}'))
    page.goto(URL); page.wait_for_selector('.nav-grid')
    ids = page.evaluate(SETUP)
    gid, tid = ids['gid'], ids['tid']
    gid2 = page.evaluate(PLAY, {'tid': tid, 'gid': gid})

    # Home -> Reports -> tournament
    page.goto(URL); page.wait_for_selector('.nav-grid')
    page.click('a.nav-tile:has-text("Reports")'); page.wait_for_selector('.list-item')
    page.click('.list-item:has-text("Test Cup")'); page.wait_for_selector('.report-table')
    heads = page.locator('.report-table thead th').all_inner_texts()
    check([h.upper().replace(chr(10), ' ') for h in heads] == ['#', 'PLAYER', 'G1 HUNTINGTON', 'G2 SMITHTOWN', 'TOTAL', 'OWED NOW'], f'minutes by game, then total: {heads}')
    row = lambda name: page.locator(f'.report-table tbody tr:has-text("{name}")').first.inner_text().split()
    check(row('Ava')[2:5] == ['34:00', '0:00', '34:00'], f"Ava minutes {row('Ava')}")
    check(row('Gia')[2:5] == ['17:00', '17:00', '34:00'], f"goal time counted for Gia {row('Gia')}")
    check(len(row('Gia')) == 5 and len(row('Gabe')) == 5, f"goalies owe nothing even without a plan {row('Gia')} {row('Gabe')}")
    check(row('Jay')[3] == 'out', f"Jay out for game 2 {row('Jay')}")
    tot = page.locator('.report-table tr.total-row').inner_text().split()
    check(tot[1:4] == ['204:00', '204:00', '408:00'], f'totals per game and tournament {tot}')
    check(page.locator('.list-item:has-text("Game 1 vs Huntington") strong').inner_text() == '1–1', 'game list with scores')

    # Drill-down: tap a player
    page.click('.report-table tbody tr:has-text("Bea")'); page.wait_for_selector('.sheet')
    sh = page.inner_text('.sheet')
    check('MINUTES BY GAME' in sh.upper() and 'MINUTES BY POSITION' in sh.upper(), 'player drill-down opens')
    check(page.locator('.sheet .report-table thead th').all_inner_texts()[:2] == ['Game', 'CA'] or 'CA' in page.locator('.sheet .report-table thead').inner_text(), 'drill-down has positions by game')
    page.click('.sheet button.btn.primary:has-text("Close")'); page.wait_for_timeout(200)

    # Alerts
    page.click('a.tab:has-text("Alerts")'); page.wait_for_selector('.alert-item')
    tab_label = page.locator('a.tab:has-text("Alerts")').inner_text()
    under = page.locator('.alert-item.lvl-red, .alert-item.lvl-amber').all_inner_texts()
    over = page.locator('.alert-item.lvl-ahead').all_inner_texts()
    check('(' in tab_label, f'alerts count on the tab: {tab_label}')
    check(not any('Gia' in u or 'Gabe' in u for u in under), 'goalies are never listed (plan or not)')
    check(row_owed_ok, 'goalies owe nothing') if False else None
    check(any('Jay' in u or 'Hal' in u or 'Ivy' in u or 'Bea' in u for u in under), f'someone listed as under: {[u.split(chr(10))[1] for u in under]}')
    page.click('.alert-item >> nth=0'); page.wait_for_selector('.sheet')
    first = page.locator('.alert-item >> nth=0 >> .pname').inner_text()
    check(first in page.inner_text('.sheet h2'), 'alert opens the player drill-down')
    page.click('.sheet button.btn.primary:has-text("Close")'); page.wait_for_timeout(200)
    page.evaluate("document.documentElement.classList.add('dark')")
    col = page.evaluate("getComputedStyle(document.querySelector('.lvl-ahead .alert-gap')).color")
    bg = page.evaluate("getComputedStyle(document.querySelector('.alert-item.lvl-ahead').closest('.list')).backgroundColor")
    def lum(c):
        import re
        r,g,b = [int(x)/255 for x in re.findall(r'\d+', c)[:3]]
        f = lambda v: v/12.92 if v <= 0.03928 else ((v+0.055)/1.055)**2.4
        return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b)
    ratio = (max(lum(col), lum(bg)) + 0.05) / (min(lum(col), lum(bg)) + 0.05)
    check(ratio >= 7, f'"over" amounts readable in dark mode (contrast {ratio:.1f}:1, {col} on {bg})')
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True); page.screenshot(path=f'{SHOTS}/alerts.png', full_page=True)
    page.evaluate("document.documentElement.classList.remove('dark')")
    col2 = page.evaluate("getComputedStyle(document.querySelector('.lvl-ahead .alert-gap')).color")
    bg2 = page.evaluate("getComputedStyle(document.querySelector('.alert-item.lvl-ahead').closest('.list')).backgroundColor")
    r2 = (max(lum(col2), lum(bg2)) + 0.05) / (min(lum(col2), lum(bg2)) + 0.05)
    check(r2 >= 7, f'"over" amounts readable in light mode (contrast {r2:.1f}:1)')

    # By position, stats
    page.click('a.tab:has-text("By position")'); page.wait_for_selector('.report-table')
    ph = [x.upper() for x in page.locator('.report-table thead th').all_inner_texts()]
    check(ph[:2] == ['#', 'PLAYER'] and 'G' in ph and 'TOTAL' in ph and 'LA' in ph, f'minutes by position {ph}')
    page.click('a.tab:has-text("Stats")'); page.wait_for_selector('.report-table')
    check('Ava' in page.inner_text('.report-table'), 'stats tab')
    # Game report Stats: team by period first, in CSV and image too
    page.goto(URL + f'#/report/g/{gid}/stats'); page.wait_for_selector('h3:has-text("Team, by period")')
    check(page.locator('.report-table').count() == 2 and 'Opponent goals' in page.locator('.report-table').first.inner_text(), 'game Stats tab starts with team stats by period')
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("CSV")')
    t3 = open(dl.value.path(), encoding='utf-8-sig').read()
    check('Team, by period' in t3 and 'Goals,1,0,1' in t3 and 'Opponent goals,0,1,1' in t3, 'team stats in the CSV')
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("Image")')
    png3 = open(dl.value.path(), 'rb').read()
    check(png3[:4] == b'\x89PNG', 'stats image with both tables')
    if SHOTS: open(f'{SHOTS}/stats_export.png', 'wb').write(png3)
    page.goto(URL + f'#/report/t/{tid}'); page.wait_for_selector('.report-table')

    # CSV and image exports (download fallback in the test browser)
    page.click('a.tab:has-text("Minutes")'); page.wait_for_selector('.report-table')
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("CSV")')
    path = dl.value.path(); name = dl.value.suggested_filename
    text = open(path, encoding='utf-8-sig').read()
    rows = list(csv.reader(io.StringIO(text)))
    check(name.endswith('.csv') and 'Minutes by game' in name, f'CSV file name {name}')
    check(rows[2][:6] == ['#', 'Player', 'G1 Huntington', 'G2 Smithtown', 'Total', 'Owed now'], f'CSV header {rows[2]}')
    check(any(r[:5] == ['2', 'Ava', '34:00', '0:00', '34:00'] for r in rows), 'CSV rows')
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("Image")')
    png = open(dl.value.path(), 'rb').read()
    check(png[:4] == b'\x89PNG' and len(png) > 10000, f'PNG image ({len(png)} bytes)')
    if SHOTS: open(f'{SHOTS}/report.png', 'wb').write(png)
    page.evaluate("window.__printed = 0; window.print = () => { window.__printed++; }; 0")
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("PDF")')
    pdf_path = dl.value.path(); pdf_name = dl.value.suggested_filename
    pdfb = open(pdf_path, 'rb').read()
    check(pdfb[:5] == b'%PDF-' and pdf_name.endswith('.pdf'), f'PDF is a real file to share ({pdf_name}, {len(pdfb)} bytes)')
    check(page.evaluate('window.__printed') == 0, 'PDF no longer relies on the print sheet')
    import pypdf
    rd = pypdf.PdfReader(pdf_path)
    pg = rd.pages[0]
    check(len(rd.pages) >= 1 and round(float(pg.mediabox.width)) == 792 and round(float(pg.mediabox.height)) == 612, f'PDF opens: {len(rd.pages)} landscape Letter page(s)')
    if SHOTS: open(f'{SHOTS}/minutes.pdf', 'wb').write(pdfb)
    page.emulate_media(media='print')
    check(not page.locator('#appbar').is_visible() and page.locator('.print-title').is_visible(), 'print layout hides the app chrome')
    page.emulate_media(media='screen')

    # Game report
    page.goto(URL + f'#/summary/{gid}'); page.wait_for_selector('.summary-table')
    page.click('text=Full report: minutes, alerts, shift chart, sharing'); page.wait_for_selector('.report-table')
    check('/report/g/' in page.url, 'Summary links to the full game report')
    gh = [x.upper() for x in page.locator('.report-table thead th').all_inner_texts()]
    check(gh == ['#', 'PLAYER', 'TIME', 'SHIFTS', 'VS PAR', 'OWED NEXT'], f'game minutes columns {gh}')
    page.click('a.tab:has-text("Shift chart")'); page.wait_for_selector('svg.shift-chart')
    bars = page.locator('svg.shift-chart rect[fill]').count()
    check(bars >= 15, f'shift chart bars ({bars})')
    if SHOTS: page.screenshot(path=f'{SHOTS}/chart.png', full_page=True)
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("CSV")')
    t2 = open(dl.value.path(), encoding='utf-8-sig').read()
    check('Shifts (period, player, from, to, slot)' in t2 and 'H1,#2 Ava,0:00,17:00,LA' in t2, 'shift chart CSV lists every shift')
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("Image")')
    png2 = open(dl.value.path(), 'rb').read()
    check(png2[:4] == b'\x89PNG', 'shift chart image')
    if SHOTS: open(f'{SHOTS}/chart_export.png', 'wb').write(png2)
    with page.expect_download() as dl:
        page.click('.share-bar button:has-text("PDF")')
    rd2 = pypdf.PdfReader(dl.value.path())
    check(len(rd2.pages) >= 1, f'shift chart PDF ({len(rd2.pages)} page(s))')
    page.click('a.tab:has-text("Alerts")'); page.wait_for_timeout(300)
    check(any('Ava' in o for o in page.locator('.alert-item.lvl-ahead').all_inner_texts()), 'game 1 alerts: Ava meaningfully over (played all 34:00)')
    check(any('Hal' in u for u in page.locator('.alert-item.lvl-red').all_inner_texts()), 'game 1 alerts: Hal well behind (no time)')

    # Tournament page has a Report shortcut
    page.goto(URL + f'#/t/{tid}/games'); page.wait_for_selector('.game-row')
    page.click('#appbar >> text=Report'); page.wait_for_selector('.report-table')
    check(f'#/report/t/{tid}' in page.url, 'tournament page links to its report')
    if SHOTS: page.screenshot(path=f'{SHOTS}/minutes.png', full_page=True)
    b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
