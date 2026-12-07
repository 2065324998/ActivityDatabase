import { createReadStream, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { openDb } from './db.js';
import { isValidEmail, sessionSecret, signSession, readSession, sessionCookie, expiredCookie } from './auth.js';
import { createServices } from './services/index.js';
import { MAX_FILE_BYTES } from './constants.js';

const SAMPLE_FIELDS = ['seq', 't', 'elapsed_s', 'lat', 'lon', 'ele_m', 'hr_bpm', 'speed_mps', 'cadence', 'power_w'];

function parseLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function warn(...args) {
  console.warn('[activity-database]', ...args);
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

  app.get('/api/health', async () => ({ ok: true, service: 'activity-database' }));

  const publicAuth = (url) => url.startsWith('/api/health') || url === '/api/auth/register' || url === '/api/auth/login';

  app.addHook('onRequest', async (request, reply) => {
    if (publicAuth(request.url)) return;
    const session = readSession(sessionKey, request.headers.cookie);
    if (!session) {
      reply.code(401).send({ error: 'login_required' });
      return reply;
    }
    request.user = session;
  });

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
    const limit = parseLimit(request.query.limit, 100, 1000);
    const offset = Math.max(0, Math.floor(Number(request.query.offset) || 0));
    const result = services.activities.listForUser(request.user.userId, {
      type: type ? String(type) : undefined,
      from: from ? String(from) : undefined,
      to: to ? String(to) : undefined,
      limit,
      offset,
    });
    return { activities: result.rows, total: result.total, limit, offset };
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
      const activity = services.activities.uploadForUser(request.user.userId, {
        filename,
        buffer,
        type,
        startedAt,
      });
      return reply.code(201).send({ ok: true, activity });
    } catch (err) {
      return reply.code(err.status || 422).send({ error: err.message || 'unprocessable_file' });
    }
  });

  app.get('/api/activities/:id', async (request, reply) => {
    const activity = services.activities.getForUser(request.user.userId, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    return { activity };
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

  app.addHook('onClose', async () => {
    db.close();
  });

  return { app, db };
}
