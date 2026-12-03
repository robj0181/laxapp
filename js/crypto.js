// Encryption and compact encodings for multi-phone games.
//
// - Each shared game has its own random AES-256-GCM key. It only travels in
//   the QR code (after the '#', which browsers never send to a server).
// - Everything uploaded is encrypted with it: Firebase stores scrambled text.
// - The QR payload (roster names, coach list, team look) is compressed and
//   base64url-encoded so the code stays small enough to scan easily.

export function b64urlEncode(bytes) {
  let s = '';
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Random id for a room: 128 bits, 22 characters. */
export function randomId(bytes = 16) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** New random game key, as base64url text (43 characters). */
export function newKeyText() {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

const keyCache = new Map();
async function importKey(keyText) {
  if (!keyCache.has(keyText)) {
    keyCache.set(keyText, crypto.subtle.importKey('raw', b64urlDecode(keyText), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
  }
  return keyCache.get(keyText);
}

/** Encrypt a JSON value. Returns "iv.ciphertext" (base64url). */
export async function encryptJson(keyText, value) {
  const key = await importKey(keyText);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  return `${b64urlEncode(iv)}.${b64urlEncode(ct)}`;
}

/** Decrypt what encryptJson produced. Throws if the key is wrong or the data was changed. */
export async function decryptJson(keyText, text) {
  const [ivText, ctText] = String(text).split('.');
  const key = await importKey(keyText);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlDecode(ivText) }, key, b64urlDecode(ctText));
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---- compression (deflate-raw where the browser has it; iOS 16.4+)
async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** JSON -> compact base64url text. First character says how it's packed. */
export async function packJson(value) {
  const raw = new TextEncoder().encode(JSON.stringify(value));
  if (typeof CompressionStream === 'function') {
    try {
      const z = await pipe(raw, new CompressionStream('deflate-raw'));
      if (z.length < raw.length) return `z${b64urlEncode(z)}`;
    } catch { /* fall through */ }
  }
  return `j${b64urlEncode(raw)}`;
}

export async function unpackJson(text) {
  const kind = text[0];
  let bytes = b64urlDecode(text.slice(1));
  if (kind === 'z') {
    if (typeof DecompressionStream !== 'function') throw new Error('This browser is too old to open the link. Update iOS and try again.');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  } else if (kind !== 'j') throw new Error('Unrecognised link');
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Standard UUID -> 22 characters (and back), to keep the QR code small. */
export function shortUuid(id) {
  const hex = String(id).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return `~${id}`;
  return b64urlEncode(Uint8Array.from(hex.match(/../g).map((x) => parseInt(x, 16))));
}
export function longUuid(s) {
  if (s.startsWith('~')) return s.slice(1);
  const h = [...b64urlDecode(s)].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
