// Reusable page components: list cards, filter form, stats, and forms.
// Plain string templates, no third-party imports.
import { escapeHtml } from './layout.js';

// Sport palette. One colour per sport, used for the card's top edge, its
// icon and its picture line. Each keeps at least 3:1 contrast against the
// white card background.
const SPORTS = {
  ride: { label: 'Ride', colour: '#1d4ed8' },
  run: { label: 'Run', colour: '#b91c1c' },
  swim: { label: 'Swim', colour: '#0e7490' },
  walk: { label: 'Walk', colour: '#b91c1c' },
  hike: { label: 'Hike', colour: '#b91c1c' },
  workout: { label: 'Workout', colour: '#6d28d9' },
  other: { label: 'Workout', colour: '#57534c' },
};

function sportOf(a) {
  const t = String((a && a.type) || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SPORTS, t)) return SPORTS[t];
  return SPORTS.other;
}

// Until AC-31 ships sport names and start times for FIT workouts, those
// cards fall back to "Workout" (via the type map above) and the import
// date (via the created_at fallback below).
// Sport key for the card. The article keeps the exact `<article
// class="card">` markup the list tests count; the key rides on the inner
// link instead.
function cardSportKey(a) {
  const t = String((a && a.type) || '').trim().toLowerCase();
  if (t === 'ride') return 'ride';
  if (t === 'run' || t === 'walk' || t === 'hike') return 'run';
  if (t === 'swim') return 'swim';
  if (t === 'workout') return 'strength';
  return 'other';
}

function missing(v) {
  return v === null || v === undefined || v === '';
}

