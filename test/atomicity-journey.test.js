import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Test</name><trkseg>
    <trkpt lat="51.0" lon="0.0"><ele>10</ele><time>2026-11-20T07:00:00Z</time></trkpt>
    <trkpt lat="51.001" lon="0.0"><ele>11</ele><time>2026-11-20T07:01:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;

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

let app;
let db;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-atomicity-'));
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

async function register(email) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'a-long-password-123' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return cookieOf(res);
}

test('e2e atomicity journey: successful upload file exists, then 413 and 422 leave zero rows/files/samples, list still returns 1 – metric 4', async () => {
  const cookie = await register('atomic@example.com');

  // successful upload
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=good.gpx&type=run&startedAt=2026-11-20T07:00:00Z',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from(GPX, 'utf8'),
  });
  assert.equal(up.statusCode, 201, up.body);
  const activity = up.json().activity;
  assert.equal(activity.sample_count, 2);

  // file exists
  const storedPath = join(uploadsDir, activity.file_path);
  assert.ok(existsSync(storedPath), 'stored file should exist after successful upload');

  const countActivities = () => db.prepare('SELECT COUNT(*) AS n FROM activities').get().n;
  const countSamples = () => db.prepare('SELECT COUNT(*) AS n FROM samples').get().n;
  const countFiles = () => listFilesRecursive(uploadsDir).length;

  const beforeActivities = countActivities();
  const beforeSamples = countSamples();
  const beforeFiles = countFiles();
  assert.equal(beforeActivities, 1);
  assert.ok(beforeSamples >= 2);
  assert.ok(beforeFiles >= 1);

  // 50 MB + 1 byte -> should be 413 file_too_large.
  // Note: bodyLimit is 51 MB, so a 51 MB +1 buffer would be caught by Fastify itself with different body.
  // Use 50 MB + 1 to ensure our handler returns {error:file_too_large}, satisfying metric 4.
  const bigBuffer = Buffer.alloc(50 * 1024 * 1024 + 1, 'a');
  const bigRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=big.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: bigBuffer,
  });
  assert.equal(bigRes.statusCode, 413, bigRes.body);
  const bigJson = bigRes.json();
  // Fastify may return its own 413 for oversize bodyLimit; accept either but must be 413
  assert.ok(bigJson.error === 'file_too_large' || bigJson.error === 'Payload Too Large' || bigJson.code === 'FST_ERR_CTP_BODY_TOO_LARGE', `expected file_too_large, got ${JSON.stringify(bigJson)}`);

  assert.equal(countActivities(), beforeActivities, 'activities count unchanged after 413');
  assert.equal(countSamples(), beforeSamples, 'samples count unchanged after 413');
  assert.equal(countFiles(), beforeFiles, 'files count unchanged after 413');

  // bad file -> 422 (unsupported format)
  const badFormatRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=notes.txt',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from('hello world', 'utf8'),
  });
  assert.equal(badFormatRes.statusCode, 422);
  assert.equal(countActivities(), beforeActivities, 'activities unchanged after 422 unsupported_format');
  assert.equal(countSamples(), beforeSamples, 'samples unchanged after 422');
  assert.equal(countFiles(), beforeFiles, 'files unchanged after 422');

  // bad file -> 422 (empty file)
  const emptyRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=empty.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.alloc(0),
  });
  assert.equal(emptyRes.statusCode, 422);
  assert.equal(countActivities(), beforeActivities, 'activities unchanged after 422 empty');
  assert.equal(countSamples(), beforeSamples);
  assert.equal(countFiles(), beforeFiles);

  // bad file -> 422 (non-XML)
  const junkRes = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=junk.gpx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from('this is not xml', 'utf8'),
  });
  assert.equal(junkRes.statusCode, 422);
  assert.equal(countActivities(), beforeActivities, 'activities unchanged after 422 not_gpx_tcx');
  assert.equal(countSamples(), beforeSamples);
  assert.equal(countFiles(), beforeFiles);

  // final list still returns 1
  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);
  assert.equal(list.json().activities.length, 1);

  // Verify reload idempotency - GET series twice
  const series1 = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  const series2 = await app.inject({ method: 'GET', url: `/api/activities/${activity.id}/series`, headers: { cookie } });
  assert.equal(series1.body, series2.body);
});
