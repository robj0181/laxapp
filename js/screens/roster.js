// Roster: list, add/edit, default position per format, goalie-capable, bulk import.
import { h, clear, setHeader, field, segmented, toggle, sheet, confirmSheet, toast } from '../ui.js';
import { getPlayers, savePlayer, deleteRecord, displayName, playerInUse } from '../data.js';
import { refresh } from '../app.js';

export async function render() {
  setHeader({
    title: 'Roster',
    back: '#/',
    actions: [h('button.icon-btn', { type: 'button', onclick: () => importSheet(), 'aria-label': 'Import players' }, 'Import')],
  });
  const players = await getPlayers();
  const goalies = players.filter((p) => p.goalieCapable).length;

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

export function positionBadges(p) {
  return h('div.badges',
    h('span.badge', { title: 'Sixes default' }, h('span.fmt', '6s'), p.defaultSixesPos),
    h('span.badge', { title: 'Field default' }, h('span.fmt', 'F'), p.defaultFieldPos),
    p.goalieCapable ? h('span.badge.g', { title: 'Goalie-capable' }, 'G') : null);
}

function playerRow(p, onClick) {
  const sub = [p.nickname && p.firstName && p.nickname !== p.firstName ? p.firstName : null].filter(Boolean).join(' · ');
  return h('button.list-item', { type: 'button', onclick: onClick },
    h('span.jersey', p.jersey || '–'),
    h('div.grow', h('div.pname', displayName(p)), sub ? h('div.psub', sub) : null),
    positionBadges(p));
}

// ---------------------------------------------------------------- Add / edit
async function editPlayer(player, all) {
  const isNew = !player;
  const draft = player
    ? { ...player }
    : { firstName: '', nickname: '', jersey: '', defaultSixesPos: 'A', defaultFieldPos: 'M', goalieCapable: false };

  const result = await sheet(isNew ? 'Add player' : `Edit ${displayName(player)}`, (close) => {
    const first = h('input', { type: 'text', value: draft.firstName, autocomplete: 'off', autocapitalize: 'words', maxlength: 30 });
    const nick = h('input', { type: 'text', value: draft.nickname, autocomplete: 'off', autocapitalize: 'words', maxlength: 30, 'data-noautofocus': '' });
    const jersey = h('input', { type: 'text', inputmode: 'numeric', value: draft.jersey, maxlength: 3, autocomplete: 'off' });
    const msg = h('div');
    const submit = (addAnother) => {
      draft.firstName = first.value.trim();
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
        field('Jersey #', jersey)),
      field('Nickname (optional)', nick, 'Shown on tiles instead of the first name.'),
      field('Default position: sixes', segmented([{ value: 'A', label: 'Attack' }, { value: 'D', label: 'Defense' }],
        draft.defaultSixesPos, (v) => { draft.defaultSixesPos = v; }, { name: 'Sixes position' })),
      field('Default position: field', segmented([{ value: 'A', label: 'Attack' }, { value: 'M', label: 'Midfield' }, { value: 'D', label: 'Defense' }],
        draft.defaultFieldPos, (v) => { draft.defaultFieldPos = v; }, { name: 'Field position' })),
      toggle('Can play goalie', draft.goalieCapable, (v) => { draft.goalieCapable = v; }),
      h('p.small.muted', { style: { margin: 0 } }, 'Flex is set per game, not here.'),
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
  nickname: ['nickname', 'nick', 'goes by'],
  sixes: ['sixes', 'sixes pos', 'sixes position', '6s', 'sixes default'],
  field: ['field', 'field pos', 'field position', 'field default'],
  goalie: ['goalie', 'g', 'goalie-capable', 'goalie capable', 'gk'],
};
const DEFAULT_ORDER = ['jersey', 'firstName', 'nickname', 'sixes', 'field', 'goalie'];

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
  const map = { ATTACK: 'A', ATT: 'A', A: 'A', MIDFIELD: 'M', MID: 'M', MIDDIE: 'M', M: 'M', DEFENSE: 'D', DEFENCE: 'D', DEF: 'D', D: 'D' };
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
      if ((m = /^#?(\d{1,3})[\s.)-]+(.+)$/.exec(line))) { rec.jersey = m[1]; rec.firstName = m[2]; }
      else if ((m = /^(.+?)\s+#?(\d{1,3})$/.exec(line))) { rec.firstName = m[1]; rec.jersey = m[2]; }
      else rec.firstName = line;
    }
    const problems = [];
    const jersey = String(rec.jersey || '').replace(/^#/, '').trim();
    if (jersey && !/^\d{1,3}$/.test(jersey)) problems.push('jersey not a number');
    const firstName = String(rec.firstName || '').trim();
    if (!firstName) problems.push('no name');
    let sixes = normPos(rec.sixes, ['A', 'D']);
    let fieldPos = normPos(rec.field, ['A', 'M', 'D']);
    if (sixes === '?') { problems.push('sixes position must be A or D'); sixes = ''; }
    if (fieldPos === '?') { problems.push('field position must be A, M or D'); fieldPos = ''; }
    // Fill a missing position from the other format where it makes sense.
    if (!sixes) sixes = fieldPos === 'D' ? 'D' : 'A';
    if (!fieldPos) fieldPos = rec.sixes ? sixes : 'M';
    rows.push({
      player: {
        firstName,
        nickname: String(rec.nickname || '').trim(),
        jersey: /^\d{1,3}$/.test(jersey) ? jersey : '',
        defaultSixesPos: sixes,
        defaultFieldPos: fieldPos,
        goalieCapable: yes(rec.goalie),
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
      placeholder: 'Paste one player per line, e.g.\n12 Ava\n7 Mia\n\nor CSV with a header:\njersey,first name,nickname,sixes,field,goalie\n12,Ava,,A,M,\n3,Jo,JoJo,D,D,yes',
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
      const key = (p) => `${p.jersey}|${p.firstName.toLowerCase()}`;
      const have = new Set(existing.map(key));
      for (const r of parsed) if (have.has(key(r.player))) r.duplicate = true;
      const good = parsed.filter((r) => !r.problems.includes('no name') && !r.duplicate);
      out.append(
        h('div.table-wrap', h('table',
          h('thead', h('tr', ['#', 'Name', 'Nick', '6s', 'F', 'G', ''].map((c) => h('th', c)))),
          h('tbody', parsed.map((r) => h('tr', { class: r.problems.includes('no name') ? 'bad' : '' },
            h('td', r.player.jersey), h('td', r.player.firstName), h('td', r.player.nickname),
            h('td', r.player.defaultSixesPos), h('td', r.player.defaultFieldPos), h('td', r.player.goalieCapable ? 'G' : ''),
            h('td.small', r.duplicate ? 'already on roster' : r.problems.join('; '))))))),
        h('p.small.muted', 'Missing positions are filled in (sixes A, field M) and can be changed per player afterwards.'),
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
