// Host sharing UI (Stage 2): the Share sheet with the QR code, the small
// sync-status icon for the clock bar, and "Delete cloud copy".
import { h, sheet, confirmSheet, toast } from '../ui.js';
import { qrSvg } from '../qr.js';
import {
  startShare, getShare, shareLink, deleteShare, syncStatus, syncGame, syncConfigured,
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
  if (st.state === 'expired') return 'This game’s cloud copy has expired.';
  return `⚠ ${st.error || 'Upload problem; retrying.'}`;
}

/** Full-screen QR code for viewers to scan. Turns sharing on first. */
export async function openShareSheet(gameId) {
  if (!syncConfigured()) {
    await confirmSheet('Multi-phone isn’t set up', 'Sharing needs the Firebase settings added to the app first (a one-time setup). Single-phone use works without it.', { ok: 'OK' });
    return;
  }
  const existing = await getShare(gameId);
  if (!existing) {
    const ok = await confirmSheet('Share this game?',
      'Viewer phones that scan the QR code see this game live (read-only). Game events are encrypted on this phone before upload; players’ names travel only in the QR code. The cloud copy is deleted 7 days after the tournament. This phone keeps everything either way.',
      { ok: 'Share game' });
    if (!ok) return;
  }
  let share;
  try { share = await startShare(gameId); } catch (err) { toast(err.message || String(err)); return; }
  const link = await shareLink(gameId);
  const status = h('p.small.center.share-status');
  const refresh = () => { status.textContent = statusText(syncStatus(gameId), share); };
  const onSync = (e) => { if (e.detail?.gameId === gameId) refresh(); };
  window.addEventListener('lax:sync', onSync);
  refresh();
  syncGame(gameId);
  const r = await sheet('Share game', (close) => [
    h('div.qr-box', { 'aria-label': 'QR code to join this game' }, svgNode(qrSvg(link, { ecl: 'L' }))),
    h('p.center', h('strong', 'Scan with the iPhone Camera.'), ' It opens in Safari as a read-only Viewer.'),
    status,
    h('div.row.center',
      h('button.btn', {
        type: 'button',
        onclick: async () => {
          try { await navigator.clipboard.writeText(link); toast('Link copied. Send it only to coaches; it holds the game key and names.'); } catch { toast('Couldn’t copy on this phone.'); }
        },
      }, 'Copy link'),
      h('button.btn.danger', { type: 'button', onclick: () => close('stop') }, 'Stop sharing')),
    h('p.small.muted', 'Show the code again any time to add another phone. If you add players later, show it again so viewers get their names.'),
  ], { wide: true });
  window.removeEventListener('lax:sync', onSync);
  if (r === 'stop') await confirmDeleteCloud(gameId);
}

/** Delete the cloud copy (asks first). Returns true if deleted. */
export async function confirmDeleteCloud(gameId) {
  const ok = await confirmSheet('Delete the cloud copy?', 'Viewer phones stop getting updates. They keep what they already have. This phone keeps the whole game.', { ok: 'Delete cloud copy', danger: true });
  if (!ok) return false;
  try {
    await deleteShare(gameId);
    toast('Cloud copy deleted.');
    return true;
  } catch (err) {
    toast(err.offline ? 'No signal. Try again when you have signal.' : `Couldn’t delete: ${err.message || err}`);
    return false;
  }
}

/**
 * Small cloud icon for the clock bar: ✓ up to date · ↻ uploading · ⚠ offline.
 * Returns null for games that aren't shared. Tap opens the Share sheet.
 */
export function syncIcon(gameId, shared) {
  if (!shared) return null;
  const el = h('button.sync-icon', { type: 'button', 'aria-label': 'Sharing status', onclick: () => openShareSheet(gameId) });
  const paint = () => {
    const st = syncStatus(gameId);
    const state = st ? st.state : 'uploading';
    el.textContent = state === 'ok' ? '☁✓' : state === 'uploading' ? '☁↻' : '☁⚠';
    el.className = `sync-icon ${state}`;
    el.title = statusText(st, { hostUid: true }) || 'Shared';
  };
  paint();
  const onSync = (e) => { if (e.detail?.gameId === gameId) { if (!el.isConnected) window.removeEventListener('lax:sync', onSync); else paint(); } };
  window.addEventListener('lax:sync', onSync);
  return el;
}
