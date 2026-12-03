// Small formatting and parsing helpers.

/** 125 -> "2:05"; negative values get a leading minus. */
export function mmss(sec) {
  const neg = sec < 0;
  const s = Math.round(Math.abs(sec));
  const out = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return neg ? `−${out}` : out;
}

/**
 * Digits typed on the iPhone number pad (which has no ":" key) shown as
 * minutes:seconds, filling from the right like a microwave:
 * "5" -> "0:05", "53" -> "0:53", "530" -> "5:30", "1700" -> "17:00".
 */
export function digitsToMmss(text) {
  const d = String(text).replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(-4);
  if (!d) return '';
  const p = d.padStart(3, '0');
  return `${+p.slice(0, -2)}:${p.slice(-2)}`;
}

/** "2:05" or "2" (minutes) -> seconds. Returns NaN if unreadable. */
export function parseMmss(text) {
  const t = String(text).trim();
  if (/^\d+$/.test(t)) return +t * 60;
  const m = /^(\d+):([0-5]\d)$/.exec(t);
  return m ? +m[1] * 60 + +m[2] : NaN;
}

export function formatDateTime(ms) {
  if (!ms) return 'Never';
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function dateStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

/** "2026-06-13" -> "Sat, Jun 13". */
export function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export function dateRange(start, end) {
  if (!start) return '';
  if (!end || end === start) return shortDate(start);
  return `${shortDate(start)} – ${shortDate(end)}`;
}

/** datetime-local value "2026-06-13T09:00" -> "Sat 9:00 AM". */
export function gameTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
}
