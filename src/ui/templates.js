// Page templates composed from layout, components, and charts partials.
// Signatures are unchanged so callers in src/app.js keep working.
import { escapeHtml, layout, errorBanner, emptyState } from './layout.js';
import { activityCard, filterForm, statList, uploadForm, editForm, deleteForm } from './components.js';
import { seriesCharts, trackMap } from './charts.js';

// Default page size for the activities list. Lives here (not in
// src/constants.js, which is export-count-gated) so the JSON API in
// src/app.js and the HTML pager below share one source of truth.
export const PAGE_SIZE = 100;

export { escapeHtml, layout };

// One shared page-URL builder for the activities list pager. Both the JSON
// API (`GET /api/activities` in src/app.js) and the HTML pager below use it
// so UI and API page links cannot drift apart. Filter params copy verbatim.
export function pageUrl(base, { query, limit, offset } = {}) {
  const q = query || {};
  const params = new URLSearchParams();
  if (q.type) params.set('type', String(q.type));
  if (q.from) params.set('from', String(q.from));
  if (q.to) params.set('to', String(q.to));
  if (limit !== undefined && limit !== null) params.set('limit', String(limit));
  if (offset !== undefined && offset !== null) params.set('offset', String(offset));
  const qs = params.toString();
  return qs ? `${base}?${qs}` : String(base);
}

// Derives every pager link from total/limit/offset plus the kept filters.
// `nextUrl` is null on the last page; `prevUrl` is null on the first page.
export function pageLinks({ total, limit, offset, query, base = '/activities' } = {}) {
  const lim = limit > 0 ? Math.floor(limit) : PAGE_SIZE;
  const off = offset > 0 ? Math.floor(offset) : 0;
  const count = Math.ceil(total / lim);
  const nextUrl = off + lim < total ? pageUrl(base, { query, limit: lim, offset: off + lim }) : null;
  const prevUrl = off > 0 ? pageUrl(base, { query, limit: lim, offset: Math.max(0, off - lim) }) : null;
  const pages = [];
  for (let i = 0; i < count; i += 1) {
    pages.push({
      num: i + 1,
      url: pageUrl(base, { query, limit: lim, offset: i * lim }),
      current: i === Math.floor(off / lim),
    });
  }
  return { nextUrl, prevUrl, pages, pageCount: count };
}

function pagerHtml({ total, limit, offset, query }) {
  const { nextUrl, prevUrl, pages, pageCount } = pageLinks({ total, limit, offset, query });
  if (pageCount <= 1) return '';
  const numbers = pages
    .map((p) =>
      p.current
        ? `<span class="pager-current" aria-current="page">${escapeHtml(p.num)}</span>`
        : `<a class="pager-num" href="${escapeHtml(p.url)}">${escapeHtml(p.num)}</a>`,
    )
    .join('');
  const prev = prevUrl ? `<a class="pager-prev" rel="prev" href="${escapeHtml(prevUrl)}">Previous</a>` : '';
  const next = nextUrl ? `<a class="pager-next" rel="next" href="${escapeHtml(nextUrl)}">Next</a>` : '';
  return `<nav class="pager" aria-label="Pagination">${prev}<span class="pager-numbers">${numbers}</span>${next}</nav>`;
}

export function registerPage({ error } = {}) {
  const err = error ? errorBanner(error) : '';
  const body = `<h1>Register</h1>${err}<form class="form-col" action="/register" method="POST"><div class="field"><label for="register-email">Email</label><input id="register-email" type="email" name="email" required autocomplete="email"></div><div class="field"><label for="register-password">Password</label><input id="register-password" type="password" name="password" required minlength="10" autocomplete="new-password"></div><div><button class="btn" type="submit">Register</button></div></form><p><a href="/login">Already have an account? Login</a></p>`;
  return layout({ title: 'Register', user: null, body });
}

export function loginPage({ error } = {}) {
  const err = error ? errorBanner(error) : '';
  const body = `<h1>Login</h1>${err}<form class="form-col" action="/login" method="POST"><div class="field"><label for="login-email">Email</label><input id="login-email" type="email" name="email" required autocomplete="email"></div><div class="field"><label for="login-password">Password</label><input id="login-password" type="password" name="password" required autocomplete="current-password"></div><div><button class="btn" type="submit">Login</button></div></form><p><a href="/register">Need an account? Register</a></p>`;
  return layout({ title: 'Login', user: null, body });
}

function noMatchState() {
  return `<div class="empty" data-testid="empty"><p class="empty-title">No matching activities</p><p>No activities match these filters.</p><p><a class="btn" href="/activities">Clear filters</a></p><p class="hint"><a href="/activities/upload">Upload an activity</a></p></div>`;
}

function groupNum(n) {
  return Number(n).toLocaleString('en-US');
}

