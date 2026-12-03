// Settings: team name, logo, colors, display modes, coaches, defaults, backup.
import { h, setHeader, field, segmented, toggle, sheet, confirmSheet, toast } from '../ui.js';
import { saveTeam } from '../data.js';
import { applyTheme, contrastWarnings } from '../theme.js';
import { COLOR_PRESETS, FORMATS, KEY_PLAYS, ROLES } from '../defaults.js';
import { mmss, parseMmss, formatDateTime } from '../format.js';
import { getMeta, setMeta } from '../db.js';
import { getDeviceId, setMyCoachCache } from '../events.js';
import { shareBackup, readBackupFile, restoreBackup } from '../backup.js';
import { uuid } from '../ids.js';
import { refresh, APP_VERSION, appState } from '../app.js';
import { coachRoles, toggleRole } from '../roles.js';
import { syncConfigured, listShares, deleteShare, syncStatus } from '../share.js';

let editingFormat = 'sixes'; // which format preset is open (kept across re-renders)

export async function render({ team }) {
  setHeader({ title: 'Settings', back: '#/' });

  const save = async (rerender = false) => {
    await saveTeam(team);
    applyTheme(team);
    if (rerender) await refresh();
  };

  const [lastBackupAt, persisted, deviceId, myCoachId] = await Promise.all([
    getMeta('lastBackupAt'), getMeta('persisted'), getDeviceId(), getMeta('myCoachId', null),
  ]);

  return h('div',
    teamSection(team, save),
    colorSection(team, save),
    coachSection(team, save),
    thisPhoneSection(team, myCoachId),
    formatSection(team, save),
    timeSection(team, save),
    keyPlaySection(team, save),
    backupSection(lastBackupAt, persisted),
    await multiPhoneSection(),
    h('p.small.muted.center', { style: { marginTop: '24px' } },
      `Version ${APP_VERSION} · Device ${deviceId.slice(0, 8)}`,
      appState.updateReady ? [' · ', h('button.btn', { type: 'button', onclick: appState.updateReady }, 'Install update')] : null),
  );
}

// ---------------------------------------------------------------- Team
function teamSection(team, save) {
  const nameInput = h('input', {
    type: 'text', value: team.name, autocomplete: 'off', maxlength: 40,
    onchange: async (e) => { team.name = e.target.value.trim() || 'My Team'; await save(true); },
  });
  const fileInput = h('input', {
    type: 'file', accept: 'image/*', hidden: true,
    onchange: async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        team.logo = await resizeImage(file, 256);
        await save(true);
        toast('Logo saved.');
      } catch {
        toast('That image couldn’t be read. Try a PNG or JPEG.');
      }
    },
  });
  return [
    h('h3.section-title', 'Team'),
    h('div.card.stack',
      field('Team name', nameInput, 'Shown in the header, on reports and on shared summaries.'),
      h('div.field',
        h('span.field-label', 'Logo'),
        h('div.row',
          team.logo ? h('img.logo-preview', { src: team.logo, alt: 'Team logo' }) : h('div.logo-preview'),
          h('button.btn', { type: 'button', onclick: () => fileInput.click() }, team.logo ? 'Change' : 'Upload'),
          team.logo ? h('button.btn', { type: 'button', onclick: async () => { team.logo = null; await save(true); } }, 'Remove') : null,
          fileInput),
        h('span.hint', 'Shown inside the app and on reports. A home-screen web app can’t change its own icon.')),
    ),
  ];
}

/** Scale an image so its longest side is at most max px; returns a PNG data URL. */
async function resizeImage(file, max) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const hgt = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hgt;
    canvas.getContext('2d').drawImage(img, 0, 0, w, hgt);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------- Colors
