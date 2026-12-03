"""Shot clock shows by default in every game; Hide applies to one game only.
Usage: python3 tests/shotclock_default.py <app_dir>"""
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
SETUP = open(os.path.join(os.path.dirname(__file__), 'step3.py')).read().split("SETUP = '''")[1].split("'''")[0]
with sync_playwright() as p:
    b = p.chromium.launch()
    page = b.new_context(viewport={'width': 393, 'height': 852}).new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(URL); page.wait_for_selector('.nav-grid')
    ids = page.evaluate(SETUP)
    g2 = page.evaluate("""async (tid) => { const d = await import('./js/data.js'); const x = await d.loadTournament(tid); return (await d.addGame(x.tournament, { opponent: 'Cold Spring' })).id; }""", ids['tid'])
    field = page.evaluate("async () => (await import('./js/defaults.js')).defaultTeam().defaults.formats.field.shotClockOn")
    check(field is True, 'new field tournaments have the shot clock on')
    page.goto(URL + f"#/live/{ids['gid']}"); page.wait_for_selector('.go-big'); page.click('.go-big'); page.wait_for_selector('.ftile')
    check(page.locator('.shot-big').count() == 1, 'game 1: shot clock shown by default')
    page.click('button[aria-label="More"]'); page.click('text=Hide shot clock (this game)')
    page.wait_for_timeout(200)
    check(page.locator('.shot-big').count() == 0, 'game 1: hidden after Hide')
    page.reload(); page.wait_for_selector('.ftile')
    check(page.locator('.shot-big').count() == 0, 'game 1: stays hidden for this game')
    page.goto(URL + f"#/live/{g2}"); page.wait_for_selector('.go-big'); page.click('.go-big'); page.wait_for_selector('.ftile')
    check(page.locator('.shot-big').count() == 1, 'game 2: shown again by default')
    b.close()
print(f'{len(errors)} problem(s)'); sys.exit(1 if errors else 0)