export function listPage({ activities, query, total, user, limit, offset } = {}) {
  const form = filterForm(query);
  const rows = Array.isArray(activities) ? activities : [];
  const count = total != null ? total : rows.length;
  const lim = limit > 0 ? Math.floor(limit) : PAGE_SIZE;
  const off = offset > 0 ? Math.floor(offset) : 0;
  const pageCount = Math.ceil(count / lim);
  const q = query || {};
  const hasFilter = Boolean(q.type || q.from || q.to);
  let listHtml = '';
  if (rows.length === 0) {
    listHtml = hasFilter ? noMatchState() : emptyState('activities');
  } else if (pageCount > 1) {
    const start = off + 1;
    const end = off + rows.length;
    const cards = rows.map((a) => activityCard(a)).join('');
    listHtml = `<p class="muted">${escapeHtml(groupNum(start))}–${escapeHtml(groupNum(end))} of ${escapeHtml(groupNum(count))}</p><div class="cards">${cards}</div>`;
  } else {
    const cards = rows.map((a) => activityCard(a)).join('');
    listHtml = `<p class="muted">Total: ${escapeHtml(groupNum(count))}</p><div class="cards">${cards}</div>`;
  }
  const pager = pageCount > 1 ? pagerHtml({ total: count, limit: lim, offset: off, query }) : '';
  const body = `<h1>Activities</h1>${form}${listHtml}${pager}`;
  return layout({ title: 'Activities', user, body });
}

export function detailPage({ activity, averages, series, user, error } = {}) {
  if (!activity) {
    const body = `<h1>Not found</h1>${errorBanner('Activity not found.')}`;
    return layout({ title: 'Not found', user, body });
  }
  const a = activity;
  const err = error ? errorBanner(error) : '';
  const id = escapeHtml(a.id);
  const type = escapeHtml(a.type);
  const fname = escapeHtml(a.source_filename);
  const started = escapeHtml(a.started_at || '');
  const created = escapeHtml(a.created_at || '');
  const duration = a.duration_s != null ? escapeHtml(a.duration_s) : '—';
  const distance = a.distance_m != null ? escapeHtml(a.distance_m) : '—';
  const rawSport = a.raw_sport != null && a.raw_sport !== '' ? escapeHtml(a.raw_sport) : '—';
  const isSummary = a.parse_status === 'summary';

  const meta = `<ul class="meta"><li><span>Type:</span> ${type}</li><li><span>Sport:</span> ${rawSport}</li><li><span>File:</span> ${fname}</li><li><span>Format:</span> ${escapeHtml(a.format)}</li><li><span>Started:</span> ${started || '(not set)'}</li><li><span>Created:</span> ${created}</li><li><span>Duration:</span> ${duration} s</li><li><span>Distance:</span> ${distance} m</li></ul>`;

  const lapVal = (v, suffix) => (v != null && v !== '' ? `${escapeHtml(v)}${suffix ? ` ${suffix}` : ''}` : '—');
  const lapHtml =
    a.lap_time_s != null || a.lap_distance_m != null || a.lap_calories != null || a.lap_avg_hr != null || a.lap_max_hr != null
      ? `<section aria-labelledby="laps-h"><h2 id="laps-h">Lap totals</h2><dl class="stats"><div><dt>Lap time</dt><dd>${lapVal(a.lap_time_s, 's')}</dd></div><div><dt>Lap distance</dt><dd>${lapVal(a.lap_distance_m, 'm')}</dd></div><div><dt>Lap calories</dt><dd>${lapVal(a.lap_calories, '')}</dd></div><div><dt>Lap avg heart rate</dt><dd>${lapVal(a.lap_avg_hr, 'bpm')}</dd></div><div><dt>Lap max heart rate</dt><dd>${lapVal(a.lap_max_hr, 'bpm')}</dd></div></dl></section>`
      : '';
  const summaryNote = isSummary
    ? `<p class="note" role="note">This file has no time series: the totals above come from its lap records.</p>`
    : '';

  const avgHtml = `<section aria-labelledby="averages-h"><h2 id="averages-h">Averages</h2>${statList(a, averages)}</section>`;

  const rows = Array.isArray(series) ? series : [];
  const charts = seriesCharts(rows);
  const mapSvg = trackMap(rows);
  const mapHtml = mapSvg || `<p class="muted">No positions recorded, so no map is shown.</p>`;
  const seriesHtml = isSummary
    ? `<section aria-labelledby="series-h"><h2 id="series-h">Series</h2>${emptyState('samples')}</section>`
    : `<section aria-labelledby="series-h"><h2 id="series-h">Series</h2>${charts || emptyState('samples')}</section>`;
  const mapSection = isSummary ? '' : `<section aria-labelledby="map-h"><h2 id="map-h">Map</h2>${mapHtml}</section>`;

  const downloadLink = `<p><a class="btn btn-ghost" href="/api/activities/${id}/raw">Download raw file (${fname})</a></p>`;

  const body = `${err}<h1>Activity ${id}</h1>${meta}${summaryNote}${lapHtml}${downloadLink}<section aria-labelledby="edit-h"><h2 id="edit-h">Edit</h2>${editForm(a)}</section><section aria-labelledby="delete-h"><h2 id="delete-h">Delete</h2>${deleteForm(a)}</section>${avgHtml}${seriesHtml}${mapSection}<p><a href="/activities">Back to list</a></p>`;
  return layout({ title: `Activity ${id}`, user, body });
}

export function uploadPage({ error, user } = {}) {
  const body = `<h1>Upload Activity</h1>${uploadForm(error)}<p><a href="/activities">Back to list</a></p>`;
  return layout({ title: 'Upload', user, body });
}

export function notFoundPage({ user } = {}) {
  const body = `<h1>Not found</h1>${errorBanner('The requested resource was not found.')}<p><a href="/activities">Back to activities</a></p>`;
  return layout({ title: 'Not found', user, body });
}
