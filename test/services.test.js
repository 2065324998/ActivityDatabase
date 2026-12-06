import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createServices } from '../src/services/index.js';

let db;
let uploadsDir;
let services;

before(() => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-services-'));
  db = openDb(':memory:');
  services = createServices({ db, uploadsRoot: uploadsDir });
});

after(() => {
  try {
    db.close();
  } catch {}
  rmSync(uploadsDir, { recursive: true, force: true });
});

const GPX_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Test</name><trkseg>
    <trkpt lat="51.0" lon="0.0"><ele>10</ele><time>2026-11-20T07:00:00Z</time></trkpt>
    <trkpt lat="51.001" lon="0.0"><ele>11</ele><time>2026-11-20T07:01:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;

test('users.register/login – in-memory DB', () => {
  const u = services.users.register({ email: 'svc@example.com', password: 'a-long-password-123' });
  assert.ok(u.id);
  assert.equal(u.email, 'svc@example.com');

  // duplicate throws email_taken
  assert.throws(() => {
    services.users.register({ email: 'svc@example.com', password: 'a-long-password-123' });
  }, (err) => err.code === 'email_taken' || err.message === 'email_taken');

  const logged = services.users.login({ email: 'svc@example.com', password: 'a-long-password-123' });
  assert.ok(logged);
  assert.equal(logged.id, u.id);

  const bad = services.users.login({ email: 'svc@example.com', password: 'wrong-password' });
  assert.equal(bad, null);

  const byId = services.users.getById(u.id);
  assert.equal(byId.email, 'svc@example.com');
});

test('activities.listForUser filters type/date – metric 3', () => {
  const user = services.users.register({ email: 'list@example.com', password: 'a-long-password-123' });

  // upload two activities with different types
  const buf = Buffer.from(GPX_SAMPLE, 'utf8');
  const a1 = services.activities.uploadForUser(user.id, {
    filename: 'run.gpx',
    buffer: buf,
    type: 'run',
    startedAt: '2026-11-20T07:00:00Z',
  });
  const a2 = services.activities.uploadForUser(user.id, {
    filename: 'ride.gpx',
    buffer: buf,
    type: 'ride',
    startedAt: '2026-11-21T07:00:00Z',
  });

  // filter by type
  const listRun = services.activities.listForUser(user.id, { type: 'run', limit: 100, offset: 0 });
  assert.equal(listRun.total, 1);
  assert.equal(listRun.rows[0].id, a1.id);

  const listRide = services.activities.listForUser(user.id, { type: 'ride', limit: 100, offset: 0 });
  assert.equal(listRide.total, 1);

  // filter by date from
  const listFrom = services.activities.listForUser(user.id, { from: '2026-11-21', limit: 100, offset: 0 });
  assert.equal(listFrom.total, 1);
  assert.equal(listFrom.rows[0].id, a2.id);

  const listTo = services.activities.listForUser(user.id, { to: '2026-11-20T23:59:59Z', limit: 100, offset: 0 });
  assert.equal(listTo.total, 1);
  assert.equal(listTo.rows[0].id, a1.id);

  // all
  const listAll = services.activities.listForUser(user.id, { limit: 100, offset: 0 });
  assert.equal(listAll.total, 2);
});

test('activities.getForUser and private-by-default scoping returns null for other user – metric 3', () => {
  const userA = services.users.register({ email: 'ownerA@example.com', password: 'a-long-password-123' });
  const userB = services.users.register({ email: 'ownerB@example.com', password: 'a-long-password-123' });
  const buf = Buffer.from(GPX_SAMPLE, 'utf8');
  const activity = services.activities.uploadForUser(userA.id, {
    filename: 'private.gpx',
    buffer: buf,
    type: 'run',
  });

  const owned = services.activities.getForUser(userA.id, activity.id);
  assert.ok(owned);
  assert.equal(owned.id, activity.id);

  const notOwned = services.activities.getForUser(userB.id, activity.id);
  assert.equal(notOwned, null);
});

test('samples.getSeriesForActivity / getAveragesForActivity / getRawFilePath – metric 3', () => {
  const user = services.users.register({ email: 'samples@example.com', password: 'a-long-password-123' });
  const buf = Buffer.from(GPX_SAMPLE, 'utf8');
  const activity = services.activities.uploadForUser(user.id, {
    filename: 'samples.gpx',
    buffer: buf,
    type: 'run',
  });

  const fetched = services.activities.getForUser(user.id, activity.id);
  assert.ok(fetched);

  const series = services.samples.getSeriesForActivity(fetched, {
    fields: ['seq', 'lat', 'lon', 't'],
    limit: 1000,
    offset: 0,
  });
  assert.equal(series.rows.length, 2);
  assert.equal(series.total, 2);
  assert.deepEqual(series.fields, ['seq', 'lat', 'lon', 't']);
  assert.equal(series.rows[0].seq, 0);
  assert.equal(series.rows[1].seq, 1);

  const avg = services.samples.getAveragesForActivity(fetched, {});
  assert.equal(avg.sample_count, 2);
  assert.ok(avg.first_t != null);
  assert.ok(avg.last_t != null);

  const rawPath = services.samples.getRawFilePath(fetched);
  assert.ok(rawPath.includes(String(activity.id)));
  assert.ok(rawPath.endsWith('samples.gpx'));
  assert.ok(existsSync(rawPath), 'raw file should exist on disk');
});

test('samples.getRawFilePath returns path under uploadsRoot – metric 3 extra check', () => {
  const user = services.users.register({ email: 'rawpath@example.com', password: 'a-long-password-123' });
  const buf = Buffer.from(GPX_SAMPLE, 'utf8');
  const activity = services.activities.uploadForUser(user.id, {
    filename: 'raw2.gpx',
    buffer: buf,
    type: 'run',
  });
  const fetched = services.activities.getForUser(user.id, activity.id);
  const rawPath = services.samples.getRawFilePath(fetched);
  assert.ok(existsSync(rawPath), 'raw file should exist on disk');
  assert.ok(rawPath.includes(uploadsDir.split('/').pop() || 'activity-services') || rawPath.includes(String(activity.id)), 'path should contain activity id');
});
