// Card outline builder for the activities list (AC-33). Pure module: no DB,
// no FS, no imports. Each workout's picture is computed once at import and
// stored on the activity row, so the list never reads raw samples.
//
// Point schema for `outline_points` (compact JSON, at most
// MAX_OUTLINE_POINTS entries):
// - kind 'route': array of [lon, lat] pairs in raw degrees, rounded to 4
//   decimal places (~11 m: plenty for a card-sized picture). Rendered by
//   scaling to fit the card art box; start/end dots mark the first/last
//   point. No map tiles involved.
// - kind 'hr': array of heart-rate values in bpm (integers) with null kept
//   for gaps, so the curve breaks at gaps instead of joining across them.
// - kind null: no picture (summary-only or no usable series); the card
//   renders the flat sport tile instead. `outline_points` is then NULL.
export const MAX_OUTLINE_POINTS = 100;

// Stride thinning that keeps order plus the first and last points. Gaps
// (null entries) are kept as entries, never dropped, so an HR curve keeps
// its gap positions after thinning.
export function simplifyPoints(points, max = MAX_OUTLINE_POINTS) {
  const list = Array.isArray(points) ? points : [];
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_OUTLINE_POINTS;
  if (list.length <= cap) return list.slice();
  if (cap === 1) return [list[0]];
  const out = [];
  const stride = (list.length - 1) / (cap - 1);
  for (let i = 0; i < cap; i += 1) out.push(list[Math.round(i * stride)]);
  return out;
}

function finiteNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

// Mean of the heart-rate values present, ignoring gaps. Null when the file
// has no heart-rate value, never 0: callers render a missing figure as "—".
export function averageHr(samples) {
  const rows = Array.isArray(samples) ? samples : [];
  let sum = 0;
  let count = 0;
  for (const s of rows) {
    if (!s || typeof s !== 'object') continue;
    const v = finiteNum(s.hr_bpm);
    if (v !== null) {
      sum += v;
      count += 1;
    }
  }
  if (count === 0) return null;
  return Math.round((sum / count) * 10) / 10;
}

// Pictures follow one priority: a route outline when at least two samples
// carry a position, else a heart-rate curve when any sample carries HR,
// else no picture. Summary-only and empty workouts always get kind null.
export function buildOutline(samples, parseStatus) {
  const rows = Array.isArray(samples) ? samples : [];
  if (parseStatus === 'summary' || rows.length === 0) return { kind: null, points: [] };
  const route = [];
  for (const s of rows) {
    if (!s || typeof s !== 'object') continue;
    const lat = finiteNum(s.lat);
    const lon = finiteNum(s.lon);
    if (lat !== null && lon !== null) route.push([round4(lon), round4(lat)]);
  }
  if (route.length >= 2) return { kind: 'route', points: simplifyPoints(route) };
  const hr = [];
  let hasHr = false;
  for (const s of rows) {
    if (!s || typeof s !== 'object') {
      hr.push(null);
      continue;
    }
    const v = finiteNum(s.hr_bpm);
    if (v !== null) {
      hasHr = true;
      hr.push(Math.round(v));
    } else {
      hr.push(null);
    }
  }
  if (hasHr) return { kind: 'hr', points: simplifyPoints(hr) };
  return { kind: null, points: [] };
}
