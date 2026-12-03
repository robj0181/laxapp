// Firebase Realtime Database through its REST and streaming interface, with
// no Firebase library: anonymous sign-in (Firebase Auth REST), reads and
// writes over fetch(), live updates over EventSource.
//
// Only multi-phone games use this. Single-phone use never loads the network.
import { cloudConfig } from './cloud-config.js';

export class CloudError extends Error {
  constructor(message, { status = 0, offline = false, denied = false } = {}) {
    super(message);
    this.status = status;
    this.offline = offline;
    this.denied = denied;
  }
}

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
// Firebase sends something (at least a keep-alive) about every 30 s. A phone
// that slept can be left with a connection that never delivers again and never
// reports an error, so silence this long means reconnect. Tests can shorten it.
const STALE_MS = globalThis.__LAX_STALE_MS__ || 75000;

/**
 * A connection for one phone. store = {load(): auth|null, save(auth)} keeps
 * the anonymous sign-in on the phone, so it keeps the same id (the host's id
 * is what lets it keep writing to its games).
 */
export function createCloud(store) {
  const cfg = cloudConfig();
  let auth = null; // {uid, idToken, refreshToken, expiresAt}
  let signing = null;

  async function call(url, init, what) {
    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      throw new CloudError(`${what}: no connection`, { offline: true });
    }
    return res;
  }

  async function signIn() {
    const res = await call(`${cfg.authURL}/accounts:signUp?key=${encodeURIComponent(cfg.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnSecureToken: true }),
    }, 'Sign-in');
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new CloudError(`Sign-in failed: ${j.error?.message || res.status}`, { status: res.status });
    return { uid: j.localId, idToken: j.idToken, refreshToken: j.refreshToken, expiresAt: Date.now() + (+j.expiresIn || 3600) * 1000 };
  }

  async function refresh(old) {
    const res = await call(`${cfg.tokenURL}/token?key=${encodeURIComponent(cfg.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(old.refreshToken)}`,
    }, 'Sign-in');
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      // The anonymous account is gone; only then start a new one.
      const msg = j.error?.message || '';
      if (/TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN/.test(msg)) return null;
      throw new CloudError(`Sign-in failed: ${msg || res.status}`, { status: res.status });
    }
    return { uid: j.user_id || old.uid, idToken: j.id_token, refreshToken: j.refresh_token || old.refreshToken, expiresAt: Date.now() + (+j.expires_in || 3600) * 1000 };
  }

  /** A valid sign-in, refreshed if it is close to expiring. */
  async function ensure(force = false) {
    if (!cfg) throw new CloudError('Multi-phone sync isn’t set up in this copy of the app.');
    if (signing) return signing;
    signing = (async () => {
      if (!auth) auth = (await store.load()) || null;
      if (auth && !force && auth.expiresAt - Date.now() > REFRESH_MARGIN_MS) return auth;
      let next = auth ? await refresh(auth) : null;
      if (!next) next = await signIn();
      auth = next;
      await store.save(auth);
      return auth;
    })();
    try { return await signing; } finally { signing = null; }
  }

  const urlFor = (path, token) => `${cfg.databaseURL}/${path.replace(/^\/+/, '')}.json?auth=${encodeURIComponent(token)}`;

  async function rest(method, path, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const a = await ensure(attempt > 0);
      const res = await call(urlFor(path, a.idToken), {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, 'Upload');
      if (res.ok) return method === 'GET' ? res.json() : true;
      const j = await res.json().catch(() => ({}));
      const msg = j.error || res.statusText;
      if (res.status === 401 && attempt === 0 && /expired|token/i.test(msg)) continue;
      throw new CloudError(`${method} failed: ${msg}`, { status: res.status, denied: res.status === 401 || res.status === 403 });
    }
    throw new CloudError(`${method} failed`);
  }

  return {
    get configured() { return !!cfg; },
    ensure,
    async uid() { return (await ensure()).uid; },
    get: (path) => rest('GET', path),
    put: (path, value) => rest('PUT', path, value),
    patch: (path, value) => rest('PATCH', path, value),
    del: (path) => rest('DELETE', path),

    /**
     * Live updates for a path. onData(path, data) is called with Firebase's
     * put/patch messages ('/' = the whole value). onState('live' | 'offline'
     * | 'denied'). Reconnects by itself (after errors, silence, waking up or
     * the signal returning); call the returned stop() to end.
     */
    stream(path, { onData, onState }) {
      let es = null;
      let stopped = false;
      let timer = null;
      let backoff = 1000;
      let gen = 0; // only the newest open() may create a connection
      let heard = Date.now();
      const setState = (s) => { try { onState && onState(s); } catch { /* ignore */ } };
      const retry = (forceToken = false) => {
        if (stopped) return;
        if (es) { es.close(); es = null; }
        clearTimeout(timer);
        timer = setTimeout(() => open(forceToken), backoff);
        backoff = Math.min(backoff * 2, 30000);
      };
      const handle = (kind) => (ev) => {
        heard = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!msg) return;
        backoff = 1000;
        setState('live');
        if (kind === 'put') onData(msg.path, msg.data, 'put');
        else onData(msg.path, msg.data, 'patch');
      };
      async function open(forceToken) {
        if (stopped) return;
        const mine = ++gen;
        heard = Date.now();
        let a;
        try { a = await ensure(forceToken); } catch (err) { if (mine === gen) { setState('offline'); retry(); } return; }
        if (stopped || mine !== gen) return;
        if (es) es.close();
        es = new EventSource(urlFor(path, a.idToken));
        es.addEventListener('put', handle('put'));
        es.addEventListener('patch', handle('patch'));
        es.addEventListener('keep-alive', () => { heard = Date.now(); setState('live'); });
        es.addEventListener('auth_revoked', () => retry(true));
        es.addEventListener('cancel', () => {
          // Rules refused the read (the game has expired or was deleted).
          setState('denied');
          stopped = true;
          clearInterval(watchdog);
          if (es) es.close();
        });
        es.onerror = () => { setState('offline'); retry(); };
      }
      /** Reconnect now (e.g. the phone woke up). */
      const kick = () => { if (!stopped) { backoff = 1000; clearTimeout(timer); if (es) { es.close(); es = null; } open(false); } };
      const watchdog = setInterval(() => {
        if (!stopped && es && Date.now() - heard > STALE_MS) { setState('offline'); kick(); }
      }, Math.min(10000, STALE_MS / 3));
      const onVisible = () => { if (document.visibilityState === 'visible') kick(); };
      const page = typeof document !== 'undefined';
      if (page) { document.addEventListener('visibilitychange', onVisible); window.addEventListener('online', kick); }
      open(false);
      return {
        stop() {
          stopped = true;
          clearTimeout(timer);
          clearInterval(watchdog);
          if (page) { document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', kick); }
          if (es) es.close();
        },
        kick,
      };
    },
  };
}
