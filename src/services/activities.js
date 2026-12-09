import { mkdirSync, unlinkSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { formatFromFilename, normalizeActivityType, parseTrackpoints } from '../gpx.js';
import { MAX_FILE_BYTES, ALLOWED_FORMATS } from '../constants.js';
import { parseActivityBuffer } from '../ingest.js';
import { buildOutline, averageHr } from '../outline.js';
import { timed } from './dbStats.js';

// Explicit list columns: the card art and figures need the outline fields,
// while GET /api/activities strips them back out in src/app.js so the JSON
// API shape stays unchanged (AC-25 guardrail).
const LIST_COLUMNS = [
  'id',
  'user_id',
  'type',
  'raw_sport',
  'source_filename',
  'format',
  'file_path',
  'file_size',
  'started_at',
  'parse_status',
  'sample_count',
  'duration_s',
  'distance_m',
  'lap_time_s',
  'lap_distance_m',
  'lap_calories',
  'lap_avg_hr',
  'lap_max_hr',
  'outline_kind',
  'outline_points',
  'avg_hr',
  'created_at',
].join(', ');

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

export { MAX_FILE_BYTES, ALLOWED_FORMATS };

function throwWithStatus(message, status) {
  throw Object.assign(new Error(message), { status });
}

/**
 * Split TCX text into one entry per `<Activity>` block. Kept module-local
 * (not exported) so the export surface counted by
 * test/ac4-generalization.test.js stays unchanged.
 *
 * The match is namespace- and case-tolerant (`<tcx:Activity>`,
 * `<Activity>`), and `Sport` is read from the full opening-tag match
 * (`m[0]`): it lives on the tag itself, not inside the block. Start time
 * comes from the first `<Id>` inside the block, normalized to ISO when it
 * parses as a date. Callers fall back to whole-file handling when this
 * returns zero or one entry.
 */
function splitTcxActivities(text) {
  const entries = [];
  const re = /<(?:\w+:)?Activity\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Activity>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const fullMatch = m[0];
    const inner = m[1];
    const sportMatch = /Sport\s*=\s*"([^"]+)"/i.exec(fullMatch);
    const idMatch = /<(?:\w+:)?Id>([^<]+)<\/(?:\w+:)?Id>/i.exec(inner);
    let startedAt = null;
    if (idMatch) {
      const raw = idMatch[1].trim();
      const ms = Date.parse(raw);
      startedAt = Number.isFinite(ms) ? new Date(ms).toISOString() : raw;
    }
    entries.push({
      sport: sportMatch ? sportMatch[1] : null,
      startedAt,
      // Full match (not just inner): the `<Activity>` tag itself keeps a
      // trackpoint-less block parseable as `empty` instead of `not_gpx_tcx`.
      blockText: fullMatch,
    });
  }
  return entries;
}

