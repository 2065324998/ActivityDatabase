import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { parseActivityBuffer } from '../src/ingest.js';
import { parseFit } from '../src/fit.js';
import { haversineMeters } from '../src/gpx.js';
import {
  buildFitBuffer,
  RECORD_DEFS,
  SESSION_DEFS,
  encodeSemicircle,
  buildValidFit,
  buildMultiSessionFit,
} from './fitBuilder.js';

const FIT_DIR = join(import.meta.dirname, '..', 'raw_data', 'workouts', 'fit');
const TCX_DIR = join(import.meta.dirname, '..', 'raw_data', 'workouts', 'tcx');
const TRI_NAME = 'dado0583_1014388908.fit';
const GPX_FIXTURE = readFileSync(join(import.meta.dirname, '..', 'smoke', 'fixture.gpx'));

let app;
let db;
let services;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'fit-multi-'));
  ({ app, db, services } = buildApp({ dbPath: ':memory:', uploadsDir, secret: 'fit-multi-test-secret-long-enough' }));
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function newUser(email) {
  return services.users.register({ email, password: 'a-long-password-123' });
}

function cookieFor(email) {
  return app
    .inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: 'a-long-password-123' } })
    .then((res) => {
      assert.equal(res.statusCode, 201, res.body);
      return String(res.headers['set-cookie']).split(';')[0];
    });
}

function seriesJson(rows) {
  return JSON.parse(JSON.stringify(rows));
}

function rowsFor(activityId) {
  return db
    .prepare('SELECT seq, t, elapsed_s, lat, lon FROM samples WHERE activity_id = ? ORDER BY seq')
    .all(activityId);
}

async function fetchAllSeries(cookie, activityId) {
  const rows = [];
  let offset = 0;
  let total = null;
  for (;;) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/activities/${activityId}/series?fields=seq,t,elapsed_s&limit=10000&offset=${offset}`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    total = body.total;
    rows.push(...body.samples);
    offset += body.samples.length;
    if (rows.length >= total || body.samples.length === 0) break;
  }
  assert.equal(rows.length, total);
  return rows;
}

test('service: triathlon file imports as 3 activities swimming/cycling/running — verifies metric line 1', () => {
  const user = newUser('tri-service@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const whole = parseActivityBuffer({ filename: TRI_NAME, buffer });
  const result = services.activities.uploadForUser(user.id, { filename: TRI_NAME, buffer });

  assert.equal(result.activities.length, 3);
  assert.deepEqual(
    result.activities.map((a) => a.type),
    ['other', 'ride', 'run'],
  );
  assert.deepEqual(
    result.activities.map((a) => a.raw_sport),
    ['swimming', 'cycling', 'running'],
  );
  assert.deepEqual(
    result.activities.map((a) => a.started_at),
    ['2014-08-03T08:10:05.000Z', '2014-08-03T08:50:25.000Z', '2014-08-03T11:38:28.000Z'],
  );
  // No sample lost, none duplicated across siblings.
  assert.equal(
    result.activities.reduce((n, a) => n + a.sample_count, 0),
    whole.samples.length,
  );
  // Backward-compatible top level: first activity fields stay on the object.
  const { activities, ...first } = result;
  assert.deepEqual(first, activities[0]);

  // Swim totals come from its own samples (session totals are not decoded):
  // distance matches an independent haversine sum, duration the time span.
  const swim = result.activities[0];
  const swimRows = rowsFor(swim.id);
  assert.ok(swimRows.length > 0);
  let recomputed = 0;
  let prev = null;
  let hasPos = false;
  for (const r of swimRows) {
    if (r.lat != null && r.lon != null) {
      hasPos = true;
      if (prev) recomputed += haversineMeters(prev.lat, prev.lon, r.lat, r.lon);
      prev = r;
    }
  }
  if (hasPos) assert.ok(Math.abs(swim.distance_m - recomputed) < 1e-6, `swim distance ${swim.distance_m} vs ${recomputed}`);
  else assert.equal(swim.distance_m, null);
  const timed = swimRows.map((r) => Date.parse(r.t)).filter((ms) => Number.isFinite(ms));
  assert.equal(swim.duration_s, (Math.max(...timed) - Math.min(...timed)) / 1000);
});

test('R1 journey: POST upload then list plus detail plus reload shows 3 rows — verifies metric line 1', async () => {
  const cookie = await cookieFor('journey-fit@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const up = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${TRI_NAME}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  const body = up.json();
  assert.equal(body.activities.length, 3);
  assert.deepEqual(body.activity, body.activities[0]);
  assert.deepEqual(
    body.activities.map((a) => a.type),
    ['other', 'ride', 'run'],
  );

  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 3);

  for (const row of body.activities) {
    const detail = await app.inject({ method: 'GET', url: `/api/activities/${row.id}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().activity.type, row.type);
    assert.equal(detail.json().activity.started_at, row.started_at);
  }

  const reload = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(reload.json().total, 3);
});

