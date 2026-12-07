import { mkdirSync, unlinkSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseTrackpoints, normalizeActivityType, formatFromFilename, computeStatsFromSamples } from '../gpx.js';
import { inspectFit, parseFit } from '../fit.js';

const KNOWN_TYPE_TOKENS = new Set([
  'run', 'running', 'jog',
  'ride', 'cycling', 'cycle', 'bike', 'biking',
  'swim', 'swimming',
  'walk', 'walking',
  'hike', 'hiking',
  'workout', 'training', 'strength',
  'other',
]);

function isKnownTypeToken(raw) {
  return KNOWN_TYPE_TOKENS.has(String(raw || '').trim().toLowerCase());
}

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const ALLOWED_FORMATS = ['gpx', 'fit', 'tcx'];

function throwWithStatus(message, status) {
  throw Object.assign(new Error(message), { status });
}

/**
 * Parse phase – runs BEFORE any DB transaction, so we never hold
 * the write lock during slow parsing.
 */
function parseBuffer({ filename, buffer, type, startedAt }) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length === 0) throwWithStatus('empty_file', 422);
  if (buffer.length > MAX_FILE_BYTES) throwWithStatus('file_too_large', 413);
  const format = formatFromFilename(filename);
  if (!format) throwWithStatus('unsupported_format', 422);
  const safeName = basename(String(filename));
  if (!safeName || safeName !== String(filename).trim()) {
    throwWithStatus('invalid_filename', 422);
  }

  let samples = [];
  let parseStatus = 'parsed';
  let distanceM = null;
  let durationS = null;

  if (format === 'fit') {
    try {
      inspectFit(buffer);
    } catch (err) {
      throwWithStatus(err.message, 422);
    }
    let parsed;
    try {
      parsed = parseFit(buffer);
    } catch (err) {
      throwWithStatus(err.message, 422);
    }
    samples = parsed.samples;
    if (samples.length > 0) {
      const stats = computeStatsFromSamples(samples);
      distanceM = stats.distanceM ?? parsed.distanceM ?? null;
      durationS = stats.durationS ?? parsed.durationS ?? null;
    } else {
      distanceM = null;
      durationS = null;
    }
    parseStatus = parsed.parseStatus;
  } else {
    let parsed;
    try {
      parsed = parseTrackpoints(buffer.toString('utf8'), format);
    } catch (err) {
      throwWithStatus(err.message, 422);
    }
    samples = parsed.samples;
    distanceM = parsed.distanceM;
    durationS = parsed.durationS;
    parseStatus = samples.length === 0 ? 'empty' : 'parsed';
  }

  const normalizedType = normalizeActivityType(type);

  return {
    samples,
    parseStatus,
    distanceM,
    durationS,
    format,
    safeName,
    normalizedType,
    fileSize: buffer.length,
    startedAt: startedAt || null,
  };
}

