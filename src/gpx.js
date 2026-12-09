// GPX 1.1 / TCX trackpoint parsing without an XML dependency.
//
// Supported: <trkpt lat=".." lon=".."> blocks with <time>, <ele>,
// <speed>, and <extensions> heart rate / cadence / power, plus
// TCX <Trackpoint> blocks with <Time>, <Position>, <AltitudeMeters>,
// <HeartRateBpm><Value>, <Cadence>, and extension Speed.
// Limits, stated plainly: this is pattern extraction over well-formed
// Garmin exports, not a general XML parser. It does not handle
// CDATA or nested trkpt elements. Namespace-prefixed twins of the
// known tags (for example `<tcx:Trackpoint>`) are accepted.
// Unparseable files are rejected by the
// caller before anything is stored; a file with a <trk>/<trkseg>
// wrapper but zero trackpoints yields zero samples, not an error,
// so the caller can decide from parseStatus.
// Speed: taken from the point when present; otherwise computed from
// haversine distance over elapsed time between consecutive timed
// points. Distance and duration are computed once at ingest.

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function computeStatsFromSamples(samples) {
  if (!samples || samples.length === 0) {
    return { distanceM: null, durationS: null };
  }
  let firstTime = null;
  let lastTime = null;
  let distanceM = 0;
  let prevPos = null;
  let hasPos = false;
  for (const s of samples) {
    const t = s.t ? Date.parse(s.t) : NaN;
    if (Number.isFinite(t)) {
      if (firstTime === null) firstTime = t;
      lastTime = t;
    }
    if (s.lat != null && s.lon != null) {
      hasPos = true;
      if (prevPos) {
        distanceM += haversineMeters(prevPos.lat, prevPos.lon, s.lat, s.lon);
      }
      prevPos = s;
    }
  }
  const durationS = firstTime !== null && lastTime !== null ? (lastTime - firstTime) / 1000 : null;
  if (!hasPos) {
    return { distanceM: null, durationS };
  }
  return { distanceM, durationS };
}

function numIn(block, pattern) {
  const m = block.match(pattern);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

function parseGpxPoints(text) {
  const points = [];
  const re = /<trkpt\s+[^>]*lat="([^"]+)"[^>]*lon="([^"]+)"[^>]*>([\s\S]*?)<\/trkpt>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const block = m[3];
    const timeMatch = block.match(/<time>([^<]+)<\/time>/i);
    const time = timeMatch ? timeMatch[1].trim() : null;
    points.push({
      lat,
      lon,
      ele_m: numIn(block, /<ele>([^<]+)<\/ele>/i),
      t: time,
      hr_bpm: numIn(block, /<(?:\w+:)?hr>([^<]+)<\/(?:\w+:)?hr>/i),
      speed_mps: numIn(block, /<speed>([^<]+)<\/speed>/i),
      cadence: numIn(block, /<(?:\w+:)?cad>([^<]+)<\/(?:\w+:)?cad>/i),
      power_w:
        numIn(block, /<(?:\w+:)?power>([^<]+)<\/(?:\w+:)?power>/i) ??
        numIn(block, /<power>([^<]+)<\/power>/i),
    });
  }
  return points;
}

function parseTcxPoints(text) {
  const points = [];
  const re = /<(?:\w+:)?Trackpoint>([\s\S]*?)<\/(?:\w+:)?Trackpoint>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const block = m[1];
    // Every trackpoint is kept, even without a <Position>: gaps stay gaps
    // (null lat/lon), never dropped. Callers skip unpositioned points for
    // distance/speed and the map plots positioned points only.
    const timeMatch = block.match(/<(?:\w+:)?Time>([^<]+)<\/(?:\w+:)?Time>/i);
    points.push({
      lat: numIn(block, /<(?:\w+:)?LatitudeDegrees>([^<]+)<\/(?:\w+:)?LatitudeDegrees>/i),
      lon: numIn(block, /<(?:\w+:)?LongitudeDegrees>([^<]+)<\/(?:\w+:)?LongitudeDegrees>/i),
      ele_m: numIn(block, /<(?:\w+:)?AltitudeMeters>([^<]+)<\/(?:\w+:)?AltitudeMeters>/i),
      t: timeMatch ? timeMatch[1].trim() : null,
      hr_bpm: numIn(block, /<(?:\w+:)?HeartRateBpm[^>]*>[\s\S]*?<(?:\w+:)?Value>([^<]+)<\/(?:\w+:)?Value>/i),
      speed_mps: numIn(block, /<(?:\w+:)?Speed>([^<]+)<\/(?:\w+:)?Speed>/i),
      cadence: numIn(block, /<(?:\w+:)?Cadence>([^<]+)<\/(?:\w+:)?Cadence>/i),
      power_w: numIn(block, /<(?:\w+:)?Watts>([^<]+)<\/(?:\w+:)?Watts>/i),
      distance_m: numIn(block, /<(?:\w+:)?DistanceMeters>([^<]+)<\/(?:\w+:)?DistanceMeters>/i),
    });
  }
  return points;
}