function colorSection(team, save) {
  const warnings = contrastWarnings(team);
  const colorInput = (key) => h('input', {
    type: 'color', value: team[key],
    oninput: (e) => { team[key] = e.target.value; applyTheme(team); },
    onchange: async (e) => { team[key] = e.target.value; await save(true); },
  });
  return [
    h('h3.section-title', 'Colors and display'),
    h('div.card.stack',
      h('div.swatches', COLOR_PRESETS.map((p) => h('button.swatch', {
        type: 'button',
        class: p.primary === team.primary && p.accent === team.accent ? 'on' : '',
        onclick: async () => { team.primary = p.primary; team.accent = p.accent; await save(true); },
      }, h('i', { style: { background: `linear-gradient(135deg, ${p.primary} 60%, ${p.accent} 60%)` } }), p.name))),
      h('div.grid2',
        field('Primary', colorInput('primary')),
        field('Accent', colorInput('accent'))),
      warnings.length ? h('div.warnbox', warnings.map((w) => h('div', w))) : null,
      h('div.field',
        h('span.field-label', 'Status colors (fixed so they keep their meaning)'),
        h('div.status-strip',
          h('span', { style: { background: 'var(--ok)' } }, 'Fresh'),
          h('span', { style: { background: 'var(--warn)' } }, 'Window / Behind'),
          h('span', { style: { background: 'var(--bad)' } }, 'Overdue / Well behind'))),
      toggle('Dark mode', team.dark, async (v) => { team.dark = v; await save(true); }),
      toggle('High contrast (for sun)', team.highContrast, async (v) => { team.highContrast = v; await save(true); }),
    ),
  ];
}

// ---------------------------------------------------------------- Coaches
function coachSection(team, save) {
  const edit = async (coach) => {
    const isNew = !coach;
    const draft = coach ? { ...coach, defaultRoles: coachRoles(coach) } : { id: uuid(), name: '', defaultRoles: ['Subs'] };
    delete draft.defaultRole; // single role from the first build
    const result = await sheet(isNew ? 'Add coach' : 'Edit coach', (close) => {
      const name = h('input', { type: 'text', value: draft.name, placeholder: 'e.g. Coach Rob', autocomplete: 'off', maxlength: 30 });
      return [
        field('Name', name),
        field('Default roles', roleChips(draft),
          'A coach can hold several roles, e.g. Subs + Clock. These are the defaults; each game’s setup can change them for that game. On one phone, that phone holds every role.'),
        h('div.row.between',
          isNew ? h('span') : h('button.btn.danger', { type: 'button', onclick: () => close('delete') }, 'Delete'),
          h('div.row',
            h('button.btn', { type: 'button', onclick: () => close() }, 'Cancel'),
            h('button.btn.primary', {
              type: 'button',
              onclick: () => {
                draft.name = name.value.trim();
                if (!draft.name) { name.focus(); return; }
                if (!draft.defaultRoles.length) { toast('Pick at least one role.'); return; }
                close('save');
              },
            }, 'Save'))),
      ];
    });
    if (result === 'save') {
      team.coaches = isNew ? [...team.coaches, draft] : team.coaches.map((c) => (c.id === draft.id ? draft : c));
      await save(true);
    } else if (result === 'delete') {
      if (await confirmSheet('Delete coach?', `Remove ${coach.name} from the coach list?`, { ok: 'Delete', danger: true })) {
        team.coaches = team.coaches.filter((c) => c.id !== coach.id);
        await save(true);
      }
    }
  };
  return [
    h('h3.section-title', 'Coaches'),
    team.coaches.length
      ? h('div.list', team.coaches.map((c) => h('button.list-item', { type: 'button', onclick: () => edit(c) },
        h('div.grow', h('div.pname', c.name)),
        h('span.chip', coachRoles(c).join(' + ') || 'No role'))))
      : null,
    h('button.btn.block', { type: 'button', style: { marginTop: '10px' }, onclick: () => edit(null) }, '+ Add coach'),
  ];
}

export { coachRoles } from '../roles.js';

/** Multi-select role buttons. Viewer is read-only, so it can't be combined with the others. */
function roleChips(draft) {
  const wrap = h('div.role-chips', { role: 'group', 'aria-label': 'Default roles' });
  const draw = () => {
    wrap.replaceChildren(...ROLES.map((r) => {
      const on = draft.defaultRoles.includes(r);
      return h('button.role-chip', {
        type: 'button', class: on ? 'on' : '', 'aria-pressed': String(on),
        onclick: () => {
          draft.defaultRoles = toggleRole(draft.defaultRoles, r);
          draw();
        },
      }, on ? `✓ ${r}` : r);
    }));
  };
  draw();
  return wrap;
}

