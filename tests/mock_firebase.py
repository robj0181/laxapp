"""Stand-in for Firebase (Auth REST + Realtime Database REST/streaming) for tests.

Implements just what the app uses, with the same security rules as
firebase-rules.json written out in Python:
  POST /auth/accounts:signUp            anonymous sign-in
  POST /token/token                      refresh
  GET/PUT/PATCH/DELETE /db/<path>.json?auth=TOKEN
  GET  /db/<path>.json with Accept: text/event-stream   (put/patch/cancel)
Admin helpers for tests: GET /__admin/dump, POST /__admin/expire?room=ID,
POST /__admin/offline?on=1 (refuse all database calls, like no signal).

Run: python3 tests/mock_firebase.py PORT
"""
import json
import queue
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

LOCK = threading.RLock()
TREE = {}
TOKENS = {}      # idToken -> uid
REFRESH = {}     # refreshToken -> uid
LISTENERS = []   # (path_parts, queue)
STATE = {'offline': False, 'writes': 0}
SIXTY_DAYS = 5184000000


def now_ms():
    return int(time.time() * 1000)


def parts_of(path):
    return [p for p in path.strip('/').split('/') if p]


def get_at(parts):
    node = TREE
    for p in parts:
        if not isinstance(node, dict) or p not in node:
            return None
        node = node[p]
    return node


def set_at(parts, value):
    if not parts:
        TREE.clear()
        if isinstance(value, dict):
            TREE.update(value)
        return
    node = TREE
    for p in parts[:-1]:
        if not isinstance(node.get(p), dict):
            node[p] = {}
        node = node[p]
    if value is None:
        node.pop(parts[-1], None)
    else:
        node[parts[-1]] = value
    prune(TREE)


def prune(node):
    if isinstance(node, dict):
        for k in list(node):
            prune(node[k])
            if node[k] in ({}, None):
                del node[k]


# ---- the rules from firebase-rules.json
def room_meta(room):
    return get_at(['games', room, 'meta']) or {}


def can_read(uid, parts):
    if uid is None or len(parts) < 2 or parts[0] != 'games':
        return False
    exp = room_meta(parts[1]).get('expiresAt')
    return isinstance(exp, (int, float)) and exp > now_ms()


def can_write(uid, parts, value):
    if uid is None or len(parts) < 2 or parts[0] != 'games':
        return False
    room = parts[1]
    meta = room_meta(room)
    host = meta.get('hostUid')
    if len(parts) == 2:
        return host == uid and value is None
    if parts[2] == 'meta' and len(parts) == 3:
        ok_write = (not meta) or host == uid
        if value is None:
            return ok_write
        ok_val = isinstance(value, dict) and value.get('hostUid') == uid and isinstance(value.get('expiresAt'), (int, float)) \
            and value['expiresAt'] < now_ms() + SIXTY_DAYS
        return ok_write and ok_val
    if parts[2] == 'ctx' and len(parts) == 3:
        return host == uid
    if parts[2] in ('events', 'notes', 'inbox') and len(parts) == 4:
        return host == uid and value is None   # host deletes one game's copy
    if parts[2] == 'presence' and len(parts) == 4:
        exp = meta.get('expiresAt')
        return isinstance(exp, (int, float)) and exp > now_ms() and parts[3] == uid and (value is None or (isinstance(value, str) and len(value) < 2000))
    if parts[2] == 'inbox' and len(parts) == 5:
        exp = meta.get('expiresAt')
        return isinstance(exp, (int, float)) and exp > now_ms() and get_at(parts) is None and isinstance(value, str) and len(value) < 20000
    if parts[2] == 'events' and len(parts) == 5:
        return host == uid
    if parts[2] == 'notes' and len(parts) == 5:
        exp = meta.get('expiresAt')
        exists = get_at(parts) is not None
        return isinstance(exp, (int, float)) and exp > now_ms() and not exists and isinstance(value, str) and len(value) < 20000
    return False


