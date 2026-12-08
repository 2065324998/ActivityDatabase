// Time-series charts as inline SVG. No client JS, no third-party imports.
import { escapeHtml } from './layout.js';

// Series keys we know how to chart, with display labels and units.
export const SERIES_DEFS = {
  hr_bpm: { label: 'Heart rate', unit: 'bpm' },
  speed_mps: { label: 'Speed', unit: 'm/s' },
  ele_m: { label: 'Elevation', unit: 'm' },
  cadence: { label: 'Cadence', unit: 'spm' },
  power_w: { label: 'Power', unit: 'W' },
};

const MAX_POINTS = 1000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function lineChart({ points, label, unit, seriesKey }) {
  const safeLabel = escapeHtml(label);
  const safeUnit = escapeHtml(unit);
  const safeKey = escapeHtml(seriesKey);
  const vals = (points || []).map(num).filter((n) => n !== null);
  if (vals.length === 0) return '';
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const W = 300;
  const H = 120;
  const PAD = 8;
  const span = max - min || 1;
  const step = vals.length > 1 ? (W - PAD * 2) / (vals.length - 1) : 0;
  const pts = vals
    .map((v, i) => {
      const x = (PAD + i * step).toFixed(1);
      const y = (H - PAD - ((v - min) / span) * (H - PAD * 2)).toFixed(1);
      return `${x},${y}`;
    })
    .join(' ');
  const fmt = (n) => escapeHtml(String(Math.round(n * 100) / 100));
  return `<figure class="chart"><figcaption>${safeLabel} <span class="chart-unit">(${safeUnit})</span></figcaption><svg data-series="${safeKey}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${safeLabel} chart"><title>${safeLabel}</title><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2" /></svg><p class="chart-stats"><span>min ${fmt(min)}</span><span>avg ${fmt(avg)}</span><span>max ${fmt(max)}</span></p></figure>`;
}

// Draw one inline SVG chart per series key that has at least one
// non-null value. Absent series are omitted entirely.
export function seriesCharts(series) {
  const rows = Array.isArray(series) ? series : [];
  const cards = [];
  for (const key of Object.keys(SERIES_DEFS)) {
    const def = SERIES_DEFS[key];
    const points = [];
    for (const row of rows) {
      if (!row || !Object.prototype.hasOwnProperty.call(row, key)) continue;
      const v = row[key];
      if (v === null || v === undefined || v === '') continue;
      const n = num(v);
      if (n !== null) points.push(n);
    }
    if (points.length === 0) continue;
    const capped = points.length > MAX_POINTS;
    const shown = capped ? thinPoints(points, MAX_POINTS) : points;
    const chart = lineChart({ points: shown, label: def.label, unit: def.unit, seriesKey: key });
    if (chart) cards.push(chart + (capped ? `<p class="chart-note">Showing ${MAX_POINTS} of ${points.length} points.</p>` : ''));
  }
  return cards.join('');
}

function thinPoints(points, max) {
  const out = [];
  const stride = points.length / max;
  for (let i = 0; i < max; i++) out.push(points[Math.floor(i * stride)]);
  return out;
}
