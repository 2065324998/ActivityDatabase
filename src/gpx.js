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
    const lat = numIn(block, /<(?:\w+:)?LatitudeDegrees>([^<]+)<\/(?:\w+:)?LatitudeDegrees>/i);
    const lon = numIn(block, /<(?:\w+:)?LongitudeDegrees>([^<]+)<\/(?:\w+:)?LongitudeDegrees>/i);
    if (lat == null || lon == null) continue;
    const timeMatch = block.match(/<(?:\w+:)?Time>([^<]+)<\/(?:\w+:)?Time>/i);
    points.push({
      lat,
      lon,
      ele_m: numIn(block, /<(?:\w+:)?AltitudeMeters>([^<]+)<\/(?:\w+:)?AltitudeMeters>/i),
      t: timeMatch ? timeMatch[1].trim() : null,
      hr_bpm: numIn(block, /<(?:\w+:)?HeartRateBpm>[\s\S]*?<(?:\w+:)?Value>([^<]+)<\/(?:\w+:)?Value>/i),
      speed_mps: numIn(block, /<(?:\w+:)?Speed>([^<]+)<\/(?:\w+:)?Speed>/i),
      cadence: numIn(block, /<(?:\w+:)?Cadence>([^<]+)<\/(?:\w+:)?Cadence>/i),
      power_w: numIn(block, /<(?:\w+:)?Watts>([^<]+)<\/(?:\w+:)?Watts>/i),
    });
  }
  return points;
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
  let prev = null;
  let prevTime = null;
  let firstTime = null;
  let lastTime = null;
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
    if (prev && hasTime && prevTime !== null) {
      const dt = (timeMs - prevTime) / 1000;
      const d = haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
      distanceM += d;
      if (speed == null && dt > 0) speed = d / dt;
    }
    if (prev) {
      // distance already added above when both points are timed; for
      // untimed consecutive points add it here via the same rule.
      if (!hasTime || prevTime === null) {
        distanceM += haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
      }
    }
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
    };
  });
  const durationS = firstTime !== null && lastTime !== null ? (lastTime - firstTime) / 1000 : null;
  return { samples, distanceM, durationS };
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
