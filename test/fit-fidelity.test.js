import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { parseActivityBuffer } from '../src/ingest.js';
import { FIT_EPOCH_OFFSET } from '../src/fit.js';

const RAW_DIR = join(import.meta.dirname, '..', 'raw_data', 'workouts', 'fit');

let app;
let uploadsDir;
let rawMtimes;

// Sport/sub-sport names the corpus actually uses, transcribed from the
// Garmin FIT profile (not from src/fit.js) so this oracle stays independent.
const SPORT_TEST = {
  0: 'generic', 1: 'running', 2: 'cycling', 3: 'transition',
  4: 'fitness_equipment', 5: 'swimming', 10: 'training', 11: 'walking',
  15: 'rowing',
};
const SUB_TEST = {
  0: 'generic', 1: 'treadmill', 4: 'track', 6: 'indoor_cycling',
  14: 'indoor_rowing', 15: 'elliptical', 16: 'stair_climbing',
  17: 'lap_swimming', 18: 'open_water', 20: 'strength_training',
  26: 'cardio_training', 58: 'virtual_activity',
};

const SUMMARY_NINE = [
  'dado0583_398261625049.fit',
  'dado0583_493088583179.fit',
  'dado0583_321482476890.fit',
  'dado0583_484632684603.fit',
  'dado0583_20235888651.fit',
  'dado0583_314705701743.fit',
  'dado0583_51265034869.fit',
  'dado0583_51265182984.fit',
  'dado0583_51265185220.fit',
];
const EMPTY_THREE = [
  'dado0583_2629222157.fit',
  'dado0583_5847395351.fit',
  'dado0583_788064055.fit',
];
const TRUNCATED_FOUR = [
  'dado0583_20246135880.fit',
  'dado0583_2699558100.fit',
  'dado0583_2702264833.fit',
  'dado0583_2707563614.fit',
];

function snapshotMtimes() {
  const out = new Map();
  for (const name of readdirSync(RAW_DIR).sort()) {
    out.set(name, statSync(join(RAW_DIR, name)).mtimeMs);
  }
  return out;
}

// Minimal independent FIT framing: reads only what the oracle needs —
// first session (sport/sub/start), first record timestamp, per-record
// distance raws, and lap sums. Shares no code with src/fit.js.
function scanFitOracle(buf) {
  const invalid = (bt, v) => {
    if (bt === 6 || bt === 12) return v === 0xFFFFFFFF;
    if (bt === 4 || bt === 11) return v === 0xFFFF;
    if (bt === 0 || bt === 2 || bt === 10 || bt === 13) return v === 0xFF;
    if (bt === 5) return v === 0x7FFFFFFF;
    return true;
  };
  const readNum = (b, o, bt, le) => {
    switch (bt) {
      case 0: case 2: case 10: case 13: return b[o];
      case 1: return b.readInt8(o);
      case 3: return le ? b.readInt16LE(o) : b.readInt16BE(o);
      case 4: case 11: return le ? b.readUInt16LE(o) : b.readUInt16BE(o);
      case 5: return le ? b.readInt32LE(o) : b.readInt32BE(o);
      case 6: case 12: return le ? b.readUInt32LE(o) : b.readUInt32BE(o);
      default: return null;
    }
  };
  const hs = buf[0];
  if (hs !== 12 && hs !== 14) throw new Error('bad header');
  if (buf.subarray(8, 12).toString('ascii') !== '.FIT') throw new Error('bad sig');
  const ds = buf.readUInt32LE(4);
  if (buf.length < hs + ds) throw new Error('truncated');
  const data = buf.subarray(hs, hs + ds);
  const defs = new Map();
  const out = { session: null, firstRecordTs: null, recordDists: [], laps: [] };
  let off = 0;
  const readFields = (d, start) => {
    const vals = {};
    let cur = start;
    for (const f of d.fields) {
      vals[f.n] = { raw: readNum(data, cur, f.bt, d.le), bt: f.bt };
      cur += f.sz;
    }
    return vals;
  };
  const validNum = (entry) => {
    if (!entry || entry.raw == null) return null;
    return invalid(entry.bt, entry.raw) ? null : entry.raw;
  };
  while (off < data.length) {
    const h = data[off++];
    if (h & 0x80) {
      const d = defs.get((h >> 5) & 0x03);
      if (!d) throw new Error('undef');
      if (d.g === 20) {
        // Compressed-timestamp records carry no timestamp field; distance
        // follows the definition layout when field 5 is present.
        const v = d.hasDist ? validNum(readFields(d, off)[5]) : null;
        out.recordDists.push(v == null ? null : v / 100);
      }
      off += d.ts;
      continue;
    }
    const isDef = (h & 0x40) !== 0;
    const dev = (h & 0x20) !== 0;
    const ln = h & 0x0f;
    if (isDef) {
      const arch = data[off + 1];
      const le = arch === 0;
      const g = le ? data.readUInt16LE(off + 2) : data.readUInt16BE(off + 2);
      const nf = data[off + 4];
      off += 5;
      const fields = [];
      let ts = 0;
      let hasDist = false;
      for (let i = 0; i < nf; i++) {
        const n = data[off];
        const sz = data[off + 1];
        const bt = data[off + 2] & 0x1f;
        fields.push({ n, sz, bt });
        if (g === 20 && n === 5) hasDist = true;
        ts += sz;
        off += 3;
      }
      if (dev) {
        const dn = data[off++];
        for (let i = 0; i < dn; i++) {
          ts += data[off + 1];
          off += 3;
        }
      }
      defs.set(ln, { g, fields, ts, le, hasDist });
    } else {
      const d = defs.get(ln);
      if (!d) throw new Error('undef');
      if (d.g === 18 && out.session === null) {
        const vals = readFields(d, off);
        out.session = {
          sport: validNum(vals[5]),
          sub: validNum(vals[6]),
          start: validNum(vals[2]),
        };
      } else if (d.g === 19) {
        const vals = readFields(d, off);
        const e7 = validNum(vals[7]);
        const e8 = validNum(vals[8]);
        const e9 = validNum(vals[9]);
        out.laps.push({
          timeS: e7 != null ? e7 / 1000 : e8 != null ? e8 / 1000 : null,
          distanceM: e9 != null ? e9 / 100 : null,
          calories: validNum(vals[11]),
          avgHr: validNum(vals[15]),
          maxHr: validNum(vals[16]),
        });
      } else if (d.g === 20) {
        const vals = readFields(d, off);
        const ts = validNum(vals[253]);
        if (ts != null && out.firstRecordTs === null) out.firstRecordTs = ts;
        if (d.hasDist) {
          const v = validNum(vals[5]);
          out.recordDists.push(v == null ? null : v / 100);
        } else {
          out.recordDists.push(null);
        }
      }
      off += d.ts;
    }
  }
  return out;
}