test('80 multi-session files import as 203 activities — verifies metric line 2', () => {
  const user = newUser('full-fit-import@example.com');
  const names = readdirSync(FIT_DIR)
    .filter((n) => n.toLowerCase().endsWith('.fit'))
    .sort();
  assert.ok(names.length > 2000, `expected thousands of FIT files, saw ${names.length}`);
  let multiFiles = 0;
  let multiActivities = 0;
  for (const name of names) {
    let buffer;
    let sessions;
    try {
      buffer = readFileSync(join(FIT_DIR, name));
      sessions = parseFit(buffer).sessions;
    } catch {
      continue; // unparseable files are rejected at upload, never counted
    }
    if (sessions.length < 2) continue;
    const whole = parseActivityBuffer({ filename: name, buffer });
    const result = services.activities.uploadForUser(user.id, { filename: name, buffer });
    if (result.activities.length > 1) {
      multiFiles += 1;
      multiActivities += result.activities.length;
      // Partition: no sample lost, none duplicated.
      assert.equal(
        result.activities.reduce((n, a) => n + a.sample_count, 0),
        whole.samples.length,
        `${name} partition`,
      );
    } else {
      // Corrupt session blocks (out-of-order starts) stay one activity.
      assert.ok(
        sessions.some((s, i) => i > 0 && !(s.startMs > sessions[i - 1].startMs)),
        `${name} single-activity fallback needs out-of-order sessions`,
      );
      assert.equal(result.activities[0].sample_count, whole.samples.length, `${name} fallback keeps every sample`);
    }
  }
  assert.equal(multiFiles, 80);
  assert.equal(multiActivities, 203);
});

