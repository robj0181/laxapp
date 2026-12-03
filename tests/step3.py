"""Step 3 browser test: live game with a simulated clock.
Usage: python3 tests/step3.py <app_dir> [shots_dir]"""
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

SETUP = '''async () => {
  const d = await import('./js/data.js');
  const L = await import('./js/lineup.js');
  const roster = [['1','Gia','G'],['30','Gabe','G'],['2','Ava','A'],['3','Bea','A'],['4','Cal','A'],['5','Dee','A'],['6','Eli','A'],
                  ['7','Fay','D'],['8','Gus','D'],['9','Hal','D'],['10','Ivy','D'],['11','Jay','D']];
  for (const [j, n, pos] of roster) await d.savePlayer({ firstName: n, lastName: '', nickname: '', jersey: j, defaultSixesPos: pos, defaultFieldPos: pos === 'A' ? 'A' : pos });
  const team = await d.getTeam();
  const t = await d.saveTournament({ ...d.newTournament(team, 'sixes'), name: 'Test Cup', startDate: '2027-06-12' });
  const g = await d.addGame(t, { opponent: 'Huntington' });
  const x = await d.loadTournament(t.id);
  const id = (n) => x.players.find((p) => p.firstName === n).id;
  x.tournament.lines = [
    { id: 'blue', name: 'Blue', color: '#2563eb', units: { A: { LA: id('Ava'), CA: id('Bea'), RA: id('Cal') }, D: { LD: id('Fay'), RD: id('Gus') } } },
    { id: 'gold', name: 'Gold', color: '#eab308', units: { A: { LA: id('Dee'), CA: id('Eli'), RA: id('Ava') }, D: { LD: id('Hal'), RD: id('Ivy') } } },
  ];
  await d.saveTournament(x.tournament);
  const y = await d.loadTournament(t.id);
  const lookup = L.makeRosterLookup(y);
  const columns = L.tournamentColumns(y.tournament, y.games);
  const plan = L.planWithLines({ columns, lineups: {}, lines: y.tournament.lines, players: y.players, lookup, tournament: y.tournament, targets: new Set(columns.map(c => c.key)), mode: 'replace' });
  await d.saveLineups(Object.values(plan));
  return { gid: g.id, tid: t.id };
}'''

