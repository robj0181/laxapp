"""Stage 2 end-to-end: a host phone shares a game; a viewer phone joins from
the QR link and follows it live, through a signal loss, then the host deletes
the cloud copy and an expired room stops being readable.
Runs against tests/mock_firebase.py (same rules as firebase-rules.json).
Usage: python3 tests/stage2_e2e.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver, time, json, urllib.request, socket
sys.path.insert(0, os.path.dirname(__file__))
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
INIT = f'window.__LAX_CLOUD_CONFIG__ = {json.dumps(CFG)};'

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

SETUP = open(os.path.join(os.path.dirname(__file__), 'step3.py')).read().split("SETUP = '''")[1].split("'''")[0]
NAMES = ['Gia', 'Gabe', 'Ava', 'Bea', 'Cal', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jay', 'Huntington', 'Test Cup', 'Kelly', 'Rob']

with sync_playwright() as p:
    b = p.chromium.launch()
    phone = dict(viewport={'width': 393, 'height': 852}, device_scale_factor=2, is_mobile=True, has_touch=True)
    hctx = b.new_context(**phone)
    vctx = b.new_context(**phone)
    for c in (hctx, vctx): c.add_init_script(INIT)
    host = hctx.new_page()
    view = vctx.new_page()
    for name, pg in (('host', host), ('viewer', view)):
        pg.on('pageerror', lambda e, n=name: errors.append(f'{n} pageerror: {e}'))
        pg.on('console', lambda m, n=name: m.type == 'error' and not (QUIET['net'] and ('CORS' in m.text or 'net::ERR' in m.text or 'Failed to load' in m.text or '401' in m.text)) and errors.append(f'{n} console: {m.text}'))

    # ---- host: a game in progress
    host.goto(URL); host.wait_for_selector('.nav-grid')
    ids = host.evaluate(SETUP)
    gid, tid = ids['gid'], ids['tid']
    host.evaluate("""async () => { const d = await import('./js/data.js'); const t = await d.getTeam();
      await d.saveTeam({ ...t, name: 'Northport', coaches: [{ id: 'c1', name: 'Rob', defaultRoles: ['Subs'] }, { id: 'c2', name: 'Kelly', defaultRoles: ['Viewer'] }] }); }""")
    host.goto(URL + f'#/live/{gid}'); host.wait_for_selector('.go-big')
    host.click('.go-big'); host.wait_for_selector('.ftile')
    check(host.locator('.sync-icon').count() == 0, 'unshared game: no sync icon')
    check(admin('/__admin/dump')['writes'] == 0, 'nothing goes to the cloud before sharing')

    # ---- share
    host.click('button[aria-label="More"]'); host.click('text=Share tournament (QR) with coaches’ phones')
    host.click('.sheet button:has-text("Share tournament")')
    host.wait_for_selector('.qr-box svg')
    check(wait_for(lambda: 'up to date' in host.inner_text('.share-status')), f"host shows uploaded: {host.inner_text('.share-status')!r}")
    link = host.evaluate(f"async () => (await import('./js/share.js')).shareLink('{tid}')")
    check(link.startswith(URL + '#/join/'), 'join link points at the app')
    if SHOTS: host.screenshot(path=os.path.join(SHOTS, 's2_host_qr.png'))
    # The QR code on screen decodes to the link
    try:
        import cv2, numpy as np
        png = host.locator('.qr-box').screenshot()
        img = cv2.imdecode(np.frombuffer(png, np.uint8), cv2.IMREAD_GRAYSCALE)
        img = cv2.copyMakeBorder(img, 40, 40, 40, 40, cv2.BORDER_CONSTANT, value=255)
        decoded = cv2.QRCodeDetectorAruco().detectAndDecode(img)[0] or cv2.QRCodeDetector().detectAndDecode(img)[0]
        check(decoded == link, f'on-screen QR decodes to the join link ({len(link)} chars)')
    except ImportError:
        print('SKIP QR decode (no OpenCV)')
    host.click('.sheet-close')

    dump = admin('/__admin/dump')['tree']
    rooms = dump.get('games', {})
    check(len(rooms) == 1, 'one room created')
    room = list(rooms)[0]
    r = rooms[room]
    raw = host.evaluate(f"async () => (await (await import('./js/events.js')).getGameEvents('{gid}')).length")
    check(isinstance(r.get('ctx'), str) and len(r.get('events', {}).get(gid, {})) == raw, f"context + all {raw} events uploaded under the game")
    blob = json.dumps(dump)
    # Short names can turn up inside random ciphertext by chance; check the ones that can't.
    leaked = [n for n in NAMES if len(n) >= 4 and n in blob]
    check(not leaked, f'no names in the cloud (found: {leaked})')
    check('playerIn' not in blob and 'periodStart' not in blob, 'events are encrypted (no fields readable)')
    check(room in link and room != gid, 'room id is random, not the game id')
    check(host.locator('.sync-icon').count() == 1, 'sync icon in the clock bar once shared')

    # ---- viewer joins
    view.goto(link)
    view.wait_for_selector('text=Who are you?')
    check('#/view/s/' in view.url and '/join/' not in view.url, 'key removed from the address bar')
    view.click('.list-item:has-text("Kelly")')
    view.wait_for_selector('.viewer .game-row', timeout=15000)
    check(wait_for(lambda: 'Enter game' in view.inner_text('.viewer .game-row')), 'season page: started game has Enter game')
    check('You: Viewer' in view.inner_text('.viewer .game-row'), 'season page shows this coach’s role for the game')
    if SHOTS: view.screenshot(path=os.path.join(SHOTS, 's2_viewer_season.png'))
    view.click('.viewer .game-row a:has-text("Enter game")')
    view.wait_for_selector('.viewer .ftile', timeout=15000)
    check(view.locator('.viewer .ftile:not(.empty)').count() == 6, 'viewer sees 6 on the field')
    check('Ava' in view.inner_text('.field-area') and 'Fay' in view.inner_text('.field-area'), 'viewer sees names from the QR code')
    check(wait_for(lambda: 'Live' in view.inner_text('.view-status')), f"viewer status live: {view.inner_text('.view-status')!r}")
    check('Kelly' in view.inner_text('.view-status'), 'viewer shows the chosen coach name')
    check(wait_for(lambda: 'Huntington' in view.inner_text('.appbar-title')), f"viewer title names the game: {view.inner_text('.appbar-title')!r}")
    check(view.locator('.view-clock').inner_text() == host.locator('.big-clock').inner_text()
          or abs(int(view.locator('.view-clock').inner_text().replace(':', '')) - int(host.locator('.big-clock').inner_text().replace(':', ''))) <= 1,
          'viewer clock matches host')
    if SHOTS: view.screenshot(path=os.path.join(SHOTS, 's2_viewer_dash.png'))

    # ---- host makes a sub with GO: viewer follows
    check(make_sub(host, 'Dee', 'Ava'), 'host made the sub')
    check(wait_for(lambda: 'Dee' in view.inner_text('.field-area') and 'Ava' not in view.inner_text('.field-area')), 'viewer sees the sub live')
    host.click('button.opp-btn')
    check(wait_for(lambda: '0–1' in view.inner_text('.cb-score')), 'viewer sees the opponent goal')

    # ---- game notes: host and viewer both add
    host.evaluate("document.getElementById('toast-host').replaceChildren()")
    host.click('button.notes-btn'); host.wait_for_selector('.sheet textarea.note-input')
    host.select_option('.sheet select.note-author', 'Rob')
    host.fill('.sheet textarea.note-input', 'Cal rolled an ankle, watch him')
    host.click('.sheet button:has-text("Add note")')
    host.wait_for_selector('.sheet .note-text:has-text("rolled an ankle")')
    check('Rob' in host.inner_text('.sheet .note-meta'), 'host note shows who wrote it')
    host.click('.sheet-close')
    check(wait_for(lambda: 'rolled an ankle' in view.inner_text('.view-notes')), 'viewer sees the host note')
    check('rolled an ankle' not in json.dumps(admin('/__admin/dump')), 'note text is encrypted in the cloud')
    view.click('.view-notes button:has-text("Add note")'); view.wait_for_selector('.sheet textarea.note-input')
    check(view.locator('.sheet select.note-author').count() == 0 and 'Kelly' in view.inner_text('.sheet'), 'viewer notes are from the coach they picked')
    view.fill('.sheet textarea.note-input', 'Their #22 is beating our LD')
    view.click('.sheet button:has-text("Add note")')
    view.wait_for_selector('.sheet .note-text:has-text("#22")')
    view.click('.sheet-close')
    host_notes = '''async (gid) => { const ev = await import('./js/events.js'); return ev.resolveEvents(await ev.getGameEvents(gid)).filter(e => e.kind === 'note').map(e => e.author + ': ' + e.text); }'''
    check(wait_for(lambda: any('Kelly: Their #22' in n for n in host.evaluate(host_notes, gid))), 'host receives the viewer note into its game')

    QUIET['net'] = True
    admin('/__admin/offline?on=1', 'POST')
    host.evaluate("document.getElementById('toast-host').replaceChildren()")
    check(make_sub(host, 'Eli', 'Bea'), 'host keeps working with no signal')
    check(wait_for(lambda: '⚠' in host.inner_text('.sync-icon')), f"host icon shows waiting uploads: {host.inner_text('.sync-icon')!r}")
    check(wait_for(lambda: 'No signal' in view.inner_text('.view-status')), 'viewer shows no signal')
    view.click('.view-notes button:has-text("Add note")'); view.wait_for_selector('.sheet textarea.note-input')
    view.fill('.sheet textarea.note-input', 'Written with no signal')
    view.click('.sheet button:has-text("Add note")')
    view.wait_for_selector('.sheet .note-item:has-text("Written with no signal")')
    check('waiting for signal' in view.inner_text('.sheet .note-item:has-text("Written with no signal")'), 'viewer note waits for signal')
    view.click('.sheet-close')
    check('Bea' in view.inner_text('.field-area'), 'viewer keeps showing what it had')
    if SHOTS: view.screenshot(path=os.path.join(SHOTS, 's2_viewer_offline.png'))
    admin('/__admin/offline?on=0', 'POST')
    host.evaluate("window.dispatchEvent(new Event('online'))")
    check(wait_for(lambda: '✓' in host.inner_text('.sync-icon'), timeout=20), 'host catches up when signal returns')
    check(wait_for(lambda: 'Eli' in view.inner_text('.field-area') and 'Bea' not in view.inner_text('.field-area'), timeout=40), 'viewer catches up')
    QUIET['net'] = False
    check(wait_for(lambda: any('no signal' in n for n in host.evaluate(host_notes, gid)), timeout=30), 'offline viewer note reaches the host once signal returns')
    # host deletes the viewer's note: gone for everyone
    check(view.locator('.note-del').count() == 0, 'viewers have no Delete button on notes')
    host.evaluate("document.getElementById('toast-host').replaceChildren()")
    host.click('button.notes-btn'); host.wait_for_selector('.sheet .note-item:has-text("#22")')
    check(host.locator('.sheet .note-del').count() >= 3, 'host sees Delete on every note, including viewers’ notes')
    host.click('.sheet .note-item:has-text("#22") .note-del')
    host.click('.sheet button.danger:has-text("Delete") >> nth=-1')
    host.wait_for_function("!document.querySelector('.sheet') || !document.querySelector('.sheet').innerText.includes('#22')")
    host.click('.sheet-close')
    check(wait_for(lambda: '#22' not in view.inner_text('.view-notes')), 'note deleted by the host disappears on the viewer')

    # ---- viewer reports
    view.goto(URL + f'#/view/r/{gid}'); view.wait_for_selector('.report-table')
    check('Dee' in view.inner_text('.report-table') and 'Northport' not in view.inner_text('.report-table'), 'viewer game report: minutes by player')
    view.goto(URL + f'#/view/r/{gid}/notes'); view.wait_for_selector('.notes-list')
    check('rolled an ankle' in view.inner_text('.notes-list') and 'no signal' in view.inner_text('.notes-list'), 'viewer game report has a Notes tab')
    host.goto(URL + f'#/report/g/{gid}/notes'); host.wait_for_selector('.notes-list')
    check('Kelly' in host.inner_text('.notes-list') and '#22' not in host.inner_text('.notes-list'), 'host Notes tab lists notes from every coach')
    check(host.locator('.notes-list .note-del').count() == 2, 'host can delete notes from the report too')
    host.goto(URL + f'#/summary/{gid}'); host.wait_for_selector('.notes-list')
    check(host.locator('.notes-list .note-del').count() == 2, 'host can delete notes from the Summary')
    if SHOTS: host.screenshot(path=os.path.join(SHOTS, 's2_host_notes_report.png'))
    host.goto(URL + f'#/live/{gid}'); host.wait_for_selector('.ftile')
    view.goto(URL + f'#/view/r/{gid}/stats'); view.wait_for_selector('.team-stats, .report-table')
    view.goto(URL + f'#/view/t/{tid}'); view.wait_for_selector('.report-table')
    check('Test Cup' in view.inner_text('.appbar-title'), 'viewer tournament report uses the tournament name from the QR code')
    if SHOTS: view.screenshot(path=os.path.join(SHOTS, 's2_viewer_report.png'))

    # ---- a viewer can't write to the game (the 401s below are expected)
    QUIET['net'] = True
    denied = view.evaluate("""async (room) => {
      const { createCloud } = await import('./js/cloud.js');
      let auth = null;
      const c = createCloud({ load: () => auth, save: (a) => { auth = a; } });
      try { await c.put(`games/${room}/events/fake`, 'x'); return 'written'; } catch (e) { return e.denied ? 'denied' : String(e); }
    }""", room)
    check(denied == 'denied', f'another phone cannot write to the game ({denied})')

    # ---- host deletes the cloud copy
    # ---- per-game roles: take Kelly's role away for this game, then give her Stats
    host.goto(URL + f'#/g/{gid}'); host.wait_for_selector('.coach-row')
    host.click('.coach-row:has-text("Kelly") .role-chip:has-text("Viewer")')
    host.wait_for_selector('.coach-row:has-text("Kelly"):has-text("No access")')
    view.goto(URL + f'#/view/s/{room}'); view.wait_for_selector('.viewer .game-row')
    check(wait_for(lambda: 'No access' in view.inner_text('.viewer .game-row')), 'no role for the game: no access on the coach’s phone')
    host.click('.coach-row:has-text("Kelly") .role-chip:has-text("Stats")')
    host.wait_for_selector('.coach-row:has-text("Kelly"):has-text("Stats (this game)")')
    check(wait_for(lambda: 'You: Stats' in view.inner_text('.viewer .game-row')), 'role change reaches the coach’s phone')

    # ---- one game's cloud copy deleted: gone from the cloud, kept on the phones
    host.evaluate(f"async () => (await import('./js/share.js')).deleteGameCloud('{gid}')")
    check(wait_for(lambda: gid not in json.dumps(admin('/__admin/dump')['tree'].get('games', {}).get(room, {}).get('events', {}))), 'this game’s events removed from the cloud')
    view.goto(URL + f'#/view/r/{gid}'); view.wait_for_selector('.report-table')
    check('Dee' in view.inner_text('.report-table'), 'coach’s phone keeps a game whose cloud copy was deleted')

    # ---- host stops sharing: the whole cloud copy goes
    view.goto(URL + f'#/view/s/{room}'); view.wait_for_selector('.viewer .game-row')
    host.goto(URL + f'#/live/{gid}'); host.wait_for_selector('.ftile')
    host.click('.sync-icon'); host.wait_for_selector('.qr-box svg')
    host.click('.sheet button:has-text("Stop sharing")')
    host.click('.sheet button.danger:has-text("Stop sharing") >> nth=-1')
    check(wait_for(lambda: 'games' not in admin('/__admin/dump')['tree']), 'cloud copy deleted')
    check(host.evaluate(f"async () => (await (await import('./js/events.js')).getGameEvents('{gid}')).length") > 0, 'host keeps the whole game')
    check(wait_for(lambda: 'No longer shared' in view.inner_text('.viewer')), 'coach’s phone told it is no longer shared')
    view.goto(URL + f'#/view/r/{gid}'); view.wait_for_selector('.report-table')
    check('Dee' in view.inner_text('.report-table'), 'viewer keeps what it already had')

    # ---- expiry: reads stop, host cleans up on next open
    host.evaluate(f"async () => (await import('./js/share.js')).startShare('{tid}')")
    check(wait_for(lambda: 'games' in admin('/__admin/dump')['tree']), 'shared again (new room)')
    room2 = list(admin('/__admin/dump')['tree']['games'])[0]
    check(room2 != room, 'a new room id after re-sharing')
    admin(f'/__admin/expire?room={room2}', 'POST')
    readable = view.evaluate("""async (room) => {
      const { createCloud } = await import('./js/cloud.js');
      let auth = null;
      const c = createCloud({ load: () => auth, save: (a) => { auth = a; } });
      try { await c.get(`games/${room}`); return 'read'; } catch (e) { return e.denied ? 'denied' : String(e); }
    }""", room2)
    check(readable == 'denied', f'expired room cannot be read ({readable})')
    QUIET['net'] = False
    host.evaluate("""async (tid) => { const db = await import('./js/db.js'); const s = await db.getMeta('share:t:' + tid); const d = await import('./js/data.js'); const x = await d.loadTournament(tid);
      await d.saveTournament({ ...x.tournament, endDate: '2020-01-01' });
      for (const g of x.games) await d.saveGame({ ...g, status: 'final', startTime: '2020-01-01T09:00' });
      for (const g of x.games) await db.tx(db.EVENT_STORE, 'readwrite', async (st, p) => { for (const ev of await p(st[db.EVENT_STORE].getAll())) await p(st[db.EVENT_STORE].put({ ...ev, wallTime: Date.parse('2020-01-01') })); }); }""", tid)
    n = host.evaluate("async () => (await import('./js/share.js')).cleanupExpired()")
    check(n == 1 and 'games' not in admin('/__admin/dump')['tree'], 'host deletes rooms once the tournament is long over')

    # ---- home tile for viewers
    view.goto(URL); view.wait_for_selector('.nav-grid')
    check(view.locator('.nav-tile:has-text("Shared with me")').count() == 1, 'viewer home shows Shared with me')
    view.goto(URL + '#/view'); view.wait_for_selector('.list-item')
    if SHOTS: view.screenshot(path=os.path.join(SHOTS, 's2_viewer_list.png'))

    b.close()

print(f'\n{len(errors)} problem(s)')
for e in errors: print(' -', e)
sys.exit(1 if errors else 0)
