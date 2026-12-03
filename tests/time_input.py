"""Time boxes: digits fill minutes:seconds from the right (no ":" key on the iPhone pad).
Usage: python3 tests/time_input.py <app_dir>"""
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
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_context(viewport={'width': 393, 'height': 852}, has_touch=True, is_mobile=True).new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(URL + '#/settings'); pg.wait_for_selector('input[data-time]')
    box = pg.locator('.field:has-text("Shift turns red at") input')
    check(box.get_attribute('inputmode') == 'numeric', 'number pad')
    box.click()
    shown = []
    for k in '530':
        pg.keyboard.press(k); shown.append(box.input_value())
    check(shown == ['0:05', '0:53', '5:30'], f'fills from the right as you type: {shown}')
    box.press('Tab'); pg.wait_for_timeout(300)
    red = pg.evaluate("async () => (await (await import('./js/data.js')).getTeam()).defaults.rotation.redSec")
    check(red == 330, f'5:30 saved as 330 seconds ({red})')
    pg.goto(URL + '#/'); pg.wait_for_selector('.nav-grid'); pg.goto(URL + '#/settings'); pg.wait_for_selector('input[data-time]')
    box = pg.locator('.field:has-text("Shift turns red at") input')
    check(box.input_value() == '5:30', 'saved value shown')
    box.click()
    for k in '1200': pg.keyboard.press(k)
    check(box.input_value() == '12:00', f'typing over the old value: {box.input_value()}')
    b.close()
print(f'{len(errors)} problem(s)'); sys.exit(1 if errors else 0)