// ---------------------------------------------------------------- Format presets
function formatSection(team, save) {
  const f = team.defaults.formats[editingFormat];
  const num = (key, { min, max }) => h('input', {
    type: 'text', inputmode: 'numeric', value: String(f[key]),
    onchange: async (e) => {
      const v = Math.round(+e.target.value);
      if (!Number.isFinite(v) || v < min || v > max) { e.target.value = String(f[key]); toast(`Enter a number from ${min} to ${max}.`); return; }
      f[key] = v;
      await save();
    },
  });
  const time = (key, { min = 1, max = 60 * 60 } = {}) => h('input', {
    type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(f[key]),
    onchange: async (e) => {
      const v = parseMmss(e.target.value);
      if (!Number.isFinite(v) || v < min || v > max) { e.target.value = mmss(f[key]); toast('Enter a time like 17:00.'); return; }
      f[key] = v;
      e.target.value = mmss(v);
      await save();
    },
  });
  const periodName = FORMATS[editingFormat].periodName.toLowerCase();
  return [
    h('h3.section-title', 'Format presets'),
    h('div.card.stack',
      h('p.small.muted', { style: { margin: 0 } }, 'Starting values for new tournaments. Each tournament can still change them.'),
      segmented([{ value: 'sixes', label: 'Sixes' }, { value: 'field', label: 'Field' }], editingFormat,
        (v) => { editingFormat = v; refresh(); }, { name: 'Format' }),
      h('div.grid2',
        field('Players on field (incl. goalie)', num('playersOnField', { min: 3, max: 12 })),
        field('Number of periods', num('periods', { min: 1, max: 6 }))),
      field(`Length of each ${periodName}`, time('periodLengthSec', { min: 60 })),
      field('Clock', segmented([{ value: 'running', label: 'Running' }, { value: 'stop', label: 'Stop-clock' }], f.clockMode,
        async (v) => { f.clockMode = v; await save(); }, { name: 'Clock mode' })),
      toggle('Shot clock panel', f.shotClockOn, async (v) => { f.shotClockOn = v; await save(true); }),
      f.shotClockOn ? field('Shot clock length', time('shotClockSec', { min: 5, max: 180 })) : null,
      field('Restart stat', segmented([{ value: 'Faceoff', label: 'Faceoff' }, { value: 'Draw', label: 'Draw (girls’ field)' }], f.restartLabel,
        async (v) => { f.restartLabel = v; await save(); }, { name: 'Restart stat' })),
    ),
  ];
}

// ---------------------------------------------------------------- Flags and rotation window
function timeSection(team, save) {
  const flags = team.defaults.flags;
  const rot = team.defaults.rotation;
  const pct = (obj, key, { min, max }, after) => h('input', {
    type: 'text', inputmode: 'numeric', value: String(obj[key]),
    onchange: async (e) => {
      const v = Math.round(+e.target.value);
      if (!Number.isFinite(v) || v < min || v > max) { e.target.value = String(obj[key]); toast(`Enter a number from ${min} to ${max}.`); return; }
      obj[key] = v;
      if (after) after();
      await save(true);
    },
  });
  const time = (obj, key, check) => h('input', {
    type: 'text', inputmode: 'numeric', 'data-time': '1', value: mmss(obj[key]),
    onchange: async (e) => {
      const v = parseMmss(e.target.value);
      const err = !Number.isFinite(v) ? 'Enter a time like 3:00.' : check ? check(v) : null;
      if (err) { e.target.value = mmss(obj[key]); toast(err); return; }
      obj[key] = v;
      await save(true);
    },
  });
  return [
    h('h3.section-title', 'Playing time'),
    h('div.card.stack',
      h('div.grid2',
        field('Behind at or below (% of par)', pct(flags, 'behindPct', { min: 50, max: 99 }, () => {
          flags.aheadPct = 200 - flags.behindPct; // the Ahead rule mirrors the Behind rule
          if (flags.wellBehindPct >= flags.behindPct) flags.wellBehindPct = flags.behindPct - 10;
        })),
        field('Well behind at or below (%)', pct(flags, 'wellBehindPct', { min: 10, max: Math.max(10, flags.behindPct - 1) }))),
      h('p.small.muted', { style: { margin: 0 } },
        `Ahead (small gray text only) at or above ${flags.aheadPct}% of par, mirroring the Behind rule.`),
      field('Flags stay off until (game time)', time(flags, 'offUntilSec', (v) => (v > 30 * 60 ? 'Keep this under 30:00.' : null))),
      field('Pop-up alert when this much is left in a period (0:00 = off)', time(team.defaults.alerts, 'periodLeftSec', (v) => (v > 10 * 60 ? 'Keep this under 10:00.' : null))),
      toggle('Vibrate with the alert', team.defaults.alerts.vibrate, async (v) => { team.defaults.alerts.vibrate = v; await save(); }),
      h('p.small.muted', { style: { margin: 0 } }, 'Vibration works on Android phones. iPhone web apps can’t vibrate; the app tries a short haptic tap there, but count on the pop-up.'),
      h('div.grid2',
        field('Shift turns amber at', time(rot, 'amberSec', (v) => (v < 30 || v >= rot.redSec ? 'Amber must be at least 0:30 and before red.' : null))),
        field('Shift turns red at', time(rot, 'redSec', (v) => (v <= rot.amberSec ? 'Red must come after amber.' : null)))),
    ),
  ];
}

