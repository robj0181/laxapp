// Roster: list, add/edit, default position per format (incl. Goalie), backup-goalie flag, bulk import.
import { h, clear, setHeader, field, segmented, toggle, sheet, confirmSheet, toast } from '../ui.js';
import { getPlayers, savePlayer, deleteRecord, displayName, fullName, playerInUse } from '../data.js';
import { refresh } from '../app.js';

export async function render() {
  setHeader({
    title: 'Roster',
    back: '#/',
    actions: [h('button.icon-btn', { type: 'button', onclick: () => importSheet(), 'aria-label': 'Import players' }, 'Import')],
  });
  const players = await getPlayers();
  const goalies = players.filter(isGoalieCapable).length;

  return h('div',
    h('button.btn.primary.block.big', { type: 'button', onclick: () => editPlayer(null, players) }, '+ Add player'),
    h('h3.section-title', players.length
      ? `${players.length} player${players.length === 1 ? '' : 's'} · ${goalies} goalie-capable`
      : 'No players yet'),
    players.length
      ? h('div.list', players.map((p) => playerRow(p, () => editPlayer(p, players))))
      : h('div.card.empty',
        h('p', 'Add players one at a time, or import a pasted list or CSV file.'),
        h('button.btn', { type: 'button', onclick: () => importSheet() }, 'Import players')),
  );
}

/** A player whose default position is Goalie in either format can always play goalie. */
export function isGoalieCapable(p) {
  return !!p.goalieCapable || p.defaultSixesPos === 'G' || p.defaultFieldPos === 'G';
}

export function positionBadges(p) {
  const primaryG = p.defaultSixesPos === 'G' || p.defaultFieldPos === 'G';
  return h('div.badges',
    h('span.badge', { title: 'Sixes default', class: p.defaultSixesPos === 'G' ? 'g' : '' }, h('span.fmt', '6s'), p.defaultSixesPos),
    h('span.badge', { title: 'Field default', class: p.defaultFieldPos === 'G' ? 'g' : '' }, h('span.fmt', 'F'), p.defaultFieldPos),
    // Backup goalie: a field player who can also play in net.
    !primaryG && p.goalieCapable ? h('span.badge.g', { title: 'Can play goalie' }, 'G') : null);
}

function playerRow(p, onClick) {
  // Big line: the name used on tiles. Small line: full name when it adds something.
  const big = p.nickname ? p.nickname : fullName(p);
  const sub = p.nickname ? fullName(p) : '';
  return h('button.list-item', { type: 'button', onclick: onClick },
    h('span.jersey', p.jersey || '–'),
    h('div.grow', h('div.pname', big), sub && sub !== big ? h('div.psub', sub) : null),
    positionBadges(p));
}