// Module-local (not exported: src/gpx.js keeps exactly 5 exports per the
// export-count gate). Reads the first `<Activity>` block's `Sport` and `<Id>`
// — first-Activity-wins for multi-Activity files — plus every `<Lap>` totals
// block. Samples are still scanned globally by parseTcxPoints; that mismatch
// on multi-Activity files is accepted because the service layer re-parses
// each block separately.
function parseTcxHeader(text) {
  const activityMatch = /<(?:\w+:)?Activity\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Activity>/i.exec(text);
  const inner = activityMatch ? activityMatch[1] : text;
  const sportMatch = /Sport\s*=\s*"([^"]+)"/i.exec(activityMatch ? activityMatch[0] : '');
  let startedAt = null;
  const idMatch = /<(?:\w+:)?Id>([^<]+)<\/(?:\w+:)?Id>/i.exec(inner);
  if (idMatch) {
    const raw = idMatch[1].trim();
    const ms = Date.parse(raw);
    startedAt = Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const laps = [];
  const lapRe = /<(?:\w+:)?Lap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Lap>/gi;
  let lm;
  while ((lm = lapRe.exec(inner)) !== null) {
    const block = lm[1];
    laps.push({
      timeS: numIn(block, /<(?:\w+:)?TotalTimeSeconds>([^<]+)<\/(?:\w+:)?TotalTimeSeconds>/i),
      distanceM: numIn(block, /<(?:\w+:)?DistanceMeters>([^<]+)<\/(?:\w+:)?DistanceMeters>/i),
      calories: numIn(block, /<(?:\w+:)?Calories>([^<]+)<\/(?:\w+:)?Calories>/i),
      avgHr: numIn(block, /<(?:\w+:)?AverageHeartRateBpm[^>]*>[\s\S]*?<(?:\w+:)?Value>([^<]+)<\/(?:\w+:)?Value>/i),
      maxHr: numIn(block, /<(?:\w+:)?MaximumHeartRateBpm[^>]*>[\s\S]*?<(?:\w+:)?Value>([^<]+)<\/(?:\w+:)?Value>/i),
    });
  }
  return { sport: sportMatch ? sportMatch[1] : null, startedAt, laps };
}

// Module-local companion to parseTcxHeader. Sums lap totals; avgHr is the
// mean of the laps that carry one, maxHr the max of those that carry one.
// Missing values stay null, never 0.
function sumLapTotals(laps) {
  const list = Array.isArray(laps) ? laps : [];
  let timeS = null;
  let distanceM = null;
  let calories = null;
  let avgHr = null;
  let maxHr = null;
  if (list.length > 0) {
    let t = 0;
    let tHas = false;
    let d = 0;
    let dHas = false;
    let c = 0;
    let cHas = false;
    const avgs = [];
    const maxs = [];
    for (const lap of list) {
      if (lap.timeS != null) {
        t += lap.timeS;
        tHas = true;
      }
      if (lap.distanceM != null) {
        d += lap.distanceM;
        dHas = true;
      }
      if (lap.calories != null) {
        c += lap.calories;
        cHas = true;
      }
      if (lap.avgHr != null) avgs.push(lap.avgHr);
      if (lap.maxHr != null) maxs.push(lap.maxHr);
    }
    timeS = tHas ? t : null;
    distanceM = dHas ? d : null;
    calories = cHas ? c : null;
    avgHr = avgs.length > 0 ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null;
    maxHr = maxs.length > 0 ? Math.max(...maxs) : null;
  }
  return { timeS, distanceM, calories, avgHr, maxHr, lapCount: list.length };
}

