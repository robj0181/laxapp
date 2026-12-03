// Host sharing UI: the Share sheet with the QR code (one per season or
// tournament), the small sync-status icon for the clock bar, and deleting the
// cloud copy (whole season/tournament, or one game).
import { h, sheet, confirmSheet, toast } from '../ui.js';
import { qrSvg } from '../qr.js';
import { get as dbGet } from '../db.js';
import {
  startShare, getShare, shareLink, deleteShare, deleteGameCloud, syncStatus, syncShare, syncConfigured,
} from '../share.js';

function svgNode(markup) {
  // The SVG holds only the code's squares (no text), so parsing it is safe.
  return new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
}

function statusText(st, share) {
  if (!st) return share?.hostUid ? '' : 'Not uploaded yet.';
  if (st.state === 'ok') return '✓ Viewers are up to date.';
  if (st.state === 'uploading') return `↻ Uploading${st.pending ? ` (${st.pending} waiting)` : '…'}`;
  if (st.state === 'offline') return `⚠ No signal. ${st.pending || 0} update${st.pending === 1 ? '' : 's'} waiting; they upload when signal returns.`;
  if (st.state === 'expired') return 'The cloud copy has expired.';
  return `⚠ ${st.error || 'Upload problem; retrying.'}`;
}

/** Full-screen QR code for a season or tournament. Turns sharing on first. */
export async function openShareSheet(tournamentId) {
  if (!syncConfigured()) {
    await confirmSheet('Multi-phone isn’t set up', 'Sharing needs the Firebase settings added to the app first (a one-time setup). Single-phone use works without it.', { ok: 'OK' });
    return;
  }
  const t = await dbGet('tournaments', tournamentId);
  const word = t?.kind === 'season' ? 'season' : 'tournament';
  if (!(await getShare(tournamentId))) {
    const ok = await confirmSheet(`Share this ${word}?`,
      `Coaches who scan the QR code follow every game of this ${word} live, including games you add later; what each coach can do in a game comes from that game’s coach roles. Game events are encrypted on this phone before upload; players’ names travel only in the QR code. Share once: it stays on until 7 days after the ${word}’s end date (with no end date, until you stop sharing). This phone keeps everything either way.`,
      { ok: `Share ${word}` });
    if (!ok) return;
  }
  let share;
  try { share = await startShare(tournamentId); } catch (err) { toast(err.message || String(err)); return; }
  const link = await shareLink(tournamentId);
  const status = h('p.small.center.share-status');
  const refresh = () => { status.textContent = statusText(syncStatus(tournamentId), share); };
  const onSync = (e) => { if (e.detail?.tournamentId === tournamentId) refresh(); };
  window.addEventListener('lax:sync', onSync);
  refresh();
  syncShare(tournamentId);
  const r = await sheet(`Share ${t?.name || word}`, (close) => [
    h('div.qr-box', { 'aria-label': `QR code to follow this ${word}` }, svgNode(qrSvg(link, { ecl: 'L' }))),
    h('p.center', h('strong', 'Scan with the iPhone Camera.'), ` It opens in Safari and follows every game of this ${word}.`),
    status,
    h('div.row.center',
      h('button.btn', {
        type: 'button',
        onclick: async () => {
          try { await navigator.clipboard.writeText(link); toast('Link copied. Send it only to coaches; it holds the key and names.'); } catch { toast('Couldn’t copy on this phone.'); }
        },
      }, 'Copy link'),
      h('button.btn.danger', { type: 'button', onclick: () => close('stop') }, 'Stop sharing')),
    h('p.small.muted', 'Show the code again any time to add a coach. If you add players, coaches or opponents later, coaches who already joined can scan again to get the new names.'),
  ], { wide: true });
  window.removeEventListener('lax:sync', onSync);
  if (r === 'stop') await confirmStopSharing(tournamentId);
}

/** Stop sharing a season/tournament (asks first). Returns true if deleted. */
export async function confirmStopSharing(tournamentId) {
  const ok = await confirmSheet('Stop sharing?', 'Deletes the whole cloud copy now. Coaches’ phones stop getting updates but keep what they already have. This phone keeps everything.', { ok: 'Stop sharing', danger: true });
  if (!ok) return false;
  try {
    await deleteShare(tournamentId);
    toast('Sharing stopped; cloud copy deleted.');
    return true;
  } catch (err) {
    toast(err.offline ? 'No signal. Try again when you have signal.' : `Couldn’t delete: ${err.message || err}`);
    return false;
  }
}

/** Delete one game's cloud copy now (asks first). */
export async function confirmDeleteGameCloud(gameId) {
  const ok = await confirmSheet('Delete this game’s cloud copy?', 'Coaches’ phones keep what they already have. This phone keeps the whole game. It can’t be uploaded again.', { ok: 'Delete cloud copy', danger: true });
  if (!ok) return false;
  try {
    await deleteGameCloud(gameId);
    toast('Cloud copy of this game deleted.');
    return true;
  } catch (err) {
    toast(err.offline ? 'No signal. Try again when you have signal.' : `Couldn’t delete: ${err.message || err}`);
    return false;
  }
}

/**
 * Small cloud icon for the clock bar: ✓ up to date · ↻ uploading · ⚠ offline.
 * Returns null when the season/tournament isn't shared. Tap opens the Share sheet.
 */
export function syncIcon(tournamentId, shared) {
  if (!shared) return null;
  const el = h('button.sync-icon', { type: 'button', 'aria-label': 'Sharing status', onclick: () => openShareSheet(tournamentId) });
  const paint = () => {
    const st = syncStatus(tournamentId);
    const state = st ? st.state : 'uploading';
    el.textContent = state === 'ok' ? '☁✓' : state === 'uploading' ? '☁↻' : '☁⚠';
    el.className = `sync-icon ${state}`;
    el.title = statusText(st, { hostUid: true }) || 'Shared';
  };
  paint();
  const onSync = (e) => { if (e.detail?.tournamentId === tournamentId) { if (!el.isConnected) window.removeEventListener('lax:sync', onSync); else paint(); } };
  window.addEventListener('lax:sync', onSync);
  return el;
}