// ---------------------------------------------------------------- Add / edit
async function editPlayer(player, all) {
  const isNew = !player;
  const draft = player
    ? { ...player }
    : { firstName: '', lastName: '', nickname: '', jersey: '', defaultSixesPos: 'A', defaultFieldPos: 'M', goalieCapable: false };

  const result = await sheet(isNew ? 'Add player' : `Edit ${displayName(player)}`, (close) => {
    const first = h('input', { type: 'text', value: draft.firstName, autocomplete: 'off', autocapitalize: 'words', maxlength: 30 });
    const last = h('input', { type: 'text', value: draft.lastName || '', autocomplete: 'off', autocapitalize: 'words', maxlength: 30, 'data-noautofocus': '' });
    const nick = h('input', { type: 'text', value: draft.nickname, autocomplete: 'off', autocapitalize: 'words', maxlength: 30, 'data-noautofocus': '' });
    const jersey = h('input', { type: 'text', inputmode: 'numeric', value: draft.jersey, maxlength: 3, autocomplete: 'off' });
    const msg = h('div');
    const submit = (addAnother) => {
      draft.firstName = first.value.trim();
      draft.lastName = last.value.trim();
      // A primary goalie is always goalie-capable.
      if (draft.defaultSixesPos === 'G' || draft.defaultFieldPos === 'G') draft.goalieCapable = true;
      draft.nickname = nick.value.trim();
      draft.jersey = jersey.value.trim().replace(/^#/, '');
      clear(msg);
      if (!draft.firstName) { msg.append(h('div.errbox', 'First name is required.')); first.focus(); return; }
      if (draft.jersey && !/^\d{1,3}$/.test(draft.jersey)) { msg.append(h('div.errbox', 'Jersey number should be digits only.')); jersey.focus(); return; }
      close(addAnother ? 'saveAnother' : 'save');
    };
    return [
      h('div.grid2',
        field('First name', first),
        field('Last name', last)),
      h('div.grid2',
        field('Jersey #', jersey),
        field('Nickname', nick)),
      h('p.small.muted', { style: { margin: 0 } }, 'Tiles show the nickname if there is one, otherwise the first name.'),
      field('Default position: sixes', segmented([{ value: 'A', label: 'Attack' }, { value: 'D', label: 'Defense' }, { value: 'G', label: 'Goalie' }],
        draft.defaultSixesPos, (v) => { draft.defaultSixesPos = v; }, { name: 'Sixes position' })),
      field('Default position: field', segmented([{ value: 'A', label: 'Attack' }, { value: 'M', label: 'Mid' }, { value: 'D', label: 'Defense' }, { value: 'G', label: 'Goalie' }],
        draft.defaultFieldPos, (v) => { draft.defaultFieldPos = v; }, { name: 'Field position' })),
      toggle('Can also play goalie', draft.goalieCapable, (v) => { draft.goalieCapable = v; }),
      h('p.small.muted', { style: { margin: 0 } }, 'These are defaults only. Changing a player’s position for one game, including to or from goalie, is done in that game’s setup and never changes the roster. Flex is also set per game.'),
      msg,
      h('div.row.between',
        isNew ? h('button.btn', { type: 'button', onclick: () => submit(true) }, 'Save + add another')
          : h('button.btn.danger', { type: 'button', onclick: () => close('delete') }, 'Delete'),
        h('button.btn.primary', { type: 'button', onclick: () => submit(false) }, 'Save')),
    ];
  });

  if (result === 'save' || result === 'saveAnother') {
    const dup = draft.jersey && all.find((p) => p.id !== draft.id && p.jersey === draft.jersey);
    await savePlayer(draft);
    if (dup) toast(`Note: #${draft.jersey} is also ${displayName(dup)}.`, { ms: 5000 });
    else toast(`${displayName(draft)} saved.`);
    await refresh();
    if (result === 'saveAnother') editPlayer(null, await getPlayers());
  } else if (result === 'delete') {
    if (await playerInUse(player.id)) {
      toast(`${displayName(player)} is in a game plan or game log, so they can’t be deleted. Mark them unavailable per game instead.`, { ms: 7000 });
      return;
    }
    if (await confirmSheet('Delete player?', `Delete ${displayName(player)} from the roster?`, { ok: 'Delete', danger: true })) {
      await deleteRecord('players', player.id);
      toast('Player deleted.');
      await refresh();
    }
  }
}

// ---------------------------------------------------------------- Bulk import
const HEADER_ALIASES = {
  jersey: ['jersey', '#', 'no', 'no.', 'num', 'number', 'jersey #', 'jersey number'],
  firstName: ['first', 'first name', 'firstname', 'name', 'player'],
  lastName: ['last', 'last name', 'lastname', 'surname'],
  nickname: ['nickname', 'nick', 'goes by'],
  sixes: ['sixes', 'sixes pos', 'sixes position', '6s', 'sixes default'],
  field: ['field', 'field pos', 'field position', 'field default'],
  goalie: ['goalie', 'g', 'goalie-capable', 'goalie capable', 'gk'],
};
const DEFAULT_ORDER = ['jersey', 'firstName', 'lastName', 'nickname', 'sixes', 'field', 'goalie'];

function splitLine(line) {
  // CSV with quotes, or tab-separated.
  if (line.includes('\t')) return line.split('\t').map((s) => s.trim());
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',' || ch === ';') { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function normPos(v, allowed) {
  const s = String(v || '').trim().toUpperCase();
  if (!s) return '';
  const map = { ATTACK: 'A', ATT: 'A', A: 'A', MIDFIELD: 'M', MID: 'M', MIDDIE: 'M', M: 'M', DEFENSE: 'D', DEFENCE: 'D', DEF: 'D', D: 'D', GOALIE: 'G', GOALKEEPER: 'G', GK: 'G', G: 'G' };
  const p = map[s];
  return p && allowed.includes(p) ? p : '?';
}

function yes(v) {
  return /^(y|yes|true|1|g|goalie|x)$/i.test(String(v || '').trim());
}

/** Parse pasted text or a CSV file into player drafts with per-row problems. */
export function parseRoster(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^,+$/.test(l));
  if (!lines.length) return [];
  const delimited = lines.some((l) => /[,\t;]/.test(l));
  let order = DEFAULT_ORDER;
  let start = 0;
  if (delimited) {
    const head = splitLine(lines[0]).map((c) => c.toLowerCase());
    const mapped = head.map((c) => Object.keys(HEADER_ALIASES).find((k) => HEADER_ALIASES[k].includes(c)) || null);
    if (mapped.filter(Boolean).length >= 2 || mapped.includes('firstName')) { order = mapped; start = 1; }
  }
  const rows = [];
  for (const line of lines.slice(start)) {
    const rec = {};
    if (delimited) {
      splitLine(line).forEach((v, i) => { if (order[i]) rec[order[i]] = v; });
    } else {
      // Simple list: "12 Ava", "#12 Ava", "Ava 12" or just "Ava".
      let m;
      let name = line;
      if ((m = /^#?(\d{1,3})[\s.)-]+(.+)$/.exec(line))) { rec.jersey = m[1]; name = m[2]; }
      else if ((m = /^(.+?)\s+#?(\d{1,3})$/.exec(line))) { name = m[1]; rec.jersey = m[2]; }
      // "Ava Smith" -> first Ava, last Smith (everything after the first word).
      const parts = name.trim().split(/\s+/);
      rec.firstName = parts[0];
      rec.lastName = parts.slice(1).join(' ');
    }
    const problems = [];
    const jersey = String(rec.jersey || '').replace(/^#/, '').trim();
    if (jersey && !/^\d{1,3}$/.test(jersey)) problems.push('jersey not a number');
    const firstName = String(rec.firstName || '').trim();
    if (!firstName) problems.push('no name');
    let sixes = normPos(rec.sixes, ['A', 'D', 'G']);
    let fieldPos = normPos(rec.field, ['A', 'M', 'D', 'G']);
    if (sixes === '?') { problems.push('sixes position must be A, D or G'); sixes = ''; }
    if (fieldPos === '?') { problems.push('field position must be A, M, D or G'); fieldPos = ''; }
    // Fill a missing position from the other format where it makes sense.
    if (!sixes) sixes = fieldPos === 'D' || fieldPos === 'G' ? fieldPos : 'A';
    if (!fieldPos) fieldPos = rec.sixes ? sixes : 'M';
    rows.push({
      player: {
        firstName,
        lastName: String(rec.lastName || '').trim(),
        nickname: String(rec.nickname || '').trim(),
        jersey: /^\d{1,3}$/.test(jersey) ? jersey : '',
        defaultSixesPos: sixes,
        defaultFieldPos: fieldPos,
        goalieCapable: yes(rec.goalie) || sixes === 'G' || fieldPos === 'G',
      },
      problems,
      source: line,
    });
  }
  return rows;
}

async function importSheet() {
  const existing = await getPlayers();
  const result = await sheet('Import players', (close) => {
    const text = h('textarea', {
      placeholder: 'Paste one player per line, e.g.\n12 Ava Smith\n7 Mia Jones\n\nor CSV with a header:\njersey,first name,last name,nickname,sixes,field,goalie\n12,Ava,Smith,,A,M,\n3,Jo,Lee,JoJo,G,G,',
      autocapitalize: 'off', autocorrect: 'off', spellcheck: false,
    });
    const fileInput = h('input', {
      type: 'file', accept: '.csv,text/csv,text/plain', hidden: true,
      onchange: async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) { text.value = await f.text(); preview(); } },
    });
    const out = h('div');
    let parsed = [];
    const preview = () => {
      parsed = parseRoster(text.value);
      clear(out);
      if (!parsed.length) return;
      const key = (p) => `${p.jersey}|${p.firstName.toLowerCase()}|${(p.lastName || '').toLowerCase()}`;
      const have = new Set(existing.map(key));
      for (const r of parsed) if (have.has(key(r.player))) r.duplicate = true;
      const good = parsed.filter((r) => !r.problems.includes('no name') && !r.duplicate);
      out.append(
        h('div.table-wrap', h('table',
          h('thead', h('tr', ['#', 'First', 'Last', 'Nick', '6s', 'F', 'G', ''].map((c) => h('th', c)))),
          h('tbody', parsed.map((r) => h('tr', { class: r.problems.includes('no name') ? 'bad' : '' },
            h('td', r.player.jersey), h('td', r.player.firstName), h('td', r.player.lastName), h('td', r.player.nickname),
            h('td', r.player.defaultSixesPos), h('td', r.player.defaultFieldPos), h('td', r.player.goalieCapable ? 'G' : ''),
            h('td.small', r.duplicate ? 'already on roster' : r.problems.join('; '))))))),
        h('p.small.muted', 'Missing positions are filled in (sixes A, field M) and can be changed per player afterwards. G in a position column makes Goalie that player’s default.'),
        h('button.btn.primary.block', {
          type: 'button', disabled: !good.length,
          onclick: () => close(good.map((r) => r.player)),
        }, good.length ? `Add ${good.length} player${good.length === 1 ? '' : 's'}` : 'Nothing to add'),
      );
    };
    text.addEventListener('input', preview);
    return [
      text,
      h('div.row',
        h('button.btn', { type: 'button', onclick: () => fileInput.click() }, 'Choose CSV file…'),
        fileInput),
      out,
    ];
  }, { wide: true });

  if (Array.isArray(result) && result.length) {
    for (const p of result) await savePlayer(p);
    toast(`Added ${result.length} player${result.length === 1 ? '' : 's'}.`);
    await refresh();
  }
}
