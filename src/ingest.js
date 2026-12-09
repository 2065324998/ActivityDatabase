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
  let rawSport = null;
  let lapTotals = null;
  // Blank/whitespace-only counts as not provided: the file's own values win.
  const typeProvided = type !== undefined && type !== null && String(type).trim() !== '';
  const startedAtProvided = startedAt !== undefined && startedAt !== null && String(startedAt).trim() !== '';
  let normalizedType = normalizeActivityType(type);
  startedAt = startedAtProvided ? startedAt : null;

  // Explicit FIT sport map: only run and ride survive as types, everything
  // else stays `other` with its name kept in raw_sport. This deliberately
  // does NOT reuse normalizeActivityType, which returns swim/walk/hike.
  const fitActivityType = (sport) => {
    const s = String(sport ?? '').trim().toLowerCase();
    if (s === 'running') return 'run';
    if (s === 'cycling') return 'ride';
    return 'other';
  };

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
    const fit = parsed.fit ?? { sport: null, subSport: null, rawSport: null, startedAtMs: null, lapTotals: null };
    const fitLapTotals = fit.lapTotals ?? { timeS: null, distanceM: null, calories: null, avgHr: null, maxHr: null, lapCount: 0 };
    rawSport = fit.rawSport;
    lapTotals = fitLapTotals;
    // File sport and session start apply unless the caller passed a value:
    // an explicit caller type/startedAt always wins.
    if (!typeProvided) normalizedType = fitActivityType(fit.sport);
    if (!startedAtProvided) startedAt = fit.startedAtMs != null ? new Date(fit.startedAtMs).toISOString() : null;
    // Distance authority, mirroring the TCX branch: the haversine series sum
    // stays primary whenever any point carries a position (device per-sample
    // distance is kept on the samples, never summed into the file total);
    // lap sums fill nulls only, never 0s. With no positioned point the
    // series cannot measure distance, so the file's own lap sums are
    // authoritative for duration and distance instead.
    const positionedCount = samples.filter((s) => s.lat != null && s.lon != null).length;
    if (positionedCount > 0) {
      if (durationS == null) durationS = fitLapTotals.timeS ?? null;
      if (distanceM == null) distanceM = fitLapTotals.distanceM ?? null;
    } else {
      if (fitLapTotals.timeS != null) durationS = fitLapTotals.timeS;
      if (fitLapTotals.distanceM != null) distanceM = fitLapTotals.distanceM;
    }
    // A FIT file with no record messages but lap totals imports as a
    // summary-only workout, never discarded or shown as empty.
    if (samples.length === 0 && (fitLapTotals.lapCount ?? 0) > 0) parseStatus = 'summary';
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
    if (format === 'tcx' && parsed.tcx) {
      const tcx = parsed.tcx;
      rawSport = tcx.sport;
      lapTotals = tcx.lapTotals;
      // File sport and <Id> apply unless the caller passed a value: an
      // explicit caller type/startedAt always wins.
      if (!typeProvided) normalizedType = normalizeActivityType(tcx.sport ?? type);
      if (!startedAtProvided) startedAt = tcx.startedAt ?? null;
      // Series stats stay primary for positioned files; lap totals fill only
      // nulls, never 0s. With no positioned point the series cannot measure
      // distance and timestamp spans include stopped time, so the file's own
      // lap totals are authoritative for duration and distance instead.
      if ((parsed.positionedCount ?? 0) > 0) {
        if (durationS == null) durationS = tcx.lapTotals.timeS ?? null;
        if (distanceM == null) distanceM = tcx.lapTotals.distanceM ?? null;
      } else {
        if (tcx.lapTotals.timeS != null) durationS = tcx.lapTotals.timeS;
        if (tcx.lapTotals.distanceM != null) distanceM = tcx.lapTotals.distanceM;
      }
      // A TCX file with no trackpoints but lap totals imports as a
      // summary-only workout, never discarded or shown as empty.
      if (samples.length === 0 && tcx.lapTotals.lapCount > 0) parseStatus = 'summary';
    }
  }

  return {
    samples,
    parseStatus,
    distanceM,
    durationS,
    format,
    normalizedType,
    startedAt: startedAt || null,
    rawSport,
    lapTotals,
    typeProvided,
    startedAtProvided,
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