test('DB: each activity samples lie within its own session window, none shared — verifies metric line 3', () => {
  const user = newUser('disjoint-db@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const result = services.activities.uploadForUser(user.id, { filename: TRI_NAME, buffer });
  const ordered = [...result.activities].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  const starts = ordered.map((a) => Date.parse(a.started_at));
  const perActivityTimes = [];
  let total = 0;
  ordered.forEach((activity, i) => {
    const rows = rowsFor(activity.id);
    assert.equal(rows.length, activity.sample_count);
    total += rows.length;
    const times = new Set();
    for (const r of rows) {
      assert.ok(r.t, 'every triathlon sample carries a time');
      const ms = Date.parse(r.t);
      assert.ok(ms >= starts[i], `sample ${r.t} before session ${i} start`);
      if (i + 1 < starts.length) assert.ok(ms < starts[i + 1], `sample ${r.t} at/after session ${i + 1} start`);
      times.add(r.t);
    }
    perActivityTimes.push(times);
  });
  for (let i = 0; i < perActivityTimes.length; i++) {
    for (let j = i + 1; j < perActivityTimes.length; j++) {
      for (const t of perActivityTimes[i]) {
        assert.ok(!perActivityTimes[j].has(t), `timestamp ${t} shared between activities ${i} and ${j}`);
      }
    }
  }
  assert.equal(total, 11795);
});

test('R3: series for all 3 IDs are disjoint with seq and elapsed reset — verifies metric line 3', async () => {
  const cookie = await cookieFor('series-fit@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const up = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${TRI_NAME}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  const ordered = [...up.json().activities].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  const allSeries = [];
  for (const row of ordered) {
    const rows = await fetchAllSeries(cookie, row.id);
    assert.equal(rows.length, row.sample_count);
    // Each activity renumbers seq from 0 with elapsed_s from its own start.
    rows.forEach((s, i) => assert.equal(s.seq, i));
    assert.equal(rows[0].elapsed_s, 0);
    allSeries.push(rows);
  }
  const windows = ordered.map((a) => Date.parse(a.started_at));
  allSeries.forEach((rows, i) => {
    for (const s of rows) {
      const ms = Date.parse(s.t);
      assert.ok(ms >= windows[i]);
      if (i + 1 < windows.length) assert.ok(ms < windows[i + 1]);
    }
  });
  const times = allSeries.map((rows) => new Set(rows.map((s) => s.t)));
  for (let i = 0; i < times.length; i++) {
    for (let j = i + 1; j < times.length; j++) {
      for (const t of times[i]) assert.ok(!times[j].has(t), `timestamp ${t} shared between series ${i} and ${j}`);
    }
  }
});

test('service: deleting one of 3 leaves the other 2 queryable plus the raw file — verifies metric line 4', () => {
  const user = newUser('delete-one-fit@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const result = services.activities.uploadForUser(user.id, { filename: TRI_NAME, buffer });
  const [swim, ride, run] = result.activities;
  const before = seriesJson(rowsFor(ride.id));

  assert.equal(services.activities.deleteForUser(user.id, ride.id), true);

  for (const survivor of [swim, run]) {
    const row = services.activities.getForUser(user.id, survivor.id);
    assert.ok(row);
    assert.equal(row.file_path, survivor.file_path);
  }
  assert.equal(seriesJson(rowsFor(swim.id)).length, swim.sample_count);
  assert.equal(seriesJson(rowsFor(run.id)).length, run.sample_count);
  assert.deepEqual(readFileSync(join(uploadsDir, swim.file_path)), buffer);
  assert.equal(services.activities.getForUser(user.id, ride.id), null);
  assert.ok(before.length > 0);
});

test('R2 journey: DELETE one sibling then list shows 2, deleted 404s — verifies metric line 4', async () => {
  const cookie = await cookieFor('delete-journey-fit@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const up = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${TRI_NAME}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  const [first, second, third] = up.json().activities;

  const del = await app.inject({ method: 'DELETE', url: `/api/activities/${second.id}`, headers: { cookie } });
  assert.equal(del.statusCode, 200);

  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.json().total, 2);

  const gone = await app.inject({ method: 'GET', url: `/api/activities/${second.id}`, headers: { cookie } });
  assert.equal(gone.statusCode, 404);
  const goneSeries = await app.inject({ method: 'GET', url: `/api/activities/${second.id}/series`, headers: { cookie } });
  assert.equal(goneSeries.statusCode, 404);

  for (const survivor of [first, third]) {
    const detail = await app.inject({ method: 'GET', url: `/api/activities/${survivor.id}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    const series = await app.inject({ method: 'GET', url: `/api/activities/${survivor.id}/series`, headers: { cookie } });
    assert.equal(series.statusCode, 200);
    const raw = await app.inject({ method: 'GET', url: `/api/activities/${survivor.id}/raw`, headers: { cookie } });
    assert.equal(raw.statusCode, 200);
  }

  const reload = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(reload.json().total, 2);
});

test('R4: siblings share one file_path with a single file on disk plus raw for both — verifies guardrail 1', async () => {
  const cookie = await cookieFor('shared-fit@example.com');
  const buffer = readFileSync(join(FIT_DIR, TRI_NAME));
  const up = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${TRI_NAME}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  const [first, second, third] = up.json().activities;
  assert.equal(first.file_path, second.file_path);
  assert.equal(second.file_path, third.file_path);
  assert.deepEqual(readFileSync(join(uploadsDir, first.file_path)), buffer);
  assert.equal(readdirSync(join(uploadsDir, first.file_path.split('/')[0])).length, 1);
  for (const row of [first, second, third]) {
    const raw = await app.inject({ method: 'GET', url: `/api/activities/${row.id}/raw`, headers: { cookie } });
    assert.equal(raw.statusCode, 200);
    const payload = raw.rawBody != null ? Buffer.from(raw.rawBody) : Buffer.from(raw.body, 'binary');
    assert.deepEqual(payload, buffer);
  }
});

test('one-session FIT plus GPX plus TCX import exactly as before — verifies guardrail 2', () => {
  const user = newUser('unchanged-fit@example.com');
  const cases = [
    ['single.tcx', readFileSync(join(TCX_DIR, 'dado0583_183071371.tcx'))],
    ['ride.gpx', GPX_FIXTURE],
    ['watch.fit', buildValidFit({ count: 3 })],
  ];
  for (const [filename, buffer] of cases) {
    const want = parseActivityBuffer({ filename, buffer, type: 'run', startedAt: '2026-11-20T07:00:00Z' });
    const got = services.activities.uploadForUser(user.id, { filename, buffer, type: 'run', startedAt: '2026-11-20T07:00:00Z' });
    assert.equal((got.activities ?? [got]).length, 1, `${filename} stays a single activity`);
    const { activities, ...first } = got;
    assert.equal(first.type, want.normalizedType);
    assert.equal(first.started_at, want.startedAt);
    assert.equal(first.parse_status, want.parseStatus);
    assert.equal(first.sample_count, want.samples.length);
    assert.equal(first.duration_s, want.durationS);
    assert.equal(first.distance_m, want.distanceM);
    const rows = services.samples.getSeriesForActivity({ id: first.id }, { limit: 10000, offset: 0 }).rows;
    assert.deepEqual(seriesJson(rows), seriesJson(want.samples));
    assert.deepEqual(readFileSync(join(uploadsDir, first.file_path)), buffer);
  }
});

test('package.json shows zero new runtime dependencies — verifies guardrail 3', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
});

test('synthetic: transition kept as own activity, null-time records join first, seq resets', () => {
  const user = newUser('synthetic-fit@example.com');
  const buf = buildMultiSessionFit({
    sessions: [
      { sport: 5, startFitTs: 1000000, count: 2 },
      { sport: 3, startFitTs: 1000300, count: 1 },
      { sport: 1, startFitTs: 1000600, count: 2 },
    ],
  });
  const result = services.activities.uploadForUser(user.id, { filename: 'tri.fit', buffer: buf });
  assert.equal(result.activities.length, 3);
  assert.deepEqual(
    result.activities.map((a) => a.type),
    ['other', 'other', 'run'],
  );
  assert.deepEqual(
    result.activities.map((a) => a.raw_sport),
    ['swimming', 'transition', 'running'],
  );
  assert.deepEqual(
    result.activities.map((a) => a.sample_count),
    [2, 1, 2],
  );
  for (const row of result.activities) {
    const rows = rowsFor(row.id);
    rows.forEach((s, i) => assert.equal(s.seq, i));
    assert.equal(rows[0].elapsed_s, 0);
  }

  // A record without any timestamp joins the first session, never dropped.
  const nullTsDefs = [
    { localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 },
    { localNum: 1, globalNum: 18, fieldDefs: SESSION_DEFS.minimal, arch: 0 },
    { localNum: 2, globalNum: 20, fieldDefs: RECORD_DEFS.noTs, arch: 0 },
  ];
  const nullTsBuf = buildFitBuffer({
    definitions: nullTsDefs,
    records: [
      { localNum: 1, values: { 253: 1000120, 2: 1000000, 5: 2 } },
      {
        localNum: 0,
        values: {
          253: 1000000, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0),
          2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150,
        },
      },
      {
        localNum: 2,
        values: {
          0: encodeSemicircle(51.001), 1: encodeSemicircle(0.0),
          2: 601 * 5, 3: 130, 6: 2100,
        },
      },
      { localNum: 1, values: { 253: 1000240, 2: 1000120, 5: 1 } },
      {
        localNum: 0,
        values: {
          253: 1000120, 0: encodeSemicircle(51.002), 1: encodeSemicircle(0.0),
          2: 602 * 5, 3: 140, 4: 82, 6: 2200, 7: 160,
        },
      },
    ],
  });
  const nullTsResult = services.activities.uploadForUser(user.id, { filename: 'nullts.fit', buffer: nullTsBuf });
  assert.equal(nullTsResult.activities.length, 2);
  assert.equal(
    nullTsResult.activities.reduce((n, a) => n + a.sample_count, 0),
    3,
  );
  const firstRows = rowsFor(nullTsResult.activities[0].id);
  assert.equal(firstRows.length, 2);
  assert.ok(firstRows.some((r) => r.t == null), 'null-time record kept in the first session');
});

test('synthetic: explicit caller type and startedAt win over session values', () => {
  const user = newUser('override-fit@example.com');
  const buf = buildMultiSessionFit({
    sessions: [
      { sport: 5, startFitTs: 1000000, count: 2 },
      { sport: 1, startFitTs: 1000300, count: 2 },
    ],
  });
  const result = services.activities.uploadForUser(user.id, {
    filename: 'tri.fit',
    buffer: buf,
    type: 'walk',
    startedAt: '2026-11-20T07:00:00Z',
  });
  assert.equal(result.activities.length, 2);
  for (const row of result.activities) {
    assert.equal(row.type, 'walk');
    assert.equal(row.started_at, '2026-11-20T07:00:00Z');
  }
});

test('synthetic: out-of-order session starts fall back to one activity', () => {
  const user = newUser('ooo-fit@example.com');
  const buf = buildMultiSessionFit({
    sessions: [
      { sport: 1, startFitTs: 2000000, count: 2 },
      { sport: 2, startFitTs: 1000000, count: 2 },
    ],
  });
  const want = parseActivityBuffer({ filename: 'ooo.fit', buffer: buf });
  const result = services.activities.uploadForUser(user.id, { filename: 'ooo.fit', buffer: buf });
  assert.equal(result.activities.length, 1);
  assert.equal(result.activities[0].sample_count, want.samples.length);
});
