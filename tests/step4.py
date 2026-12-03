"""Step 4 browser test: goals, assists, opponent goals, key plays, recent list.
Usage: python3 tests/step4.py <app_dir> [shots_dir]"""
import sys, os, threading, functools, http.server, socketserver, datetime, time
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(__file__))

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
STATS = '''async (gid) => {
  const ev = await import('./js/events.js'); const E = await import('./js/engine.js');
  const r = ev.resolveEvents(await ev.getGameEvents(gid));
  const s = E.computeStats(r);
  const d = await import('./js/data.js'); const g = await (await import('./js/db.js')).get('games', gid);
  const x = await d.loadTournament(g.tournamentId);
  const n = Object.fromEntries(x.players.map(p => [p.id, p.firstName]));
  const per = {}; for (const [id, v] of s.players) per[n[id]] = v;
  return { score: s.score, per, stats: r.filter(e => e.kind === 'stat').map(e => ({ type: e.type, who: n[e.playerId] || null, onField: (e.onField || []).length, linked: !!e.linkedGoalId })) };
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
    gid = ids['gid']
    page.clock.pause_at(datetime.datetime(2027, 6, 12, 9, 1, 0))
    def ct(): page.evaluate("document.getElementById('toast-host').replaceChildren()")
    stats = lambda: page.evaluate(STATS, gid)
    page.goto(URL + f'#/live/{gid}'); page.wait_for_selector('.go-big')
    page.click('.go-big'); page.wait_for_selector('.ftile')
    page.clock.run_for(60_000); page.wait_for_timeout(100)

    check(page.locator('.goal-btn').count() == 1 and page.locator('.opp-btn').count() == 1, 'Goal and Opp goal in the bottom bar')
    gb = page.locator('.goal-btn').bounding_box(); go = page.locator('.go').bounding_box()
    others = [page.locator(sel).bounding_box() for sel in ['.opp-btn', '.undo-btn', '.play-btn >> nth=0']]
    check(all(gb['width'] * gb['height'] > o['width'] * o['height'] for o in others) and all(go['width'] * go['height'] > o['width'] * o['height'] for o in others), 'GO and Goal are the largest buttons')
    plays = page.locator('.play-btn').all_inner_texts()
    check(plays[:2] == ['FO won', 'FO lost'] and 'Save' in plays and 'GB' in plays, f'key-play buttons shown: {plays}')

    # Goal, assisted: 3 taps
    t0 = time.perf_counter()
    page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile')
    dt = (time.perf_counter() - t0) * 1000
    check(dt < 200, f'Goal sheet opens fast ({dt:.0f} ms)')
    check(page.locator('.sheet .pick-tile:not(.blank)').count() == 6, 'goal sheet shows only the 6 players on the field')
    page.click('.sheet .pick-tile:has-text("Ava")'); page.wait_for_timeout(200)
    check(page.locator('.sheet .pick-tile:has-text("Ava")').count() == 0, 'scorer removed from the assist tiles')
    check(page.locator('.cb-score').inner_text() == '1–0', 'score updates as soon as the scorer is picked')
    page.click('.sheet .pick-tile:has-text("Bea")'); page.wait_for_timeout(300)
    st = stats()
    check(st['per']['Ava']['goals'] == 1 and st['per']['Bea']['assists'] == 1, 'goal + assist recorded')
    check(all(s['onField'] == 6 for s in st['stats']), 'goal stores the 6 players on the field')
    check(st['per']['Ava']['shots'] == 1, 'goal counts as a shot')

    # Goal, unassisted by waiting 5 s
    ct(); page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile')
    page.click('.sheet .pick-tile:has-text("Cal")'); page.wait_for_timeout(200)
    check('No assist (5)' in page.inner_text('.sheet'), 'No assist button with 5 s countdown')
    page.clock.run_for(5_200); page.wait_for_timeout(300)
    check(page.locator('.sheet').count() == 0, 'sheet closes itself after 5 s')
    st = stats()
    check(st['score']['us'] == 2 and len([s for s in st['stats'] if s['type'] == 'assist']) == 1, 'second goal unassisted (2 taps)')

    # Goal via No assist button
    ct(); page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile')
    page.click('.sheet .pick-tile:has-text("Fay")'); page.wait_for_timeout(150)
    page.click('.sheet .no-assist'); page.wait_for_timeout(300)
    check(stats()['score']['us'] == 3, 'No assist button records an unassisted goal')

    # Opponent goal: 1 tap
    ct(); page.click('.opp-btn'); page.wait_for_timeout(300)
    check(page.locator('.cb-score').inner_text() == '3–1', 'opponent goal in one tap')

    # Key plays
    ct(); page.click('.play-btn:has-text("GB")'); page.wait_for_selector('.sheet .pick-tile')
    page.click('.sheet >> text=Other (full roster)'); page.wait_for_timeout(150)
    page.click('.sheet .list-item:has-text("Dee")'); page.wait_for_timeout(300)
    check(stats()['per']['Dee']['gb'] == 1, 'GB credited via Other (full roster)')
    ct(); page.click('.play-btn:has-text("Save")'); page.wait_for_timeout(300)
    check(page.locator('.sheet').count() == 0 and stats()['per']['Gia']['save'] == 1, 'Save is 1 tap, credited to the goalie in net')
    ct(); page.click('.play-btn:has-text("Shot")'); page.wait_for_selector('.sheet .pick-tile')
    page.click('.sheet .pick-tile:has-text("Cal")'); page.wait_for_timeout(300)
    check(stats()['per']['Cal']['shots'] == 2, 'shot added to goal shots')

    # Undo the last play (the shot)
    ct(); page.click('.undo-btn'); page.wait_for_timeout(300)
    check(stats()['per']['Cal']['shots'] == 1, 'Undo removes the last play')
    # Undo a goal takes its assist too
    ct(); page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile')
    page.click('.sheet .pick-tile:has-text("Gus")'); page.wait_for_timeout(150)
    page.click('.sheet .pick-tile:has-text("Fay")'); page.wait_for_timeout(300)
    check(stats()['score']['us'] == 4, 'fourth goal')
    ct(); page.click('.undo-btn'); page.wait_for_timeout(300)
    st = stats()
    check(st['score']['us'] == 3 and st['per'].get('Fay', {}).get('assists', 0) == 0, 'Undo removes the goal and its assist')

    # Recent list and fixing a goal
    check(page.locator('.recent .list-item').count() == 5, 'Recent shows the last 5 events')
    page.locator('.recent .list-item:has-text("Goal #4 Cal")').first.click(); page.wait_for_timeout(200)
    page.select_option('.sheet .field:has-text("Assist") select', label='#3 Bea')
    page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)
    check(stats()['per']['Bea']['assists'] == 2, 'assist added to an unassisted goal from Recent')
    # Delete a goal from the event log
    page.click('#appbar >> text=⋯'); page.click('.sheet >> text=Event log'); page.wait_for_timeout(200)
    page.locator('.sheet .list-item:has-text("Goal #7 Fay")').first.click(); page.wait_for_timeout(200)
    page.click('.sheet button.btn.danger'); page.wait_for_timeout(150)
    page.click('.sheet button.btn.danger'); page.wait_for_timeout(300)
    check(page.locator('.cb-score').inner_text() == '2–1', 'goal deleted from the log')

    # Plus/minus: Ava was on for 2 goals for and 1 against
    st = stats()
    check(st['per']['Ava']['plusMinus'] == 1, f"plus/minus computed ({st['per']['Ava']['plusMinus']})")

    # Draw relabel
    page.evaluate('''async (gid) => { const d = await import('./js/data.js'); const g = await (await import('./js/db.js')).get('games', gid);
      const x = await d.loadTournament(g.tournamentId); x.tournament.formatSettings.restartLabel = 'Draw'; await d.saveTournament(x.tournament); }''', gid)
    page.reload(); page.wait_for_selector('.play-btn')
    check(page.locator('.play-btn').first.inner_text() == 'Draw won', 'FO buttons read Draw won/lost with the Draw restart')

    # Hide key plays from the menu
    page.click('#appbar >> text=⋯'); page.click('.sheet >> text=Hide key-play buttons'); page.wait_for_timeout(200)
    check(page.locator('.play-btn').count() == 0, 'key-play row can be hidden')
    page.click('#appbar >> text=⋯'); page.click('.sheet >> text=Show key-play buttons'); page.wait_for_timeout(200)

    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        ct(); page.evaluate('window.scrollTo(0,0)'); page.screenshot(path=f'{SHOTS}/live4.png')
        page.click('.goal-btn'); page.wait_for_selector('.sheet .pick-tile'); page.screenshot(path=f'{SHOTS}/goal1.png')
        page.click('.sheet .pick-tile >> nth=0'); page.wait_for_timeout(200); page.screenshot(path=f'{SHOTS}/goal2.png')
        page.click('.sheet .no-assist'); page.wait_for_timeout(200)
        ct(); page.evaluate("document.querySelector('.recent').scrollIntoView({block:'center'})"); page.wait_for_timeout(200)
        page.screenshot(path=f'{SHOTS}/recent.png')
    # Finish game: G/A/+/- in final table
    page.clock.run_for(40 * 60_000); page.wait_for_timeout(500)
    if page.locator('.go-big').count():
        page.click('.go-big'); page.wait_for_timeout(300); page.clock.run_for(18 * 60_000); page.wait_for_timeout(500)
    heads = page.locator('thead th').all_inner_texts()
    check(all(x in heads for x in ['G', 'A', '+/−']), f'final table has G, A, +/−: {heads}')
    b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