// ---------------------------------------------------------------- Key-play buttons
function keyPlaySection(team, save) {
  const d = team.defaults;
  const shown = new Set(d.keyPlays);
  const addCustom = async () => {
    const label = await sheet('Add a custom play', (close) => {
      const input = h('input', { type: 'text', placeholder: 'e.g. Clear', maxlength: 20, autocomplete: 'off' });
      return [
        field('Button label', input, 'Logged like the other plays: tap the play, then the player.'),
        h('div.row.end',
          h('button.btn', { type: 'button', onclick: () => close() }, 'Cancel'),
          h('button.btn.primary', { type: 'button', onclick: () => { if (input.value.trim()) close(input.value.trim()); } }, 'Add')),
      ];
    });
    if (label) {
      const id = `custom:${uuid().slice(0, 8)}`;
      d.customPlays = [...d.customPlays, { id, label }];
      d.keyPlays = [...d.keyPlays, id];
      await save(true);
    }
  };
  const setShown = async (id, on) => {
    d.keyPlays = on ? [...new Set([...d.keyPlays, id])] : d.keyPlays.filter((k) => k !== id);
    await save();
  };
  return [
    h('h3.section-title', 'Key-play buttons'),
    h('div.card',
      h('p.small.muted', { style: { marginTop: 0 } }, 'Goal, assist and opponent goal are always on. FO buttons read “Draw” when a tournament uses the Draw restart.'),
      KEY_PLAYS.map((k) => toggle(k.label, shown.has(k.id), (v) => setShown(k.id, v))),
      d.customPlays.map((c) => h('div.row',
        h('div.grow', toggle(c.label, shown.has(c.id), (v) => setShown(c.id, v))),
        h('button.icon-btn', {
          type: 'button', 'aria-label': `Remove ${c.label}`,
          onclick: async () => {
            if (!(await confirmSheet('Remove play?', `Remove the “${c.label}” button? Plays already logged keep their label.`, { ok: 'Remove', danger: true }))) return;
            d.customPlays = d.customPlays.filter((x) => x.id !== c.id);
            d.keyPlays = d.keyPlays.filter((x) => x !== c.id);
            await save(true);
          },
        }, '✕'))),
      h('button.btn.block', { type: 'button', style: { marginTop: '10px' }, onclick: addCustom }, '+ Add custom play'),
    ),
  ];
}

