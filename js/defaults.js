// Format presets, slots and default settings, all taken from the spec.

export const FORMATS = {
  sixes: {
    label: 'Sixes',
    playersOnField: 6,          // 5 + goalie
    periods: 2,
    periodLengthSec: 17 * 60,
    periodName: 'Half',
    clockMode: 'running',
    shotClockOn: true,          // shown on the Game screen by default (Dec 3)
    shotClockSec: 30,
    restartLabel: 'Faceoff',
    positions: ['A', 'D', 'G'], // + Flex per game
  },
  field: {
    label: 'Field',
    playersOnField: 10,         // 9 + goalie
    periods: 4,
    periodLengthSec: 10 * 60,
    periodName: 'Quarter',
    clockMode: 'running',
    shotClockOn: true,          // shown by default in both formats (Dec 3)
    shotClockSec: 60,
    restartLabel: 'Faceoff',    // or 'Draw' for girls' field
    positions: ['A', 'M', 'D', 'G'],
  },
};

export const POSITION_NAMES = { A: 'Attack', M: 'Midfield', D: 'Defense', G: 'Goalie', F: 'Flex' };

// Named slots. Sixes is always 3 attack + 2 defense + goalie (the spec's 2-3
// option was removed Dec 3); field has one fixed set of nine.
export const SIXES_FORMATIONS = {
  '3-2': ['LA', 'CA', 'RA', 'LD', 'RD'],
};
export const FIELD_SLOTS = ['LA', 'CA', 'RA', 'LM', 'CM', 'RM', 'LD', 'CD', 'RD'];
export const SLOT_GROUP = { LA: 'A', CA: 'A', RA: 'A', LM: 'M', CM: 'M', RM: 'M', LD: 'D', CD: 'D', RD: 'D', G: 'G' };

export const ROLES = ['Subs', 'Stats', 'Clock', 'Viewer'];

// Key-play buttons (spec "Key plays"). Goals, assists and opponent goals are
// always on and live in the bottom bar, so they aren't in this list.
export const KEY_PLAYS = [
  { id: 'foWon', label: 'FO won', drawLabel: 'Draw won' },
  { id: 'foLost', label: 'FO lost', drawLabel: 'Draw lost' },
  { id: 'gb', label: 'GB' },
  { id: 'shot', label: 'Shot' },
  { id: 'takeaway', label: 'Takeaway' },
  { id: 'causedTO', label: 'Caused turnover' },
  { id: 'turnover', label: 'Turnover' },
  { id: 'save', label: 'Save' },
];

// The first preset is the out-of-the-box team color.
export const COLOR_PRESETS = [
  { name: 'Navy & Gold', primary: '#14213d', accent: '#f5b700' },
  { name: 'Forest', primary: '#14532d', accent: '#fbbf24' },
  { name: 'Navy & Orange', primary: '#1e3a8a', accent: '#f97316' },
  { name: 'Maroon', primary: '#7f1d1d', accent: '#e5e7eb' },
  { name: 'Royal', primary: '#1d4ed8', accent: '#facc15' },
  { name: 'Black', primary: '#111827', accent: '#22c55e' },
];

export function defaultTeam() {
  return {
    id: 'team',
    name: 'My Team',
    logo: null,                 // data URL, resized
    primary: COLOR_PRESETS[0].primary,
    accent: COLOR_PRESETS[0].accent,
    dark: false,
    highContrast: false,
    coaches: [],                // {id, name, defaultRoles: ['Subs', 'Clock', ...]}
    defaults: {
      formats: {
        sixes: pickFormat(FORMATS.sixes),
        field: pickFormat(FORMATS.field),
      },
      flags: { behindPct: 80, wellBehindPct: 60, aheadPct: 120, offUntilSec: 5 * 60 },
      rotation: { amberSec: 3 * 60, redSec: 6 * 60 },
      alerts: { periodLeftSec: 2 * 60, vibrate: true }, // pop-up when this much is left in a period (0 = off)
      keyPlays: KEY_PLAYS.map((k) => k.id), // visible buttons
      customPlays: [],          // {id, label}
    },
  };
}

function pickFormat(f) {
  const { playersOnField, periods, periodLengthSec, clockMode, shotClockOn, shotClockSec, restartLabel } = f;
  return { playersOnField, periods, periodLengthSec, clockMode, shotClockOn, shotClockSec, restartLabel };
}

/** Fill in any settings missing from an older saved team record. */
export function withTeamDefaults(team) {
  const base = defaultTeam();
  if (!team) return base;
  return {
    ...base,
    ...team,
    defaults: {
      ...base.defaults,
      ...(team.defaults || {}),
      formats: {
        sixes: { ...base.defaults.formats.sixes, ...(team.defaults?.formats?.sixes || {}) },
        field: { ...base.defaults.formats.field, ...(team.defaults?.formats?.field || {}) },
      },
      flags: { ...base.defaults.flags, ...(team.defaults?.flags || {}) },
      rotation: { ...base.defaults.rotation, ...(team.defaults?.rotation || {}) },
      alerts: { ...base.defaults.alerts, ...(team.defaults?.alerts || {}) },
    },
  };
}
