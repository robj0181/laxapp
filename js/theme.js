// Team colors and display modes. Status colors (green/amber/red) are fixed in
// CSS and never come from team colors, so they keep their meaning.

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Black or white, whichever reads better on the given background. */
export function textOn(bg) {
  return contrastRatio(bg, '#ffffff') >= contrastRatio(bg, '#000000') ? '#ffffff' : '#000000';
}

export function applyTheme(team) {
  const root = document.documentElement;
  root.style.setProperty('--primary', team.primary);
  root.style.setProperty('--on-primary', textOn(team.primary));
  root.style.setProperty('--accent', team.accent);
  root.style.setProperty('--on-accent', textOn(team.accent));
  root.classList.toggle('dark', !!team.dark);
  root.classList.toggle('hc', !!team.highContrast);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', team.primary);
}

/** Warnings for the Settings screen. Empty array means the colors are readable. */
export function contrastWarnings(team) {
  const warn = [];
  const pr = contrastRatio(team.primary, textOn(team.primary));
  if (pr < 4.5) warn.push(`Header text on the primary color is hard to read (contrast ${pr.toFixed(1)}:1; aim for 4.5:1).`);
  const ar = contrastRatio(team.accent, textOn(team.accent));
  if (ar < 4.5) warn.push(`Button text on the accent color is hard to read (contrast ${ar.toFixed(1)}:1).`);
  const bg = team.dark ? '#0b0f0d' : '#f6f7f6';
  const accentOnBg = contrastRatio(team.accent, bg);
  if (accentOnBg < 1.6) warn.push('The accent color is very close to the page background, so accent buttons may blend in.');
  return warn;
}
