// Sharing reports: CSV files and PNG images through the iPhone share sheet,
// and PDF through the print sheet (Print → share/save as PDF).

/** File names: letters, digits, spaces, dot, dash and underscore only. */
export function safeName(s) {
  return String(s || 'report').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'report';
}

/** Hand a file to the share sheet; fall back to a download. Resolves false if cancelled. */
export async function shareFile(blob, name, title) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return true;
    } catch (err) {
      if (err && err.name === 'AbortError') return false;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return true;
}

export function shareCsv(csvText, name, title) {
  return shareFile(new Blob([csvText], { type: 'text/csv' }), `${safeName(name)}.csv`, title);
}

/** PDF: the browser's print sheet (on iPhone: Print → share → Save to Files, or pinch out to a PDF). */
export function printPdf() {
  document.body.classList.add('printing');
  setTimeout(() => {
    window.print();
    setTimeout(() => document.body.classList.remove('printing'), 500);
  }, 50);
}

const GROUP_COLORS = { A: '#2563eb', M: '#7c3aed', D: '#dc2626', G: '#eab308', F: '#6b7280' };
export const chartColor = (group) => GROUP_COLORS[group] || GROUP_COLORS.F;

/**
 * Draw a report as a PNG: header (team, title, subtitle), an optional table
 * ({columns, rows, total}) and an optional shift chart. Drawn directly on a
 * canvas so it works offline and on iPhone.
 */
export async function reportImage({ team, title, subtitle, table, chart, periodLabels = [], format = 'field' }) {
  const scale = 2;
  const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const measure = document.createElement('canvas').getContext('2d');
  const pad = 24;
  const rowH = 30;
  // Column widths from the widest cell.
  let colW = [];
  if (table) {
    const all = [table.columns.map((c) => c.label), ...table.rows.map((r) => r.cells), ...(table.total ? [table.total] : [])];
    colW = table.columns.map((_, i) => {
      let w = 0;
      for (const row of all) {
        measure.font = `${row === all[0] ? 'bold ' : ''}15px ${font}`;
        w = Math.max(w, measure.measureText(String(row[i] ?? '')).width);
      }
      return Math.ceil(w) + 18;
    });
  }
  const tableW = colW.reduce((a, b) => a + b, 0);
  const chartRowH = 24;
  const chartLabelW = 130;
  const chartW = chart ? Math.max(700, tableW) : 0;
  const width = Math.max(720, tableW + pad * 2, chartW + pad * 2);
  const headerH = 96;
  const tableH = table ? rowH * (table.rows.length + 1 + (table.total ? 1 : 0)) + 20 : 0;
  const chartH = chart ? 40 + chart.rows.length * chartRowH + 40 : 0;
  const height = headerH + tableH + chartH + pad;

  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // Header band in team color
  ctx.fillStyle = team.primary || '#14213d';
  ctx.fillRect(0, 0, width, 64);
  let x0 = pad;
  if (team.logo) {
    try {
      const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = team.logo; });
      const s = 44 / Math.max(img.naturalWidth, img.naturalHeight);
      ctx.drawImage(img, pad, 10, img.naturalWidth * s, img.naturalHeight * s);
      x0 = pad + 54;
    } catch { /* no logo */ }
  }
  ctx.fillStyle = pickText(team.primary || '#14213d');
  ctx.font = `bold 22px ${font}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(`${team.name || 'Team'} · ${title}`, x0, 32);
  ctx.fillStyle = '#444';
  ctx.font = `15px ${font}`;
  ctx.fillText(subtitle || '', pad, 82);

  let y = headerH;
  if (table) {
    const drawRow = (cells, bold, bg) => {
      if (bg) { ctx.fillStyle = bg; ctx.fillRect(pad, y, tableW, rowH); }
      ctx.fillStyle = '#111';
      ctx.font = `${bold ? 'bold ' : ''}15px ${font}`;
      let x = pad;
      cells.forEach((c, i) => {
        const text = String(c ?? '');
        const left = i <= 1;
        ctx.textAlign = left ? 'left' : 'right';
        ctx.fillText(text, left ? x + 8 : x + colW[i] - 8, y + rowH / 2);
        x += colW[i];
      });
      ctx.textAlign = 'left';
      ctx.strokeStyle = '#ddd';
      ctx.beginPath(); ctx.moveTo(pad, y + rowH); ctx.lineTo(pad + tableW, y + rowH); ctx.stroke();
      y += rowH;
    };
    drawRow(table.columns.map((c) => c.label), true, '#e9edeb');
    table.rows.forEach((r, i) => drawRow(r.cells, false, i % 2 ? '#f7f8f7' : null));
    if (table.total) drawRow(table.total, true, '#e9edeb');
    y += 20;
  }

  if (chart) {
    const periods = chart.periods;
    const plotW = chartW - chartLabelW;
    const gap = 10;
    const pw = (plotW - gap * (periods - 1)) / periods;
    ctx.font = `bold 13px ${font}`;
    for (let p = 0; p < periods; p++) {
      ctx.fillStyle = '#555';
      ctx.fillText(periodLabels[p] || `P${p + 1}`, pad + chartLabelW + p * (pw + gap), y + 12);
    }
    y += 26;
    for (const row of chart.rows) {
      ctx.fillStyle = '#111';
      ctx.font = `13px ${font}`;
      ctx.fillText(row.label, pad, y + chartRowH / 2);
      for (let p = 0; p < periods; p++) {
        const px = pad + chartLabelW + p * (pw + gap);
        ctx.fillStyle = '#eef1ef';
        ctx.fillRect(px, y + 4, pw, chartRowH - 8);
        for (const b of row.bars.filter((bb) => bb.period === p + 1)) {
          ctx.fillStyle = chartColor(b.group);
          ctx.fillRect(px + b.from * pw, y + 4, Math.max(1, (b.to - b.from) * pw), chartRowH - 8);
        }
      }
      y += chartRowH;
    }
    // Legend
    y += 10;
    let lx = pad + chartLabelW;
    const legend = format === 'sixes' ? [['A', 'Attack'], ['D', 'Defense'], ['G', 'Goal']] : [['A', 'Attack'], ['M', 'Midfield'], ['D', 'Defense'], ['G', 'Goal']];
    for (const [g, label] of legend) {
      ctx.fillStyle = chartColor(g);
      ctx.fillRect(lx, y + 4, 14, 14);
      ctx.fillStyle = '#333';
      ctx.font = `13px ${font}`;
      ctx.fillText(label, lx + 20, y + 11);
      lx += 100;
    }
  }

  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
}

function pickText(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? '#111' : '#fff';
}
