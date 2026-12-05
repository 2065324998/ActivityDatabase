import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseTrackpoints, normalizeActivityType, formatFromFilename, computeStatsFromSamples } from './gpx.js';
import { inspectFit, parseFit } from './fit.js';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const ALLOWED_FORMATS = ['gpx', 'fit', 'tcx'];

/**
 * Validate, store, and ingest one uploaded file. Parse-before-store:
 * any validation or parse failure throws before the file or any row
 * is written, so a bad upload stores nothing.
 *
 * Atomicity: node:sqlite has no db.transaction() method, so the
 * activity row, file write, path update, and sample rows are wrapped
 * in explicit BEGIN IMMEDIATE / COMMIT. On failure the transaction
 * rolls back and the stored file is removed best-effort.
 */
export function ingestActivity(db, uploadsDir, { userId, filename, buffer, type, startedAt }) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length === 0) throw Object.assign(new Error('empty_file'), { status: 422 });
  if (buffer.length > MAX_FILE_BYTES) throw Object.assign(new Error('file_too_large'), { status: 413 });
  const format = formatFromFilename(filename);
  if (!format) throw Object.assign(new Error('unsupported_format'), { status: 422 });
  const safeName = basename(String(filename));
  if (!safeName || safeName !== String(filename).trim()) {
    throw Object.assign(new Error('invalid_filename'), { status: 422 });
  }

  let samples = [];
  let parseStatus = 'parsed';
  let distanceM = null;
  let durationS = null;
  if (format === 'fit') {
    try {
      inspectFit(buffer);
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 422 });
    }
    let parsed;
    try {
      parsed = parseFit(buffer);
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 422 });
    }
    samples = parsed.samples;
    // Use shared stats helper so distance/duration are computed same as GPX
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
      throw Object.assign(new Error(err.message), { status: 422 });
    }
    samples = parsed.samples;
    distanceM = parsed.distanceM;
    durationS = parsed.durationS;
    parseStatus = samples.length === 0 ? 'empty' : 'parsed';
  }

  const normalizedType = normalizeActivityType(type);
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
  db.exec('BEGIN IMMEDIATE');
  try {
    // Insert with a placeholder path, then store under the real id dir
    // so the stored path never guesses an id that does not exist.
    const info = insert.run(userId, normalizedType, safeName, format, '', buffer.length, startedAt || null, parseStatus, samples.length, durationS, distanceM);
    activityId = Number(info.lastInsertRowid);
    const dir = resolve(uploadsDir, String(activityId));
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, safeName);
    writeFileSync(filePath, buffer);
    // Stored relative to the uploads root; resolved at download time so
    // no host path ever leaks into API responses.
    relativePath = `${activityId}/${safeName}`;
    db.prepare('UPDATE activities SET file_path = ? WHERE id = ?').run(relativePath, activityId);
    for (const s of samples) {
      insertSample.run(activityId, s.seq, s.t, s.elapsed_s, s.lat, s.lon, s.ele_m, s.hr_bpm, s.speed_mps, s.cadence, s.power_w);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Already out of a transaction; nothing to roll back.
    }
    if (filePath) {
      try {
        unlinkSync(filePath);
      } catch {
        // Best-effort cleanup only; the database row is already rolled back.
      }
    }
    throw err;
  }

  return {
    id: activityId,
    user_id: userId,
    type: normalizedType,
    source_filename: safeName,
    format,
    file_path: relativePath,
    file_size: buffer.length,
    started_at: startedAt || null,
    parse_status: parseStatus,
    sample_count: samples.length,
    duration_s: durationS,
    distance_m: distanceM,
  };
}
