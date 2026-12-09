import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { openDb } from './db.js';
import { isValidEmail, sessionSecret, signSession, readSession, sessionCookie, expiredCookie } from './auth.js';
import { createServices } from './services/index.js';
import { getStats } from './services/dbStats.js';
import { UNAVAILABLE_REASON } from './services/health.js';
import { MAX_FILE_BYTES } from './constants.js';
import { registerPage, loginPage, listPage, detailPage, uploadPage, notFoundPage, layout, pageLinks, PAGE_SIZE } from './ui/templates.js';

const SAMPLE_FIELDS = ['seq', 't', 'elapsed_s', 'lat', 'lon', 'ele_m', 'hr_bpm', 'speed_mps', 'cadence', 'power_w', 'distance_m'];

// Card-only columns (AC-33): stored at import for the server-rendered list
// cards and stripped from every JSON response, so GET /api/activities keeps
// its exact shape (AC-25 guardrail).
const CARD_INTERNAL_KEYS = ['outline_kind', 'outline_points', 'avg_hr'];

function publicActivity(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const k of CARD_INTERNAL_KEYS) delete out[k];
  return out;
}

function parseLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function parseOffset(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function warn(...args) {
  console.warn('[activity-database]', ...args);
}

function getPath(url) {
  if (!url) return '/';
  const idx = url.indexOf('?');
  return idx === -1 ? url : url.slice(0, idx);
}

function isApiPath(path) {
  return path.startsWith('/api/');
}

function isPublicPath(path) {
  return (
    path === '/' ||
    path === '/register' ||
    path === '/login' ||
    path === '/logout' ||
    path === '/app.css' ||
    path.startsWith('/api/health') ||
    path === '/api/auth/register' ||
    path === '/api/auth/login'
  );
}

function wantsHtml(request) {
  const accept = String(request.headers.accept || '');
  return accept.includes('text/html');
}

function parseMultipartBody(buf, boundaryStr) {
  const fields = {};
  const files = [];
  if (!buf || !boundaryStr) return { fields, files };
  // strip quotes from boundary
  let boundary = boundaryStr.trim();
  if (boundary.startsWith('"') && boundary.endsWith('"')) boundary = boundary.slice(1, -1);
  const boundaryBuf = Buffer.from('--' + boundary);
  const endBoundaryBuf = Buffer.from('--' + boundary + '--');

  let offset = 0;
  let idx = buf.indexOf(boundaryBuf);
  if (idx === -1) return { fields, files };
  offset = idx + boundaryBuf.length;

  while (offset < buf.length) {
    // skip CRLF after boundary
    if (buf[offset] === 13 && buf[offset + 1] === 10) offset += 2;
    else if (buf[offset] === 10) offset += 1;

    // Check if this is the end boundary
    if (offset >= 2 && buf.subarray(offset - 2, offset).toString() === '--') {
      // previous was --
      // actually check if we already hit endBoundary
    }

    const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), offset);
    if (headerEnd === -1) break;
    const headerBuf = buf.subarray(offset, headerEnd);
    const headerStr = headerBuf.toString('utf8');
    const dispMatch = /Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]+)")?/i.exec(headerStr);
    const name = dispMatch ? dispMatch[1] : null;
    const filename = dispMatch ? dispMatch[2] : null;
    offset = headerEnd + 4;

    const nextBoundaryIdx = buf.indexOf(boundaryBuf, offset);
    const nextEndIdx = buf.indexOf(endBoundaryBuf, offset);

    let nextIdx = -1;
    let isEnd = false;
    if (nextBoundaryIdx === -1 && nextEndIdx === -1) {
      break;
    } else if (nextBoundaryIdx === -1) {
      nextIdx = nextEndIdx;
      isEnd = true;
    } else if (nextEndIdx === -1) {
      nextIdx = nextBoundaryIdx;
    } else {
      if (nextEndIdx <= nextBoundaryIdx) {
        nextIdx = nextEndIdx;
        isEnd = true;
      } else {
        nextIdx = nextBoundaryIdx;
      }
    }

    let contentEnd = nextIdx;
    if (contentEnd >= 2 && buf[contentEnd - 2] === 13 && buf[contentEnd - 1] === 10) contentEnd -= 2;

    const contentBuf = buf.subarray(offset, contentEnd);

    if (filename != null && name) {
      files.push({ fieldname: name, filename, buffer: contentBuf });
    } else if (name) {
      fields[name] = contentBuf.toString('utf8');
    }

    offset = nextIdx + boundaryBuf.length;
    if (isEnd) {
      break;
    }
    // If after boundary we have '--' (end), break
    if (offset < buf.length && buf[offset] === 45 && buf[offset + 1] === 45) {
      break;
    }
  }

  return { fields, files };
}

