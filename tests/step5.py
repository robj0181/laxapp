"""Step 5 browser test: halftime screen, Summary, owed time carried to the next game.
Usage: python3 tests/step5.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver, datetime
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
ADD_GAME2 = '''async (tid) => {
  const d = await import('./js/data.js'); const L = await import('./js/lineup.js');
  const x = await d.loadTournament(tid);
  const g2 = await d.addGame(x.tournament, { opponent: 'Smithtown' });
  const y = await d.loadTournament(tid);
  const lookup = L.makeRosterLookup(y);
  const columns = L.tournamentColumns(y.tournament, y.games);
  const plan = L.planWithLines({ columns, lineups: y.lineups, lines: y.tournament.lines, players: y.players, lookup, tournament: y.tournament, targets: new Set(columns.filter(c => c.gameId === g2.id).map(c => c.key)), mode: 'replace' });
  await d.saveLineups(Object.values(plan));
  return g2.id;
}'''
OWED = '''async (tid) => {
  const d = await import('./js/data.js'); const O = await import('./js/owed.js');
  const x = await d.loadTournament(tid); const o = await O.tournamentOwed(x);
  const n = Object.fromEntries(x.players.map(p => [p.id, p.firstName]));
  const named = (m) => Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [n[k], v]));
  return { before2: named(o.before[x.tournament.gameIds[1]]), next: named(o.next) };
}'''

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 393, 'height': 852}, device_scale_factor=3, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text}'))
    page.clock.install(time=datetime.datetime(2027, 6, 12, 9, 0, 0))
    page.goto(URL); page.wait_for_selector('.nav-grid')
    ids = page.evaluate(SETUP)
    gid, tid = ids['gid'], ids['tid']
    gid2 = page.evaluate(ADD_GAME2, tid)
    page.clock.pause_at(datetime.datetime(2027, 6, 12, 9, 1, 0))
    def ct(): page.evaluate("document.getElementById('toast-host').replaceChildren()")

    # Bottom bar order: Opp goal, GOAL, shot clock
    page.goto(URL + f'#/live/{gid}'); page.wait_for_selector('.go-big')
    page.click('.go-big'); page.wait_for_selector('.ftile')
    order = page.evaluate("[...document.querySelector('.action-row').children].map(e => e.className)")
    check(order[0].startswith('btn opp-btn') and order[1].startswith('goal-btn') and order[2].startswith('shot-big'), f'bottom row is Opp goal, GOAL, shot clock: {order}')

    # Play H1 with one sub so Hal gets a little time; Jay, Ivy, Eli, Dee none.
    page.clock.run_for(300_000); page.wait_for_timeout(100)
    page.click('.btile:has-text("Hal")'); page.click('.ftile:has-text("Gus")'); page.click('button.go'); page.wait_for_timeout(300)
    page.evaluate("window.__vib = []; navigator.vibrate = (p) => { window.__vib.push(p); return true; }; 0")
    page.clock.run_for(9 * 60_000 + 58_000); page.wait_for_timeout(300)
    check(page.locator('.period-alert').count() == 0, 'no alert before 2:00 left')
    page.clock.run_for(3_000); page.wait_for_timeout(300)
    check(page.locator('.period-alert').count() == 1 and '2:00 left in H1' in page.inner_text('.period-alert'), 'pop-up at 2:00 left')
    check(page.evaluate("window.__vib.length") == 1, 'phone told to vibrate')
    page.click('.pa-ok'); page.wait_for_timeout(200)
    check(page.locator('.period-alert').count() == 0, 'OK dismisses the alert')
    page.clock.run_for(5_000); page.wait_for_timeout(200)
    check(page.locator('.period-alert').count() == 0 and page.evaluate("window.__vib.length") == 1, 'alert fires once per period')
    page.clock.run_for(7 * 60_000); page.wait_for_timeout(600)
    ct()
    check(page.locator('h3:text-is("Halftime")').count() == 1, 'halftime screen')
    check(page.locator('table tbody tr').count() >= 10, 'first-half minutes snapshot')
    seg = page.locator('.seg:has-text("Suggested")').count()
    check(seg == 1, 'Planned / Suggested choice shown (suggestion differs from plan)')
    txt = page.inner_text('main')
    check('Suggested changes' in txt and 'Jay' in txt, 'suggestion explains who starts and who sits')
    check('Gabe goes in goal; Gia joins the bench as a field player' in txt, 'goalie swap explained')
    page.click('.seg >> text=Suggested'); page.wait_for_timeout(300)
    starters = page.locator('.pitch .slot-player').all_inner_texts()
    check('Jay' in starters and 'Ava' not in starters, f'suggestion starts the players most behind and sits those ahead: {starters}')
    behind_tags = page.locator('.pitch .bk-tag.behind').count()
    check(behind_tags >= 3, f'behind tags on suggested starters ({behind_tags})')
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True); page.screenshot(path=f'{SHOTS}/half.png', full_page=True)
    page.click('.seg >> text=Planned'); page.wait_for_timeout(200)
    page.click('text=Use the suggested lineup'); page.wait_for_timeout(400)
    check(page.locator('.chip:has-text("Planned = suggested")').count() == 1, 'one tap accepts the suggestion into the plan')
    # Tap a spot and change it
    ct(); page.click('.pitch .slot-tile >> nth=0'); page.wait_for_timeout(200)
    page.click('.sheet .list-item:has-text("Cal")'); page.wait_for_timeout(400)
    check('Cal' in page.locator('.pitch .slot-tile >> nth=0').inner_text(), 'any spot can be changed by tapping it')
    plan_la = page.evaluate(f'''async () => {{ const l = await (await import('./js/db.js')).get('lineups', '{gid}:2'); const p = await (await import('./js/db.js')).get('players', l.slots.LA); return p.firstName; }}''')
    check(plan_la == 'Cal', 'change saved to the game plan')
    ct(); page.click('.go-big'); page.wait_for_timeout(400)
    check(page.locator('.cb-period').inner_text() == 'H2' and 'Cal' in page.locator('.ftile >> nth=0').inner_text(), 'H2 starts with the edited plan')
    check('Gabe' in page.locator('.ftile.goalie').inner_text(), 'second-half goalie went in automatically')
    page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile'); page.click('.sheet .pick-tile:has-text("Cal")'); page.wait_for_timeout(150); page.click('.sheet .no-assist'); page.wait_for_timeout(300)

    # End of game -> Summary
    page.clock.run_for(17 * 60_000 + 1000); page.wait_for_timeout(900)
    check('#/summary/' in page.url, 'game end opens the Summary')
    page.wait_for_selector('.summary-table')
    check(page.locator('.final-score').inner_text() == '1–0', 'final score')
    check(page.locator('.score-table tbody tr').first.inner_text().split() == ['US', '0', '1', '1'] or 'Us' in page.locator('.score-table').inner_text(), 'score by half')
    check(page.locator('.banner:has-text("Back up now")').count() == 1, 'backup prompt at game end')
    ts = [r.split('\t') for r in page.locator('.team-stats tbody').inner_text().split('\n')]
    ts = {row[0]: row[1:] for row in ts if row}
    check([x.upper() for x in page.locator('.team-stats thead th').all_inner_texts()] == ['TEAM', 'H1', 'H2', 'TOTAL'], 'team stats by half: columns')
    check(ts.get('Goals') == ['0', '1', '1'] and ts.get('Shots (incl. goals)') == ['0', '1', '1'], f'team stats by half: goals and shots {ts}')
    heads = page.locator('.summary-table thead th').all_inner_texts()
    check('AVG' not in [h.upper() for h in heads] and 'LONG' not in [h.upper() for h in heads], 'no average or longest shift columns')
    check(all(x in [h.upper() for h in heads] for x in ['TIME', 'SHIFTS', 'VS PAR', 'OWED NEXT', 'G', 'A', 'PTS', '+/−']), f'summary columns: {heads}')
    owed_cells = page.locator('.summary-table tbody td:nth-child(6) b').count()
    check(owed_cells >= 1, f'some players carry owed time into the next game ({owed_cells})')
    if SHOTS: page.screenshot(path=f'{SHOTS}/summary.png', full_page=True)
    tot = page.locator('.summary-table tr.total-row').inner_text().split()
    check(tot[0] == 'Total' and tot[1] == '204:00', f'total row: 204:00 played (6 spots x 34:00, field and goal together): {tot[:4]}')
    check('GOAL' not in [x.upper() for x in page.locator('.summary-table thead th').all_inner_texts()], 'no separate goal-time column')
    o = page.evaluate(OWED, tid)
    check(len(o['before2']) >= 1 and all(v > 0 for v in o['before2'].values()), f"owed going into game 2: {o['before2']}")
    check('Gia' not in o['before2'] and 'Gabe' not in o['before2'], 'goalies never build owed time')

    # Next game: owed banner in Game setup, Suggest lineup starts owed players
    page.click('text=Next: Game 2')
    page.wait_for_selector('.pitch')
    check(page.locator('.banner:has-text("Owed from earlier games")').count() == 1, 'Game setup shows who is owed time')
    top = max(o['before2'], key=o['before2'].get)
    page.click('button:has-text("Suggest lineup")'); page.wait_for_timeout(400)
    names = page.locator('.pitch .slot-player').all_inner_texts()
    check(top in names, f'most-owed player ({top}) starts in the suggestion: {names}')

    # Players tab shows and edits owed going into game 2
    page.goto(URL + f'#/t/{tid}/players'); page.wait_for_selector('.avail-btn')
    row = page.locator(f'.list-item:has-text("{top}")')
    check(f"Owed {o['before2'][top]//60}:" in row.inner_text(), f'Players tab shows owed going into game 2 ({row.inner_text()})')
    row.locator('.linkish').click(); page.wait_for_timeout(150)
    page.fill('.sheet input', '0:45'); page.click('.sheet >> text=Save'); page.wait_for_timeout(400)
    check('Owed 0:45' in page.locator(f'.list-item:has-text("{top}")').inner_text(), 'owed time edited by hand')
    o2 = page.evaluate(OWED, tid)
    check(o2['before2'][top] == 45, 'edit applies before game 2')

    # Game 2 live: par uses owed; bench shows it
    page.goto(URL + f'#/live/{gid2}'); page.wait_for_selector('.go-big')
    page.click('.go-big'); page.wait_for_selector('.ftile')
    txt = page.inner_text('main')
    check('owed 0:45' in txt or top in ' '.join(page.locator('.ftile').all_inner_texts()), 'owed time shown on the bench tile (or player starting)')
    # Event log has a Close button
    page.goto(URL + f'#/live/{gid}'); page.wait_for_selector('.final-score')
    page.wait_for_timeout(600)
    check('#/live/' in page.url, 'finished game opened again stays on the game screen')
    page.click('text=Event log (fix subs, goals, plays)'); page.wait_for_selector('.sheet')
    check(page.locator('.sheet .sheet-close:has-text("Close")').count() == 1, 'every sheet has a labelled Close button')
    page.click('.sheet button.btn.primary.block:has-text("Close")'); page.wait_for_timeout(300)
    check(page.locator('.sheet').count() == 0, 'event log Close button closes it')

    # Reset game from the Summary: two confirmations
    page.goto(URL + f'#/summary/{gid}'); page.wait_for_selector('.summary-table')
    page.click('text=Reset game…'); page.wait_for_selector('.sheet')
    check('Reset this game?' in page.inner_text('.sheet'), 'first confirmation')
    page.click('.sheet >> text=Cancel'); page.wait_for_timeout(200)
    check(page.locator('.sheet').count() == 0 and '#/summary/' in page.url, 'Cancel at step 1 keeps the game')
    page.click('text=Reset game…'); page.wait_for_selector('.sheet')
    page.click('.sheet >> text=Continue…'); page.wait_for_timeout(200)
    check('Are you sure?' in page.inner_text('.sheet'), 'second confirmation')
    page.click('.sheet >> text=No, keep it'); page.wait_for_timeout(200)
    still = page.evaluate(f'''async () => (await (await import('./js/db.js')).get('games', '{gid}')).status''')
    check(still == 'final', 'No at step 2 keeps the game')
    page.click('text=Reset game…'); page.wait_for_selector('.sheet')
    page.click('.sheet >> text=Continue…'); page.wait_for_timeout(200)
    page.click('.sheet >> text=Yes, reset the game'); page.wait_for_timeout(800)
    check('#/live/' in page.url and page.locator('.go-big:has-text("Start H1")').count() == 1, 'reset game goes back to Start H1')
    st = page.evaluate(f'''async () => {{ const d = await import('./js/db.js'); const ev = await import('./js/events.js');
      const raw = await ev.getGameEvents('{gid}'); return {{ status: (await d.get('games', '{gid}')).status, raw: raw.length, live: ev.resolveEvents(raw).length }}; }}''')
    check(st['status'] == 'planned' and st['live'] == 0 and st['raw'] > 0, f'events voided (append-only), status planned: {st}')
    o3 = page.evaluate(OWED, tid)
    check(o3['before2'] == {top: 45}, f'owed recalculated without the reset game (only the hand edit remains): {o3["before2"]}')

    # Games tab: finished game links to its Summary
    page.goto(URL + f'#/t/{tid}/games'); page.wait_for_selector('.game-row')
    href = page.locator('.game-row >> nth=0 >> a.game-link').get_attribute('href')
    check(href.startswith('#/g/'), 'reset game opens its setup again from the Games tab')
    b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