function finiteNum(v) {
  if (missing(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

// "Mon 5 Jul 2021 · 22:33" in server-local time. Never the raw ISO string
// and never the file name: callers keep the ISO value in a machine-readable
// datetime attribute only.
export function formatCardDate(v) {
  if (missing(v)) return '—';
  const ms = Date.parse(String(v));
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} · ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatHMS(totalSeconds) {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${m}:${pad2(sec)}`;
}

// Headline distance: "49.9 km", or "1,000 m" for swims. Missing stays "—".
export function formatDistance(m, type) {
  const d = finiteNum(m);
  if (d === null) return '—';
  if (String(type || '').trim().toLowerCase() === 'swim') {
    return `${Math.round(d).toLocaleString('en-US')} m`;
  }
  return `${(d / 1000).toFixed(1)} km`;
}

// Headline moving time: "2:00:22" or "33:26". Missing stays "—".
export function formatDuration(s) {
  const d = finiteNum(s);
  if (d === null) return '—';
  return formatHMS(d);
}

// Secondary pace for runs ("5:09 /km"). Missing or non-positive inputs
// stay "—", never a zero figure.
export function formatPace(durationS, distanceM) {
  const dur = finiteNum(durationS);
  const dist = finiteNum(distanceM);
  if (dur === null || dist === null || dist <= 0 || dur <= 0) return '—';
  return `${formatHMS(dur / (dist / 1000))} /km`;
}

// Secondary pace for swims ("2:02 /100 m"). Missing or non-positive
// inputs stay "—", never a zero figure.
export function formatSwimPace(durationS, distanceM) {
  const dur = finiteNum(durationS);
  const dist = finiteNum(distanceM);
  if (dur === null || dist === null || dist <= 0 || dur <= 0) return '—';
  return `${formatHMS(dur / (dist / 100))} /100 m`;
}

// Secondary speed for rides ("24.9 km/h"). Missing inputs stay "—".
export function formatSpeed(durationS, distanceM) {
  const dur = finiteNum(durationS);
  const dist = finiteNum(distanceM);
  if (dur === null || dist === null || dist <= 0 || dur <= 0) return '—';
  return `${((dist / 1000) / (dur / 3600)).toFixed(1)} km/h`;
}

export function formatCalories(v) {
  const n = finiteNum(v);
  if (n === null) return '—';
  return `${Math.round(n).toLocaleString('en-US')} kcal`;
}

export function formatHr(v) {
  const n = finiteNum(v);
  if (n === null) return '—';
  return `♥ ${Math.round(n)}`;
}

function parseOutlinePoints(raw) {
  if (missing(raw)) return null;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function svgNum(n) {
  return (Math.round(n * 10) / 10).toFixed(1);
}

// Route outline as a single SVG line scaled to fit, with start and end
// dots. Points are [lon, lat] pairs per src/outline.js. Returns '' when
// there is nothing drawable, so the caller falls back to the sport tile.
export function routeSvg(points) {
  const list = (Array.isArray(points) ? points : []).filter(
    (p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])),
  );
  if (list.length < 2) return '';
  const W = 300;
  const H = 169;
  const PAD = 12;
  const lons = list.map((p) => Number(p[0]));
  const lats = list.map((p) => Number(p[1]));
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const spanLon = maxLon - minLon || 1e-9;
  const spanLat = maxLat - minLat || 1e-9;
  const scale = Math.min((W - PAD * 2) / spanLon, (H - PAD * 2) / spanLat);
  const ox = (W - spanLon * scale) / 2;
  const oy = (H - spanLat * scale) / 2;
  const xy = (p) => [ox + (Number(p[0]) - minLon) * scale, oy + (maxLat - Number(p[1])) * scale];
  const line = list.map((p) => xy(p).map(svgNum).join(',')).join(' ');
  const [sx, sy] = xy(list[0]);
  const [ex, ey] = xy(list[list.length - 1]);
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Route outline"><title>Route</title><polyline points="${line}" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" /><circle cx="${svgNum(sx)}" cy="${svgNum(sy)}" r="5" fill="currentColor" stroke="#ffffff" stroke-width="2" /><circle cx="${svgNum(ex)}" cy="${svgNum(ey)}" r="4" fill="#ffffff" stroke="currentColor" stroke-width="2.5" /></svg>`;
}

// Heart-rate curve over time with gaps left as gaps: one polyline per
// contiguous non-null run, like the detail charts. Nulls never draw at
// zero. Returns '' when every value is missing.
export function hrSvg(values) {
  const list = Array.isArray(values) ? values : [];
  const present = list.filter((v) => !missing(v) && Number.isFinite(Number(v))).map(Number);
  if (present.length === 0) return '';
  const W = 300;
  const H = 169;
  const PAD = 12;
  const min = Math.min(...present);
  const max = Math.max(...present);
  const span = max - min || 1;
  const n = list.length;
  const step = n > 1 ? (W - PAD * 2) / (n - 1) : 0;
  const yOf = (v) => H - PAD - ((v - min) / span) * (H - PAD * 2);
  const segments = [];
  let run = [];
  list.forEach((raw, i) => {
    const v = missing(raw) || !Number.isFinite(Number(raw)) ? null : Number(raw);
    if (v === null) {
      if (run.length > 0) {
        segments.push(run);
        run = [];
      }
      return;
    }
    run.push(`${svgNum(PAD + i * step)},${svgNum(yOf(v))}`);
  });
  if (run.length > 0) segments.push(run);
  const lines = segments
    .map((pts) => `<polyline points="${pts.join(' ')}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`)
    .join('');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Heart rate curve"><title>Heart rate</title>${lines}</svg>`;
}

function sportIcon(key) {
  const common = 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  if (key === 'ride') {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><g ${common}><circle cx="6" cy="17" r="3.5" /><circle cx="18" cy="17" r="3.5" /><path d="M6 17 10 9h4l4 8M10 9 8.5 5.5H6M14 9l-1.5-4H16" /></g></svg>`;
  }
  if (key === 'run') {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><g ${common}><circle cx="14" cy="4.5" r="2" /><path d="M13 8 9 12l3 3 1 6M13 8l4 3 3 1M9 12l-3 2" /></g></svg>`;
  }
  if (key === 'swim') {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><g ${common}><path d="M2 15c2 0 2 2 4 2s2-2 4-2 2 2 4 2 2-2 4-2 2 2 4 2M2 19c2 0 2 2 4 2s2-2 4-2 2 2 4 2 2-2 4-2 2 2 4 2M7 11c1.5-2 3-3 5-3 3 0 4 2 6 2" /></g></svg>`;
  }
  if (key === 'strength') {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><g ${common}><path d="M4 9v6M7 7v10M17 7v10M20 9v6M7 12h10" /></g></svg>`;
  }
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><g ${common}><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="1.5" fill="currentColor" /></g></svg>`;
}

function cardArt(a) {
  const kind = a && a.outline_kind;
  if (kind === 'route') {
    const svg = routeSvg(parseOutlinePoints(a.outline_points));
    if (svg) return `<div class="card-art" data-outline="route">${svg}</div>`;
  }
  if (kind === 'hr') {
    const svg = hrSvg(parseOutlinePoints(a.outline_points));
    if (svg) return `<div class="card-art" data-outline="hr">${svg}</div>`;
  }
  const noSamples = (a && a.sample_count) === 0 || a.parse_status === 'summary';
  const note = noSamples ? '<span class="card-tile-note">Summary only</span>' : '';
  return `<div class="card-art card-tile" data-outline="summary"><span class="card-tile-icon">${sportIcon(cardSportKey(a))}</span>${note}</div>`;
}

function secondaryPace(a) {
  const t = String((a && a.type) || '').trim().toLowerCase();
  if (t === 'swim') return ['Pace', formatSwimPace(a.duration_s, a.distance_m)];
  if (t === 'ride') return ['Speed', formatSpeed(a.duration_s, a.distance_m)];
  return ['Pace', formatPace(a.duration_s, a.distance_m)];
}

export function activityCard(a) {
  const row = a || {};
  const id = row.id;
  const sport = sportOf(row);
  const key = cardSportKey(row);
  const startedRaw = row.started_at;
  const dateText = formatCardDate(!missing(startedRaw) ? startedRaw : row.created_at);
  const distanceText = formatDistance(row.distance_m, row.type);
  const timeText = formatDuration(row.duration_s);
  const [paceLabel, paceText] = secondaryPace(row);
  const hrText = formatHr(!missing(row.avg_hr) ? row.avg_hr : row.lap_avg_hr);
  const kcalText = formatCalories(row.lap_calories);
  const name = `${sport.label}, ${dateText}, ${distanceText}`;
  // The ISO value stays machine-readable in datetime only: visible text
  // shows the formatted date, never the file name, the internal id, raw
  // seconds or raw metres.
  const dateHtml = !missing(startedRaw)
    ? `<time datetime="${escapeHtml(startedRaw)}">${escapeHtml(dateText)}</time>`
    : escapeHtml(dateText);
  return `<article class="card"><a class="card-link sport-${key}" href="/activities/${escapeHtml(id)}" aria-label="${escapeHtml(name)}">${cardArt(row)}<div class="card-body"><p class="card-sport"><span class="card-sport-icon">${sportIcon(key)}</span>${escapeHtml(sport.label)}</p><p class="card-date">${dateHtml}</p><p class="card-headline"><span class="card-distance">${escapeHtml(distanceText)}</span><span class="card-time">${escapeHtml(timeText)}</span></p><dl class="card-stats"><div><dt>${escapeHtml(paceLabel)}</dt><dd>${escapeHtml(paceText)}</dd></div><div><dt>Heart rate</dt><dd>${escapeHtml(hrText)}</dd></div><div><dt>Calories</dt><dd>${escapeHtml(kcalText)}</dd></div></dl></div></a></article>`;
}

export function filterForm(q) {
  const query = q || {};
  const typeVal = escapeHtml(query.type || '');
  const fromVal = escapeHtml(query.from || '');
  const toVal = escapeHtml(query.to || '');
  return `<form class="filters" action="/activities" method="GET"><div class="field"><label for="filter-type">Type</label><input id="filter-type" type="text" name="type" value="${typeVal}" placeholder="run, ride..."></div><div class="field"><label for="filter-from">From</label><input id="filter-from" type="date" name="from" value="${fromVal}"></div><div class="field"><label for="filter-to">To</label><input id="filter-to" type="date" name="to" value="${toVal}"></div><div class="field field-actions"><button class="btn" type="submit">Filter</button></div></form>`;
}

// Map getAveragesForActivity keys (plus camelCase aliases used by the
// API layer) onto labeled display rows. Missing values render as a dash.
export function statList(activity, averages) {
  const a = activity || {};
  const avg = averages || {};
  const pick = (...keys) => {
    for (const k of keys) {
      const v = avg[k];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return undefined;
  };
  const actPick = (snake, camel) => {
    const v = a[snake] !== undefined && a[snake] !== null && a[snake] !== '' ? a[snake] : a[camel];
    return v;
  };
  const rows = [
    ['Samples', fmtNum(pick('sample_count') ?? a.sample_count)],
    ['Duration', fmtNum(pick('durationS') ?? actPick('duration_s', 'durationS'), 's')],
    ['Distance', fmtNum(pick('distanceM') ?? actPick('distance_m', 'distanceM'), 'm')],
    ['Avg heart rate', fmtNum(pick('avg_hr', 'avgHr'), 'bpm')],
    ['Max heart rate', fmtNum(pick('max_hr', 'maxHr'), 'bpm')],
    ['Avg speed', fmtNum(pick('avg_speed', 'avgSpeed'), 'm/s')],
    ['Max speed', fmtNum(pick('max_speed', 'maxSpeed'), 'm/s')],
    ['Avg cadence', fmtNum(pick('avg_cadence', 'avgCadence'), 'spm')],
    ['Avg power', fmtNum(pick('avg_power', 'avgPower'), 'W')],
    ['First sample', pick('first_t', 'firstT'), true],
    ['Last sample', pick('last_t', 'lastT'), true],
  ];
  // Numeric rows are pre-rendered safe HTML via fmtNum; sample times are
  // raw values and get escaped here.
  const items = rows
    .map(([label, value, raw]) => {
      const v = raw ? escapeHtml(value === undefined || value === null || value === '' ? '—' : value) : value;
      return `<div><dt>${escapeHtml(label)}</dt><dd>${v}</dd></div>`;
    })
    .join('');
  return `<dl class="stats">${items}</dl>`;
}

function fmtNum(v, suffix) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  const s = Number.isFinite(n) ? String(Math.round(n * 100) / 100) : escapeHtml(v);
  return suffix ? `${s} ${suffix}` : s;
}

export function uploadForm(error) {
  const err = error ? `<div class="banner banner-error" role="alert"><p>${escapeHtml(error)}</p></div>` : '';
  return `${err}<form class="form-col" action="/activities/upload" method="POST" enctype="multipart/form-data"><div class="field"><label for="upload-file">File (GPX/FIT/TCX, max 50MB)</label><input id="upload-file" type="file" name="file" required></div><div class="field"><label for="upload-type">Type (optional)</label><input id="upload-type" type="text" name="type" placeholder="run, ride..."></div><div class="field"><label for="upload-started">Started at (optional ISO)</label><input id="upload-started" type="text" name="started_at" placeholder="2026-11-20T07:00:00Z"></div><div><button class="btn" type="submit">Upload</button></div></form><p class="hint">Uploading may take a moment. You will land on the new activity page when it is ready.</p>`;
}

export function editForm(activity) {
  const a = activity || {};
  const id = escapeHtml(a.id);
  const type = escapeHtml(a.type || '');
  const started = escapeHtml(a.started_at || '');
  return `<form class="form-col" action="/activities/${id}/edit" method="POST"><div class="field"><label for="edit-type">Type</label><input id="edit-type" type="text" name="type" value="${type}"></div><div class="field"><label for="edit-started">Started at (ISO)</label><input id="edit-started" type="text" name="started_at" value="${started}" placeholder="2026-11-20T07:00:00Z"></div><div><button class="btn" type="submit">Save</button></div></form>`;
}

export function deleteForm(activity) {
  const id = escapeHtml((activity || {}).id);
  return `<form action="/activities/${id}/delete" method="POST"><button class="btn btn-danger" type="submit">Delete activity</button></form>`;
}