function extractBoundary(contentType) {
  if (!contentType) return null;
  const m = /boundary=([^;]+)/i.exec(contentType);
  if (!m) return null;
  let b = m[1].trim();
  if (b.startsWith('"') && b.endsWith('"')) b = b.slice(1, -1);
  return b;
}

export function buildApp({
  dbPath = process.env.ACTIVITY_DB || './data/activity.db',
  uploadsDir = process.env.ACTIVITY_UPLOADS || './data/uploads',
  secret,
} = {}) {
  const sessionKey = secret || sessionSecret();
  if (!process.env.SESSION_SECRET && !secret) {
    warn('SESSION_SECRET is unset; using an ephemeral secret. Sessions will not survive a restart.');
  }
  const uploadsRoot = resolve(uploadsDir);
  const db = openDb(dbPath);
  const services = createServices({ db, uploadsRoot });
  const app = Fastify({ logger: false, bodyLimit: MAX_FILE_BYTES + 1024 * 1024 });

  // Raw file uploads arrive as octet-stream bodies; keep them as Buffers.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  // urlencoded forms for UI
  app.addContentTypeParser(/^application\/x-www-form-urlencoded/, { parseAs: 'string' }, (_req, body, done) => {
    try {
      const usp = new URLSearchParams(String(body || ''));
      const obj = {};
      for (const [k, v] of usp) obj[k] = v;
      done(null, obj);
    } catch (e) {
      done(e);
    }
  });

  app.addContentTypeParser(/^multipart\/form-data/, { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // Health endpoint public: proves the database answers with one cheap read-only query
  app.get('/api/health', async (_request, reply) => {
    try {
      const { queryTimeMs } = services.health.ping();
      return reply.code(200).send({ ok: true, status: 'up', queryTimeMs, service: 'activity-database' });
    } catch {
      return reply.code(503).send({ ok: false, status: 'down', reason: UNAVAILABLE_REASON });
    }
  });

  // Auth hook: ownership-checked APIs remain JSON 401; HTML routes redirect to /login
  app.addHook('onRequest', async (request, reply) => {
    const path = getPath(request.url);
    if (isPublicPath(path)) return;
    const session = readSession(sessionKey, request.headers.cookie);
    if (!session) {
      if (isApiPath(path)) {
        reply.code(401).send({ error: 'login_required' });
        return reply;
      }
      if (wantsHtml(request)) {
        reply.code(302).header('Location', '/login').send('');
        return reply;
      }
      reply.code(401).send({ error: 'login_required' });
      return reply;
    }
    request.user = session;
  });

  // --- Existing API routes unchanged ---

  app.post('/api/auth/register', async (request, reply) => {
    const { email, password } = request.body ?? {};
    if (!isValidEmail(email)) return reply.code(400).send({ error: 'invalid_email' });
    if (typeof password !== 'string' || password.length < 10) {
      return reply.code(400).send({ error: 'password_too_short' });
    }
    const normalized = String(email).toLowerCase();
    try {
      const user = services.users.register({ email: normalized, password });
      const token = signSession(sessionKey, { userId: user.id, exp: Date.now() + 12 * 60 * 60 * 1000 });
      reply.header('Set-Cookie', sessionCookie(token));
      return reply.code(201).send({ ok: true, user: { id: user.id, email: user.email } });
    } catch {
      return reply.code(409).send({ error: 'email_taken' });
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const { email, password } = request.body ?? {};
    const user = services.users.login({ email: String(email || '').toLowerCase(), password: String(password || '') });
    if (!user) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    const token = signSession(sessionKey, { userId: user.id, exp: Date.now() + 12 * 60 * 60 * 1000 });
    reply.header('Set-Cookie', sessionCookie(token));
    return { ok: true, user: { id: user.id, email: user.email } };
  });

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.header('Set-Cookie', expiredCookie());
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const row = services.users.getById(request.user.userId);
    if (!row) return { error: 'not_found' };
    return { ok: true, user: row };
  });

  app.get('/api/activities', async (request) => {
    const { type, from, to } = request.query;
    const limit = parseLimit(request.query.limit, PAGE_SIZE, 1000);
    const offset = parseOffset(request.query.offset);
    const query = {
      type: type ? String(type) : '',
      from: from ? String(from) : '',
      to: to ? String(to) : '',
    };
    const result = services.activities.listForUser(request.user.userId, {
      type: query.type || undefined,
      from: query.from || undefined,
      to: query.to || undefined,
      limit,
      offset,
    });
    const { nextUrl, prevUrl } = pageLinks({ total: result.total, limit, offset, query, base: '/api/activities' });
    return { activities: result.rows.map(publicActivity), total: result.total, limit, offset, next: nextUrl, prev: prevUrl };
  });

  app.post('/api/activities/upload', async (request, reply) => {
    const filename = String(request.query.filename || '');
    const type = request.query.type ? String(request.query.type) : undefined;
    const startedAt = request.query.startedAt ? String(request.query.startedAt) : undefined;
    if (!filename) return reply.code(400).send({ error: 'filename_required' });
    const body = request.body;
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body ?? []);
    if (buffer.length > MAX_FILE_BYTES) return reply.code(413).send({ error: 'file_too_large' });
    try {
      const result = services.activities.uploadForUser(request.user.userId, {
        filename,
        buffer,
        type,
        startedAt,
      });
      // Backward-compatible envelope: `activity` is the first activity with
      // the historical single-activity shape; `activities` holds every
      // `<Activity>` row (length 1 for GPX, FIT and single-activity TCX).
      const { activities, ...activity } = result;
      return reply.code(201).send({
        ok: true,
        activity: publicActivity(activity),
        activities: (activities || []).map(publicActivity),
      });
    } catch (err) {
      return reply.code(err.status || 422).send({ error: err.message || 'unprocessable_file' });
    }
  });

  app.get('/api/activities/:id', async (request, reply) => {
    const activity = services.activities.getForUser(request.user.userId, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    return { activity: publicActivity(activity) };
  });

  app.get('/api/activities/:id/series', async (request, reply) => {
    const activity = services.activities.getForUser(request.user.userId, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const fields = String(request.query.fields || '')
      .split(',')
      .map((f) => f.trim())
      .filter((f) => SAMPLE_FIELDS.includes(f));
    const selected = fields.length ? fields : SAMPLE_FIELDS;
    const limit = parseLimit(request.query.limit, 1000, 10000);
    const offset = Math.max(0, Math.floor(Number(request.query.offset) || 0));
    const result = services.samples.getSeriesForActivity(activity, {
      fields: selected,
      limit,
      offset,
      start: request.query.start ? String(request.query.start) : undefined,
      end: request.query.end ? String(request.query.end) : undefined,
    });
    return { activityId: activity.id, samples: result.rows, total: result.total, limit, offset, fields: selected };
  });

  app.get('/api/activities/:id/averages', async (request, reply) => {
    const activity = services.activities.getForUser(request.user.userId, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const agg = services.samples.getAveragesForActivity(activity, {
      start: request.query.start ? String(request.query.start) : undefined,
      end: request.query.end ? String(request.query.end) : undefined,
    });
    // Per-field present-value counts double as the series manifest: they say
    // which series the activity has and how many values each average used.
    // Averages always use only the values present, never invented fill.
    const has = (n) => (n ?? 0) > 0;
    return {
      activityId: activity.id,
      parseStatus: activity.parse_status,
      sampleCount: agg.sample_count,
      durationS: activity.duration_s,
      distanceM: activity.distance_m,
      avgHr: agg.avg_hr,
      maxHr: agg.max_hr,
      avgSpeed: agg.avg_speed,
      maxSpeed: agg.max_speed,
      avgCadence: agg.avg_cadence,
      avgPower: agg.avg_power,
      hrCount: agg.hr_count,
      cadenceCount: agg.cadence_count,
      powerCount: agg.power_count,
      eleCount: agg.ele_count,
      speedCount: agg.speed_count,
      distanceCount: agg.distance_count,
      series: {
        hr: has(agg.hr_count),
        speed: has(agg.speed_count),
        ele: has(agg.ele_count),
        cadence: has(agg.cadence_count),
        power: has(agg.power_count),
        distance: has(agg.distance_count),
      },
      lapTimeS: activity.lap_time_s,
      lapDistanceM: activity.lap_distance_m,
      lapCalories: activity.lap_calories,
      lapAvgHr: activity.lap_avg_hr,
      lapMaxHr: activity.lap_max_hr,
      firstT: agg.first_t,
      lastT: agg.last_t,
    };
  });

  app.get('/api/activities/:id/raw', async (request, reply) => {
    const activity = services.activities.getForUser(request.user.userId, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const filePath = services.samples.getRawFilePath(activity);
    if (!existsSync(filePath)) return reply.code(404).send({ error: 'file_missing' });
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${activity.source_filename.replace(/"/g, '')}"`);
    return reply.send(createReadStream(filePath));
  });

  // --- New JSON endpoints: PATCH and DELETE with ownership ---

  app.patch('/api/activities/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const existing = services.activities.getForUser(request.user.userId, id);
    if (!existing) return reply.code(404).send({ error: 'not_found' });
    const { type, started_at, startedAt } = request.body ?? {};
    const startVal = started_at !== undefined ? started_at : startedAt;
    try {
      const patch = {};
      if (type !== undefined) patch.type = type;
      if (startVal !== undefined) patch.startedAt = startVal;
      const updated = services.activities.updateForUser(request.user.userId, id, patch);
      if (!updated) return reply.code(404).send({ error: 'not_found' });
      return { ok: true, activity: publicActivity(updated) };
    } catch (err) {
      const msg = err.message || 'invalid';
      const status = err.status || 400;
      if (msg === 'invalid_type' || msg === 'invalid_started_at') {
        return reply.code(status).send({ error: msg });
      }
      return reply.code(status).send({ error: msg });
    }
  });

  app.delete('/api/activities/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const existing = services.activities.getForUser(request.user.userId, id);
    if (!existing) return reply.code(404).send({ error: 'not_found' });
    const ok = services.activities.deleteForUser(request.user.userId, id);
    if (!ok) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  // Per-operation service timing (aggregate numbers only: no SQL, ids,
  // emails or activity data). Behind the existing auth hook, so anonymous
  // calls get 401 before reaching this handler. Reads getStats(), never
  // the database, so route-to-service ownership stays intact.
  app.get('/api/stats/db', async () => ({ stats: getStats() }));

  // --- UI routes ---

  // Single static asset: the hand-written stylesheet. Exact route only,
  // so no other file under public/ (or anywhere else) is reachable.
  let appCss = '';
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    appCss = readFileSync(resolve(here, '..', 'public', 'app.css'), 'utf8');
  } catch (err) {
    warn('public/app.css missing; pages will render unstyled.', err?.message || err);
  }
  app.get('/app.css', async (_request, reply) => {
    reply.type('text/css').send(appCss);
  });

  // Helper to get user object for UI (email)
  function uiUser(request) {
    if (!request.user) {
      const sess = readSession(sessionKey, request.headers.cookie);
      if (!sess) return null;
      const row = services.users.getById(sess.userId);
      return row || { id: sess.userId };
    }
    const row = services.users.getById(request.user.userId);
    return row || { id: request.user.userId };
  }

  app.get('/', async (request, reply) => {
    const sess = readSession(sessionKey, request.headers.cookie);
    if (sess) {
      reply.code(302).header('Location', '/activities').send('');
    } else {
      reply.code(302).header('Location', '/login').send('');
    }
  });

  app.get('/register', async (request, reply) => {
    const sess = readSession(sessionKey, request.headers.cookie);
    if (sess) {
      return reply.code(302).header('Location', '/activities').send('');
    }
    reply.type('text/html').send(registerPage({}));
  });

  app.post('/register', async (request, reply) => {
    const body = request.body ?? {};
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    if (!isValidEmail(email)) {
      return reply.type('text/html').code(200).send(registerPage({ error: 'Invalid email' }));
    }
    if (password.length < 10) {
      return reply.type('text/html').code(200).send(registerPage({ error: 'Password too short (min 10)' }));
    }
    try {
      const normalized = email.toLowerCase();
      const user = services.users.register({ email: normalized, password });
      const token = signSession(sessionKey, { userId: user.id, exp: Date.now() + 12 * 60 * 60 * 1000 });
      reply.header('Set-Cookie', sessionCookie(token));
      return reply.code(302).header('Location', '/activities').send('');
    } catch {
      return reply.type('text/html').code(200).send(registerPage({ error: 'Email already taken' }));
    }
  });

  app.get('/login', async (request, reply) => {
    const sess = readSession(sessionKey, request.headers.cookie);
    if (sess) {
      return reply.code(302).header('Location', '/activities').send('');
    }
    reply.type('text/html').send(loginPage({}));
  });

  app.post('/login', async (request, reply) => {
    const body = request.body ?? {};
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    const user = services.users.login({ email: email.toLowerCase(), password });
    if (!user) {
      return reply.type('text/html').code(200).send(loginPage({ error: 'Invalid credentials' }));
    }
    const token = signSession(sessionKey, { userId: user.id, exp: Date.now() + 12 * 60 * 60 * 1000 });
    reply.header('Set-Cookie', sessionCookie(token));
    return reply.code(302).header('Location', '/activities').send('');
  });

  // UI logout via POST /logout and also via /api/auth/logout already exists
  app.post('/logout', async (request, reply) => {
    reply.header('Set-Cookie', expiredCookie());
    return reply.code(302).header('Location', '/login').send('');
  });

  app.get('/activities', async (request, reply) => {
    // auth already checked via hook for non-public? Actually /activities not public, so hook ensures session
    const user = uiUser(request);
    const { type, from, to } = request.query || {};
    const limit = parseLimit(request.query.limit, PAGE_SIZE, 1000);
    const offset = parseOffset(request.query.offset);
    const query = { type: type ? String(type) : '', from: from ? String(from) : '', to: to ? String(to) : '' };
    const result = services.activities.listForUser(request.user.userId, {
      type: query.type || undefined,
      from: query.from || undefined,
      to: query.to || undefined,
      limit,
      offset,
    });
    reply.type('text/html').send(
      listPage({
        activities: result.rows,
        query,
        total: result.total,
        user,
        limit,
        offset,
      }),
    );
  });

  app.get('/activities/upload', async (request, reply) => {
    const user = uiUser(request);
    reply.type('text/html').send(uploadPage({ user }));
  });

  app.post('/activities/upload', async (request, reply) => {
    const user = uiUser(request);
    const contentType = request.headers['content-type'] || '';
    let fields = {};
    let files = [];
    let buffer = null;
    let filename = null;
    let type = undefined;
    let startedAt = undefined;

    if (contentType.startsWith('multipart/form-data')) {
      const boundary = extractBoundary(contentType);
      const bodyBuf = Buffer.isBuffer(request.body) ? request.body : Buffer.from(request.body || []);
      const parsed = parseMultipartBody(bodyBuf, boundary);
      fields = parsed.fields;
      files = parsed.files;
      const fileObj = files.find((f) => f.filename) || files[0];
      if (fileObj) {
        buffer = fileObj.buffer;
        filename = fileObj.filename;
      }
      type = fields.type;
      startedAt = fields.started_at || fields.startedAt;
    } else if (Buffer.isBuffer(request.body)) {
      // fallback octet-stream with query filename
      buffer = request.body;
      filename = String(request.query?.filename || '');
      type = request.query?.type ? String(request.query.type) : undefined;
      startedAt = request.query?.startedAt ? String(request.query.startedAt) : undefined;
    } else {
      // urlencoded unlikely for upload
      const body = request.body ?? {};
      buffer = body.file ? Buffer.from(body.file) : null;
      filename = body.filename || '';
    }

    if (!filename) {
      return reply.type('text/html').code(400).send(uploadPage({ error: 'Filename required', user }));
    }
    if (!buffer) {
      return reply.type('text/html').code(400).send(uploadPage({ error: 'File required', user }));
    }
    if (buffer.length > MAX_FILE_BYTES) {
      return reply.type('text/html').code(413).send(uploadPage({ error: 'File too large', user }));
    }

    try {
      const activity = services.activities.uploadForUser(request.user.userId, {
        filename,
        buffer,
        type,
        startedAt,
      });
      return reply.code(302).header('Location', `/activities/${activity.id}`).send('');
    } catch (err) {
      const status = err.status || 422;
      const msg = err.message || 'unprocessable_file';
      // For UI, show error page with same status
      return reply.type('text/html').code(status).send(uploadPage({ error: msg, user }));
    }
  });

  app.get('/activities/:id', async (request, reply) => {
    const user = uiUser(request);
    const id = Number(request.params.id);
    const activity = services.activities.getForUser(request.user.userId, id);
    if (!activity) {
      return reply.type('text/html').code(404).send(notFoundPage({ user }));
    }
    const seriesResult = services.samples.getSeriesForActivity(activity, { limit: 1000, offset: 0 });
    const avg = services.samples.getAveragesForActivity(activity, {});
    reply.type('text/html').send(detailPage({ activity, averages: avg, series: seriesResult.rows, user }));
  });

  app.post('/activities/:id/edit', async (request, reply) => {
    const user = uiUser(request);
    const id = Number(request.params.id);
    const existing = services.activities.getForUser(request.user.userId, id);
    if (!existing) {
      return reply.type('text/html').code(404).send(notFoundPage({ user }));
    }
    const body = request.body ?? {};
    const type = body.type;
    const started_at = body.started_at || body.startedAt;

    try {
      const patch = {};
      if (type !== undefined) patch.type = type;
      if (started_at !== undefined) patch.startedAt = started_at;
      const updated = services.activities.updateForUser(request.user.userId, id, patch);
      if (!updated) {
        return reply.type('text/html').code(404).send(notFoundPage({ user }));
      }
      return reply.code(302).header('Location', `/activities/${id}`).send('');
    } catch (err) {
      const status = err.status || 400;
      const msg = err.message || 'invalid';
      if (msg === 'invalid_type' || msg === 'invalid_started_at') {
        const seriesResult = services.samples.getSeriesForActivity(existing, { limit: 1000, offset: 0 });
        const avg = services.samples.getAveragesForActivity(existing, {});
        return reply.type('text/html').code(status).send(detailPage({ activity: existing, averages: avg, series: seriesResult.rows, user, error: msg }));
      }
      return reply.type('text/html').code(status).send(detailPage({ activity: existing, averages: {}, series: [], user, error: msg }));
    }
  });

  app.post('/activities/:id/delete', async (request, reply) => {
    const user = uiUser(request);
    const id = Number(request.params.id);
    const existing = services.activities.getForUser(request.user.userId, id);
    if (!existing) {
      return reply.type('text/html').code(404).send(notFoundPage({ user }));
    }
    const ok = services.activities.deleteForUser(request.user.userId, id);
    if (!ok) {
      return reply.type('text/html').code(404).send(notFoundPage({ user }));
    }
    return reply.code(302).header('Location', '/activities').send('');
  });

  app.addHook('onClose', async () => {
    try {
      db.close();
    } catch {
      // Already closed (e.g. a test closed it to simulate an outage).
    }
  });

  return { app, db, services };
}
