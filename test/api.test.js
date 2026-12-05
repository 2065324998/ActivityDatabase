import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { hashPassword, verifyPassword } from '../src/auth.js';
import { haversineMeters } from '../src/gpx.js';
import { FIT_EPOCH_OFFSET } from '../src/fit.js';
import { buildValidFit, buildEmptyFit, buildFitBuffer, RECORD_DEFS, encodeSemicircle } from './fitBuilder.js';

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

function listFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out;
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

// --- FIT tests per test contract ---

test('POST /api/activities/upload?filename=test.fit with built FIT buffer returns 201, parse_status=parsed, sample_count equals records — verifies metric 1', async () => {
  const cookie = await register('fit1@example.com');
  const buf = buildValidFit({ count: 3, startFitTs: 1000000 });
  const res = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=test.fit&type=run&startedAt=2026-11-20T07:00:00Z',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  assert.equal(res.statusCode, 201, res.body);
  const activity = res.json().activity;
  assert.equal(activity.format, 'fit');
  assert.equal(activity.parse_status, 'parsed');
  assert.equal(activity.sample_count, 3);
  // raw stored byte-for-byte
  const stored = readFileSync(join(uploadsDir, activity.file_path));
  assert.deepEqual(stored, buf);
});

test('GET /api/activities/:id/series returns seq ascending, file order preserved, t ISO from FIT_EPOCH_OFFSET, nullable fields — verifies metric 1', async () => {
  const cookie = await register('fit_series@example.com');
  const buf = buildValidFit({ count: 4, startFitTs: 1000000 });
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=test.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  assert.equal(up.statusCode, 201);
  const activity = up.json().activity;
  const seriesRes = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(seriesRes.statusCode, 200);
  const rows = seriesRes.json().samples;
  assert.equal(rows.length, 4);
  // seq ascending
  for (let i = 0; i < rows.length; i++) assert.equal(rows[i].seq, i);
  // file order preserved: lat ascending as built
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].lat > rows[i - 1].lat, 'order preserved');
  // t ISO from FIT_EPOCH_OFFSET
  const expectedFirst = new Date((1000000 + FIT_EPOCH_OFFSET) * 1000).toISOString();
  assert.equal(rows[0].t, expectedFirst);
  // nullable fields present
  assert.ok('lat' in rows[0] && 'lon' in rows[0] && 'ele_m' in rows[0] && 'hr_bpm' in rows[0] && 'speed_mps' in rows[0] && 'cadence' in rows[0] && 'power_w' in rows[0]);
  // check types: either number or null
  for (const r of rows) {
    assert.ok(r.lat == null || typeof r.lat === 'number');
    assert.ok(r.ele_m == null || typeof r.ele_m === 'number');
  }
});

test('GET /api/activities/:id/averages non-null, distance equals haversineMeters sum, duration equals last-first t — verifies metric 1', async () => {
  const cookie = await register('fit_avg@example.com');
  const buf = buildValidFit({ count: 3, startFitTs: 2000000, latStart: 51.0, lonStart: 0.0 });
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=test.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  const activity = up.json().activity;
  const seriesRes = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  const rows = seriesRes.json().samples;
  const avgRes = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/averages`, headers: { cookie } });
  const a = avgRes.json();
  assert.equal(a.sampleCount, 3);
  assert.ok(a.distanceM != null, 'distance non-null');
  assert.ok(a.durationS != null, 'duration non-null');
  // distance equals haversine sum
  let expectedDist = 0;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i - 1].lat != null && rows[i].lat != null) {
      expectedDist += haversineMeters(rows[i - 1].lat, rows[i - 1].lon, rows[i].lat, rows[i].lon);
    }
  }
  assert.ok(Math.abs(a.distanceM - expectedDist) < 0.01, `distance ${a.distanceM} vs ${expectedDist}`);
  // duration equals last-first t
  const firstT = Date.parse(rows[0].t);
  const lastT = Date.parse(rows[rows.length - 1].t);
  const expectedDur = (lastT - firstT) / 1000;
  assert.equal(a.durationS, expectedDur);
});

test('Empty FIT upload returns 201 empty, sample_count=0, GET /series returns [] — verifies metric 1 / outcome empty clause', async () => {
  const cookie = await register('fit_empty@example.com');
  const buf = buildEmptyFit();
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=empty.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  assert.equal(up.statusCode, 201, up.body);
  const activity = up.json().activity;
  assert.equal(activity.parse_status, 'empty');
  assert.equal(activity.sample_count, 0);
  const seriesRes = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(seriesRes.statusCode, 200);
  assert.equal(seriesRes.json().samples.length, 0);
  assert.deepEqual(seriesRes.json().samples, []);
});

test('Reload GET /series twice returns byte-equal payload — verifies metric 1 idempotency', async () => {
  const cookie = await register('fit_reload@example.com');
  const buf = buildValidFit({ count: 2, startFitTs: 3000000 });
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=test.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
  const activity = up.json().activity;
  const first = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  const second = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(first.body, second.body);
});

test('Truncated dataSize, bad .FIT signature, undefined localNum each 422, count unchanged, no file in storage, inspectFit still gates — verifies metric 3 and guardrail 4', async () => {
  const cookie = await register('fit_bad@example.com');
  // get count before
  const beforeList = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  const beforeCount = beforeList.json().total;
  const beforeFiles = listFilesRecursive(uploadsDir).length;

  // truncated: header declares 100 but only 10 bytes present
  const trunc = Buffer.alloc(14 + 10 + 2);
  trunc[0] = 14;
  trunc[1] = 0x20;
  trunc.writeUInt16LE(0x0800, 2);
  trunc.writeUInt32LE(100, 4);
  trunc.write('.FIT', 8, 'ascii');
  const truncRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=bad.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: trunc,
  });
  assert.equal(truncRes.statusCode, 422);

  // bad signature
  const badSig = Buffer.alloc(14 + 2);
  badSig[0] = 14;
  badSig[1] = 0x20;
  badSig.writeUInt16LE(0x0800, 2);
  badSig.writeUInt32LE(0, 4);
  badSig.write('.BAD', 8, 'ascii');
  const badRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=bad.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: badSig,
  });
  assert.equal(badRes.statusCode, 422);

  // undefined localNum: build file with data message local 0 but no definition
  const undefinedLocal = (() => {
    const headerSize = 14;
    const dataSection = Buffer.from([0x00]); // data message local 0, but no def exists, also missing payload size will cause truncated? Need enough bytes to trigger undefined before truncated.
    // We'll declare def for local1 but send local0 message: dataSection = [0x00, 0 extra] but our decoder checks def existence before size check, so this should throw undefined even with 0 payload? Actually totalSize undefined because def missing, so throws undefined.
    // However our decoder checks existence first, so just 1 byte header is enough to throw undefined.
    // But dataSize must be 1.
    const file = Buffer.alloc(headerSize + dataSection.length + 2);
    file[0] = headerSize;
    file[1] = 0x20;
    file.writeUInt16LE(0x0800, 2);
    file.writeUInt32LE(dataSection.length, 4);
    file.write('.FIT', 8, 'ascii');
    dataSection.copy(file, headerSize);
    return file;
  })();
  const undefRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=bad.fit',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: undefinedLocal,
  });
  assert.equal(undefRes.statusCode, 422);

  // count unchanged
  const afterList = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(afterList.json().total, beforeCount);
  // no file leak: file count unchanged (since failed uploads should not create files)
  const afterFiles = listFilesRecursive(uploadsDir).length;
  assert.equal(afterFiles, beforeFiles);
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
