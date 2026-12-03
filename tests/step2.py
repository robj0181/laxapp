"""Step 2 browser test: tournaments, games, lineup grid, lines, game setup.
Usage: python3 tests/step2.py <app_dir> [shots_dir]"""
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
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

ROSTER = """jersey,first name,last name,nickname,sixes,field
1,Gia,Ross,,G,G
30,Gabe,Hill,,G,G
2,Ava,Smith,,A,A
3,Bea,Jones,,A,A
4,Cal,Lee,,A,M
5,Dee,Park,,A,M
6,Eli,Fox,,A,A
7,Fay,Cho,,D,D
8,Gus,Ng,,D,D
9,Hal,Wu,,D,M
10,Ivy,Lu,,D,D
11,Jay,Kim,,D,D
12,Kai,Orr,,A,M"""

def js(page, code):
    return page.evaluate(code)

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 393, 'height': 852}, device_scale_factor=3, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text}'))
    page.goto(URL); page.wait_for_selector('.nav-grid')

    # Roster via import
    page.goto(URL + '#/roster'); page.wait_for_selector('text=+ Add player')
    page.click('#appbar >> text=Import'); page.fill('.sheet textarea', ROSTER)
    page.click('.sheet button.btn.primary'); page.wait_for_timeout(400)
    check(page.locator('.list-item').count() == 13, '13 players imported')

    # New tournament
    page.goto(URL + '#/tournaments'); page.wait_for_selector('text=+ New tournament')
    page.click('text=+ New tournament'); page.wait_for_timeout(150)
    page.fill('.sheet input[type=text] >> nth=0', 'Summer Sixes')
    page.fill('.sheet input[type=date] >> nth=0', '2027-06-12')
    page.click('.sheet >> text=Create'); page.wait_for_timeout(400)
    check('/games' in page.url, 'lands on Games tab')
    for opp in ['Huntington', 'Smithtown', 'Commack', 'Kings Park']:
        page.click('text=+ Add game'); page.wait_for_timeout(150)
        page.fill('.sheet input >> nth=0', opp)
        page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)
    check(page.locator('.game-row').count() == 4, '4 games added')
    # Games are listed by date: giving the last game the earliest date moves it first
    check(page.locator('[aria-label="Move up"]').count() == 0, 'no reorder controls')
    page.click('.game-row >> nth=3 >> [aria-label^="Edit"]'); page.wait_for_timeout(150)
    page.fill('.sheet input[type=datetime-local]', '2027-06-12T08:00')
    page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)
    check(page.locator('.game-row .pname').first.inner_text().endswith('Kings Park'), 'dated game sorts first')
    check(page.locator('.game-row >> nth=0 >> a.tile-btn').inner_text() == 'Start game', 'tile has Start game')
    check('17:00' not in page.inner_text('.game-row >> nth=0'), 'tile omits period length')
    page.click('.game-row >> nth=0 >> [aria-label^="Edit"]'); page.wait_for_timeout(150)
    page.fill('.sheet input[type=datetime-local]', '')
    page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)
    check(page.locator('.game-row .pname').last.inner_text().endswith('Kings Park'), 'undated games keep the order added')

    tid = page.url.split('#/t/')[1].split('/')[0]

    # Players tab: Kai out for tournament; owed time for Eli
    page.goto(URL + f'#/t/{tid}/players'); page.wait_for_selector('.avail-btn')
    page.click('.list-item:has-text("Kai") .avail-btn'); page.wait_for_timeout(300)
    check(page.locator('.list-item:has-text("Kai") .avail-btn').inner_text() == 'Out', 'Kai out for tournament')
    page.click('.list-item:has-text("Eli") .linkish'); page.wait_for_timeout(150)
    page.fill('.sheet input', '2:00'); page.click('.sheet >> text=Save'); page.wait_for_timeout(300)
    check('Owed 2:00' in page.locator('.list-item:has-text("Eli")').inner_text(), 'owed time set')

    # Lineups tab: grid + Auto-plan
    page.goto(URL + f'#/t/{tid}/lineups'); page.wait_for_selector('table.plan')
    check(page.locator('th.col-head').count() == 8, '8 period columns for 4 sixes games')
    page.click('text=Auto-plan'); page.click('.sheet >> text=Fill empty spots'); page.wait_for_timeout(600)
    counts = page.locator('tr.count-row td').all_inner_texts()
    check(all(c == '5/5' for c in counts), f'every column full with goalie: {counts}')
    kai = page.locator('tr:has-text("Kai") button.cell').all_inner_texts()
    check(all(c == 'out' for c in kai), 'Kai shows out everywhere')
    plan = js(page, f'''async () => {{
        const d = await import('./js/data.js'); const L = await import('./js/lineup.js');
        const x = await d.loadTournament('{tid}');
        const s = L.countStarts(Object.values(x.lineups));
        const byName = Object.fromEntries(x.players.map(p => [p.firstName, p.id]));
        return {{ field: Object.fromEntries(x.players.map(p => [p.firstName, s.field[p.id]||0])),
                 goalie: Object.fromEntries(x.players.map(p => [p.firstName, s.goalie[p.id]||0])) }};
    }}''')
    check(plan['goalie']['Gia'] == 4 and plan['goalie']['Gabe'] == 4, f"goalies rotate: {plan['goalie']}")
    fieldStarts = [v for k, v in plan['field'].items() if k not in ('Gia', 'Gabe', 'Kai')]
    check(sum(fieldStarts) == 40 and max(fieldStarts) - min(fieldStarts) <= 2, f"starts balanced: {plan['field']}")

    # Tap a cell: put Gia (goalie) into LA of G1 H1 -> mismatch allowed
    page.click('tr:has-text("Ava") button.cell >> nth=0'); page.wait_for_timeout(200)
    check(page.locator('.sheet .slotbtn').count() >= 7, 'slot picker shows slots, goalie and bench')
    page.click('.sheet .slotbtn.bench'); page.wait_for_timeout(400)
    check(page.locator('tr:has-text("Ava") button.cell').first.inner_text().strip() == '', 'Ava benched in G1 H1')
    check(page.locator('tr.count-row td').first.inner_text().startswith('4/5'), 'column shows 4/5 after benching')
    page.click('tr:has-text("Fay") button.cell >> nth=0'); page.wait_for_timeout(200)
    # find an open slot (LA, CA or RA left open by Ava)
    open_btn = page.locator('.sheet .slotbtn:has(span:text("open"))').first
    open_btn.click(); page.wait_for_timeout(400)
    check(page.locator('tr:has-text("Fay") button.cell .warn-dot').count() >= 1, 'defender in attack slot shows ⚠ (allowed)')

    check(page.locator('button.formation').count() == 0, 'no formation toggle (sixes is always 3-2)')

    # Positions mode: change Dee to Defense in G1
    page.click('.seg >> text=Positions'); page.wait_for_timeout(300)
    page.click('tr:has-text("Dee") button.pos >> nth=0'); page.wait_for_timeout(300)
    check(page.locator('tr:has-text("Dee") button.pos').first.inner_text() == 'D', 'Dee cycles A -> D for G1')
    check('changed' in (page.locator('tr:has-text("Dee") button.pos').first.get_attribute('class') or ''), 'changed dot shown')
    check(page.locator('tr:has-text("Dee") button.pos').nth(1).inner_text() == 'A', 'Dee still A in G1 H2 (positions are per half)')
    check(page.locator('th.col-head').count() >= 8, 'positions grid has a column per half')
    roster_pos = js(page, '''async () => { const d = await import('./js/data.js'); return (await d.getPlayers()).find(p => p.firstName === 'Dee').defaultSixesPos; }''')
    check(roster_pos == 'A', 'roster default unchanged')
    page.click('.seg >> text=Lineups'); page.wait_for_timeout(300)

    # Lines: Blue and Gold
    page.goto(URL + f'#/t/{tid}/lines'); page.wait_for_selector('text=+ Add line')
    def make_line(name, attack, defense):
        page.click('text=+ Add line'); page.wait_for_timeout(200)
        for slot, who in list(zip(['LA', 'CA', 'RA'], attack)) + list(zip(['LD', 'RD'], defense)):
            page.click(f'.sheet .slotbtn:has(strong:text-is("{slot}"))'); page.wait_for_timeout(150)
            page.click(f'.sheet >> nth=1 >> .list-item:has-text("{who}")'); page.wait_for_timeout(150)
        page.fill('.sheet input[type=text]', name)
        page.click('.sheet >> text=Save'); page.wait_for_timeout(300)
    make_line('Blue', ['Ava', 'Bea', 'Cal'], ['Fay', 'Gus'])
    make_line('Gold', ['Dee', 'Eli', 'Ava'], ['Ivy', 'Jay'])
    check(page.locator('.line-card').count() == 2, 'two lines created')
    check('Blue' in page.locator('.line-card').first.inner_text() and '#2 Ava' in page.locator('.line-card').first.inner_text(), 'Blue line shows players')
    check(page.locator('.line-card >> nth=0 >> .unit-chip').count() == 5, 'sixes line = 3 attack + 2 defense')

    # Auto-plan using lines (re-plan)
    page.goto(URL + f'#/t/{tid}/lineups'); page.wait_for_selector('table.plan')
    page.click('text=Auto-plan'); page.wait_for_timeout(150)
    check(page.locator('.sheet .toggle:has-text("Use lines")').count() == 1, 'auto-plan offers lines')
    page.click('.sheet >> text=Re-plan everything'); page.wait_for_timeout(200)
    page.click('.sheet button.btn.danger'); page.wait_for_timeout(600)
    lp = js(page, f'''async () => {{
        const d = await import('./js/data.js'); const x = await d.loadTournament('{tid}');
        const n = Object.fromEntries(x.players.map(p => [p.id, p.firstName]));
        const cols = x.tournament.gameIds.flatMap(g => [1,2].map(p => x.lineups[g+':'+p]));
        return cols.map(l => Object.fromEntries(Object.entries(l.slots).map(([s,id]) => [s, n[id]])));
    }}''')
    check(lp[0] == {'LA': 'Ava', 'CA': 'Bea', 'RA': 'Cal', 'LD': 'Fay', 'RD': 'Gus'}, f'G1 H1 uses Blue: {lp[0]}')
    check(lp[1] == {'LA': 'Dee', 'CA': 'Eli', 'RA': 'Ava', 'LD': 'Ivy', 'RD': 'Jay'}, f'G1 H2 uses Gold: {lp[1]}')
    check(all(len(c) == 5 for c in lp), 'all columns full after line plan')

    # Game setup screen
    gid = js(page, f'''async () => {{ const d = await import('./js/data.js'); return (await d.loadTournament('{tid}')).tournament.gameIds[1]; }}''')
    page.goto(URL + f'#/g/{gid}'); page.wait_for_selector('.pitch')
    check(page.locator('.slot-tile').count() == 6, 'pitch shows 5 slots + goalie')
    # mark Bea out for this game -> removed from lineups
    page.click('.list-item:has-text("Bea") .avail-btn'); page.wait_for_timeout(400)
    check('Out for this game' in page.locator('.list-item:has-text("Bea")').inner_text(), 'Bea out for game 2')
    check(page.locator('.slot-tile:has-text("Bea")').count() == 0, 'Bea removed from lineup')
    # Suggest lineup fills the gap
    page.click('button:has-text("Suggest lineup")'); page.wait_for_timeout(500)
    check(page.locator('.slot-tile.empty').count() == 0, 'suggest fills every spot')
    check(page.locator('.slot-tile:has-text("Eli")').count() == 1, 'owed player (Eli) starts in suggestion')
    # Tap slot -> pick player
    page.click('.slot-tile >> nth=0'); page.wait_for_timeout(200)
    page.click('.sheet .list-item:has-text("Kai")') if page.locator('.sheet .list-item:has-text("Kai")').count() else None
    check(page.locator('.sheet .list-item:has-text("Kai")').count() == 0 if page.locator('.sheet').count() else True, 'out player not offered')
    page.click('.sheet .list-item >> nth=0'); page.wait_for_timeout(300)
    check(page.locator('.slot-tile .slot-name:text-is("CD")').count() == 0 and page.locator('.card .seg:has-text("2-3")').count() == 0, 'no 2-3 option in game setup')
    # Apply lines: Gold attack + Blue defense
    page.click('text=Apply lines'); page.wait_for_timeout(200)
    page.click('.sheet .field:has-text("Attack") .seg >> text=Gold')
    page.click('.sheet .field:has-text("Defense") .seg >> text=Blue')
    page.click('.sheet button.btn.primary'); page.wait_for_timeout(400)
    names = page.locator('.slot-tile .slot-player').all_inner_texts()
    check(names[:5] == ['Dee', 'Eli', 'Ava', 'Fay', 'Gus'], f'Gold attack + Blue defense applied: {names}')
    # Templates: save then apply on H2
    page.click('text=Templates'); page.wait_for_timeout(200)
    page.click('.sheet >> text=as a template'); page.wait_for_timeout(200)
    page.fill('.sheet input', 'Balanced A'); page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)
    page.click('.seg >> text=H2'); page.wait_for_timeout(300)
    page.click('text=Templates'); page.wait_for_timeout(200)
    page.click('.sheet >> text=Balanced A'); page.wait_for_timeout(400)
    names2 = page.locator('.slot-tile .slot-player').all_inner_texts()
    check(sorted(names2) == sorted(names), f'template applied to H2: {names2}')
    # Copy from last game
    page.click('text=Copy from last game'); page.wait_for_timeout(400)
    check(page.locator('.slot-tile.filled').count() >= 5, 'copied from last game')
    # Position badge cycle on game setup
    page.click('.list-item:has-text("Cal") button.pos'); page.wait_for_timeout(300)
    check(page.locator('.list-item:has-text("Cal") button.pos').inner_text() == 'D', 'position cycles per game')

    # Backup includes new data; offline works
    counts = js(page, '''async () => (await (await import('./js/backup.js')).buildBackup()).counts''')
    check(counts['tournaments'] == 1 and counts['games'] == 4 and counts['lineups'] == 8 and counts['templates'] == 1, f'backup has step 2 data {counts}')
    ctx.set_offline(True)
    page.goto(URL + f'#/t/{tid}/lineups'); page.wait_for_selector('table.plan')
    check(True, 'tournament grid loads offline')
    ctx.set_offline(False)

    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        for name, path in [('grid', f'#/t/{tid}/lineups'), ('lines', f'#/t/{tid}/lines'), ('games', f'#/t/{tid}/games'), ('players', f'#/t/{tid}/players'), ('gamesetup', f'#/g/{gid}'), ('home', '#/')]:
            page.goto(URL + path); page.wait_for_timeout(500)
            page.screenshot(path=f'{SHOTS}/{name}.png', full_page=(name == 'gamesetup'))
        page.goto(URL + f'#/t/{tid}/lineups'); page.wait_for_timeout(400)
        page.click('.seg >> text=Positions'); page.wait_for_timeout(300)
        page.screenshot(path=f'{SHOTS}/positions.png')
    b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
