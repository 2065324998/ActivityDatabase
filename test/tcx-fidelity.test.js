import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';

const RAW_DIR = join(import.meta.dirname, '..', 'raw_data', 'workouts', 'tcx');

let app;
let services;
let uploadsDir;
let rawMtimes;

function snapshotMtimes() {
  const out = new Map();
  for (const name of readdirSync(RAW_DIR).sort()) {
    out.set(name, statSync(join(RAW_DIR, name)).mtimeMs);
  }
  return out;
}

before(async () => {
  rawMtimes = snapshotMtimes();
  uploadsDir = mkdtempSync(join(tmpdir(), 'tcx-fidelity-'));
  ({ app, services } = buildApp({ dbPath: ':memory:', uploadsDir, secret: 'tcx-fidelity-test-secret-long-enough' }));
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function newUser(email) {
  return services.users.register({ email, password: 'a-long-password-123' });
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

async function uploadTcx(cookie, filename, buffer, query = '') {
  const res = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${encodeURIComponent(filename)}${query}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function tcxNames() {
  return readdirSync(RAW_DIR)
    .filter((n) => n.toLowerCase().endsWith('.tcx'))
    .sort();
}

test('upload to list to detail to reload journey keeps file sport and Id time', async () => {
  const cookie = await cookieFor('journey-fidelity@example.com');
  const name = 'dado0583_183071371.tcx';
  const up = await uploadTcx(cookie, name, readFileSync(join(RAW_DIR, name)));
  assert.equal(up.activities.length, 1);
  const activity = up.activity;
  assert.equal(activity.type, 'run');
  assert.equal(activity.raw_sport, 'Running');
  assert.equal(activity.started_at, '2011-11-05T13:12:17.000Z');

  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);
  const listed = list.json().activities[0];
  assert.equal(listed.type, 'run');
  assert.equal(listed.started_at, activity.started_at);

  const listPage = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(listPage.statusCode, 200);
  assert.ok(listPage.body.includes('2011-11-05T13:12:17.000Z'), 'list page shows the file date, not the import time');

  const detail = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().activity.type, 'run');
  assert.equal(detail.json().activity.started_at, activity.started_at);
  assert.equal(detail.json().activity.raw_sport, 'Running');

  const detailPage = await app.inject({
    method: 'GET',
    url: `/activities/${activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(detailPage.statusCode, 200);
  assert.ok(detailPage.body.includes('2011-11-05T13:12:17.000Z'), 'detail page shows the file date');
  assert.ok(detailPage.body.includes('Running'), 'detail page keeps the file sport value');

  const reload = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(reload.statusCode, 200);
  assert.deepEqual(reload.json().activity, detail.json().activity);
});

test('re-importing the 109 raw_data TCX files gives 93 run, 12 ride, rest other, all with started_at', () => {
  const user = newUser('sport-split@example.com');
  const names = tcxNames();
  assert.equal(names.length, 109);
  for (const name of names) {
    services.activities.uploadForUser(user.id, { filename: name, buffer: readFileSync(join(RAW_DIR, name)) });
  }
  const { rows, total } = services.activities.listForUser(user.id, { limit: 1000, offset: 0 });
  assert.equal(total, 113);
  const counts = { run: 0, ride: 0, other: 0 };
  const raws = new Set();
  let missingStarted = 0;
  for (const row of rows) {
    counts[row.type] = (counts[row.type] ?? 0) + 1;
    raws.add(row.raw_sport);
    if (row.started_at == null) missingStarted += 1;
  }
  assert.deepEqual(counts, { run: 93, ride: 12, other: 8 });
  assert.deepEqual([...raws].sort(), ['Biking', 'Other', 'Running']);
  assert.equal(missingStarted, 0, 'every file whose <Id> has a time keeps a started_at');
});

test('dado0583_183071371.tcx keeps heart-rate samples and at least 73 activities have avgHr', () => {
  const user = newUser('hr-fidelity@example.com');
  const target = services.activities.uploadForUser(user.id, {
    filename: 'dado0583_183071371.tcx',
    buffer: readFileSync(join(RAW_DIR, 'dado0583_183071371.tcx')),
  });
  const series = services.samples.getSeriesForActivity({ id: target.id }, { limit: 10000, offset: 0 });
  const hrRows = series.rows.filter((r) => r.hr_bpm != null);
  assert.ok(hrRows.length > 0, 'file keeps heart-rate samples');
  const targetAvg = services.samples.getAveragesForActivity({ id: target.id }, {});
  assert.ok(targetAvg.avg_hr != null, 'target activity has non-null avgHr');

  for (const name of tcxNames()) {
    if (name === 'dado0583_183071371.tcx') continue;
    services.activities.uploadForUser(user.id, { filename: name, buffer: readFileSync(join(RAW_DIR, name)) });
  }
  const { rows } = services.activities.listForUser(user.id, { limit: 1000, offset: 0 });
  let withAvgHr = 0;
  for (const row of rows) {
    const agg = services.samples.getAveragesForActivity({ id: row.id }, {});
    if (agg.avg_hr != null) withAvgHr += 1;
  }
  assert.ok(withAvgHr >= 73, `expected 73+ activities with avgHr, got ${withAvgHr}`);
});

test('positionless 233-sample journey keeps every sample, duration near 6003 s, zero map dots', async () => {
  const cookie = await cookieFor('positionless@example.com');
  const name = 'dado0583_510005373.tcx';
  const up = await uploadTcx(cookie, name, readFileSync(join(RAW_DIR, name)));
  const activity = up.activity;
  assert.equal(activity.type, 'run');
  assert.equal(activity.raw_sport, 'Running');
  assert.equal(activity.sample_count, 233);

  const series = await app.inject({
    method: 'GET',
    url: `/api/activities/${activity.id}/series?limit=10000`,
    headers: { cookie },
  });
  assert.equal(series.statusCode, 200);
  const rows = series.json().samples;
  assert.equal(rows.length, 233);
  assert.ok(rows.every((r) => r.lat == null && r.lon == null), 'positionless points keep null lat/lon');
  assert.ok(rows.some((r) => r.hr_bpm != null), 'heart rate kept without GPS');
  assert.ok(rows.some((r) => r.distance_m != null), 'per-point distance kept without GPS');

  const avg = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  assert.equal(avg.statusCode, 200);
  assert.ok(Math.abs(avg.json().durationS - 6002.66) < 1, `duration near 6003 s, got ${avg.json().durationS}`);
  assert.ok(avg.json().avgHr != null, 'avgHr non-null from kept heart-rate values');

  const page = await app.inject({
    method: 'GET',
    url: `/activities/${activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(page.statusCode, 200);
  const mapSvg = /<svg data-map="track"[\s\S]*?<\/svg>/.exec(page.body);
  assert.equal(mapSvg, null, 'map draws only positioned points: no track svg for a positionless workout');
  assert.ok(!page.body.includes('<circle'), 'zero map dots on a positionless workout');
});

test('lap-only files import as summary-only with totals and note, never empty', async () => {
  const cookie = await cookieFor('summary-only@example.com');
  for (const name of ['dado0583_502510279.tcx', 'dado0583_368718254.tcx']) {
    const up = await uploadTcx(cookie, name, readFileSync(join(RAW_DIR, name)));
    const activity = up.activity;
    assert.equal(activity.parse_status, 'summary', `${name} is summary-only`);
    assert.equal(activity.sample_count, 0);
    assert.ok(activity.lap_time_s != null, `${name} keeps lap time`);

    const page = await app.inject({
      method: 'GET',
      url: `/activities/${activity.id}`,
      headers: { cookie, accept: 'text/html' },
    });
    assert.equal(page.statusCode, 200);
    assert.ok(page.body.includes('Lap totals'), `${name} page shows its totals`);
    assert.ok(
      page.body.includes('no time series'),
      `${name} page carries the no-time-series note by visible text`,
    );
  }
  const list = await app.inject({ method: 'GET', url: '/api/activities?limit=100', headers: { cookie } });
  for (const row of list.json().activities) {
    assert.notEqual(row.parse_status, 'empty', 'no imported activity with lap totals is stored as empty');
  }
});

const GAP_TCX = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <Activities>
    <Activity Sport="Running">
      <Id>2020-05-01T07:00:00Z</Id>
      <Lap StartTime="2020-05-01T07:00:00Z">
        <TotalTimeSeconds>40</TotalTimeSeconds>
        <DistanceMeters>100</DistanceMeters>
        <Calories>10</Calories>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
          <Trackpoint><Time>2020-05-01T07:00:00Z</Time><Position><LatitudeDegrees>51.0</LatitudeDegrees><LongitudeDegrees>0.0</LongitudeDegrees></Position><AltitudeMeters>10</AltitudeMeters><DistanceMeters>0</DistanceMeters><HeartRateBpm xsi:type="HeartRateInBeatsPerMinute_t"><Value>80</Value></HeartRateBpm></Trackpoint>
          <Trackpoint><Time>2020-05-01T07:00:10Z</Time><Position><LatitudeDegrees>51.001</LatitudeDegrees><LongitudeDegrees>0.0</LongitudeDegrees></Position><AltitudeMeters>11</AltitudeMeters><DistanceMeters>25</DistanceMeters><HeartRateBpm xsi:type="HeartRateInBeatsPerMinute_t"><Value>85</Value></HeartRateBpm></Trackpoint>
          <Trackpoint><Time>2020-05-01T07:00:20Z</Time><Position><LatitudeDegrees>51.002</LatitudeDegrees><LongitudeDegrees>0.0</LongitudeDegrees></Position><AltitudeMeters>12</AltitudeMeters><HeartRateBpm></HeartRateBpm></Trackpoint>
          <Trackpoint><Time>2020-05-01T07:00:30Z</Time><AltitudeMeters>13</AltitudeMeters><DistanceMeters>75</DistanceMeters></Trackpoint>
          <Trackpoint><Time>2020-05-01T07:00:40Z</Time><Position><LatitudeDegrees>51.004</LatitudeDegrees><LongitudeDegrees>0.0</LongitudeDegrees></Position><AltitudeMeters>14</AltitudeMeters><DistanceMeters>100</DistanceMeters><HeartRateBpm xsi:type="HeartRateInBeatsPerMinute_t"><Value>100</Value></HeartRateBpm></Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;

test('mid-gap null heart rate stays null and avgHr uses present values with their count', async () => {
  const cookie = await cookieFor('gap-values@example.com');
  const up = await uploadTcx(cookie, 'gap.tcx', Buffer.from(GAP_TCX, 'utf8'));
  const { activity } = up;
  assert.equal(activity.parse_status, 'parsed');

  const series = await app.inject({
    method: 'GET',
    url: `/api/activities/${activity.id}/series?limit=100`,
    headers: { cookie },
  });
  assert.equal(series.statusCode, 200);
  const rows = series.json().samples;
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => r.hr_bpm),
    [80, 85, null, null, 100],
  );
  assert.equal(rows[2].distance_m, null, 'missing DistanceMeters is null, never 0');

  const avg = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  assert.equal(avg.statusCode, 200);
  const body = avg.json();
  assert.ok(Math.abs(body.avgHr - (80 + 85 + 100) / 3) < 1e-9, `avgHr is the mean of present values, got ${body.avgHr}`);
  assert.equal(body.hrCount, 3);
  assert.equal(body.sampleCount, 5);
  assert.deepEqual(body.series.hr, true, 'series manifest names the heart-rate series');
});

test('rendered gap journey draws two-plus heart-rate segments via app.inject', async () => {
  const cookie = await cookieFor('gap-render@example.com');
  const up = await uploadTcx(cookie, 'gap.tcx', Buffer.from(GAP_TCX, 'utf8'));
  const page = await app.inject({
    method: 'GET',
    url: `/activities/${up.activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(page.statusCode, 200);
  const hrSvg = /<svg data-series="hr_bpm"[\s\S]*?<\/svg>/.exec(page.body);
  assert.ok(hrSvg, 'heart-rate chart renders');
  const segments = hrSvg[0].match(/<polyline/g) || [];
  assert.ok(segments.length >= 2, `gap splits the line into segments, got ${segments.length}`);
  assert.ok(page.body.includes('role="img"'), 'charts expose role="img"');
});

test('map omits null points, missing figure shows dash, summary note by visible text', async () => {
  const cookie = await cookieFor('gap-map-dash@example.com');
  const up = await uploadTcx(cookie, 'gap.tcx', Buffer.from(GAP_TCX, 'utf8'));
  const page = await app.inject({
    method: 'GET',
    url: `/activities/${up.activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(page.statusCode, 200);
  const mapSvg = /<svg data-map="track"[\s\S]*?<\/svg>/.exec(page.body);
  assert.ok(mapSvg, 'map renders for a workout with positions');
  const dots = mapSvg[0].match(/<circle/g) || [];
  assert.equal(dots.length, 4, 'map plots only the 4 positioned points');
  assert.ok(page.body.includes('<dt>Avg power</dt><dd>—</dd>'), 'a missing figure shows as —');

  const sumUp = await uploadTcx(cookie, 'dado0583_502510279.tcx', readFileSync(join(RAW_DIR, 'dado0583_502510279.tcx')));
  const sumPage = await app.inject({
    method: 'GET',
    url: `/activities/${sumUp.activity.id}`,
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(sumPage.statusCode, 200);
  assert.ok(sumPage.body.includes('no time series'), 'summary-only page carries the note by visible text');
  assert.ok(sumPage.body.includes('Lap totals'), 'summary-only page shows its totals');
});

test('caller override still wins over file sport and Id time', async () => {
  const cookie = await cookieFor('override@example.com');
  const up = await uploadTcx(
    cookie,
    'dado0583_183071371.tcx',
    readFileSync(join(RAW_DIR, 'dado0583_183071371.tcx')),
    '&type=ride&startedAt=2026-11-20T07:00:00Z',
  );
  assert.equal(up.activity.type, 'ride', 'explicit caller type wins');
  assert.equal(up.activity.raw_sport, 'Running', 'the file sport value is still kept');
  assert.equal(up.activity.started_at, '2026-11-20T07:00:00Z', 'explicit caller time wins');
});

test('old rows migrate readable with null new fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tcx-migrate-db-'));
  const dbPath = join(dir, 'legacy.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL DEFAULT 'other', source_filename TEXT NOT NULL, format TEXT NOT NULL, file_path TEXT NOT NULL, file_size INTEGER NOT NULL, started_at TEXT, parse_status TEXT NOT NULL DEFAULT 'parsed', sample_count INTEGER NOT NULL DEFAULT 0, duration_s REAL, distance_m REAL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, activity_id INTEGER NOT NULL REFERENCES activities(id), seq INTEGER NOT NULL, t TEXT, elapsed_s REAL, lat REAL, lon REAL, ele_m REAL, hr_bpm REAL, speed_mps REAL, cadence REAL, power_w REAL, UNIQUE (activity_id, seq));
      INSERT INTO users (email, password_hash) VALUES ('legacy@example.com', 'x');
      INSERT INTO activities (user_id, type, source_filename, format, file_path, file_size, started_at, parse_status, sample_count, duration_s, distance_m) VALUES (1, 'run', 'old.tcx', 'tcx', '1/old.tcx', 10, '2011-01-01T00:00:00.000Z', 'parsed', 2, 60, 100);
      INSERT INTO samples (activity_id, seq, t, hr_bpm) VALUES (1, 0, '2011-01-01T00:00:00.000Z', 120);
    `);
    legacy.close();
    const db = openDb(dbPath);
    try {
      const row = db.prepare('SELECT * FROM activities WHERE id = 1').get();
      assert.equal(row.type, 'run');
      assert.equal(row.raw_sport, null);
      assert.equal(row.lap_time_s, null);
      assert.equal(row.lap_distance_m, null);
      assert.equal(row.lap_calories, null);
      assert.equal(row.lap_avg_hr, null);
      assert.equal(row.lap_max_hr, null);
      const sample = db.prepare('SELECT * FROM samples WHERE activity_id = 1').get();
      assert.equal(sample.hr_bpm, 120);
      assert.equal(sample.distance_m, null);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tcx parsing stays dependency-free with no new runtime dependency', () => {
  const gpxSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'gpx.js'), 'utf8');
  const imports = gpxSrc.split('\n').filter((l) => /^\s*import\s/.test(l));
  assert.deepEqual(imports, [], 'src/gpx.js keeps zero imports');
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
