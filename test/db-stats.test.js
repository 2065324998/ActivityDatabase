import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { createServices } from '../src/services/index.js';
import { DB_STAT_OPS, MAX_SAMPLES_PER_OP, getStats, resetStats } from '../src/services/dbStats.js';

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Stats ride</name><trkseg>
    <trkpt lat="51.000000" lon="0.000000"><ele>10</ele><time>2026-11-20T07:00:00Z</time></trkpt>
    <trkpt lat="51.001000" lon="0.000000"><ele>11</ele><time>2026-11-20T07:01:00Z</time></trkpt>
    <trkpt lat="51.002000" lon="0.000000"><ele>12</ele><time>2026-11-20T07:02:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;

let app;
let db;
let uploadsDir;

beforeEach(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-dbstats-'));
  ({ app, db } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'test-secret-that-is-long-enough',
  }));
  await app.ready();
  resetStats();
});

afterEach(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function cookieOf(res) {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

async function register(email) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'a-long-password-123' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return cookieOf(res);
}

async function uploadGpx(cookie, filename = 'ride.gpx') {
  const res = await app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${filename}&type=cycling&startedAt=2026-11-20T07:00:00Z`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from(GPX, 'utf8'),
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().activity;
}

function assertOrdered(name, s) {
  assert.ok(s.total > 0, `${name}: total should be > 0, got ${s.total}`);
  assert.ok(s.min <= s.p50, `${name}: min <= p50`);
  assert.ok(s.p50 <= s.p95, `${name}: p50 <= p95`);
  assert.ok(s.p95 <= s.max, `${name}: p95 <= max`);
}

test('R1 full HTTP journey covers all 11 keys with ordered percentiles — verifies metric line 1', async () => {
  const cookie = await register('r1@example.com');
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'r1@example.com', password: 'a-long-password-123' },
  });
  assert.equal(login.statusCode, 200);
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
  assert.equal(me.statusCode, 200);

  const activity = await uploadGpx(cookie);
  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  const detail = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(detail.statusCode, 200);
  const raw = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/raw`, headers: { cookie } });
  assert.equal(raw.statusCode, 200);
  const series = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(series.statusCode, 200);
  const averages = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  assert.equal(averages.statusCode, 200);
  const patch = await app.inject({
    method: 'PATCH',
    url: `/api/activities/${activity.id}`,
    headers: { cookie },
    payload: { type: 'run' },
  });
  assert.equal(patch.statusCode, 200, patch.body);
  const del = await app.inject({ method: 'DELETE', url: `/api/activities/${activity.id}`, headers: { cookie } });
  assert.equal(del.statusCode, 200);

  const res = await app.inject({ method: 'GET', url: '/api/stats/db', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const { stats } = res.json();
  assert.deepEqual(Object.keys(stats).sort(), [...DB_STAT_OPS].sort(), 'all 11 operation keys present');
  for (const op of DB_STAT_OPS) {
    const s = stats[op];
    assert.ok(s.count >= 1, `${op}: count should be >= 1, got ${s.count}`);
    assertOrdered(op, s);
    assert.equal(s.errors, 0, `${op}: clean journey should record no errors`);
  }
});

test('R2 failed detail fetch then authed stats read — verifies metric line 2', async () => {
  const cookie = await register('r2@example.com');
  await uploadGpx(cookie);

  const missing = await app.inject({ method: 'GET', url: '/api/activities/999999', headers: { cookie } });
  assert.equal(missing.statusCode, 404);
  // Throwing operations: duplicate register and empty upload.
  const dup = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'r2@example.com', password: 'a-long-password-123' },
  });
  assert.equal(dup.statusCode, 409);
  const badUpload = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=empty.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.alloc(0),
  });
  assert.equal(badUpload.statusCode, 422);

  const res = await app.inject({ method: 'GET', url: '/api/stats/db', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const { stats } = res.json();
  // Missing detail still records its duration even though it returns null.
  assert.ok(stats['activity-detail'].count >= 1, 'failed detail fetch records count');
  assertOrdered('activity-detail', stats['activity-detail']);
  // Throwing operations record duration and mark the error.
  assert.ok(stats['user-create'].count >= 2, 'throwing register increments count');
  assert.ok(stats['user-create'].errors >= 1, 'throwing register marks error');
  assert.ok(stats['user-create'].total > 0, 'throwing register records duration');
  assert.ok(stats['activity-insert'].errors >= 1, 'throwing upload marks error');
  assert.ok(stats['activity-insert'].total > 0, 'throwing upload records duration');
});

test('R3 empty-state read after resetStats — verifies metric line 1 shape', async () => {
  const cookie = await register('r3@example.com');
  resetStats();
  const res = await app.inject({ method: 'GET', url: '/api/stats/db', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const { stats } = res.json();
  assert.deepEqual(Object.keys(stats).sort(), [...DB_STAT_OPS].sort(), 'all 11 keys present with zero traffic');
  for (const op of DB_STAT_OPS) {
    assert.deepEqual(stats[op], { count: 0, total: 0, min: 0, max: 0, p50: 0, p95: 0, errors: 0 });
  }
});

test('R4 double anonymous read plus later authed read — verifies metric line 3', async () => {
  for (let i = 0; i < 2; i++) {
    const anon = await app.inject({ method: 'GET', url: '/api/stats/db' });
    assert.equal(anon.statusCode, 401);
    for (const leak of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'FROM', 'password', 'password_hash', '@', 'activity', 'sample', 'email']) {
      assert.ok(!anon.body.includes(leak), `401 body must not contain ${leak}: ${anon.body}`);
    }
  }

  const cookie = await register('r4@example.com');
  const res = await app.inject({ method: 'GET', url: '/api/stats/db', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const { stats } = res.json();
  // Anonymous 401s run before any service call, so they leave no trace:
  // only the single register above is recorded.
  assert.equal(stats['user-create'].count, 1);
  for (const op of DB_STAT_OPS) {
    if (op === 'user-create') continue;
    assert.equal(stats[op].count, 0, `${op}: anonymous reads must not record`);
  }
  // Authed body holds aggregate numbers only: every stat value is numeric.
  for (const op of DB_STAT_OPS) {
    for (const value of Object.values(stats[op])) {
      assert.equal(typeof value, 'number', `${op}: stat values must be numbers`);
    }
  }
  for (const leak of ['SELECT', 'INSERT', 'password_hash', '@', 'r4@example']) {
    assert.ok(!res.body.includes(leak), `stats body must not contain ${leak}`);
  }
});

test('O2 repeated reads keep buffers bounded — verifies guardrail 2', async () => {
  const services = createServices({ db, uploadsRoot: uploadsDir });
  const fakeRow = { id: 1, file_path: '1/ride.gpx' };
  for (let i = 0; i < MAX_SAMPLES_PER_OP + 100; i++) {
    services.samples.getRawFilePath(fakeRow);
  }
  const stats = getStats();
  assert.equal(stats.raw.count, MAX_SAMPLES_PER_OP, 'rolling window caps retained samples');
  assertOrdered('raw', stats.raw);
});
