import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { makeFitTestBuffer } from '../src/fit.js';
import { hashPassword, verifyPassword } from '../src/auth.js';

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk><name>Test ride</name><trkseg>
    <trkpt lat="51.000000" lon="0.000000"><ele>10</ele><time>2026-11-20T07:00:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>120</gpxtpx:hr><gpxtpx:cad>80</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>
    <trkpt lat="51.001000" lon="0.000000"><ele>11</ele><time>2026-11-20T07:01:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>130</gpxtpx:hr><gpxtpx:cad>82</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>
    <trkpt lat="51.002000" lon="0.000000"><ele>12</ele><time>2026-11-20T07:02:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>140</gpxtpx:hr><gpxtpx:cad>84</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>
  </trkseg></trk>
</gpx>`;

let app;
let db;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-uploads-'));
  ({ app, db } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'test-secret-that-is-long-enough',
  }));
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function cookieOf(res) {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

async function register(email, password = 'a-long-password-123') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password },
  });
  assert.equal(res.statusCode, 201, res.body);
  return cookieOf(res);
}

test('passwords hash and verify, never matching plaintext', () => {
  const hash = hashPassword('a-long-password-123');
  assert.notEqual(hash, 'a-long-password-123');
  assert.equal(verifyPassword('a-long-password-123', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
  assert.equal(verifyPassword('a-long-password-123', 'garbage'), false);
});

test('auth gates: register validation, duplicate, wrong password, unauthenticated', async () => {
  const badEmail = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'nope', password: 'a-long-password-123' } });
  assert.equal(badEmail.statusCode, 400);
  const shortPw = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'short@example.com', password: 'short' } });
  assert.equal(shortPw.statusCode, 400);
  await register('auth1@example.com');
  const dup = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'auth1@example.com', password: 'a-long-password-123' } });
  assert.equal(dup.statusCode, 409);
  const wrong = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'auth1@example.com', password: 'wrong-password' } });
  assert.equal(wrong.statusCode, 401);
  const anon = await app.inject({ method: 'GET', url: '/api/activities' });
  assert.equal(anon.statusCode, 401);
});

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

test('GPX upload parses series, averages, and stored file byte-for-byte', async () => {
  const cookie = await register('gpx@example.com');
  const activity = await uploadGpx(cookie);
  assert.equal(activity.type, 'ride');
  assert.equal(activity.parse_status, 'parsed');
  assert.equal(activity.sample_count, 3);
  assert.equal(activity.duration_s, 120);
  assert.ok(Math.abs(activity.distance_m - 222.39) < 1, `distance ${activity.distance_m}`);

  const series = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(series.statusCode, 200);
  const rows = series.json().samples;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].hr_bpm, 120);
  assert.equal(rows[2].hr_bpm, 140);
  assert.equal(rows[1].cadence, 82);
  assert.ok(Math.abs(rows[1].speed_mps - 1.853) < 0.01, `speed ${rows[1].speed_mps}`);
  assert.equal(rows[0].speed_mps, null);

  const avg = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  const a = avg.json();
  assert.equal(a.sampleCount, 3);
  assert.equal(a.avgHr, 130);
  assert.equal(a.maxHr, 140);
  assert.equal(a.durationS, 120);
  assert.ok(Math.abs(a.distanceM - 222.39) < 1);

  const raw = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/raw`, headers: { cookie } });
  assert.equal(raw.statusCode, 200);
  assert.match(raw.headers['content-disposition'] || '', /ride\.gpx/);
  const stored = readFileSync(join(uploadsDir, activity.file_path));
  assert.deepEqual(stored, Buffer.from(GPX, 'utf8'));

  const list = await app.inject({ method: 'GET', url: '/api/activities?type=ride&from=2026-11-20&to=2026-11-21', headers: { cookie } });
  assert.equal(list.json().total, 1);
  const listOther = await app.inject({ method: 'GET', url: '/api/activities?type=run', headers: { cookie } });
  assert.equal(listOther.json().total, 0);
});

test('ownership isolation: another user sees 404, not the activity', async () => {
  const cookieA = await register('owner@example.com');
  const activity = await uploadGpx(cookieA, 'owned.gpx');
  const cookieB = await register('other@example.com');
  const res = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}`, headers: { cookie: cookieB } });
  assert.equal(res.statusCode, 404);
  const series = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie: cookieB } });
  assert.equal(series.statusCode, 404);
  const raw = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/raw`, headers: { cookie: cookieB } });
  assert.equal(raw.statusCode, 404);
});

test('FIT files store raw with needs-parser status and zero samples, never invented series', async () => {
  const cookie = await register('fit@example.com');
  const buf = makeFitTestBuffer({ dataSize: 16 });
  const res = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=activity.fit&type=run&startedAt=2026-11-20T07:00:00Z',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  assert.equal(res.statusCode, 201, res.body);
  const activity = res.json().activity;
  assert.equal(activity.format, 'fit');
  assert.equal(activity.parse_status, 'needs-parser');
  assert.equal(activity.sample_count, 0);
  const avg = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  assert.equal(avg.json().sampleCount, 0);
  const raw = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/raw`, headers: { cookie } });
  assert.equal(raw.statusCode, 200);
  const stored = readFileSync(join(uploadsDir, activity.file_path));
  assert.deepEqual(stored, buf);
});

test('bad uploads store nothing: wrong extension, empty file, non-XML', async () => {
  const cookie = await register('bad@example.com');
  const txt = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=notes.txt',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from('hello', 'utf8'),
  });
  assert.equal(txt.statusCode, 422);
  const empty = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=empty.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.alloc(0),
  });
  assert.equal(empty.statusCode, 422);
  const junk = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=junk.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from('this is not xml at all', 'utf8'),
  });
  assert.equal(junk.statusCode, 422);
  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.json().total, 0);
  void db;
});
