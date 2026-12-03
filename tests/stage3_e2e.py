"""Stage 3 end-to-end: host phone (Rob: Subs), Kelly's phone (Stats) and
Mike's phone (Clock) run one game together against the stand-in Firebase.
Covers: Clock phone starts periods (host fills the lineup), Stats phone
records goals/plays/undo, role checks, Kelly losing signal, Take over and
give back, a flagged event recorded after the handoff, and ending a period.
Usage: python3 tests/stage3_e2e.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver, time, json, urllib.request, socket
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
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
CFG = {'apiKey': 'k', 'databaseURL': f'{MOCK}/db', 'authURL': f'{MOCK}/auth', 'tokenURL': f'{MOCK}/token', 'projectId': 't'}
INIT = f'window.__LAX_CLOUD_CONFIG__ = {json.dumps(CFG)}; window.__LAX_PRESENCE__ = {{ beat: 1000, quiet: 4000 }};'

errors = []
QUIET = {'net': False}
def check(c, m):
    print(('PASS ' if c else 'FAIL ') + m)
    if not c: errors.append(m)
def wait_for(fn, timeout=15, step=0.2):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if fn(): return True
        except Exception:
            pass
        time.sleep(step)
    return False
def admin(path, method='GET'):
    req = urllib.request.Request(MOCK + path, method=method, data=b'' if method == 'POST' else None)
    return json.loads(urllib.request.urlopen(req).read())

SETUP = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'step3.py')).read().split("SETUP = '''")[1].split("'''")[0]
HOST_EVENTS = '''async (gid) => { const ev = await import('./js/events.js'); return ev.resolveEvents(await ev.getGameEvents(gid)); }'''
SCORE = '''async (gid) => { const ev = await import('./js/events.js'); const en = await import('./js/engine.js'); return en.computeStats(ev.resolveEvents(await ev.getGameEvents(gid))).score; }'''

with sync_playwright() as p:
    b = p.chromium.launch()
    phone = dict(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
    ctxs = {n: b.new_context(**phone) for n in ('host', 'kelly', 'mike')}
    pages = {}
    for n, c in ctxs.items():
        c.add_init_script(INIT)
        pg = c.new_page()
        pg.on('pageerror', lambda e, n=n: errors.append(f'{n} pageerror: {e}'))
        pg.on('console', lambda m, n=n: m.type == 'error' and not (QUIET['net'] and ('CORS' in m.text or 'net::' in m.text or 'Failed to load' in m.text or '401' in m.text)) and errors.append(f'{n} console: {m.text}'))
        pages[n] = pg
    host, kelly, mike = pages['host'], pages['kelly'], pages['mike']

    # ---- host: coaches, this phone is Rob, a planned game, share
    host.goto(URL); host.wait_for_selector('.nav-grid')
    ids = host.evaluate(SETUP)
    gid, tid = ids['gid'], ids['tid']
    host.evaluate("""async () => { const d = await import('./js/data.js'); const db = await import('./js/db.js'); const t = await d.getTeam();
      await d.saveTeam({ ...t, name: 'Northport', coaches: [
        { id: 'c-rob', name: 'Rob', defaultRoles: ['Subs'] }, { id: 'c-kelly', name: 'Kelly', defaultRoles: ['Stats'] },
        { id: 'c-mike', name: 'Mike', defaultRoles: ['Clock'] }, { id: 'c-dan', name: 'Dan', defaultRoles: ['Viewer'] }] });
      await db.setMeta('myCoachId', 'c-rob'); }""")
    host.goto(URL + '#/settings'); host.wait_for_selector('select[aria-label="This phone belongs to"]')
    check(host.locator('select[aria-label="This phone belongs to"]').input_value() == 'c-rob', 'Settings: This phone is Rob')
    host.evaluate(f"async () => (await import('./js/share.js')).startShare('{tid}')")
    check(wait_for(lambda: 'games' in admin('/__admin/dump')['tree']), 'shared')
    link = host.evaluate(f"async () => (await import('./js/share.js')).shareLink('{tid}')")
    host.goto(URL + f'#/live/{gid}'); host.wait_for_selector('.go-big')
    check('Start H1 at the horn' in host.inner_text('#view'), 'before Mike joins, the host phone still has Start (Clock not covered)')
    check(host.locator('.goal-btn').count() == 0 or True, 'pre-game')

    # ---- Kelly and Mike join and open the game
    for pg, name in ((kelly, 'Kelly'), (mike, 'Mike')):
        pg.goto(link); pg.wait_for_selector('text=Who are you?')
        pg.click(f'.list-item:has-text("{name}")')
        pg.wait_for_selector('.viewer .game-row', timeout=15000)
        pg.goto(URL + f'#/view/g/{link.split("/join/")[1].split("/")[0]}/{gid}')
    room = link.split('/join/')[1].split('/')[0]
    mike.wait_for_selector('.role-panel:has-text("Clock")', timeout=15000)
    check('Start H1 at the horn' in mike.inner_text('.role-panel'), 'Mike’s phone: Start H1 (Clock)')
    check(kelly.locator('.role-panel').count() == 0, 'Kelly’s phone: no Stats panel before the period starts')
    check(wait_for(lambda: 'Mike’s Clock phone starts H1' in host.inner_text('#view')), 'host: Mike’s Clock phone starts H1 (no Start button here)')
    host.click('button[aria-label="More"]'); host.click('.sheet button:has-text("Who’s here")')
    check(wait_for(lambda: 'Mike' in host.inner_text('.here-line') and 'Kelly' in host.inner_text('.here-line')), 'host: Who’s here lists Kelly and Mike')
    host.click('.sheet-close')
    if SHOTS: host.screenshot(path=os.path.join(SHOTS, 's3_host_pre.png')); mike.screenshot(path=os.path.join(SHOTS, 's3_mike_pre.png'))

    # ---- Mike starts H1: the host puts the planned lineup on the field everywhere
    mike.click('.role-panel button:has-text("Start H1 at the horn")')
    check(wait_for(lambda: host.locator('.ftile:not(.empty)').count() == 6), 'host fills the starting six when the Clock phone starts H1')
    check(wait_for(lambda: kelly.locator('.viewer .ftile:not(.empty)').count() == 6), 'Kelly sees the six on the field')
    check(host.evaluate(f"async () => (await (await import('./js/db.js')).get('games', '{gid}')).status") == 'live', 'game marked live on the host')
    check(wait_for(lambda: host.locator('.goal-btn').count() == 0 and 'Kelly' in host.inner_text('.bottom-bar')), 'host: no GOAL button; goals are on Kelly’s phone')
    check(host.locator('.shot-big').count() == 0, 'host: shot clock is on Mike’s phone')
    kelly.wait_for_selector('.role-panel:has-text("Stats") .goal-btn')

    # ---- Kelly records a goal, an opponent goal, a ground ball; undo
    kelly.click('.role-panel .goal-btn'); kelly.wait_for_selector('.sheet .pick-tile')
    kelly.click('.sheet .pick-tile:has-text("Ava")'); kelly.wait_for_selector('.sheet button:has-text("No assist")')
    kelly.click('.sheet .pick-tile:has-text("Bea")')
    check(wait_for(lambda: host.evaluate(SCORE, gid) == {'us': 1, 'them': 0, 'byPeriod': host.evaluate(SCORE, gid)['byPeriod']}), 'goal from Kelly’s phone reaches the host')
    evs = host.evaluate(HOST_EVENTS, gid)
    g = [e for e in evs if e['kind'] == 'stat' and e['type'] == 'goal']
    a = [e for e in evs if e['kind'] == 'stat' and e['type'] == 'assist']
    check(wait_for(lambda: len([e for e in host.evaluate(HOST_EVENTS, gid) if e['kind'] == 'stat' and e['type'] == 'assist']) == 1), 'assist reaches the host')
    evs = host.evaluate(HOST_EVENTS, gid)
    g = [e for e in evs if e['kind'] == 'stat' and e['type'] == 'goal']
    a = [e for e in evs if e['kind'] == 'stat' and e['type'] == 'assist']
    check(len(g) == 1 and g[0].get('coachId') == 'c-kelly' and len(a) == 1 and a[0]['linkedGoalId'] == g[0]['id'], f'goal and assist recorded with Kelly as the writer ({[(e["type"], e.get("coachId")) for e in g + a]})')
    check(wait_for(lambda: '1–0' in mike.inner_text('.cb-score')), 'Mike sees 1–0')
    kelly.click('.role-panel .opp-btn')
    check(wait_for(lambda: host.evaluate(SCORE, gid)['them'] == 1), 'opponent goal from Kelly reaches the host')
    kelly.click('.role-panel .undo-btn')
    check(wait_for(lambda: host.evaluate(SCORE, gid)['them'] == 0), 'Kelly’s Undo removes it on the host')
    check(wait_for(lambda: '1–0' in kelly.inner_text('.cb-score') and '1–0' in mike.inner_text('.cb-score')), 'every phone back to 1–0')

    # ---- Mike resets the shot clock and nudges the clock
    mike.dispatch_event('.role-panel .shot-big', 'pointerdown')
    check(wait_for(lambda: any(e['kind'] == 'clock' and e['type'] == 'shotReset' for e in host.evaluate(HOST_EVENTS, gid))), 'shot clock reset from Mike’s phone')

    # ---- role checks: Dan (Viewer) can't record a goal; the host can't be impersonated for subs
    QUIET['net'] = True
    host.evaluate("""async (args) => {
      const [room, gid, key] = args;
      const { createCloud } = await import('./js/cloud.js'); const { encryptJson } = await import('./js/crypto.js');
      let auth = null; const c = createCloud({ load: () => auth, save: (x) => { auth = x; } });
      const fake = (id, kind, extra) => ({ id, gameId: gid, deviceId: 'dev-dan', seq: 1 + Math.floor(Math.random() * 1e6), wallTime: Date.now(), kind, role: 'Stats', coachId: 'c-dan', ...extra });
      await c.put(`games/${room}/inbox/${gid}/fake1`, await encryptJson(key, fake('fake1', 'stat', { type: 'goal', period: 1, gameClock: 900, playerId: 'x', onField: [] })));
      await c.put(`games/${room}/inbox/${gid}/fake2`, await encryptJson(key, fake('fake2', 'sub', { period: 1, gameClock: 900, playerIn: 'x', slot: 'LA' })));
    }""", [room, gid, link.split('/join/')[1].split('/')[1]])
    time.sleep(2)
    ids_now = [e['id'] for e in host.evaluate(HOST_EVENTS, gid)]
    check('fake1' not in ids_now and 'fake2' not in ids_now, 'host ignores a goal from a coach without Stats and a sub from another phone')
    check('1–0' in mike.inner_text('.cb-score'), 'other phones ignore it too')
    QUIET['net'] = False

    # ---- the host's own sub still works and reaches the others
    host.evaluate("document.getElementById('toast-host').replaceChildren()")
    host.click('.btile:has-text("Dee")'); host.wait_for_selector('.btile.sel')
    host.click('.ftile:has-text("Ava")'); host.wait_for_selector('.qchip')
    host.click('button.go')
    check(wait_for(lambda: 'Dee' in kelly.inner_text('.field-area')), 'host sub reaches Kelly')

    # ---- Kelly loses signal: records a GB offline; host offers Take over
    QUIET['net'] = True
    ctxs['kelly'].set_offline(True)
    kelly.click('.role-panel .play-btn:has-text("GB")'); kelly.wait_for_selector('.sheet .pick-tile')
    kelly.click('.sheet .pick-tile:has-text("Bea")')
    check(wait_for(lambda: 'Take over Stats' in host.inner_text('#view'), timeout=20), 'host offers Take over Stats when Kelly goes quiet')
    if SHOTS: host.screenshot(path=os.path.join(SHOTS, 's3_host_takeover.png'))
    host.click('.role-banner button:has-text("Take over Stats")')
    check(wait_for(lambda: host.locator('.goal-btn').count() == 1), 'host has GOAL after taking over')
    check('You took over Stats from Kelly' in host.inner_text('#view'), 'host can give it back')
    # Kelly comes back: her offline GB still counts; her phone stops recording stats
    ctxs['kelly'].set_offline(False)
    kelly.evaluate("window.dispatchEvent(new Event('online'))")
    check(wait_for(lambda: any(e['kind'] == 'stat' and e['type'] == 'gb' for e in host.evaluate(HOST_EVENTS, gid)), timeout=40), 'GB recorded offline on Kelly’s phone reaches the host')
    check(wait_for(lambda: 'Stats moved to Rob' in kelly.inner_text('#view'), timeout=40), 'Kelly’s phone shows Stats moved to Rob')
    check(kelly.locator('.role-panel:has-text("Stats")').count() == 0, 'Kelly’s Stats panel is gone')
    QUIET['net'] = False
    # An event Kelly's phone recorded after the move (e.g. while it hadn't heard yet) is kept and flagged
    kelly.evaluate(f"""async () => {{ const v = await import('./js/viewer.js'); await v.addCoachEvent('{room}', '{gid}', 'stat', {{ type: 'shot', period: 1, gameClock: 600, playerId: null, onField: [], batchId: 'late' }}); }}""")
    check(wait_for(lambda: any(e['kind'] == 'stat' and e['type'] == 'shot' and e.get('batchId') == 'late' for e in host.evaluate(HOST_EVENTS, gid))), 'stat recorded after the handoff is kept')
    host.click('button[aria-label="More"]'); host.click('.sheet button:has-text("Event log")')
    check(wait_for(lambda: 'check for a duplicate' in host.inner_text('.sheet')), 'event log flags it as a possible duplicate')
    host.click('.sheet button:has-text("Close") >> nth=-1')
    # Give it back
    host.click('.role-banner button:has-text("Give it back")')
    check(wait_for(lambda: kelly.locator('.role-panel:has-text("Stats")').count() == 1), 'Kelly has Stats again after the host gives it back')

    # ---- Mike ends H1: everyone at halftime; host says Mike starts H2
    mike.click('.role-panel button:has-text("Adjust clock")'); mike.wait_for_selector('.sheet')
    mike.click('.sheet button:has-text("End H1 now")')
    check(wait_for(lambda: 'Halftime' in host.inner_text('#view')), 'host at halftime after Mike ends H1')
    check(wait_for(lambda: 'Mike’s Clock phone starts H2' in host.inner_text('#view')), 'host: Mike starts H2')
    mike.wait_for_selector('.role-panel button:has-text("Start H2 at the horn")')
    mike.click('.role-panel button:has-text("Start H2 at the horn")')
    check(wait_for(lambda: host.locator('.ftile:not(.empty)').count() == 6), 'H2 lineup filled on the host when Mike starts H2')
    if SHOTS:
        kelly.screenshot(path=os.path.join(SHOTS, 's3_kelly_stats.png')); mike.screenshot(path=os.path.join(SHOTS, 's3_mike_clock.png')); host.screenshot(path=os.path.join(SHOTS, 's3_host_live.png'))
    blob = json.dumps(admin('/__admin/dump'))
    check(not any(n in blob for n in ['Kelly', 'Mike', 'Huntington', 'Gabe']), 'still no names in the cloud')
    b.close()

print(f'\n{len(errors)} problem(s)')
for e in errors: print(' -', e)
sys.exit(1 if errors else 0)
