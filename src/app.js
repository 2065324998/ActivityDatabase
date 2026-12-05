import { createReadStream, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { openDb } from './db.js';
import { hashPassword, verifyPassword, isValidEmail, sessionSecret, signSession, readSession, sessionCookie, expiredCookie } from './auth.js';
import { ingestActivity, MAX_FILE_BYTES } from './ingest.js';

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
      const info = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(normalized, hashPassword(password));
      const userId = Number(info.lastInsertRowid);
      const token = signSession(sessionKey, { userId, exp: Date.now() + 12 * 60 * 60 * 1000 });
      reply.header('Set-Cookie', sessionCookie(token));
      return reply.code(201).send({ ok: true, user: { id: userId, email: normalized } });
    } catch {
      return reply.code(409).send({ error: 'email_taken' });
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const { email, password } = request.body ?? {};
    const row = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (!row || !verifyPassword(String(password || ''), row.password_hash)) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    const token = signSession(sessionKey, { userId: row.id, exp: Date.now() + 12 * 60 * 60 * 1000 });
    reply.header('Set-Cookie', sessionCookie(token));
    return { ok: true, user: { id: row.id, email: row.email } };
  });

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.header('Set-Cookie', expiredCookie());
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const row = db.prepare('SELECT id, email FROM users WHERE id = ?').get(request.user.userId);
    if (!row) return { error: 'not_found' };
    return { ok: true, user: row };
  });

  function ownedActivity(request, id) {
    return db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(id, request.user.userId) ?? null;
  }

  app.get('/api/activities', async (request) => {
    const { type, from, to } = request.query;
    const limit = parseLimit(request.query.limit, 100, 1000);
    const offset = Math.max(0, Math.floor(Number(request.query.offset) || 0));
    const clauses = ['user_id = ?'];
    const params = [request.user.userId];
    if (type) {
      clauses.push('type = ?');
      params.push(String(type).toLowerCase());
    }
    if (from) {
      clauses.push('started_at >= ?');
      params.push(String(from));
    }
    if (to) {
      clauses.push('started_at <= ?');
      params.push(String(to));
    }
    const rows = db
      .prepare(`SELECT * FROM activities WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(started_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE ${clauses.join(' AND ')}`).get(...params).n;
    return { activities: rows, total, limit, offset };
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
      const activity = ingestActivity(db, uploadsRoot, {
        userId: request.user.userId,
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
    const activity = ownedActivity(request, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    return { activity };
  });

  app.get('/api/activities/:id/series', async (request, reply) => {
    const activity = ownedActivity(request, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const fields = String(request.query.fields || '')
      .split(',')
      .map((f) => f.trim())
      .filter((f) => SAMPLE_FIELDS.includes(f));
    const selected = fields.length ? fields : SAMPLE_FIELDS;
    const limit = parseLimit(request.query.limit, 1000, 10000);
    const offset = Math.max(0, Math.floor(Number(request.query.offset) || 0));
    const clauses = ['activity_id = ?'];
    const params = [activity.id];
    if (request.query.start) {
      clauses.push('t >= ?');
      params.push(String(request.query.start));
    }
    if (request.query.end) {
      clauses.push('t <= ?');
      params.push(String(request.query.end));
    }
    const cols = selected.map((f) => `"${f}"`).join(', ');
    const rows = db
      .prepare(`SELECT ${cols} FROM samples WHERE ${clauses.join(' AND ')} ORDER BY seq LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM samples WHERE ${clauses.join(' AND ')}`).get(...params).n;
    return { activityId: activity.id, samples: rows, total, limit, offset, fields: selected };
  });

  app.get('/api/activities/:id/averages', async (request, reply) => {
    const activity = ownedActivity(request, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const clauses = ['activity_id = ?'];
    const params = [activity.id];
    if (request.query.start) {
      clauses.push('t >= ?');
      params.push(String(request.query.start));
    }
    if (request.query.end) {
      clauses.push('t <= ?');
      params.push(String(request.query.end));
    }
    const agg = db
      .prepare(
        `SELECT COUNT(*) AS sample_count, AVG(hr_bpm) AS avg_hr, MAX(hr_bpm) AS max_hr,
                AVG(speed_mps) AS avg_speed, MAX(speed_mps) AS max_speed,
                AVG(cadence) AS avg_cadence, AVG(power_w) AS avg_power,
                MIN(t) AS first_t, MAX(t) AS last_t
           FROM samples WHERE ${clauses.join(' AND ')}`,
      )
      .get(...params);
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
    const activity = ownedActivity(request, Number(request.params.id));
    if (!activity) return reply.code(404).send({ error: 'not_found' });
    const filePath = join(uploadsRoot, activity.file_path);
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
