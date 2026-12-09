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
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function lineChart({ points, label, unit, seriesKey }) {
  const safeLabel = escapeHtml(label);
  const safeUnit = escapeHtml(unit);
  const safeKey = escapeHtml(seriesKey);
  const vals = (points || []).map(num);
  const present = vals.filter((n) => n !== null);
  if (present.length === 0) return '';
  const min = Math.min(...present);
  const max = Math.max(...present);
  const avg = present.reduce((a, b) => a + b, 0) / present.length;
  const W = 300;
  const H = 120;
  const PAD = 8;
  const span = max - min || 1;
  const n = vals.length;
  const step = n > 1 ? (W - PAD * 2) / (n - 1) : 0;
  const yOf = (v) => (H - PAD - ((v - min) / span) * (H - PAD * 2)).toFixed(1);
  // One <polyline> per contiguous non-null run: gaps break the line instead
  // of joining across them or dropping to zero. X keeps the original index
  // so a gap reads as a gap, not as compressed time.
  const segments = [];
  let run = [];
  vals.forEach((v, i) => {
    if (v === null) {
      if (run.length > 0) {
        segments.push(run);
        run = [];
      }
      return;
    }
    run.push(`${(PAD + i * step).toFixed(1)},${yOf(v)}`);
  });
  if (run.length > 0) segments.push(run);
  const polylines = segments
    .map((pts) => `<polyline points="${pts.join(' ')}" fill="none" stroke="currentColor" stroke-width="2" />`)
    .join('');
  const fmt = (x) => escapeHtml(String(Math.round(x * 100) / 100));
  return `<figure class="chart"><figcaption>${safeLabel} <span class="chart-unit">(${safeUnit})</span></figcaption><svg data-series="${safeKey}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${safeLabel} chart"><title>${safeLabel}</title>${polylines}</svg><p class="chart-stats"><span>min ${fmt(min)}</span><span>avg ${fmt(avg)}</span><span>max ${fmt(max)}</span></p></figure>`;
}

// Draw one inline SVG chart per series key that has at least one
// non-null value. Absent series are omitted entirely. Nulls are kept
// through to lineChart so gaps segment instead of joining.
export function seriesCharts(series) {
  const rows = Array.isArray(series) ? series : [];
  const cards = [];
  for (const key of Object.keys(SERIES_DEFS)) {
    const def = SERIES_DEFS[key];
    const points = [];
    for (const row of rows) {
      if (!row || !Object.prototype.hasOwnProperty.call(row, key)) continue;
      const v = row[key];
      if (v === null || v === undefined || v === '') {
        points.push(null);
        continue;
      }
      points.push(num(v));
    }
    // A series of only gaps (or no rows at all) renders no chart.
    if (!points.some((p) => p !== null)) continue;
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

// Position map: plots only samples that carry a position. Samples with
// null lat/lon are omitted, never drawn at zero. Returns '' when nothing
// is positioned, so callers can show a no-positions note instead.
export function trackMap(rows) {
  const pts = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r.lat != null && r.lon != null && Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon)),
  );
  if (pts.length === 0) return '';
  const lats = pts.map((r) => Number(r.lat));
  const lons = pts.map((r) => Number(r.lon));
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  const W = 300;
  const H = 180;
  const PAD = 10;
  const spanLat = maxLat - minLat || 1e-9;
  const spanLon = maxLon - minLon || 1e-9;
  const dots = pts
    .map((r) => {
      const x = (PAD + ((Number(r.lon) - minLon) / spanLon) * (W - PAD * 2)).toFixed(1);
      const y = (PAD + ((maxLat - Number(r.lat)) / spanLat) * (H - PAD * 2)).toFixed(1);
      return `<circle cx="${x}" cy="${y}" r="2" fill="currentColor" />`;
    })
    .join('');
  return `<figure class="map"><figcaption>Map</figcaption><svg data-map="track" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Track map with ${pts.length} positioned points"><title>Track map</title>${dots}</svg></figure>`;
}
