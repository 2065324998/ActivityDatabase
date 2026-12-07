// Plain string templates, no deps, no imports.
export function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function layout({ title, user, body }) {
  const t = escapeHtml(title || 'Activity Database');
  const email = user && user.email ? escapeHtml(user.email) : '';
  const nav = user
    ? `<nav><a href="/activities">Activities</a> | <a href="/activities/upload">Upload</a> | <span>${email}</span> | <form method="POST" action="/logout" style="display:inline"><button type="submit">Logout</button></form></nav><hr/>`
    : `<nav><a href="/login">Login</a> | <a href="/register">Register</a></nav><hr/>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${nav}${body}</body></html>`;
}

export function registerPage({ error } = {}) {
  const err = error ? `<p style="color:red">${escapeHtml(error)}</p>` : '';
  const body = `<h1>Register</h1>${err}<form action="/register" method="POST"><label>Email: <input type="email" name="email" required></label><br/><label>Password: <input type="password" name="password" required minlength="10"></label><br/><button type="submit">Register</button></form><p><a href="/login">Already have an account? Login</a></p>`;
  return layout({ title: 'Register', user: null, body });
}

export function loginPage({ error } = {}) {
  const err = error ? `<p style="color:red">${escapeHtml(error)}</p>` : '';
  const body = `<h1>Login</h1>${err}<form action="/login" method="POST"><label>Email: <input type="email" name="email" required></label><br/><label>Password: <input type="password" name="password" required></label><br/><button type="submit">Login</button></form><p><a href="/register">Need an account? Register</a></p>`;
  return layout({ title: 'Login', user: null, body });
}

export function listPage({ activities, query, total, user } = {}) {
  const q = query || {};
  const typeVal = escapeHtml(q.type || '');
  const fromVal = escapeHtml(q.from || '');
  const toVal = escapeHtml(q.to || '');
  const filterForm = `<form action="/activities" method="GET"><label>Type: <input type="text" name="type" value="${typeVal}" placeholder="run, ride..."></label> <label>From: <input type="date" name="from" value="${fromVal}"></label> <label>To: <input type="date" name="to" value="${toVal}"></label> <button type="submit">Filter</button></form>`;
  let listHtml = '';
  if (!activities || activities.length === 0) {
    listHtml = `<p data-testid="empty">No activities yet. <a href="/activities/upload">Upload one</a>.</p>`;
  } else {
    const rows = activities.map((a) => {
      const id = escapeHtml(a.id);
      const type = escapeHtml(a.type);
      const fname = escapeHtml(a.source_filename);
      const started = escapeHtml(a.started_at || a.created_at || '');
      return `<tr><td><a href="/activities/${id}">${id}</a></td><td>${type}</td><td>${fname}</td><td>${started}</td><td>${escapeHtml(a.sample_count)} samples</td></tr>`;
    }).join('');
    listHtml = `<p>Total: ${total != null ? escapeHtml(total) : activities.length}</p><table border="1" cellpadding="4"><thead><tr><th>ID</th><th>Type</th><th>File</th><th>Started</th><th>Samples</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  const body = `<h1>Activities</h1>${filterForm}${listHtml}`;
  return layout({ title: 'Activities', user, body });
}

export function detailPage({ activity, averages, series, user, error } = {}) {
  if (!activity) {
    const body = `<h1>Not found</h1><p>Activity not found.</p>`;
    return layout({ title: 'Not found', user, body });
  }
  const a = activity;
  const err = error ? `<p style="color:red">${escapeHtml(error)}</p>` : '';
  const id = escapeHtml(a.id);
  const type = escapeHtml(a.type);
  const fname = escapeHtml(a.source_filename);
  const started = escapeHtml(a.started_at || '');
  const created = escapeHtml(a.created_at || '');
  const duration = a.duration_s != null ? escapeHtml(a.duration_s) : '';
  const distance = a.distance_m != null ? escapeHtml(a.distance_m) : '';

  const avg = averages || {};
  const avgHtml = `<h2>Averages</h2><ul><li>Sample count: ${escapeHtml(avg.sample_count ?? a.sample_count ?? '')}</li><li>Duration (s): ${escapeHtml(avg.durationS ?? duration)}</li><li>Distance (m): ${escapeHtml(avg.distanceM ?? distance)}</li><li>Avg HR: ${escapeHtml(avg.avg_hr ?? '')} Max HR: ${escapeHtml(avg.max_hr ?? '')}</li><li>Avg Speed: ${escapeHtml(avg.avg_speed ?? '')} Max Speed: ${escapeHtml(avg.max_speed ?? '')}</li><li>Avg Cadence: ${escapeHtml(avg.avg_cadence ?? '')}</li><li>Avg Power: ${escapeHtml(avg.avg_power ?? '')}</li><li>First: ${escapeHtml(avg.first_t ?? '')} Last: ${escapeHtml(avg.last_t ?? '')}</li></ul>`;

  let seriesHtml = '<h2>Series</h2>';
  if (!series || series.length === 0) {
    seriesHtml += '<p>No samples.</p>';
  } else {
    const headers = Object.keys(series[0]).map((k) => `<th>${escapeHtml(k)}</th>`).join('');
    const rows = series.map((row) => {
      const cells = Object.keys(series[0]).map((k) => `<td>${escapeHtml(row[k])}</td>`).join('');
      return `<tr>${cells}</tr>`;
    }).join('');
    seriesHtml += `<table border="1" cellpadding="4"><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  const editForm = `<h2>Edit</h2><form action="/activities/${id}/edit" method="POST"><label>Type: <input type="text" name="type" value="${type}"></label> <label>Started at (ISO): <input type="text" name="started_at" value="${started}" placeholder="2026-11-20T07:00:00Z"></label> <button type="submit">Save</button></form>`;

  const deleteForm = `<h2>Delete</h2><form action="/activities/${id}/delete" method="POST" onsubmit="return confirm('Delete this activity?')"><button type="submit">Delete activity</button></form>`;

  const downloadLink = `<p><a href="/api/activities/${id}/raw">Download raw file (${fname})</a></p>`;

  const meta = `<h2>Activity ${id}</h2><ul><li>Type: ${type}</li><li>File: ${fname}</li><li>Format: ${escapeHtml(a.format)}</li><li>Started: ${started || '(not set)'}</li><li>Created: ${created}</li><li>Duration: ${duration} s</li><li>Distance: ${distance} m</li></ul>`;

  const body = `${err}${meta}${downloadLink}${editForm}${deleteForm}${avgHtml}${seriesHtml}<p><a href="/activities">Back to list</a></p>`;
  return layout({ title: `Activity ${id}`, user, body });
}

export function uploadPage({ error, user } = {}) {
  const err = error ? `<p style="color:red">${escapeHtml(error)}</p>` : '';
  const body = `<h1>Upload Activity</h1>${err}<form action="/activities/upload" method="POST" enctype="multipart/form-data"><label>File (GPX/FIT/TCX, max 50MB): <input type="file" name="file" required></label><br/><label>Type (optional): <input type="text" name="type" placeholder="run, ride..."></label><br/><label>Started at (optional ISO): <input type="text" name="started_at" placeholder="2026-11-20T07:00:00Z"></label><br/><button type="submit">Upload</button></form><p><a href="/activities">Back to list</a></p>`;
  return layout({ title: 'Upload', user, body });
}

export function notFoundPage({ user } = {}) {
  const body = `<h1>Not found</h1><p>The requested resource was not found.</p><p><a href="/activities">Back to activities</a></p>`;
  return layout({ title: 'Not found', user, body });
}
