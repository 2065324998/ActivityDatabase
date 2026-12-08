// Reusable page components: list cards, filter form, stats, and forms.
// Plain string templates, no third-party imports.
import { escapeHtml } from './layout.js';

function fmtDate(v) {
  if (v === null || v === undefined || v === '') return '—';
  return escapeHtml(v);
}

function fmtNum(v, suffix) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  const s = Number.isFinite(n) ? String(Math.round(n * 100) / 100) : escapeHtml(v);
  return suffix ? `${s} ${suffix}` : s;
}

export function activityCard(a) {
  const id = escapeHtml(a.id);
  const type = escapeHtml(a.type || 'unknown');
  const fname = escapeHtml(a.source_filename || '');
  const started = fmtDate(a.started_at || a.created_at);
  const name = fname ? `<p class="card-file">${fname}</p>` : '';
  return `<article class="card"><h2 class="card-title"><a href="/activities/${id}">${type} <span class="card-id">#${id}</span></a></h2>${name}<dl class="card-stats"><div><dt>Date</dt><dd>${started}</dd></div><div><dt>Duration</dt><dd>${fmtNum(a.duration_s, 's')}</dd></div><div><dt>Distance</dt><dd>${fmtNum(a.distance_m, 'm')}</dd></div><div><dt>Samples</dt><dd>${escapeHtml(a.sample_count ?? '—')}</dd></div></dl></article>`;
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
