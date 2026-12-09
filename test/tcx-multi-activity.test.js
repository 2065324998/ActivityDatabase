import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { seedDemoAccount } from '../src/seed.js';
import { parseActivityBuffer } from '../src/ingest.js';
import { buildValidFit } from './fitBuilder.js';

const RAW_DIR = join(import.meta.dirname, '..', 'raw_data', 'workouts', 'tcx');
const GPX_FIXTURE = readFileSync(join(import.meta.dirname, '..', 'smoke', 'fixture.gpx'));

const TWO_ACTIVITY_FILES = {
  'dado0583_361161858.tcx': ['other', 'ride'],
  'dado0583_361161875.tcx': ['run', 'other'],
  'dado0583_362914867.tcx': ['run', 'other'],
  'dado0583_362917094_7_29_2012 8_19_25 AM_history.tcx': ['run', 'other'],
};

let app;
let services;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'tcx-multi-'));
  ({ app, services } = buildApp({ dbPath: ':memory:', uploadsDir, secret: 'tcx-multi-test-secret-long-enough' }));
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

test('4 named files import as two activities with the two sports in the file', () => {
  const user = newUser('four-files@example.com');
  for (const [name, sports] of Object.entries(TWO_ACTIVITY_FILES)) {
    const buffer = readFileSync(join(RAW_DIR, name));
    const result = services.activities.uploadForUser(user.id, { filename: name, buffer });
    assert.equal(result.activities.length, 2, `${name} should yield 2 activities`);
    assert.deepEqual(
      result.activities.map((a) => a.type),
      sports,
      `${name} sports`,
    );
    assert.notEqual(result.activities[0].started_at, result.activities[1].started_at);
    for (const row of result.activities) {
      assert.ok(row.sample_count >= 0);
      assert.equal(row.format, 'tcx');
      assert.equal(row.source_filename, name);
    }
    // Backward-compatible top level: first activity fields stay on the object.
    const { activities, ...first } = result;
    assert.deepEqual(first, activities[0]);
    assert.equal(result.id, activities[0].id);
  }
});

test('journey POST /api/activities/upload then list plus detail plus reload shows 2 rows', async () => {
  const cookie = await cookieFor('journey-tcx@example.com');
  const buffer = readFileSync(join(RAW_DIR, 'dado0583_361161858.tcx'));
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=dado0583_361161858.tcx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  const body = up.json();
  assert.equal(body.activities.length, 2);
  assert.deepEqual(body.activity, body.activities[0]);
  assert.deepEqual(
    body.activities.map((a) => a.type),
    ['other', 'ride'],
  );

  const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 2);

  for (const row of body.activities) {
    const detail = await app.inject({ method: 'GET', url: `/api/activities/${row.id}`, headers: { cookie } });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().activity.type, row.type);
    assert.equal(detail.json().activity.started_at, row.started_at);
  }

  const reload = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
  assert.equal(reload.json().total, 2);
});

