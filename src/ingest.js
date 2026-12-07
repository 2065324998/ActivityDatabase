import { parseTrackpoints, normalizeActivityType, formatFromFilename, computeStatsFromSamples } from './gpx.js';
import { inspectFit, parseFit } from './fit.js';
import { MAX_FILE_BYTES, ALLOWED_FORMATS } from './constants.js';

export { MAX_FILE_BYTES, ALLOWED_FORMATS };

/**
 * Pure parsing/validation helper – no DB, no file write, no transaction.
 * This keeps the single transaction location in src/services/activities.js
 * per guardrail 2. The transaction owner is the service layer.
 */
export function parseActivityBuffer({ filename, buffer, type, startedAt }) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length === 0) throw Object.assign(new Error('empty_file'), { status: 422 });
  if (buffer.length > MAX_FILE_BYTES) throw Object.assign(new Error('file_too_large'), { status: 413 });
  const format = formatFromFilename(filename);
  if (!format) throw Object.assign(new Error('unsupported_format'), { status: 422 });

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

  return {
    samples,
    parseStatus,
    distanceM,
    durationS,
    format,
    normalizedType,
    startedAt: startedAt || null,
  };
}

// Legacy export kept for compatibility: if something still imports ingestActivity,
// delegate to validation-only path and throw to indicate DB path moved.
// The real ingest now lives in src/services/activities.js.
// We export a wrapper that preserves signature but no longer owns the transaction
// on its own – it reuses parseActivityBuffer for validation and expects caller
// to handle file write. To avoid duplicating BEGIN, we intentionally do not
// implement DB logic here; service tests do not use this function.
export function ingestActivity() {
  throw new Error('ingestActivity moved to src/services/activities.js – use activities.uploadForUser');
}