def notify(parts, value, kind):
    """Send a change at `parts` to listeners on an ancestor (or the same) path."""
    for lp, q in list(LISTENERS):
        if parts[:len(lp)] == lp:
            rel = '/' + '/'.join(parts[len(lp):])
            q.put((kind, {'path': rel, 'data': value}))


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, PUT, PATCH, DELETE, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n).decode() if n else ''

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def route(self):
        u = urlparse(self.path)
        return u.path, parse_qs(u.query)

    def uid(self, q):
        return TOKENS.get((q.get('auth') or [None])[0])

    def do_POST(self):
        path, q = self.route()
        raw = self.body()  # always read it, or it corrupts the next request on this connection
        if path == '/auth/accounts:signUp':
            uid = 'u' + secrets.token_hex(8)
            tok, ref = 'tok-' + secrets.token_hex(12), 'ref-' + secrets.token_hex(12)
            with LOCK:
                TOKENS[tok] = uid
                REFRESH[ref] = uid
            return self.reply(200, {'localId': uid, 'idToken': tok, 'refreshToken': ref, 'expiresIn': '3600'})
        if path == '/token/token':
            form = parse_qs(raw)
            ref = (form.get('refresh_token') or [''])[0]
            uid = REFRESH.get(ref)
            if not uid:
                return self.reply(400, {'error': {'message': 'INVALID_REFRESH_TOKEN'}})
            tok = 'tok-' + secrets.token_hex(12)
            with LOCK:
                TOKENS[tok] = uid
            return self.reply(200, {'id_token': tok, 'refresh_token': ref, 'expires_in': '3600', 'user_id': uid})
        if path == '/__admin/expire':
            room = q['room'][0]
            with LOCK:
                m = get_at(['games', room, 'meta'])
                if m:
                    m['expiresAt'] = now_ms() - 1000
            return self.reply(200, {'ok': True})
        if path == '/__admin/stall':
            # Every stream open now goes silent but stays connected (a phone that slept).
            STATE['stall'] = STATE.get('stall', 0) + 1
            return self.reply(200, STATE)
        if path == '/__admin/offline':
            STATE['offline'] = q.get('on', ['1'])[0] == '1'
            return self.reply(200, STATE)
        return self.reply(404, {'error': 'not found'})

    def db_parts(self, path):
        if not path.startswith('/db/') or not path.endswith('.json'):
            return None
        return parts_of(path[len('/db/'):-len('.json')])

    def do_GET(self):
        path, q = self.route()
        if path == '/__admin/dump':
            with LOCK:
                return self.reply(200, {'tree': TREE, 'writes': STATE['writes']})
        parts = self.db_parts(path)
        if parts is None:
            return self.reply(404, {'error': 'not found'})
        if STATE['offline']:
            self.close_connection = True
            return self.connection.close()
        uid = self.uid(q)
        if 'text/event-stream' in (self.headers.get('Accept') or ''):
            return self.stream(parts, uid)
        with LOCK:
            if not can_read(uid, parts):
                return self.reply(401, {'error': 'Permission denied'})
            return self.reply(200, get_at(parts))

    def stream(self, parts, uid):
        self.send_response(200)
        self.cors()
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        self.close_connection = True

        def send(event, data):
            self.wfile.write(f'event: {event}\ndata: {json.dumps(data)}\n\n'.encode())
            self.wfile.flush()

        q = queue.Queue()
        born = STATE.get('stall', 0)
        with LOCK:
            if not can_read(uid, parts):
                send('cancel', 'permission denied')
                return
            LISTENERS.append((parts, q))
            snapshot = get_at(parts)
        try:
            send('put', {'path': '/', 'data': snapshot})
            while True:
                if STATE['offline']:
                    return
                try:
                    kind, data = q.get(timeout=1)
                except queue.Empty:
                    with LOCK:
                        if not can_read(uid, parts):
                            send('cancel', 'permission denied')
                            return
                    if STATE.get('stall', 0) == born:
                        send('keep-alive', None)
                    continue
                if STATE.get('stall', 0) == born:
                    send(kind, data)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with LOCK:
                if (parts, q) in LISTENERS:
                    LISTENERS.remove((parts, q))

    def write(self, method):
        path, q = self.route()
        parts = self.db_parts(path)
        if parts is None:
            return self.reply(404, {'error': 'not found'})
        if STATE['offline']:
            self.close_connection = True
            return self.connection.close()
        uid = self.uid(q)
        raw = self.body()
        value = json.loads(raw) if raw else None
        with LOCK:
            if method == 'PATCH':
                if not isinstance(value, dict):
                    return self.reply(400, {'error': 'Invalid data'})
                for k, v in value.items():
                    if not can_write(uid, parts + parts_of(k), v):
                        return self.reply(401, {'error': 'Permission denied'})
                for k, v in value.items():
                    set_at(parts + parts_of(k), v)
                STATE['writes'] += 1
                notify(parts, value, 'patch')
                return self.reply(200, value)
            if method == 'DELETE':
                value = None
            if not can_write(uid, parts, value):
                return self.reply(401, {'error': 'Permission denied'})
            set_at(parts, value)
            STATE['writes'] += 1
            notify(parts, value, 'put')
            return self.reply(200, value)

    def do_PUT(self):
        self.write('PUT')

    def do_PATCH(self):
        self.write('PATCH')

    def do_DELETE(self):
        self.write('DELETE')


def serve(port):
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


if __name__ == '__main__':
    serve(int(sys.argv[1]) if len(sys.argv) > 1 else 9411)
    while True:
        time.sleep(3600)
