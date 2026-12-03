"""Smoke test for Stage 1 steps 0-1. Usage: python3 smoke.py <app_dir>"""
import sys, json, threading, functools, http.server, socketserver, tempfile, os
from playwright.sync_api import sync_playwright

APP = os.path.abspath(sys.argv[1])
Handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=APP)
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
Handler = functools.partial(H, directory=APP)
srv = socketserver.TCPServer(('127.0.0.1', 0), Handler)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{port}/'

errors = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 393, 'height': 852}, device_scale_factor=3, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text}'))
    page.goto(URL)
    page.wait_for_selector('.nav-grid')
    check(page.locator('.appbar-title').inner_text().strip() == 'My Team', 'home renders with default team')

    # Service worker caches everything
    page.wait_for_function('navigator.serviceWorker && navigator.serviceWorker.controller !== null', timeout=10000) if False else None
    sw_ok = page.evaluate('''async () => { const r = await navigator.serviceWorker.ready; return !!r.active; }''')
    check(sw_ok, 'service worker active')
    missing = page.evaluate('''async () => {
        const keys = await caches.keys(); const c = await caches.open(keys[0]);
        const req = await c.keys(); return req.length; }''')
    check(missing >= 20, f'service worker cached {missing} files')

    # Roster: add player
    page.click('a[href="#/roster"]')
    page.click('text=+ Add player')
    page.wait_for_timeout(150)  # let the sheet's autofocus settle
    page.fill('.sheet input >> nth=0', 'Ava')
    page.fill('.sheet input >> nth=1', 'Smith')
    page.fill('.sheet input >> nth=2', '12')
    page.click('.sheet .seg >> nth=0 >> text=Defense')
    page.click('.sheet >> text=Save + add another')
    page.wait_for_selector('.sheet input')
    page.wait_for_timeout(150)
    page.fill('.sheet input >> nth=0', 'Mia')
    page.fill('.sheet input >> nth=2', '7')
    page.click('.sheet .seg >> nth=1 >> text=Goalie')
    page.click('.sheet button.btn.primary:has-text("Save")')
    page.wait_for_timeout(300)
    check(page.locator('.list-item').count() == 2, 'two players added')
    check(page.locator('.list-item').first.inner_text().startswith('7'), 'sorted by jersey')
    check(page.locator('.badge.g').count() == 1, 'goalie badge shown for primary field goalie')
    check(page.locator('.sheet').count() == 0 and page.locator('text=Can also play goalie').count() == 0, 'no backup-goalie toggle')
    check('Ava Smith' in page.locator('.pname').all_inner_texts(), 'last name shown on roster')
    mia = page.evaluate('''async () => { const m = await import('./js/data.js'); return (await m.getPlayers()).find(p => p.firstName === 'Mia'); }''')
    check(mia['defaultFieldPos'] == 'G' and 'goalieCapable' not in mia, f'goalie default saved, no goalieCapable field: {mia}')

    # Roster: import
    page.click('#appbar >> text=Import')
    page.fill('.sheet textarea', 'jersey,first name,last name,nickname,sixes,field\n3,Jo,Lee,JoJo,goalie,G\n22,"Kate, Jr",,,attack,mid\n,,,,,\n12,Ava,Smith,,D,M\n99,,,,A,A')
    page.wait_for_selector('.sheet table')
    rows = page.locator('.sheet tbody tr').count()
    check(rows == 4, f'import preview shows 4 rows (got {rows})')
    btn = page.locator('.sheet button.btn.primary').inner_text()
    check(btn == 'Add 2 players', f'import adds 2 (dup + nameless skipped): "{btn}"')
    page.click('.sheet button.btn.primary')
    page.wait_for_timeout(300)
    check(page.locator('.list-item').count() == 4, 'four players after import')
    names = page.locator('.pname').all_inner_texts()
    check('JoJo' in names and 'Kate, Jr' in names, f'nickname + quoted CSV name: {names}')
    check(page.locator('.psub:has-text("Jo Lee")').count() == 1, 'imported last name shown under nickname')

    # Simple pasted list
    page.click('#appbar >> text=Import')
    page.fill('.sheet textarea', '#44 Liv Moore\nSam 8\nBea')
    page.wait_for_selector('.sheet table')
    check(page.locator('.sheet button.btn.primary').inner_text() == 'Add 3 players', 'simple list parses 3')
    page.click('.sheet button.btn.primary')
    page.wait_for_timeout(300)
    check('Liv Moore' in page.locator('.pname').all_inner_texts(), 'pasted list splits first/last name')

    # Settings
    page.goto(URL + '#/settings')
    page.wait_for_selector('text=Backup and restore')
    page.fill('input[maxlength="40"]', 'Northport Sixes')
    page.press('input[maxlength="40"]', 'Tab')
    page.wait_for_timeout(300)
    check(page.locator('.appbar-title').inner_text() == 'Settings', 'settings header')
    check(page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()") == '#14213d', 'default is Navy & Gold')
    check(page.locator('.swatch:has-text("Purple")').count() == 0, 'purple preset gone')
    page.click('.swatch:has-text("Navy & Orange")')
    page.wait_for_timeout(300)
    prim = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()")
    check(prim == '#1e3a8a', f'preset applies primary color ({prim})')
    page.click('.toggle:has-text("Dark mode")')
    page.wait_for_timeout(300)
    check(page.evaluate("document.documentElement.classList.contains('dark')"), 'dark mode on')
    # Coach
    page.click('text=+ Add coach')
    page.fill('.sheet input', 'Coach Rob')
    page.click('.sheet .role-chip >> text=Clock')
    page.click('.sheet button.btn.primary')
    page.wait_for_timeout(300)
    check(page.locator('.list-item:has-text("Coach Rob")').count() == 1, 'coach added')
    check('Subs + Clock' in page.locator('.list-item:has-text("Coach Rob")').inner_text(), 'coach holds two roles (Subs + Clock)')
    # Format preset edit
    page.click('.seg >> text=Field')
    page.wait_for_timeout(200)
    page.click('.seg >> text=Draw (girls’ field)')
    page.wait_for_timeout(200)
    # Flag pct mirror
    inp = page.locator('label.field:has-text("Behind at or below (% of par)") input')
    inp.fill('75'); inp.press('Tab'); page.wait_for_timeout(300)
    check('Ahead (small gray text only) at or above 125%' in page.inner_text('main'), 'ahead mirrors behind')
    # Custom play
    page.click('text=+ Add custom play')
    page.fill('.sheet input', 'Clear')
    page.click('.sheet button.btn.primary')
    page.wait_for_timeout(300)
    check(page.locator('.toggle:has-text("Clear")').count() == 1, 'custom play added')

    team = page.evaluate('''async () => { const m = await import('./js/data.js'); return m.getTeam(); }''')
    check(team['name'] == 'Northport Sixes', 'team name saved')
    check(team['defaults']['formats']['field']['restartLabel'] == 'Draw', 'field restart = Draw saved')
    check(team['defaults']['flags']['aheadPct'] == 125, 'aheadPct saved')

    # Event log: append-only, corrections, seq
    res = page.evaluate('''async () => {
        const ev = await import('./js/events.js');
        const a = await ev.appendEvent('g1', 'sub', {period:1, gameClock: 1020, playerIn:'p1', playerOut:null, slot:'LA'});
        const b = await ev.appendEvent('g1', 'stat', {period:1, gameClock: 900, type:'goal', playerId:'p1'});
        const c = await ev.appendEvent('g1', 'sub', {period:1, gameClock: 800, playerIn:'p2', playerOut:'p1', slot:'LA'});
        await ev.amendEvent(c, {gameClock: 810});
        const u = await ev.voidEvent(b);
        let eff = ev.resolveEvents(await ev.getGameEvents('g1'));
        const r1 = {n: eff.length, amended: eff.find(e=>e.id===c.id).gameClock, goalGone: !eff.some(e=>e.id===b.id)};
        await ev.voidEvent(u); // undo the undo
        eff = ev.resolveEvents(await ev.getGameEvents('g1'));
        const raw = await ev.getGameEvents('g1');
        return {...r1, goalBack: eff.some(e=>e.id===b.id), rawCount: raw.length,
                seqs: raw.map(e=>e.seq), roles: raw.map(e=>e.role), hasDevice: raw.every(e=>e.deviceId && e.id && e.wallTime),
                origUntouched: raw.find(e=>e.id===c.id).gameClock};
    }''')
    check(res['n'] == 2 and res['amended'] == 810 and res['goalGone'], f'corrections resolve: {res}')
    check(res['goalBack'], 'voiding an undo restores the goal')
    check(res['rawCount'] == 6 and res['origUntouched'] == 800, 'raw log is append-only (originals unchanged)')
    check(res['seqs'] == sorted(res['seqs']) and len(set(res['seqs'])) == 6, 'per-device seq increments')
    check(res['roles'][:3] == ['Subs', 'Stats', 'Subs'] and res['hasDevice'], 'events carry role + device + id')

    # Duplicate id write must fail
    dup = page.evaluate('''async () => {
        const db = await import('./js/db.js');
        const all = await db.getAll('events');
        try { await db.tx('events','readwrite',(s,p)=>p(s.events.add(all[0]))); return 'written'; } catch(e) { return 'rejected'; }
    }''')
    check(dup == 'rejected', 'event ids cannot be overwritten')

    # Backup round trip
    backup = page.evaluate('''async () => { const b = await import('./js/backup.js'); return b.buildBackup(); }''')
    check(backup['counts']['players'] == 7 and backup['counts']['events'] == 6, f"backup counts {backup['counts']}")
    tmp = tempfile.mkdtemp()
    path = os.path.join(tmp, 'backup.json')
    with open(path, 'w') as f: json.dump(backup, f)
    # wipe some data then import through the UI
    page.evaluate('''async () => { const db = await import('./js/db.js'); await db.tx(['players','events'],'readwrite', async (s,p)=>{ await p(s.players.clear()); await p(s.events.clear()); }); }''')
    page.goto(URL + '#/settings'); page.wait_for_selector('text=Backup and restore')
    page.set_input_files('input[accept="application/json,.json"]', path)
    page.wait_for_selector('.sheet:has-text("Replace all data?")')
    page.click('.sheet button.btn.danger')
    page.wait_for_timeout(600)
    after = page.evaluate('''async () => { const b = await import('./js/backup.js'); const x = await b.buildBackup(); return x.counts; }''')
    check(after['players'] == 7 and after['events'] == 6, f'restore brings data back {after}')
    seq_ok = page.evaluate('''async () => { const ev = await import('./js/events.js'); const e = await ev.appendEvent('g2','clock',{type:'periodStart',period:1,gameClock:1020}); return e.seq; }''')
    check(seq_ok == 7, f'seq continues after restore ({seq_ok})')
    bad = os.path.join(tmp, 'bad.json'); open(bad, 'w').write('{"hello":1}')
    page.set_input_files('input[accept="application/json,.json"]', bad)
    page.wait_for_timeout(300)
    check("isn’t a backup from this app" in page.inner_text('#toast-host'), 'rejects foreign file')

    # Offline reload works
    ctx.set_offline(True)
    page.goto(URL + '#/roster')
    page.wait_for_selector('.list-item')
    check(page.locator('.list-item').count() == 7, 'app loads and shows roster offline')
    ctx.set_offline(False)

    # Screenshots
    os.makedirs('/home/claude/shots', exist_ok=True)
    page.goto(URL + '#/'); page.wait_for_timeout(400); page.screenshot(path='/home/claude/shots/home.png')
    page.goto(URL + '#/roster'); page.wait_for_timeout(400); page.screenshot(path='/home/claude/shots/roster.png')
    page.goto(URL + '#/settings'); page.wait_for_timeout(400); page.screenshot(path='/home/claude/shots/settings.png', full_page=True)
    page.goto(URL + '#/roster'); page.wait_for_timeout(300); page.click('.list-item >> nth=0'); page.wait_for_timeout(300)
    page.screenshot(path='/home/claude/shots/edit.png')
    b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