function expectedFromOracle(oracle) {
  const s = oracle.session;
  const sportName = s && s.sport != null ? (SPORT_TEST[s.sport] ?? `sport_${s.sport}`) : null;
  const subName = s && s.sub != null ? (SUB_TEST[s.sub] ?? null) : null;
  const rawSport =
    sportName != null
      ? subName != null && subName !== 'generic'
        ? `${sportName}/${subName}`
        : sportName
      : null;
  const type = s && s.sport === 1 ? 'run' : s && s.sport === 2 ? 'ride' : 'other';
  const startRaw = s && s.start != null ? s.start : (oracle.firstRecordTs ?? null);
  const startedAt = startRaw != null ? new Date((startRaw + FIT_EPOCH_OFFSET) * 1000).toISOString() : null;
  let timeS = null;
  let distanceM = null;
  let calories = null;
  let avgHr = null;
  let maxHr = null;
  if (oracle.laps.length > 0) {
    let t = 0;
    let tHas = false;
    let d = 0;
    let dHas = false;
    let c = 0;
    let cHas = false;
    const avgs = [];
    const maxs = [];
    for (const lap of oracle.laps) {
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
  const lapTotals = { timeS, distanceM, calories, avgHr, maxHr, lapCount: oracle.laps.length };
  const status =
    oracle.recordDists.length > 0 ? 'parsed' : oracle.laps.length > 0 ? 'summary' : 'empty';
  return { type, rawSport, startedAt, lapTotals, status };
}

// Full-corpus pass, run once in before(): parse every file with the real
// ingest path and the independent oracle, and keep only summaries plus
// every mismatch. Per-file samples are compared inline and dropped.
const corpus = {
  rows: [],
  errors: [],
  mismatches: [],
  distNullSamples: 0,
  distZeroSamples: 0,
  filesWithDeviceDist: 0,
  hrFiles: 0,
};

function closeEnough(a, b) {
  if (a == null || b == null) return a === b;
  return Math.abs(a - b) < 1e-9;
}

before(async () => {
  rawMtimes = snapshotMtimes();
  uploadsDir = mkdtempSync(join(tmpdir(), 'fit-fidelity-'));
  ({ app } = buildApp({ dbPath: ':memory:', uploadsDir, secret: 'fit-fidelity-test-secret-long-enough' }));
  await app.ready();

  const names = readdirSync(RAW_DIR)
    .filter((n) => n.toLowerCase().endsWith('.fit'))
    .sort();
  for (const name of names) {
    const buf = readFileSync(join(RAW_DIR, name));
    let parsed = null;
    try {
      parsed = parseActivityBuffer({ filename: name, buffer: buf });
    } catch (err) {
      corpus.errors.push(`${name}:${err.message}`);
      continue;
    }
    const oracle = scanFitOracle(buf);
    const expected = expectedFromOracle(oracle);
    const row = {
      name,
      type: parsed.normalizedType,
      rawSport: parsed.rawSport,
      startedAt: parsed.startedAt,
      status: parsed.parseStatus,
      lapTotals: parsed.lapTotals,
      distanceM: parsed.distanceM,
      durationS: parsed.durationS,
      samples: parsed.samples.length,
      hrAny: parsed.samples.some((s) => s.hr_bpm != null),
      expected,
      oracleLaps: oracle.laps.length,
      oracleRecords: oracle.recordDists.length,
    };
    corpus.rows.push(row);
    if (row.hrAny) corpus.hrFiles += 1;
    if (parsed.samples.some((s) => s.distance_m != null)) corpus.filesWithDeviceDist += 1;

    const at = (label, actual, want) => {
      if (actual !== want) corpus.mismatches.push(`${name} ${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(want)}`);
    };
    at('type', row.type, expected.type);
    at('rawSport', row.rawSport, expected.rawSport);
    at('startedAt', row.startedAt, expected.startedAt);
    at('status', row.status, expected.status);
    at('lapCount', row.lapTotals?.lapCount ?? 0, expected.lapTotals.lapCount);
    for (const key of ['timeS', 'distanceM', 'calories', 'avgHr', 'maxHr']) {
      if (!closeEnough(row.lapTotals?.[key] ?? null, expected.lapTotals[key])) {
        corpus.mismatches.push(`${name} lapTotals.${key}: got ${row.lapTotals?.[key]} want ${expected.lapTotals[key]}`);
      }
    }
    if (parsed.samples.length !== oracle.recordDists.length) {
      corpus.mismatches.push(`${name} sample count: got ${parsed.samples.length} want ${oracle.recordDists.length}`);
    } else {
      for (let i = 0; i < parsed.samples.length; i++) {
        const got = parsed.samples[i].distance_m;
        const want = oracle.recordDists[i];
        if (got !== want) {
          corpus.mismatches.push(`${name} sample ${i} distance_m: got ${got} want ${want}`);
          if (corpus.mismatches.length > 20) break;
        }
        if (want == null && got == null) corpus.distNullSamples += 1;
        if (want === 0 && got === 0) corpus.distZeroSamples += 1;
      }
    }
  }
}, 600000);

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function fitNames() {
  return readdirSync(RAW_DIR)
    .filter((n) => n.toLowerCase().endsWith('.fit'))
    .sort();
}

async function cookieFor(email) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'a-long-password-123' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return String(res.headers['set-cookie']).split(';')[0];
}

async function uploadFit(cookie, filename, query = '') {
  const res = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${encodeURIComponent(filename)}${query}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: readFileSync(join(RAW_DIR, filename)),
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

test('fidelity: every file type, raw_sport and started_at match its session record', () => {
  assert.equal(fitNames().length, 3046);
  assert.equal(corpus.rows.length, 3042);
  assert.deepEqual(
    corpus.errors.sort(),
    TRUNCATED_FOUR.map((n) => `${n}:fit_truncated`),
  );
  assert.deepEqual(corpus.mismatches.slice(0, 20), [], 'type/raw_sport/started_at/status/lap mismatches');
  const counts = { run: 0, ride: 0, other: 0 };
  const nullStarted = [];
  for (const row of corpus.rows) {
    counts[row.type] = (counts[row.type] ?? 0) + 1;
    if (row.startedAt == null) nullStarted.push(row.name);
  }
  assert.deepEqual(counts, { run: 1172, ride: 1468, other: 402 });
  assert.deepEqual(nullStarted.sort(), EMPTY_THREE);
});

test('fidelity: per-sample distance kept, missing as null never 0', () => {
  assert.equal(corpus.filesWithDeviceDist, 2830);
  assert.ok(corpus.distNullSamples > 1000, `missing distance stays null, saw ${corpus.distNullSamples} null samples`);
  assert.ok(corpus.distZeroSamples > 0, `real device zeros stay 0, saw ${corpus.distZeroSamples}`);
});

test('parse level: nine lap-only files are summary-only with totals, three stay empty', () => {
  const byName = new Map(corpus.rows.map((r) => [r.name, r]));
  for (const name of SUMMARY_NINE) {
    const row = byName.get(name);
    assert.ok(row, `${name} parsed`);
    assert.equal(row.status, 'summary', `${name} is summary-only`);
    assert.equal(row.samples, 0);
    assert.ok((row.lapTotals?.lapCount ?? 0) > 0, `${name} has laps`);
    // Summary-only totals are the lap sums verbatim: a device-written 0 is
    // kept (never nulled), a missing total stays null (never 0-filled).
    assert.equal(row.distanceM, row.lapTotals.distanceM, `${name} keeps its distance total`);
    assert.equal(row.durationS, row.lapTotals.timeS, `${name} keeps its time total`);
  }
  const headline = byName.get('dado0583_398261625049.fit');
  assert.equal(headline.durationS, 4680);
  assert.equal(headline.distanceM, 16093.44);
  assert.equal(headline.type, 'run');
  assert.equal(headline.rawSport, 'running');
  for (const name of EMPTY_THREE) {
    const row = byName.get(name);
    assert.ok(row, `${name} parsed`);
    assert.equal(row.status, 'empty', `${name} stays empty`);
    assert.equal(row.samples, 0);
    assert.equal(row.distanceM, null);
    assert.equal(row.durationS, null);
    assert.equal(row.startedAt, null);
  }
});

test('fidelity: the 2,485 FIT activities with heart rate keep it', () => {
  assert.equal(corpus.hrFiles, 2485);
  const target = corpus.rows.find((r) => r.name === 'dado0583_100032253148.fit');
  assert.ok(target && target.hrAny, 'spot file keeps heart-rate samples');
});

test('upload to list to detail to reload journey keeps file sport and start', async () => {
  const cookie = await cookieFor('fit-journey@example.com');
  const name = 'dado0583_100032253148.fit';
  const up = await uploadFit(cookie, name);
  assert.equal(up.activities.length, 1);
  const activity = up.activity;
  assert.equal(activity.type, 'run');
  assert.equal(activity.raw_sport, 'running');
  assert.equal(activity.started_at, '2021-07-24T14:24:13.000Z');

  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);
  const listed = list.json().activities[0];
  assert.equal(listed.type, 'run');
  assert.equal(listed.raw_sport, 'running');
  assert.equal(listed.started_at, activity.started_at);

  const detail = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().activity.type, 'run');
  assert.equal(detail.json().activity.raw_sport, 'running');
  assert.equal(detail.json().activity.started_at, activity.started_at);

  const detailPage = await app.inject({
    method: 'GET',
    url: `/activities/${activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(detailPage.statusCode, 200);
  assert.ok(detailPage.body.includes('2021-07-24T14:24:13.000Z'), 'detail page shows the file date');
  assert.ok(detailPage.body.includes('running'), 'detail page keeps the file sport value');

  const series = await app.inject({
    method: 'GET',
    url: `/api/activities/${activity.id}/series?limit=10000`,
    headers: { cookie },
  });
  assert.equal(series.statusCode, 200);
  const rows = series.json().samples;
  assert.equal(rows.length, activity.sample_count);
  assert.ok(rows.some((r) => r.distance_m != null), 'per-sample distance survived the upload');
  assert.ok(rows.some((r) => r.hr_bpm != null), 'heart rate survived the upload');

  const reload = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(reload.statusCode, 200);
  assert.deepEqual(reload.json().activity, detail.json().activity);
});

test('summary-only and empty upload to reload journeys', async () => {
  const cookie = await cookieFor('fit-summary-empty@example.com');
  const sumUp = await uploadFit(cookie, 'dado0583_398261625049.fit');
  const summary = sumUp.activity;
  assert.equal(summary.parse_status, 'summary');
  assert.equal(summary.sample_count, 0);
  assert.equal(summary.lap_time_s, 4680);
  assert.equal(summary.lap_distance_m, 16093.44);

  const sumList = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(sumList.json().activities[0].parse_status, 'summary');

  const sumDetail = await app.inject({ method: 'GET', url: `/api/activities/${summary.id}`, headers: { cookie } });
  assert.equal(sumDetail.json().activity.parse_status, 'summary');
  assert.equal(sumDetail.json().activity.lap_distance_m, 16093.44);

  const sumPage = await app.inject({
    method: 'GET',
    url: `/activities/${summary.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(sumPage.statusCode, 200);
  assert.ok(sumPage.body.includes('Lap totals'), 'summary page shows its totals');
  assert.ok(sumPage.body.includes('16093.44'), 'summary page renders the lap distance');
  assert.ok(sumPage.body.includes('no time series'), 'summary page carries the note by visible text');

  const sumReload = await app.inject({ method: 'GET', url: `/api/activities/${summary.id}`, headers: { cookie } });
  assert.deepEqual(sumReload.json().activity, sumDetail.json().activity);

  const emptyUp = await uploadFit(cookie, 'dado0583_2629222157.fit');
  assert.equal(emptyUp.activity.parse_status, 'empty');
  const emptyDetail = await app.inject({
    method: 'GET',
    url: `/api/activities/${emptyUp.activity.id}`,
    headers: { cookie },
  });
  assert.equal(emptyDetail.json().activity.parse_status, 'empty');
  const emptyReload = await app.inject({
    method: 'GET',
    url: `/api/activities/${emptyUp.activity.id}`,
    headers: { cookie },
  });
  assert.deepEqual(emptyReload.json().activity, emptyDetail.json().activity);
});

test('caller override still wins over file sport and session start', async () => {
  const cookie = await cookieFor('fit-override@example.com');
  const up = await uploadFit(
    cookie,
    'dado0583_100032253148.fit',
    '&type=ride&startedAt=2026-11-20T07:00:00Z',
  );
  assert.equal(up.activity.type, 'ride', 'explicit caller type wins');
  assert.equal(up.activity.raw_sport, 'running', 'the file sport value is still kept');
  assert.equal(up.activity.started_at, '2026-11-20T07:00:00Z', 'explicit caller time wins');
});

test('old rows migrate readable with null new fields, migrated schema stores FIT fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fit-migrate-db-'));
  const dbPath = join(dir, 'legacy.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL DEFAULT 'other', source_filename TEXT NOT NULL, format TEXT NOT NULL, file_path TEXT NOT NULL, file_size INTEGER NOT NULL, started_at TEXT, parse_status TEXT NOT NULL DEFAULT 'parsed', sample_count INTEGER NOT NULL DEFAULT 0, duration_s REAL, distance_m REAL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, activity_id INTEGER NOT NULL REFERENCES activities(id), seq INTEGER NOT NULL, t TEXT, elapsed_s REAL, lat REAL, lon REAL, ele_m REAL, hr_bpm REAL, speed_mps REAL, cadence REAL, power_w REAL, UNIQUE (activity_id, seq));
      INSERT INTO users (email, password_hash) VALUES ('legacy@example.com', 'x');
      INSERT INTO activities (user_id, type, source_filename, format, file_path, file_size, started_at, parse_status, sample_count, duration_s, distance_m) VALUES (1, 'other', 'old.fit', 'fit', '1/old.fit', 10, NULL, 'empty', 0, NULL, NULL);
    `);
    legacy.close();
    const db = openDb(dbPath);
    try {
      const row = db.prepare('SELECT * FROM activities WHERE id = 1').get();
      assert.equal(row.type, 'other');
      assert.equal(row.raw_sport, null);
      assert.equal(row.lap_time_s, null);
      assert.equal(row.lap_distance_m, null);
      // A FIT-shaped row stores the new fields the migration added.
      db.prepare(
        `INSERT INTO activities (user_id, type, raw_sport, source_filename, format, file_path, file_size, started_at, parse_status, sample_count, duration_s, distance_m, lap_time_s, lap_distance_m, lap_calories, lap_avg_hr, lap_max_hr)
         VALUES (1, 'run', 'running', 'new.fit', 'fit', '2/new.fit', 20, '2021-07-24T14:24:13.000Z', 'parsed', 1, 60, 100, 60, 100, 10, 120, 150)`,
      ).run();
      db.prepare(
        'INSERT INTO samples (activity_id, seq, t, distance_m) VALUES (2, 0, ?, ?)',
      ).run('2021-07-24T14:24:13.000Z', 12.5);
      const stored = db.prepare('SELECT * FROM activities WHERE id = 2').get();
      assert.equal(stored.raw_sport, 'running');
      assert.equal(stored.lap_distance_m, 100);
      const sample = db.prepare('SELECT * FROM samples WHERE activity_id = 2').get();
      assert.equal(sample.distance_m, 12.5);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fit parsing stays dependency-free with no new runtime dependency', () => {
  const fitSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'fit.js'), 'utf8');
  const imports = fitSrc.split('\n').filter((l) => /^\s*import\s/.test(l));
  assert.deepEqual(imports, [`import { haversineMeters } from './gpx.js';`], 'src/fit.js imports only the dependency-free helper');
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
});

test('raw_data files are only read: mtimes unchanged', () => {
  const now = snapshotMtimes();
  assert.equal(now.size, rawMtimes.size);
  for (const [name, mtime] of now) {
    assert.equal(mtime, rawMtimes.get(name), `${name} was modified`);
  }
});