function namespacedTcx() {
  const point = (t, lat, lon, p = '') =>
    `<${p}Trackpoint><${p}Time>${t}</${p}Time><${p}Position><${p}LatitudeDegrees>${lat}</${p}LatitudeDegrees><${p}LongitudeDegrees>${lon}</${p}LongitudeDegrees></${p}Position></${p}Trackpoint>`;
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:tcx="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">` +
      `<tcx:Activities>` +
      `<tcx:Activity Sport="Biking"><Id>2020-01-01T00:00:00Z</Id><Lap StartTime="2020-01-01T00:00:00Z"><Track>${point('2020-01-01T00:00:00Z', 51.0, 0.0)}</Track></Lap></tcx:Activity>` +
      `<tcx:Activity Sport="Running"><Id>2020-01-02T00:00:00Z</Id><Lap StartTime="2020-01-02T00:00:00Z"><Track>${point('2020-01-02T00:00:00Z', 52.0, 1.0, 'tcx:')}</Track></Lap></tcx:Activity>` +
      `</tcx:Activities></TrainingCenterDatabase>`,
    'utf8',
  );
}

test('namespaced <tcx:Activity> blocks parse Sport from the opening tag', () => {
  const user = newUser('namespaced@example.com');
  const result = services.activities.uploadForUser(user.id, { filename: 'ns.tcx', buffer: namespacedTcx() });
  assert.equal(result.activities.length, 2);
  // Sport lives on `<Activity Sport="...">` (the full match), not inside it.
  assert.deepEqual(
    result.activities.map((a) => a.type),
    ['ride', 'run'],
  );
  assert.deepEqual(
    result.activities.map((a) => a.sample_count),
    [1, 1],
  );
});

test('all 109 raw_data TCX files import as 113 activities', () => {
  const user = newUser('full-import@example.com');
  const names = readdirSync(RAW_DIR)
    .filter((n) => n.toLowerCase().endsWith('.tcx'))
    .sort();
  assert.equal(names.length, 109);
  for (const name of names) {
    services.activities.uploadForUser(user.id, { filename: name, buffer: readFileSync(join(RAW_DIR, name)) });
  }
  const list = services.activities.listForUser(user.id, { limit: 1000, offset: 0 });
  assert.equal(list.total, 113);
  assert.equal(new Set(list.rows.map((r) => r.source_filename)).size, 109);
});

test('src/seed.js seeds 113 rows and reload still shows 113', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tcx-seed-db-'));
  const seedUploads = mkdtempSync(join(tmpdir(), 'tcx-seed-uploads-'));
  const seeded = buildApp({ dbPath: join(dir, 'activity.db'), uploadsDir: seedUploads, secret: 'tcx-seed-secret-long-enough' });
  await seeded.app.ready();
  try {
    const result = seedDemoAccount({ db: seeded.db, services: seeded.services, opts: { seedDir: RAW_DIR }, env: {} });
    assert.equal(result.seeded, true);
    await result.preload;
    assert.equal(result.imported.length, 113);
    assert.equal(seeded.db.prepare('SELECT COUNT(*) AS n FROM activities').get().n, 113);

    const login = await seeded.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'demo@example.com', password: 'demo-password' },
    });
    assert.equal(login.statusCode, 200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const list = await seeded.app.inject({ method: 'GET', url: '/api/activities?limit=1000', headers: { cookie } });
    assert.equal(list.json().total, 113);
    const reload = await seeded.app.inject({ method: 'GET', url: '/api/activities?limit=1000', headers: { cookie } });
    assert.equal(reload.json().total, 113);
  } finally {
    await seeded.app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(seedUploads, { recursive: true, force: true });
  }
});

test('sibling samples partition the file and cover only their own time range', () => {
  const user = newUser('disjoint@example.com');
  for (const name of Object.keys(TWO_ACTIVITY_FILES)) {
    const buffer = readFileSync(join(RAW_DIR, name));
    const whole = parseActivityBuffer({ filename: name, buffer });
    const result = services.activities.uploadForUser(user.id, { filename: name, buffer });
    const [first, second] = result.activities;

    // Partition: no sample lost, none duplicated across siblings.
    assert.equal(first.sample_count + second.sample_count, whole.samples.length, `${name} partition`);

    const getRows = (id) =>
      services.samples.getSeriesForActivity({ id }, { limit: 10000, offset: 0 }).rows;
    const rowsA = getRows(first.id);
    const rowsB = getRows(second.id);
    assert.equal(rowsA.length, first.sample_count);
    assert.equal(rowsB.length, second.sample_count);
    if (rowsA.length > 0 && rowsB.length > 0) {
      const timesA = rowsA.map((r) => Date.parse(r.t));
      const timesB = rowsB.map((r) => Date.parse(r.t));
      const [earlier, later] =
        Date.parse(first.started_at) <= Date.parse(second.started_at) ? [timesA, timesB] : [timesB, timesA];
      assert.ok(Math.max(...earlier) <= Math.min(...later), `${name} ranges disjoint`);
    }
  }
});

test('siblings share one file_path with a single file on disk', () => {
  const user = newUser('shared-file@example.com');
  const buffer = readFileSync(join(RAW_DIR, 'dado0583_362914867.tcx'));
  const result = services.activities.uploadForUser(user.id, { filename: 'dado0583_362914867.tcx', buffer });
  const [first, second] = result.activities;
  assert.equal(first.file_path, second.file_path);
  const stored = readFileSync(join(uploadsDir, first.file_path));
  assert.deepEqual(stored, buffer);
  assert.equal(readdirSync(join(uploadsDir, first.file_path.split('/')[0])).length, 1);
});

test('delete one sibling leaves the other plus its samples plus the raw file', () => {
  const user = newUser('delete-one@example.com');
  const buffer = readFileSync(join(RAW_DIR, 'dado0583_362914867.tcx'));
  const result = services.activities.uploadForUser(user.id, { filename: 'dado0583_362914867.tcx', buffer });
  const [first, second] = result.activities;
  const before = services.samples.getSeriesForActivity({ id: first.id }, { limit: 10000, offset: 0 });

  assert.equal(services.activities.deleteForUser(user.id, second.id), true);

  const survivor = services.activities.getForUser(user.id, first.id);
  assert.ok(survivor);
  assert.equal(survivor.file_path, first.file_path);
  const after = services.samples.getSeriesForActivity({ id: first.id }, { limit: 10000, offset: 0 });
  assert.deepEqual(seriesJson(after.rows), seriesJson(before.rows));
  assert.deepEqual(readFileSync(join(uploadsDir, survivor.file_path)), buffer);
  assert.equal(services.activities.getForUser(user.id, second.id), null);
});

test('delete the last sibling unlinks the shared file dir', () => {
  const user = newUser('delete-last@example.com');
  const buffer = readFileSync(join(RAW_DIR, 'dado0583_361161875.tcx'));
  const result = services.activities.uploadForUser(user.id, { filename: 'dado0583_361161875.tcx', buffer });
  const [first, second] = result.activities;
  const dir = join(uploadsDir, first.file_path.split('/')[0]);
  assert.ok(existsSync(dir));

  assert.equal(services.activities.deleteForUser(user.id, first.id), true);
  // One sibling left: the shared raw file survives the first delete.
  assert.ok(existsSync(dir));
  assert.ok(services.activities.getForUser(user.id, second.id));

  assert.equal(services.activities.deleteForUser(user.id, second.id), true);
  assert.ok(!existsSync(dir));
  assert.equal(services.activities.listForUser(user.id, {}).total, 0);
});

test('one-activity TCX plus GPX plus FIT import exactly as before', () => {
  const user = newUser('unchanged@example.com');
  const cases = [
    ['single.tcx', readFileSync(join(RAW_DIR, 'dado0583_183071371.tcx'))],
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

test('envelope activities[0] equals legacy activity and UI upload redirects to the first id', async () => {
  const cookie = await cookieFor('envelope@example.com');
  const buffer = readFileSync(join(RAW_DIR, 'dado0583_361161875.tcx'));
  const up = await app.inject({
    method: 'POST',
    url: '/api/activities/upload?filename=dado0583_361161875.tcx',
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(up.statusCode, 201, up.body);
  assert.deepEqual(up.json().activities[0], up.json().activity);

  const uiCookie = await cookieFor('envelope-ui@example.com');
  const ui = await app.inject({
    method: 'POST',
    url: '/activities/upload?filename=dado0583_361161875.tcx',
    headers: { cookie: uiCookie, 'Content-Type': 'application/octet-stream' },
    payload: buffer,
  });
  assert.equal(ui.statusCode, 302);
  const uiUser = services.users.getByEmail('envelope-ui@example.com');
  const uiList = services.activities.listForUser(uiUser.id, { limit: 1000, offset: 0 });
  assert.equal(uiList.total, 2);
  // The UI redirect lands on the first of the two sibling rows.
  assert.equal(ui.headers.location, `/activities/${Math.min(...uiList.rows.map((r) => r.id))}`);
});

test('package.json shows zero new runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
});
