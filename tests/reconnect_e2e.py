"""A host phone's live connections go silent without any error (a phone that
slept): coaches' stats must still arrive. Then Reset game after a Take over:
the coach gets the role back.
Usage: python3 tests/reconnect_e2e.py <app_dir>"""
import sys, os, threading, functools, http.server, socketserver, time, json, urllib.request, socket
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mock_firebase
from playwright.sync_api import sync_playwright

APP = os.path.abspath(sys.argv[1])
SHOTS = sys.argv[2] if len(sys.argv) > 2 else None
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.ThreadingTCPServer(('127.0.0.1', 0), functools.partial(H, directory=APP))
srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{srv.server_address[1]}/'

s = socket.socket(); s.bind(('127.0.0.1', 0)); MPORT = s.getsockname()[1]; s.close()
mock_firebase.serve(MPORT)
MOCK = f'http://127.0.0.1:{MPORT}'
CFG = {'apiKey': 'test-key', 'databaseURL': f'{MOCK}/db', 'authURL': f'{MOCK}/auth', 'tokenURL': f'{MOCK}/token', 'projectId': 'test'}
INIT = f'window.__LAX_CLOUD_CONFIG__ = {json.dumps(CFG)}; window.__LAX_STALE_MS__ = 4000;'

errors = []
QUIET = {'net': False}  # during the simulated signal loss, connection errors are expected
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

def admin(path, method='GET'):
    req = urllib.request.Request(MOCK + path, method=method, data=b'' if method == 'POST' else None)
    return json.loads(urllib.request.urlopen(req).read())

def make_sub(pg, bench, field):
    for _ in range(3):
        pg.evaluate("document.getElementById('toast-host').replaceChildren()")
        pg.click(f'.btile:has-text("{bench}")')
        try: pg.wait_for_selector('.btile.sel', timeout=1500)
        except Exception: continue
        pg.click(f'.ftile:has-text("{field}")')
        try: pg.wait_for_selector('.qchip', timeout=1500)
        except Exception: continue
        pg.click('button.go')
        try:
            pg.wait_for_function(f"document.querySelector('.field-area').innerText.includes('{bench}')", timeout=3000)
            return True
        except Exception:
            continue
    return False

def wait_for(fn, timeout=12, step=0.2):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if fn(): return True
        except Exception:
            pass
        time.sleep(step)
    return False

SETUP = open(os.path.join(HERE, 'step3.py')).read().split("SETUP = '''")[1].split("'''")[0]
NAMES = ['Gia', 'Gabe', 'Ava', 'Bea', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jay', 'Huntington', 'Test Cup', 'Kelly', 'Rob']


with sync_playwright() as p:
    b = p.chromium.launch()
    phone = dict(viewport={'width': 393, 'height': 852})
    hctx = b.new_context(**phone); vctx = b.new_context(**phone)
    for c in (hctx, vctx): c.add_init_script(INIT)
    host = hctx.new_page(); view = vctx.new_page()
    for n, pg in (('host', host), ('viewer', view)):
        pg.on('pageerror', lambda e, n=n: errors.append(f'{n} {e}'))
    host.goto(URL); host.wait_for_selector('.nav-grid')
    ids = host.evaluate(SETUP); gid, tid = ids['gid'], ids['tid']
    host.evaluate("""async () => { const d = await import('./js/data.js'); const t = await d.getTeam();
      await d.saveTeam({ ...t, coaches: [{ id: crypto.randomUUID(), name: 'Rob', defaultRoles: ['Subs'] }, { id: crypto.randomUUID(), name: 'Bryan', defaultRoles: ['Stats'] }] }); }""")
    host.goto(URL + f'#/t/{tid}/games'); host.wait_for_timeout(500)
    host.evaluate(f"async () => (await import('./js/share.js')).startShare('{tid}')")
    host.wait_for_timeout(2500)
    view.goto(host.evaluate(f"async () => (await import('./js/share.js')).shareLink('{tid}')"))
    view.wait_for_selector('text=Who are you?'); view.click('.list-item:has-text("Bryan")')
    view.wait_for_selector('.viewer .game-row')

    def start():
        host.goto(URL + f'#/live/{gid}'); host.wait_for_selector('.go-big'); host.click('.go-big'); host.wait_for_selector('.ftile')

    def opp_goals():
        return host.evaluate(f"""async () => {{ const e = await import('./js/events.js');
          return e.resolveEvents(await e.getGameEvents('{gid}')).filter((x) => x.type === 'oppGoal').length; }}""")

    def coach_opp_goal():
        view.evaluate("document.getElementById('toast-host').replaceChildren()")
        view.click('.viewer .opp-btn')

    start()
    view.wait_for_timeout(2000); view.click('.viewer .game-row >> nth=0 >> text=Enter game'); view.wait_for_selector('.viewer .opp-btn')
    coach_opp_goal()
    check(wait_for(lambda: opp_goals() == 1), 'coach stat reaches the host')

    admin('/__admin/stall', 'POST')
    coach_opp_goal()
    check(wait_for(lambda: opp_goals() == 2, timeout=20), 'stat still arrives after connections go silent')

    # host covers Stats (as after "Take over"), then resets and restarts the game
    host.evaluate(f"""async () => {{ const e = await import('./js/events.js'); const d = await import('./js/data.js');
      const c = (await d.getTeam()).coaches;
      await e.appendEvent('{gid}', 'role', {{ holds: 'Stats', to: c[0].id, from: c[1].id }}); }}""")
    check(wait_for(lambda: view.locator('.viewer .opp-btn').count() == 0), 'coach loses Stats on take over')
    host.evaluate(f"async () => (await import('./js/data.js')).resetGame('{gid}')")
    host.goto(URL + '#/'); host.wait_for_timeout(500)
    start()
    check(wait_for(lambda: view.locator('.viewer .opp-btn').count() == 1), 'coach has Stats again after reset and restart')
    if view.locator('.viewer .opp-btn').count():
        coach_opp_goal()
        check(wait_for(lambda: opp_goals() == 1), 'stat after reset reaches the host')
    b.close()

print('ERRORS', errors)
sys.exit(1 if errors else 0)