/**
 * Parse GPX/TCX text into ordered samples plus totals.
 * Throws Error('empty_file' | 'not_gpx_tcx' | 'no_trackpoints' handled
 * by caller) — see parseActivityFile: an XML file with no trackpoints
 * returns samples: [] with parseStatus 'empty', so callers can store
 * the file without inventing series data.
 */
export function parseTrackpoints(text, format) {
  if (!text || !text.trim()) throw new Error('empty_file');
  const points = format === 'tcx' ? parseTcxPoints(text) : parseGpxPoints(text);
  const usable = format === 'gpx' && points.length === 0 ? parseTcxPoints(text) : points;
  // Tag gate: same four markers as before (`<trk`, `<Trackpoint`,
  // `<Activity`, `<gpx`), additionally accepting a namespace prefix such as
  // `<tcx:Activity>`. Case stays significant, as with the old `includes`.
  if (!/<(\w+:)?(trk|Trackpoint|Activity|gpx)/.test(text)) {
    throw new Error('not_gpx_tcx');
  }
  let distanceM = 0;
  let hasPos = false;
  let positionedCount = 0;
  let prev = null;
  let prevTime = null;
  let firstTime = null;
  let lastTime = null;
  const hasPosition = (p) => p && p.lat != null && p.lon != null;
  const samples = usable.map((p, i) => {
    const timeMs = p.t ? Date.parse(p.t) : NaN;
    const hasTime = Number.isFinite(timeMs);
    if (hasTime) {
      if (firstTime === null) firstTime = timeMs;
      lastTime = timeMs;
    }
    let elapsed = null;
    if (hasTime && firstTime !== null) elapsed = (timeMs - firstTime) / 1000;
    let speed = p.speed_mps;
    // Distance and derived speed need two positioned points: unpositioned
    // points are kept in the series but never feed haversineMeters, so the
    // total stays a number (never NaN) and never invents distance for gaps.
    if (hasPosition(prev) && hasPosition(p)) {
      hasPos = true;
      if (hasTime && prevTime !== null) {
        const dt = (timeMs - prevTime) / 1000;
        const d = haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
        distanceM += d;
        if (speed == null && dt > 0) speed = d / dt;
      } else {
        distanceM += haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
      }
    } else if (hasPosition(p)) {
      hasPos = true;
    }
    if (hasPosition(p)) positionedCount += 1;
    prev = p;
    prevTime = hasTime ? timeMs : prevTime;
    return {
      seq: i,
      t: hasTime ? new Date(timeMs).toISOString() : null,
      elapsed_s: elapsed,
      lat: p.lat,
      lon: p.lon,
      ele_m: p.ele_m,
      hr_bpm: p.hr_bpm,
      speed_mps: speed,
      cadence: p.cadence,
      power_w: p.power_w,
      distance_m: p.distance_m ?? null,
    };
  });
  const durationS = firstTime !== null && lastTime !== null ? (lastTime - firstTime) / 1000 : null;
  // No positioned point means no measured series distance: null, not 0.
  // Callers (ingest) may fall back to lap totals instead of inventing one.
  if (!hasPos) distanceM = null;
  // TCX header and lap totals ride along additively: GPX callers ignore
  // them, TCX ingest uses them for sport, start time, and fallbacks.
  let tcx = null;
  if (format === 'tcx') {
    const header = parseTcxHeader(text);
    tcx = { sport: header.sport, startedAt: header.startedAt, laps: header.laps, lapTotals: sumLapTotals(header.laps) };
  }
  return { samples, distanceM, durationS, positionedCount, tcx };
}

export function normalizeActivityType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (['run', 'running', 'jog'].includes(t)) return 'run';
  if (['ride', 'cycling', 'cycle', 'bike', 'biking'].includes(t)) return 'ride';
  if (['swim', 'swimming'].includes(t)) return 'swim';
  if (['walk', 'walking'].includes(t)) return 'walk';
  if (['hike', 'hiking'].includes(t)) return 'hike';
  if (['workout', 'training', 'strength'].includes(t)) return 'workout';
  return 'other';
}

export function formatFromFilename(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.gpx')) return 'gpx';
  if (lower.endsWith('.fit')) return 'fit';
  if (lower.endsWith('.tcx')) return 'tcx';
  return null;
}
