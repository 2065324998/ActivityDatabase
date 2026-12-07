// Deterministic benchmark dataset generator (fixed seed, no network).
//
// Seeded PRNG (mulberry32) builds synthetic trackpoints; samplesToGpx
// serializes them into GPX 1.1 bytes that src/gpx.js parses (<trkpt> with
// <time> and <ele>). datasetChecksum pins a canonical stringify (sorted
// keys, floats rounded to 6 decimals) hashed with sha256, so the same
// seed always yields the same checksum.

import { createHash } from 'node:crypto';

export const DATASET_NAME = 'activity-bench';
export const DATASET_VERSION = '1';
export const DEFAULT_SEED = 42;

export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Build n deterministic trackpoints. Times start at a fixed epoch so the
// checksum does not depend on the wall clock. Measured cost note: none —
// generation is excluded from bench timings (tGen), only upload is timed.
export function generateActivitySamples(seed, n) {
  const rand = mulberry32(seed);
  const baseLat = 51.0;
  const baseLon = 0.0;
  const baseTime = Date.parse('2026-01-01T07:00:00Z');
  const samples = [];
  let lat = baseLat;
  let lon = baseLon;
  for (let i = 0; i < n; i += 1) {
    lat += (rand() - 0.5) * 0.001;
    lon += (rand() - 0.5) * 0.001;
    const ele = 10 + rand() * 90;
    const hr = 120 + Math.floor(rand() * 60);
    samples.push({
      seq: i,
      lat,
      lon,
      ele_m: ele,
      hr_bpm: hr,
      t: new Date(baseTime + i * 1000).toISOString(),
    });
  }
  return samples;
}

// Serialize seeded samples to GPX bytes parseable by src/gpx.js.
export function samplesToGpx(samples, name = 'bench') {
  const pts = samples
    .map(
      (s) =>
        `    <trkpt lat="${s.lat.toFixed(6)}" lon="${s.lon.toFixed(6)}"><ele>${s.ele_m.toFixed(1)}</ele><time>${s.t}</time><extensions><gpxtpx:hr>${s.hr_bpm}</gpxtpx:hr></extensions></trkpt>`,
    )
    .join('\n');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="${name}" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk><name>${name}</name><trkseg>\n${pts}\n  </trkseg></trk>\n</gpx>\n`,
    'utf8',
  );
}

// Build the full dataset: one GPX buffer per activity, each derived from
// seed + index so activities differ but stay deterministic.
export function generateDataset(seed = DEFAULT_SEED, config = {}) {
  const activities = config.activities ?? 20;
  const samplesPerActivity = config.samplesPerActivity ?? config.samples ?? 200;
  const items = [];
  for (let i = 0; i < activities; i += 1) {
    const samples = generateActivitySamples(Number(seed) * 1000 + i + 1, samplesPerActivity);
    items.push({
      filename: `bench-${i + 1}.gpx`,
      gpx: samplesToGpx(samples, `bench-${i + 1}`),
    });
  }
  return { name: DATASET_NAME, version: DATASET_VERSION, activities: items };
}

function canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 1e6) / 1e6;
  }
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

// Canonical checksum: sorted keys + 6-decimal float rounding, sha256 hex.
export function datasetChecksum(dataset) {
  const canonical = JSON.stringify(canonicalize(dataset));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