export function createActivityService({ db, uploadsRoot }) {
  const uploadsRootResolved = resolve(uploadsRoot);

  return {
    listForUser(userId, { type, from, to, limit, offset } = {}) {
      const l = limit != null ? limit : 100;
      const o = offset != null ? offset : 0;
      const clauses = ['user_id = ?'];
      const params = [userId];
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
        .prepare(
          `SELECT * FROM activities WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(started_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, l, o);
      const total = db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE ${clauses.join(' AND ')}`).get(...params).n;
      return { rows, total };
    },

    getForUser(userId, id) {
      const row = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
      return row;
    },

    updateForUser(userId, id, { type, startedAt } = {}) {
      const existing = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
      if (!existing) return null;

      let newType = existing.type;
      let newStartedAt = existing.started_at;

      if (type !== undefined) {
        const raw = String(type);
        if (raw.trim() === '') {
          throwWithStatus('invalid_type', 400);
        }
        if (!isKnownTypeToken(raw)) {
          throwWithStatus('invalid_type', 400);
        }
        newType = normalizeActivityType(raw);
      }

      if (startedAt !== undefined) {
        if (startedAt === null || startedAt === '') {
          newStartedAt = null;
        } else {
          const s = String(startedAt);
          const ms = Date.parse(s);
          if (!Number.isFinite(ms)) {
            throwWithStatus('invalid_started_at', 400);
          }
          newStartedAt = new Date(ms).toISOString();
        }
      }

      db.prepare('UPDATE activities SET type = ?, started_at = ? WHERE id = ? AND user_id = ?').run(
        newType,
        newStartedAt,
        id,
        userId,
      );
      const updated = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
      return updated;
    },

    deleteForUser(userId, id) {
      db.exec('BEGIN IMMEDIATE');
      let found = false;
      try {
        const existing = db.prepare('SELECT id FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
        if (!existing) {
          found = false;
        } else {
          found = true;
          db.prepare('DELETE FROM samples WHERE activity_id = ?').run(id);
          db.prepare('DELETE FROM activities WHERE id = ? AND user_id = ?').run(id, userId);
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already out
        }
        throw err;
      }

      if (found) {
        const dir = resolve(uploadsRootResolved, String(id));
        if (existsSync(dir)) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch (e) {
            // best-effort after commit, log warning but row already gone
            console.warn('[activity-database] failed to remove upload dir', dir, e?.message || e);
          }
        }
      }

      return found;
    },

    uploadForUser(userId, { filename, buffer, type, startedAt }) {
      // --- Parse before BEGIN (Architecture review flag 1) ---
      const parsed = parseBuffer({ filename, buffer, type, startedAt });

      const insert = db.prepare(
        `INSERT INTO activities
          (user_id, type, source_filename, format, file_path, file_size, started_at, parse_status, sample_count, duration_s, distance_m)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertSample = db.prepare(
        `INSERT INTO samples
          (activity_id, seq, t, elapsed_s, lat, lon, ele_m, hr_bpm, speed_mps, cadence, power_w)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let activityId = null;
      let filePath = null;
      let relativePath = '';

      // --- Single transaction location (guardrail 2) ---
      db.exec('BEGIN IMMEDIATE');
      try {
        const info = insert.run(
          userId,
          parsed.normalizedType,
          parsed.safeName,
          parsed.format,
          '',
          parsed.fileSize,
          parsed.startedAt,
          parsed.parseStatus,
          parsed.samples.length,
          parsed.durationS,
          parsed.distanceM,
        );
        activityId = Number(info.lastInsertRowid);
        const dir = resolve(uploadsRootResolved, String(activityId));
        mkdirSync(dir, { recursive: true });
        filePath = join(dir, parsed.safeName);
        // Write file inside transaction block so failure triggers rollback+cleanup
        writeFileSync(filePath, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
        relativePath = `${activityId}/${parsed.safeName}`;
        db.prepare('UPDATE activities SET file_path = ? WHERE id = ?').run(relativePath, activityId);
        for (const s of parsed.samples) {
          insertSample.run(
            activityId,
            s.seq,
            s.t,
            s.elapsed_s,
            s.lat,
            s.lon,
            s.ele_m,
            s.hr_bpm,
            s.speed_mps,
            s.cadence,
            s.power_w,
          );
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Already out of a transaction
        }
        if (filePath) {
          try {
            unlinkSync(filePath);
          } catch {
            // Best-effort cleanup
          }
        }
        throw err;
      }

      return {
        id: activityId,
        user_id: userId,
        type: parsed.normalizedType,
        source_filename: parsed.safeName,
        format: parsed.format,
        file_path: relativePath,
        file_size: parsed.fileSize,
        started_at: parsed.startedAt,
        parse_status: parsed.parseStatus,
        sample_count: parsed.samples.length,
        duration_s: parsed.durationS,
        distance_m: parsed.distanceM,
      };
    },
  };
}
