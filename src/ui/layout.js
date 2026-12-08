// Shared page layout: header, navigation, and reusable states.
// Plain string templates, no third-party imports.
export function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function header(user) {
  const email = user && user.email ? escapeHtml(user.email) : '';
  const nav = user
    ? `<nav class="site-nav" aria-label="Main"><a class="nav-link" href="/activities">Activities</a><a class="nav-link" href="/activities/upload">Upload</a><span class="nav-user">${email}</span><form class="nav-logout" method="POST" action="/logout"><button class="btn btn-ghost" type="submit">Logout</button></form></nav>`
    : `<nav class="site-nav" aria-label="Main"><a class="nav-link" href="/login">Login</a><a class="nav-link" href="/register">Register</a></nav>`;
  return `<header class="site-header"><a class="site-brand" href="/activities">ActivityDatabase</a>${nav}</header>`;
}

export function errorBanner(msg) {
  return `<div class="banner banner-error" role="alert"><p>${escapeHtml(msg)}</p></div>`;
}

export function emptyState(kind) {
  if (kind === 'activities') {
    return `<div class="empty" data-testid="empty"><p class="empty-title">No activities yet</p><p>Upload your first activity to see it here.</p><p><a class="btn" href="/activities/upload">Upload an activity</a></p></div>`;
  }
  if (kind === 'samples') {
    return `<div class="empty"><p class="empty-title">No samples</p><p>This activity has no time-series samples to chart.</p></div>`;
  }
  return `<div class="empty"><p class="empty-title">Nothing here</p><p>There is nothing to show right now.</p></div>`;
}

export function layout({ title, user, body }) {
  const t = escapeHtml(title || 'Activity Database');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${t}</title><link rel="stylesheet" href="/app.css"></head><body><a class="skip-link" href="#main">Skip to content</a>${header(user)}<main id="main" class="container">${body}</main><footer class="site-footer"><p>ActivityDatabase</p></footer></body></html>`;
}
