// Page templates composed from layout, components, and charts partials.
// Signatures are unchanged so callers in src/app.js keep working.
import { escapeHtml, layout, errorBanner, emptyState } from './layout.js';
import { activityCard, filterForm, statList, uploadForm, editForm, deleteForm } from './components.js';
import { seriesCharts } from './charts.js';

export { escapeHtml, layout };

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

export function listPage({ activities, query, total, user } = {}) {
  const form = filterForm(query);
  let listHtml = '';
  if (!activities || activities.length === 0) {
    listHtml = emptyState('activities');
  } else {
    const cards = activities.map((a) => activityCard(a)).join('');
    listHtml = `<p class="muted">Total: ${escapeHtml(total != null ? total : activities.length)}</p><div class="cards">${cards}</div>`;
  }
  const body = `<h1>Activities</h1>${form}${listHtml}`;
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

  const meta = `<ul class="meta"><li><span>Type:</span> ${type}</li><li><span>File:</span> ${fname}</li><li><span>Format:</span> ${escapeHtml(a.format)}</li><li><span>Started:</span> ${started || '(not set)'}</li><li><span>Created:</span> ${created}</li><li><span>Duration:</span> ${duration} s</li><li><span>Distance:</span> ${distance} m</li></ul>`;

  const avgHtml = `<section aria-labelledby="averages-h"><h2 id="averages-h">Averages</h2>${statList(a, averages)}</section>`;

  const rows = Array.isArray(series) ? series : [];
  const charts = seriesCharts(rows);
  const seriesHtml = `<section aria-labelledby="series-h"><h2 id="series-h">Series</h2>${charts || emptyState('samples')}</section>`;

  const downloadLink = `<p><a class="btn btn-ghost" href="/api/activities/${id}/raw">Download raw file (${fname})</a></p>`;

  const body = `${err}<h1>Activity ${id}</h1>${meta}${downloadLink}<section aria-labelledby="edit-h"><h2 id="edit-h">Edit</h2>${editForm(a)}</section><section aria-labelledby="delete-h"><h2 id="delete-h">Delete</h2>${deleteForm(a)}</section>${avgHtml}${seriesHtml}<p><a href="/activities">Back to list</a></p>`;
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
