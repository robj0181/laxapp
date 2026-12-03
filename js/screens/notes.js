// Game notes: free text any coach can add. On the host phone a note is an
// event in the game's log (so it is saved at once, backed up, shared with
// viewers encrypted). Viewer phones can add notes too; the host adds them to
// the game. The host can edit or delete any note.
import { h, clear, sheet, confirmSheet, toast } from '../ui.js';
import { mmss } from '../format.js';
import { periodShort } from '../data.js';
import { get as dbGet } from '../db.js';
import { appendEvent, amendEvent, voidEvent, getGameEvents, resolveEvents, NOTE_MAX } from '../events.js';
import { clockAt } from '../engine.js';

const AUTHOR_PREF = 'lax.noteAuthor';
const readAuthor = () => { try { return localStorage.getItem(AUTHOR_PREF) || ''; } catch { return ''; } };
const writeAuthor = (v) => { try { localStorage.setItem(AUTHOR_PREF, v); } catch { /* private mode */ } };

export const notesOf = (events) => events.filter((e) => e.kind === 'note').sort((a, b) => a.wallTime - b.wallTime);

/** "H1 12:34 · 10:42 AM", or "Before the game" / "Between periods". */
export function noteWhen(note, tournament) {
  const clock = new Date(note.wallTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (note.period && note.gameClock != null) return `${periodShort(tournament, note.period)} ${mmss(Math.ceil(note.gameClock))} · ${clock}`;
  return `${note.phase === 'final' ? 'After the game' : note.phase === 'break' ? 'Between periods' : note.period ? 'Between periods' : 'Before the game'} · ${clock}`;
}

/** Where in the game "now" is, for a new note. */
export function nowInGame(events, game, periods, now = Date.now()) {
  const c = clockAt(events, { L: game.periodLengthSec, periods }, now);
  if (c.phase === 'live') return { period: c.period, gameClock: Math.round(c.remaining * 10) / 10, phase: 'live' };
  return { period: c.phase === 'pre' ? null : c.period, gameClock: null, phase: c.phase };
}

function noteItem(n, tournament, onTap, onDelete) {
  const content = h('div.grow',
    h('div.note-meta.small.muted', [n.author || (n.role === 'Viewer' ? 'Viewer' : 'Host phone'), noteWhen(n, tournament), n.pending ? 'waiting for signal' : null, n.amended ? 'edited' : null].filter(Boolean).join(' · ')),
    h('div.note-text', n.text));
  return h('div.list-item.note-item',
    onTap ? h('button.note-tap', { type: 'button', onclick: () => onTap(n), 'aria-label': 'Edit note' }, content) : content,
    onDelete ? h('button.btn.note-del', { type: 'button', onclick: () => onDelete(n), 'aria-label': 'Delete note' }, 'Delete') : null);
}

/** A list of notes. onTap: edit (host phone). onDelete: delete button on each note (host phone only). */
export function notesList(notes, tournament, { onTap = null, onDelete = null, empty = 'No notes yet.' } = {}) {
  if (!notes.length) return h('p.small.muted', empty);
  return h('div.list.notes-list', notes.map((n) => noteItem(n, tournament, onTap, onDelete)));
}

/** Host phone: delete any note (asks first). Resolves true if deleted. */
export async function deleteNote(n) {
  const who = n.author || (n.role === 'Viewer' ? 'a viewer' : 'this phone');
  if (!(await confirmSheet('Delete this note?', `“${n.text.length > 80 ? `${n.text.slice(0, 80)}…` : n.text}” from ${who}. It is removed on every phone following this game.`, { ok: 'Delete', danger: true }))) return false;
  await voidEvent(n);
  toast('Note deleted.');
  return true;
}

/**
 * The notes sheet. opts: {tournament, load: async () => notes, add: async (text, author),
 * edit?: async (note, text), remove?: true (Delete button on each note), authors: [names], author: default name, lockAuthor}
 */
export async function notesSheet(opts) {
  const listBox = h('div');
  const draw = async () => {
    const notes = await opts.load();
    clear(listBox).append(notesList([...notes].reverse(), opts.tournament, {
      onTap: opts.edit ? (n) => editNote(n) : null,
      onDelete: opts.remove ? async (n) => { if (await deleteNote(n)) draw(); } : null,
    }));
  };
  const editNote = async (n) => {
    const r = await sheet('Edit note', (close) => {
      const ta = h('textarea.note-input', { rows: 4, maxlength: NOTE_MAX, value: n.text });
      return [
        h('p.small.muted', [n.author || 'Host phone', noteWhen(n, opts.tournament)].join(' · ')),
        ta,
        h('div.row.between',
          h('button.btn.danger', { type: 'button', onclick: () => close({ action: 'delete' }) }, 'Delete'),
          h('button.btn.primary', { type: 'button', onclick: () => close({ action: 'save', text: ta.value }) }, 'Save')),
      ];
    });
    if (r?.action === 'save' && r.text.trim() && r.text.trim() !== n.text) await opts.edit(n, r.text.trim());
    if (r?.action === 'delete') await deleteNote(n);
    draw();
  };
  await draw();
  const onNotes = () => { if (listBox.isConnected) draw(); };
  window.addEventListener('lax:notes', onNotes);
  await sheet('Game notes', () => {
    const ta = h('textarea.note-input', { rows: 3, maxlength: NOTE_MAX, placeholder: 'Add a note for all coaches…', 'aria-label': 'New note', 'data-noautofocus': '1' });
    const authors = opts.authors || [];
    let author = opts.author || '';
    const who = opts.lockAuthor || !authors.length ? null
      : h('select.note-author', { 'aria-label': 'From', onchange: (e) => { author = e.target.value; writeAuthor(author); }, value: author },
        h('option', { value: '' }, 'From…'), authors.map((a) => h('option', { value: a }, a)));
    const save = h('button.btn.primary', {
      type: 'button',
      onclick: async () => {
        const text = ta.value.trim();
        if (!text) { ta.focus(); return; }
        save.disabled = true;
        try {
          await opts.add(text, author);
          ta.value = '';
          await draw();
        } catch (err) { toast(`Couldn’t save the note: ${err.message || err}`); } finally { save.disabled = false; }
      },
    }, 'Add note');
    return [
      ta,
      h('div.row.between.note-actions', who || h('span.small.muted', author ? `From ${author}` : ''), save),
      h('p.small.muted', 'Notes are shared with every coach following this game (encrypted, like the rest of the game). Dictation from the keyboard works here.'),
      listBox,
    ];
  }, { wide: true });
  window.removeEventListener('lax:notes', onNotes);
}

// ---------------------------------------------------------------- host phone

/** Open the notes for a game on the host phone. */
export async function hostNotes(gameId, { team, tournament }) {
  const game = await dbGet('games', gameId);
  const periods = tournament.formatSettings.periods;
  const load = async () => notesOf(resolveEvents(await getGameEvents(gameId)));
  const authors = (team.coaches || []).map((c) => c.name).filter(Boolean);
  const saved = readAuthor();
  await notesSheet({
    tournament,
    load,
    authors,
    author: authors.includes(saved) ? saved : '',
    add: async (text, author) => {
      const at = nowInGame(resolveEvents(await getGameEvents(gameId)), game, periods);
      await appendEvent(gameId, 'note', { text, author, period: at.period, gameClock: at.gameClock, phase: at.phase });
    },
    edit: (n, text) => amendEvent(n, { text }),
    remove: true,
  });
}

/** How many notes a game has (for button labels). */
export async function noteCount(gameId) {
  return notesOf(resolveEvents(await getGameEvents(gameId))).length;
}