STATE = '''async (gid) => {
  const ev = await import('./js/events.js');
  const all = await ev.getGameEvents(gid);
  const r = ev.resolveEvents(all);
  return { raw: all.length, subs: r.filter(e => e.kind === 'sub').length, kinds: r.map(e => e.kind + (e.type ? ':' + e.type : '')),
           last: r[r.length - 1] };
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
    page.clock.pause_at(datetime.datetime(2027, 6, 12, 9, 1, 0))  # time moves only when the test says so
    st = lambda: page.evaluate(STATE, gid)
    # The test clock is frozen, so toasts never time out; clear them between steps.
    def ct(): page.evaluate("document.getElementById('toast-host').replaceChildren()")
    name_of = lambda loc: loc.inner_text()

    # Game setup links to the game screen
    page.goto(URL + f'#/g/{gid}'); page.wait_for_selector('.pitch')
    page.click('text=Go to game screen'); page.wait_for_selector('.go-big')
    check('Start H1 at the horn' in page.inner_text('.go-big'), 'pre-game shows Start H1')
    check(page.locator('.preview-row').count() == 6, 'pre-game shows planned lineup (5 + goalie)')
    page.click('.go-big'); page.wait_for_selector('.ftile')
    check(page.locator('.big-clock').inner_text() == '17:00', 'clock starts at 17:00')
    check(page.locator('.ftile:not(.empty)').count() == 6, '6 on the field')
    check('Ava' in page.inner_text('.field-area') and 'Fay' in page.inner_text('.field-area'), 'Blue line started H1')
    check(st()['subs'] == 6, 'starting lineup written as 6 sub events')

    page.clock.run_for(200_000)
    page.wait_for_timeout(50)
    check(page.locator('.big-clock').inner_text() == '13:40', f"clock after 200 s: {page.locator('.big-clock').inner_text()}")
    t = page.locator('.ftile:has-text("Ava") .ft-timer')
    check(t.inner_text() == '3:20' and 'amber' in t.get_attribute('class'), f'shift timer amber at 3:20 ({t.inner_text()})')

    # Queue: bench Dee, then field Ava
    page.click('.btile:has-text("Dee")'); page.wait_for_timeout(100)
    check(page.locator('.btile.sel').count() == 1, 'bench tile selected')
    page.click('.ftile:has-text("Ava")'); page.wait_for_timeout(200)
    check(page.locator('.qchip').count() == 1, 'queued chip appears')
    check(page.locator('.ftile.queued').count() == 1 and page.locator('.btile.queued').count() == 1, 'queued players outlined')
    page.click('button.go'); page.wait_for_timeout(300)
    check('Dee' in page.inner_text('.field-area') and 'Ava' not in page.inner_text('.field-area'), 'GO made the sub')
    check(page.locator('.qchip').count() == 0, 'queue cleared')
    page.click('#toast-host >> text=−10s'); page.wait_for_timeout(300)
    last_sub = [e for e in page.evaluate('''async (gid) => { const ev = await import('./js/events.js'); return ev.resolveEvents(await ev.getGameEvents(gid)).filter(e => e.kind === 'sub'); }''', gid)][-1]
    check(abs(last_sub['gameClock'] - (17*60 - 190)) < 0.01 and last_sub.get('amended'), f"late tap moved the sub 10 s earlier ({last_sub['gameClock']})")
    page.wait_for_timeout(50)
    check(page.locator('.ftile:has-text("Dee") .ft-timer').inner_text() == '0:10', 'Dee shift starts at the backdated time')

    # Undo the sub
    ct()
    page.click('.undo-btn'); page.wait_for_timeout(300)
    check('Ava' in page.inner_text('.field-area') and 'Dee' not in page.inner_text('.field-area'), 'undo reverts the sub')
    check(page.locator('.ftile:has-text("Ava") .ft-timer').inner_text() == '3:20', 'Ava shift continues after undo')

    # Swap two field players
    ct()
    page.click('.ftile:has-text("Ava")'); page.click('.ftile:has-text("Bea")'); page.wait_for_timeout(300)
    check(st()['last']['kind'] == 'slotChange', 'swap written as slotChange')
    la = page.locator('.ftile >> nth=0').inner_text()
    check('Bea' in la, 'Bea now in LA')
    check(page.locator('.ftile:has-text("Bea") .ft-timer').inner_text() == '3:20', 'swap keeps shift timers')
    ct()
    page.click('.undo-btn'); page.wait_for_timeout(300)

    # Next up after 6:00
    page.clock.run_for(170_000); page.wait_for_timeout(300)
    check(page.locator('.ftile.overdue').count() >= 1, 'shift over 6:00 pulses red')
    over = page.locator('.ftile .ft-total.over').count()
    check(over >= 1, f'players well over their share show their total in bold ({over})')
    check(page.evaluate("getComputedStyle(document.querySelector('.ft-total.over')).fontWeight") in ('900', 'bold'), 'bold weight applied')
    rb = page.evaluate("[...document.querySelectorAll('.bench-grid, .recent')].map(e => e.className)")
    check(rb == ['bench-grid', 'recent'] or len(rb) == 1, f'Recent comes after the bench ({rb})')
    chips = page.locator('.nu-chip').count()
    check(chips >= 1, f'Next up suggests pairs ({chips})')
    check(page.locator('.btile .bt-badge.red, .btile .bt-badge.amber').count() >= 1, 'bench players behind are flagged after 5:00')
    ct()
    page.click('.nu-chip >> nth=0'); page.wait_for_timeout(300)
    check(page.locator('.qchip').count() == 1, 'suggestion queued in one tap')
    ct()
    page.click('.qchip .q-main'); page.wait_for_timeout(300)
    check(page.locator('.qchip').count() == 0 and st()['subs'] == 7, 'single chip tap activates just that sub')

    # Line change: Gold attack
    ct()
    page.click('.line-btn:has-text("Gold Attack")'); page.wait_for_timeout(400)
    n = page.locator('.qchip').count()
    check(n >= 2, f'Gold attack queued as {n} pairs')
    ct()
    page.click('button.go'); page.wait_for_timeout(400)
    fa = page.inner_text('.field-area')
    check(all(x in fa for x in ['Dee', 'Eli', 'Ava']), 'Gold attack on the field after GO')

    # Goalie change: bench Gabe -> goalie tile
    ct()
    page.click('.btile:has-text("Gabe")'); page.click('.ftile.goalie'); page.wait_for_timeout(200)
    page.click('button.go'); page.wait_for_timeout(300)
    check('Gabe' in page.locator('.ftile.goalie').inner_text(), 'goalie subbed mid-period')

    # Clock nudge and typed time
    ct()
    page.click('.big-clock'); page.wait_for_timeout(150)
    before = page.locator('.big-clock').inner_text()
    page.click('.sheet >> text=+5 s'); page.wait_for_timeout(300)
    check(page.locator('.big-clock').inner_text() != before, f'+5 s nudge ({before} -> {page.locator(".big-clock").inner_text()})')
    ct()
    page.click('.big-clock'); page.wait_for_timeout(150)
    page.fill('.sheet input', '10:00'); page.click('.sheet >> text=Set clock'); page.wait_for_timeout(300)
    check(page.locator('.big-clock').inner_text() == '10:00', 'typed exact time')

    # Shot clock: big bottom-bar button, resets on touch-down
    ct()
    check(page.locator('.bottom-bar .shot-big').count() == 1, 'shot clock sits in the bottom bar')
    sb = page.locator('.shot-big').bounding_box()
    check(sb['height'] >= 70 and sb['width'] >= 125, f"shot clock is a big target ({int(sb['width'])}x{int(sb['height'])})")
    page.dispatch_event('.shot-big', 'pointerdown'); page.wait_for_timeout(200)
    page.clock.run_for(12_000); page.wait_for_timeout(100)
    check(page.locator('.shot-digits').inner_text() == '18', f"shot clock counts down ({page.locator('.shot-digits').inner_text()})")
    page.clock.run_for(10_000); page.wait_for_timeout(100)
    check('warn' in page.get_attribute('.shot-big', 'class'), 'amber at 10 s or less')
    page.clock.run_for(9_000); page.wait_for_timeout(100)
    check('expired' in page.get_attribute('.shot-big', 'class'), 'flashes at 0')
    page.dispatch_event('.shot-big', 'pointerdown'); page.wait_for_timeout(200)
    check(page.locator('.shot-digits').inner_text() == '30', 'thumb press resets to 30')

    # Long-press bench player -> mark out
    loc = page.locator('.btile:has-text("Jay")')
    loc.evaluate("e => e.scrollIntoView({ block: 'center' })"); page.wait_for_timeout(100)
    box = loc.bounding_box()
    ct()
    page.mouse.move(box['x'] + 20, box['y'] + 20); page.mouse.down(); page.clock.run_for(700); page.mouse.up()
    page.wait_for_timeout(200)
    if page.locator('.sheet').count():
        page.click('.sheet >> text=Mark out'); page.wait_for_timeout(300)
    check(page.locator('.btile:has-text("Jay")').count() == 0 and 'Out: #11 Jay' in page.inner_text('main'), 'long-press marks a player out')

    # Reload mid-period: clock recalculated from timestamps
    clock_before = page.locator('.big-clock').inner_text()
    page.reload(); page.wait_for_selector('.big-clock')
    page.wait_for_timeout(300)
    check(page.locator('.big-clock').inner_text() == clock_before, f'reopen keeps the clock ({clock_before})')
    check(page.locator('.qchip').count() == 0, 'queue state survives reload')

    # Queue survives reload
    ct()
    page.click('.btile >> nth=0'); page.click('.ftile >> nth=0'); page.wait_for_timeout(200)
    page.reload(); page.wait_for_selector('.big-clock'); page.wait_for_timeout(200)
    check(page.locator('.qchip').count() == 1, 'queued sub survives closing the app')
    ct()
    page.click('.qchip .q-x'); page.wait_for_timeout(200)

    # Event log edit
    ct()
    page.click('#appbar >> text=⋯'); page.click('.sheet >> text=Event log'); page.wait_for_timeout(200)
    check(page.locator('.sheet .list-item').count() >= 8, 'event log lists events')
    page.click('.sheet button.list-item >> nth=0'); page.wait_for_timeout(200)
    page.fill('.sheet input', '11:30'); page.click('.sheet button.btn.primary'); page.wait_for_timeout(300)

    # Run to the end of H1 -> break -> H2 -> final
    page.clock.run_for(11 * 60_000); page.wait_for_timeout(600)
    check(page.locator('h3:text-is("Halftime")').count() == 1, 'period ends at 0:00 -> halftime screen')
    check(page.locator('.table-wrap tbody tr').count() >= 10, 'break shows minutes so far')
    ct()
    page.click('.go-big'); page.wait_for_timeout(400)
    check(page.locator('.cb-period').inner_text() == 'H2' and page.locator('.big-clock').inner_text() == '17:00', 'H2 starts')
    gk = page.locator('.ftile.goalie').inner_text()
    check('Gabe' in gk or 'Gia' in gk, f'H2 goalie from plan ({gk.splitlines()[2] if len(gk.splitlines())>2 else gk})')
    page.clock.run_for(17 * 60_000 + 2000); page.wait_for_timeout(600)
    check(page.locator('.final-score').count() == 1, 'game over screen')
    mins = page.evaluate('''async (gid) => { const g = await (await import('./js/db.js')).get('games', gid); return g.status; }''', gid)
    check(mins == 'final', 'game marked final')

    # Engine totals: field minutes add up (5 field spots × 34:00, minus goalie-in-field quirks)
    tot = page.evaluate('''async (gid) => {
      const ev = await import('./js/events.js'); const E = await import('./js/engine.js'); const d = await import('./js/data.js');
      const g = await (await import('./js/db.js')).get('games', gid); const x = await d.loadTournament(g.tournamentId);
      const r = ev.resolveEvents(await ev.getGameEvents(gid));
      const clock = E.clockAt(r, { L: g.periodLengthSec, periods: 2 }, Date.now());
      const s = E.computeGame({ events: r, clock, players: x.players, isAvailableBase: () => true, settings: x.team.defaults });
      let f = 0, gk = 0; for (const p of s.players.values()) { f += p.fieldNow; gk += p.goalieNow; }
      return { f: Math.round(f), gk: Math.round(gk) };
    }''', gid)
    check(tot['gk'] == 34 * 60, f"goalie minutes = game length ({tot['gk']})")
    check(tot['f'] == 34 * 60 * 5, f"field minutes = 5 × 34:00 ({tot['f']})")

    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        page.screenshot(path=f'{SHOTS}/final.png', full_page=True)
    b.close()

# Live screenshots in a fresh run
if SHOTS:
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={'width': 393, 'height': 852}, device_scale_factor=3, is_mobile=True, has_touch=True)
        page = ctx.new_page()
        page.clock.install(time=datetime.datetime(2027, 6, 12, 9, 0, 0))
        page.goto(URL); page.wait_for_selector('.nav-grid')
        ids = page.evaluate(SETUP)
        page.clock.pause_at(datetime.datetime(2027, 6, 12, 9, 1, 0))
        page.goto(URL + f"#/live/{ids['gid']}"); page.wait_for_selector('.go-big')
        page.screenshot(path=f'{SHOTS}/pre.png')
        page.click('.go-big'); page.wait_for_selector('.ftile')
        page.clock.run_for(395_000); page.wait_for_timeout(300)
        page.click('.nu-chip >> nth=0'); page.wait_for_timeout(200)
        page.click('.btile >> nth=1'); page.wait_for_timeout(200)
        page.evaluate('window.scrollTo(0, 0)'); page.wait_for_timeout(200)
        page.screenshot(path=f'{SHOTS}/live.png')
        page.screenshot(path=f'{SHOTS}/live_full.png', full_page=True)
        b.close()

print('\nERRORS:' if errors else '\nALL GOOD', *errors, sep='\n')
sys.exit(1 if errors else 0)
