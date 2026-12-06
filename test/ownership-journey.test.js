import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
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

let app;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-ownership-'));
  ({ app } = buildApp({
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

test('e2e ownership journey: A uploads, B gets 404 for detail/series/averages/raw, B list empty – metric 3 + guardrail 1', async () => {
  const cookieA = await register('ownerA_journey@example.com');
  const cookieB = await register('ownerB_journey@example.com');

  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=owned.gpx&type=run&startedAt=2026-11-20T07:00:00Z',
    headers: { cookie: cookieA, 'Content-Type': 'application/octet-stream' },
    payload: Buffer.from(GPX, 'utf8'),
  });
  assert.equal(up.statusCode, 201, up.body);
  const activityId = up.json().activity.id;

  // Verify A can access detail
  const detailA = await app.inject({ method: 'GET', url: `/api/activities/${activityId}`, headers: { cookie: cookieA } });
  assert.equal(detailA.statusCode, 200);
  // Cookie flags
  const setCookieHeader = up.headers['set-cookie'] ?? '';
  const cookieStr = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  // Actually registration set-cookie, check flags
  const regCookie = detailA.headers['set-cookie'] ?? up.headers['set-cookie'];
  // We check that session cookie has HttpOnly, SameSite=Lax, Max-Age=43200 – but login sets cookie, register also
  // Check from registration response earlier? We'll inspect cookieA is just ad_session=... but flags are in Set-Cookie header
  // The test above already captured cookie, but we need to assert flags from any auth response
  const authRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'ownerA_journey@example.com', password: 'a-long-password-123' },
  });
  const loginCookie = authRes.headers['set-cookie'];
  const loginCookieStr = Array.isArray(loginCookie) ? loginCookie[0] : loginCookie;
  assert.ok(loginCookieStr.includes('HttpOnly'), 'cookie should have HttpOnly');
  assert.ok(loginCookieStr.includes('SameSite=Lax'), 'cookie should have SameSite=Lax');
  assert.ok(loginCookieStr.includes('Max-Age=43200'), 'cookie should have Max-Age=43200');

  // B tries detail
  const detailB = await app.inject({ method: 'GET', url: `/api/activities/${activityId}`, headers: { cookie: cookieB } });
  assert.equal(detailB.statusCode, 404);
  assert.deepEqual(detailB.json(), { error: 'not_found' });

  const seriesB = await app.inject({ method: 'GET', url: `/api/activities/${activityId}/series`, headers: { cookie: cookieB } });
  assert.equal(seriesB.statusCode, 404);
  assert.deepEqual(seriesB.json(), { error: 'not_found' });

  const avgB = await app.inject({ method: 'GET', url: `/api/activities/${activityId}/averages`, headers: { cookie: cookieB } });
  assert.equal(avgB.statusCode, 404);
  assert.deepEqual(avgB.json(), { error: 'not_found' });

  const rawB = await app.inject({ method: 'GET', url: `/api/activities/${activityId}/raw`, headers: { cookie: cookieB } });
  assert.equal(rawB.statusCode, 404);
  assert.deepEqual(rawB.json(), { error: 'not_found' });

  const listB = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie: cookieB } });
  assert.equal(listB.statusCode, 200);
  assert.equal(listB.json().total, 0);
  assert.deepEqual(listB.json().activities, []);

  const listA = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie: cookieA } });
  assert.equal(listA.json().total, 1);
});