/**
 * Parse phase – runs BEFORE any DB transaction, so we never hold
 * the write lock during slow parsing.
 * Delegates to shared pure helper parseActivityBuffer in src/ingest.js (G3)
 * plus service-level safeName check. Preserves error bodies identical to before.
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
  // Delegate core parsing to shared helper (includes empty, too_large, unsupported checks again but same messages)
  const parsed = parseActivityBuffer({ filename, buffer, type, startedAt });
  return {
    ...parsed,
    safeName,
    fileSize: buffer.length,
  };
}

export function createActivityService({ db, uploadsRoot }) {
  const uploadsRootResolved = resolve(uploadsRoot);

  return {
    listForUser(userId, { type, from, to, limit, offset } = {}) {
      return timed('activity-list', () => {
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
            `SELECT ${LIST_COLUMNS} FROM activities WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(started_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`,
          )
          .all(...params, l, o);
        const total = db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE ${clauses.join(' AND ')}`).get(...params).n;
        return { rows, total };
      });
    },

    getForUser(userId, id) {
      return timed('activity-detail', () => {
        const row = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
        return row;
      });
    },

    updateForUser(userId, id, { type, startedAt } = {}) {
      return timed('activity-update', () => {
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
      });
    },

    deleteForUser(userId, id) {
      return timed('activity-delete', () => {
        // Sibling activities from one multi-`<Activity>` TCX share a single
        // stored raw file: every row carries the same `file_path`, which
        // names the FIRST inserted id's directory (for example `42/name.tcx`
        // stays even after row 42 is deleted). The raw file is removed only
        // when no row references it anymore.
        db.exec('BEGIN IMMEDIATE');
        let found = false;
        let filePath = null;
        let remaining = 0;
        try {
          const existing =
            db.prepare('SELECT id, file_path FROM activities WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
          if (!existing) {
            found = false;
          } else {
            found = true;
            filePath = existing.file_path;
            db.prepare('DELETE FROM samples WHERE activity_id = ?').run(id);
            db.prepare('DELETE FROM activities WHERE id = ? AND user_id = ?').run(id, userId);
            // Refcount inside the transaction: concurrent sibling deletes
            // serialize on BEGIN IMMEDIATE, so at most one sees count 0.
            remaining = db.prepare('SELECT COUNT(*) AS n FROM activities WHERE file_path = ?').get(filePath).n;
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

        if (found && remaining === 0 && filePath) {
          // Remove the shared file's directory, derived from the stored path
          // (not the deleted id): for a surviving sibling the file lives
          // under the first id's dir. The numeric guard keeps this from ever
          // resolving outside per-id upload directories.
          const seg = String(filePath).split('/')[0];
          if (/^\d+$/.test(seg)) {
            const dir = resolve(uploadsRootResolved, seg);
            if (existsSync(dir)) {
              try {
                rmSync(dir, { recursive: true, force: true });
              } catch (e) {
                // best-effort after commit, log warning but row already gone
                console.warn('[activity-database] failed to remove upload dir', dir, e?.message || e);
              }
            }
          }
        }

        return found;
      });
    },

    // One-shot backfill for rows imported before the outline columns
    // existed (NULL outline_kind). Reads each row's samples once, writes the
    // same import-time values uploadForUser stores. Rerunning is safe: rows
    // with a stored outline are skipped, and the rest get identical values
    // rewritten.
    backfillOutlines() {
      // Offline script path, not a request operation: deliberately outside
      // timed(), whose keys must all fire on the HTTP journey the
      // db-stats tests cover.
      const pending = db
        .prepare('SELECT id, parse_status FROM activities WHERE outline_kind IS NULL')
        .all();
      const getSamples = db.prepare(
        'SELECT lat, lon, hr_bpm FROM samples WHERE activity_id = ? ORDER BY seq',
      );
      const mark = db.prepare(
        'UPDATE activities SET outline_kind = ?, outline_points = ?, avg_hr = ? WHERE id = ?',
      );
      let updated = 0;
      for (const row of pending) {
        const samples = getSamples.all(row.id);
        const outline = buildOutline(samples, row.parse_status);
        const avgHr = averageHr(samples);
        mark.run(
          outline.kind,
          outline.kind ? JSON.stringify(outline.points) : null,
          avgHr,
          row.id,
        );
        updated += 1;
      }
      return { updated };
    },

    uploadForUser(userId, { filename, buffer, type, startedAt, seedPath } = {}) {
      // Service-time stat: covers parse plus file write plus inserts,
      // not database time alone.
      return timed('activity-insert', () => {
        // --- Parse before BEGIN (Architecture review flag 1) ---
        const parsed = parseBuffer({ filename, buffer, type, startedAt });

        // One entry per activity row. GPX, FIT and single-`<Activity>` TCX
        // keep the historical single-entry path byte-identical; a TCX file
        // with several `<Activity>` blocks fans out to one entry per block,
        // each with its own sport, start, samples and totals.
        let entries;
        if (parsed.format === 'tcx') {
          const blocks = splitTcxActivities(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : Buffer.from(buffer).toString('utf8'));
          if (blocks.length > 1) {
            entries = blocks.map((block) => {
              let blockParsed;
              try {
                blockParsed = parseTrackpoints(block.blockText, 'tcx');
              } catch (err) {
                if (err.message !== 'not_gpx_tcx') throwWithStatus(err.message, 422);
                // A block with `<Activity>` tags but no parseable trackpoints
                // stores as `empty` (or `summary` below when it has laps),
                // mirroring the whole-file path for the same shape.
                blockParsed = { samples: [], distanceM: null, durationS: null, tcx: null };
              }
              const lapTotals = blockParsed.tcx ? blockParsed.tcx.lapTotals : null;
              // Explicit caller type/startedAt win over every block; otherwise
              // the block's own Sport and <Id> win (first-Activity-wins per
              // block, samples still scanned from the block text).
              const normalizedType = parsed.typeProvided
                ? parsed.normalizedType
                : normalizeActivityType(block.sport ?? parsed.normalizedType);
              const startedAt = parsed.startedAtProvided ? parsed.startedAt : (block.startedAt ?? parsed.startedAt);
              // Same rule as ingest: series primary when positioned, lap
              // totals authoritative when no point carries a position.
              let distanceM = blockParsed.distanceM;
              let durationS = blockParsed.durationS;
              if ((blockParsed.positionedCount ?? 0) > 0) {
                if (durationS == null) durationS = lapTotals?.timeS ?? null;
                if (distanceM == null) distanceM = lapTotals?.distanceM ?? null;
              } else {
                if (lapTotals?.timeS != null) durationS = lapTotals.timeS;
                if (lapTotals?.distanceM != null) distanceM = lapTotals.distanceM;
              }
              let parseStatus = blockParsed.samples.length === 0 ? 'empty' : 'parsed';
              if (blockParsed.samples.length === 0 && (lapTotals?.lapCount ?? 0) > 0) parseStatus = 'summary';
              return {
                samples: blockParsed.samples,
                parseStatus,
                distanceM,
                durationS,
                normalizedType,
                startedAt,
                rawSport: block.sport,
                lapTotals,
              };
            });
          }
        }
        entries ??= [
          {
            samples: parsed.samples,
            parseStatus: parsed.parseStatus,
            distanceM: parsed.distanceM,
            durationS: parsed.durationS,
            normalizedType: parsed.normalizedType,
            startedAt: parsed.startedAt,
            rawSport: parsed.rawSport,
            lapTotals: parsed.lapTotals,
          },
        ];

        const insert = db.prepare(
          `INSERT INTO activities
          (user_id, type, raw_sport, source_filename, format, file_path, file_size, started_at, parse_status, sample_count, duration_s, distance_m,
           lap_time_s, lap_distance_m, lap_calories, lap_avg_hr, lap_max_hr, outline_kind, outline_points, avg_hr)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertSample = db.prepare(
          `INSERT INTO samples
          (activity_id, seq, t, elapsed_s, lat, lon, ele_m, hr_bpm, speed_mps, cadence, power_w, distance_m)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const rawBytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        let firstActivityId = null;
        let filePath = null;
        let relativePath = '';
        const rows = [];

        // --- Single transaction location (guardrail 2): N rows, one file ---
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const entry of entries) {
            const lap = entry.lapTotals ?? {};
            // Single card-art write location: the picture and the average
            // heart rate are frozen at import, so the list never reads
            // raw samples.
            const outline = buildOutline(entry.samples, entry.parseStatus);
            const avgHr = averageHr(entry.samples);
            const info = insert.run(
              userId,
              entry.normalizedType,
              entry.rawSport ?? null,
              parsed.safeName,
              parsed.format,
              '',
              parsed.fileSize,
              entry.startedAt,
              entry.parseStatus,
              entry.samples.length,
              entry.durationS,
              entry.distanceM,
              lap.timeS ?? null,
              lap.distanceM ?? null,
              lap.calories ?? null,
              lap.avgHr ?? null,
              lap.maxHr ?? null,
              outline.kind,
              outline.kind ? JSON.stringify(outline.points) : null,
              avgHr,
            );
            const activityId = Number(info.lastInsertRowid);
            if (firstActivityId === null) {
              // The raw file is stored once, under the first row's directory;
              // every sibling row shares this exact `file_path`.
              firstActivityId = activityId;
              const dir = resolve(uploadsRootResolved, String(activityId));
              mkdirSync(dir, { recursive: true });
              filePath = join(dir, parsed.safeName);
              // Write file inside transaction block so failure triggers rollback+cleanup
              writeFileSync(filePath, rawBytes);
              relativePath = `${activityId}/${parsed.safeName}`;
            }
            db.prepare('UPDATE activities SET file_path = ? WHERE id = ?').run(relativePath, activityId);
            const entryRows = entry.samples;
            timed('sample-insert', () => {
              for (const s of entryRows) {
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
                  s.distance_m ?? null,
                );
              }
            });
            rows.push({
              id: activityId,
              user_id: userId,
              type: entry.normalizedType,
              raw_sport: entry.rawSport ?? null,
              source_filename: parsed.safeName,
              format: parsed.format,
              file_path: relativePath,
              file_size: parsed.fileSize,
              started_at: entry.startedAt,
              parse_status: entry.parseStatus,
              sample_count: entry.samples.length,
              duration_s: entry.durationS,
              distance_m: entry.distanceM,
              lap_time_s: lap.timeS ?? null,
              lap_distance_m: lap.distanceM ?? null,
              lap_calories: lap.calories ?? null,
              lap_avg_hr: lap.avgHr ?? null,
              lap_max_hr: lap.maxHr ?? null,
              outline_kind: outline.kind,
              outline_points: outline.kind ? JSON.stringify(outline.points) : null,
              avg_hr: avgHr,
            });
          }
          // Demo-seed ledger (AC-30): the success row commits atomically
          // with the activity rows. A crash before COMMIT reimports the
          // file on restart; a crash after COMMIT skips it. The plain
          // INSERT (not OR REPLACE) turns a double-import race into a
          // rolled-back transaction instead of duplicate activity rows.
          if (seedPath != null) {
            db.prepare(
              `INSERT INTO seed_files (path, status, reason, activity_count)
               VALUES (?, 'imported', NULL, ?)`,
            ).run(seedPath, rows.length);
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

        // Backward-compatible shape: the first activity's fields stay on the
        // top level (old callers read `.id`, `.sample_count`, ...), and the
        // full per-`<Activity>` list is available as `.activities`.
        return { ...rows[0], activities: rows };
      });
    },
  };
}