// ---------------------------------------------------------------- Backup
function backupSection(lastBackupAt, persisted) {
  const fileInput = h('input', {
    type: 'file', accept: 'application/json,.json', hidden: true,
    onchange: async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      let data;
      try {
        data = await readBackupFile(file);
      } catch (err) {
        toast(err.message, { ms: 6000 });
        return;
      }
      const c = data.counts || {};
      const ok = await confirmSheet('Replace all data?',
        `This backup is from ${formatDateTime(Date.parse(data.exportedAt))} and has ${c.players ?? 0} players, ` +
        `${c.tournaments ?? 0} tournaments and ${c.games ?? 0} games. Everything on this phone will be replaced by it.`,
        { ok: 'Replace', danger: true });
      if (!ok) return;
      try {
        await restoreBackup(data);
        // Restart if sharing came back, so the restored cloud sign-in is used.
        if ((data.stores.meta || []).some((row) => row.key.startsWith('share:'))) { location.reload(); return; }
        toast('Backup restored.');
        await refresh();
      } catch (err) {
        toast(`Restore failed; nothing was changed. (${err.message || err})`, { ms: 8000 });
      }
    },
  });
  return [
    h('h3.section-title', 'Backup and restore'),
    h('div.card.stack',
      h('div.row.between', h('span', 'Last backup'), h('strong', formatDateTime(lastBackupAt))),
      h('button.btn.primary.block', {
        type: 'button',
        onclick: async () => {
          try {
            if (await shareBackup()) { toast('Backup ready. Choose “Save to Files” → iCloud Drive.'); await refresh(); }
          } catch (err) {
            toast(`Backup failed: ${err.message || err}`, { ms: 6000 });
          }
        },
      }, 'Back up now'),
      h('button.btn.block', { type: 'button', onclick: () => fileInput.click() }, 'Import a backup…'),
      fileInput,
      h('p.small.muted', { style: { margin: 0 } },
        persisted
          ? 'This phone has agreed to keep the app’s data (persistent storage is on).'
          : 'This browser hasn’t confirmed persistent storage, so back up after every game. Opening from the home-screen icon helps.'),
    ),
  ];
}

// ---------------------------------------------------------------- Multi-phone (Stage 2)
async function multiPhoneSection() {
  const configured = syncConfigured();
  const shares = configured ? await listShares() : [];
  const auth = await getMeta('cloudAuth', null);
  const live = shares;
  const waiting = live.reduce((n, s) => n + (syncStatus(s.tournamentId)?.pending || 0), 0);
  return h('div',
    h('h3.section-title', 'Multi-phone'),
    h('div.card.stack',
      configured
        ? h('p.small', 'Coaches’ phones can follow a season or tournament live: open it and tap Share. Game events are encrypted on this phone before upload; players’ names travel only in the QR code. Share once: the cloud copy stays until 7 days after the season or tournament ends.')
        : h('p.small', 'Not set up. Multi-phone sync needs the Firebase settings added to the app (a one-time setup). Everything else works on this phone alone.'),
      configured ? h('div.small.muted', [
        `Shared seasons and tournaments: ${live.length}`,
        waiting ? `${waiting} update${waiting === 1 ? '' : 's'} waiting to upload` : null,
        auth ? `This phone’s anonymous id: ${auth.uid.slice(0, 8)}…` : 'Not signed in yet (happens on first share).',
      ].filter(Boolean).join(' · ')) : null,
      shares.length ? h('button.btn.danger.block', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmSheet('Delete all cloud copies?', `Removes ${shares.length} shared season${shares.length === 1 ? '' : 's'} or tournament${shares.length === 1 ? '' : 's'} from the cloud. Viewer phones keep what they have; this phone keeps everything.`, { ok: 'Delete all', danger: true }))) return;
          let failed = 0;
          for (const s of shares) { try { await deleteShare(s.tournamentId); } catch { failed++; } }
          toast(failed ? `${failed} couldn’t be deleted (no signal?). Try again later.` : 'All cloud copies deleted.');
          refresh();
        },
      }, 'Delete all cloud copies') : null),
  );
}

// ---------------------------------------------------------------- This phone is (Stage 3)
function thisPhoneSection(team, myCoachId) {
  if (!team.coaches.length) return null;
  return [
    h('h3.section-title', 'This phone is'),
    h('div.card.stack',
      h('select.note-author', {
        'aria-label': 'This phone belongs to',
        value: myCoachId || '',
        onchange: async (e) => {
          await setMeta('myCoachId', e.target.value || null);
          setMyCoachCache(e.target.value || null);
          toast(e.target.value ? 'Saved.' : 'Cleared.');
        },
      }, h('option', { value: '' }, 'Pick your name…'), team.coaches.map((c) => h('option', { value: c.id }, c.name))),
      h('p.small.muted', 'When you share a season or tournament, this phone shows the controls for your roles in each game (Game setup → Coaches for this game). Roles nobody else is covering stay on this phone.')),
  ];
}
