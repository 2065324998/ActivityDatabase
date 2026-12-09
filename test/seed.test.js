import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { seedDemoAccount } from '../src/seed.js';
import { buildValidFit } from './fitBuilder.js';

const SERVER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(base, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`server at ${base} never became healthy`);
    await delay(150);
  }
}

const SECRET = 'test-secret-that-is-long-enough';
const GPX_BYTES = readFileSync(new URL('../smoke/fixture.gpx', import.meta.url));

function fitBytes() {
  return buildValidFit({ count: 3 });
}

function makeSeedDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'seed-raw-'));
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, name), bytes);
  }
  return dir;
}

function makeDb(prefix = 'seed-db-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, dbPath: join(dir, 'activity.db'), uploadsDir: join(dir, 'uploads') };
}

function makeUploads(prefix = 'seed-ref-uploads-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

function cookieOf(res) {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return String(raw).split(';')[0];
}

async function loginCookie(app, email, password) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
  });
  assert.equal(res.statusCode, 200, res.body);
  return cookieOf(res);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function hashDir(dir) {
  return readdirSync(dir)
    .filter((name) => {
      try {
        return !readdirSync(join(dir, name), { withFileTypes: true });
      } catch {
        return true;
      }
    })
    .sort()
    .map((name) => `${name}:${sha256(readFileSync(join(dir, name)))}`);
}

// Reference: upload the same bytes through uploadForUser on an isolated
// stack, so the seeded rows must match a real upload exactly.
async function uploadReference(files) {
  const uploadsDir = makeUploads();
  const { app, services } = buildApp({ dbPath: ':memory:', uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const user = services.users.register({ email: 'ref@example.com', password: 'ref-password-123' });
    const byFile = {};
    for (const [name, bytes] of Object.entries(files)) {
      const activity = services.activities.uploadForUser(user.id, { filename: name, buffer: bytes });
      const series = services.samples.getSeriesForActivity(activity, {
        fields: ['seq', 't', 'elapsed_s', 'lat', 'lon', 'ele_m', 'hr_bpm', 'speed_mps', 'cadence', 'power_w', 'distance_m'],
        limit: 10000,
        offset: 0,
      });
      const avg = services.samples.getAveragesForActivity(activity, {});
      byFile[name] = { activity, series: series.rows, avg };
    }
    return byFile;
  } finally {
    await app.close();
    rmSync(uploadsDir, { recursive: true, force: true });
  }
}

test('fresh DB journey: login lists 2 activities matching direct upload', async () => {
  const files = { 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() };
  const seedDir = makeSeedDir(files);
  const { dir, dbPath, uploadsDir } = makeDb();
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.equal(result.seeded, true);
    assert.equal(result.user.email, 'demo@example.com');
    assert.equal(result.imported.length, 2);
    assert.deepEqual(result.skipped, []);

    const cookie = await loginCookie(app, 'demo@example.com', 'demo-password');
    const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
    assert.equal(list.statusCode, 200);
    const body = list.json();
    assert.equal(body.total, 2);
    assert.equal(body.activities.length, 2);

    const ref = await uploadReference(files);
    for (const row of body.activities) {
      const want = ref[row.source_filename];
      assert.ok(want, `unexpected seeded file ${row.source_filename}`);
      assert.equal(row.sample_count, want.activity.sample_count);
      assert.equal(row.parse_status, want.activity.parse_status);

      const series = await app.inject({
        method: 'GET',
        url: `/api/activities/${row.id}/series?limit=10000`,
        headers: { cookie },
      });
      assert.equal(series.statusCode, 200);
      assert.deepEqual(series.json().samples, JSON.parse(JSON.stringify(want.series)));

      const avg = await app.inject({
        method: 'GET',
        url: `/api/activities/${row.id}/averages`,
        headers: { cookie },
      });
      assert.equal(avg.statusCode, 200);
      const a = avg.json();
      assert.equal(a.sampleCount, want.avg.sample_count);
      assert.equal(a.avgHr, want.avg.avg_hr);
      assert.equal(a.maxHr, want.avg.max_hr);
      assert.equal(a.avgSpeed, want.avg.avg_speed);
      assert.equal(a.maxSpeed, want.avg.max_speed);
      assert.equal(a.avgCadence, want.avg.avg_cadence);
      assert.equal(a.avgPower, want.avg.avg_power);
      assert.equal(a.firstT, want.avg.first_t);
      assert.equal(a.lastT, want.avg.last_t);
    }
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('boot through src/server.js seeds once before listen', async () => {
  const files = { 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() };
  const seedDir = makeSeedDir(files);
  const { dir, dbPath, uploadsDir } = makeDb('seed-boot-');
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ACTIVITY_DB: dbPath,
      ACTIVITY_UPLOADS: uploadsDir,
      SESSION_SECRET: SECRET,
      ACTIVITY_SEED: '1',
      ACTIVITY_SEED_DIR: seedDir,
    },
    stdio: 'ignore',
  });
  child.on('error', () => {
    // surfaced as a health-wait failure below
  });
  try {
    await waitForHealth(base);
    // Data is already there on the first request: seeding ran before listen.
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'demo@example.com', password: 'demo-password' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = String(loginRes.headers.get('set-cookie')).split(';')[0];
    const listRes = await fetch(`${base}/api/activities`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    assert.equal((await listRes.json()).total, 2);
  } finally {
    child.kill('SIGTERM');
    await delay(250);
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom DEMO_EMAIL plus DEMO_PASSWORD login plus GET /activities works', async () => {
  const seedDir = makeSeedDir({ 'ride.gpx': GPX_BYTES });
  const { dir, dbPath, uploadsDir } = makeDb('seed-custom-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({
      db,
      services,
      opts: { seedDir, email: 'custom@example.com', password: 'custom-pass-123' },
      env: {},
    });
    assert.equal(result.seeded, true);
    assert.equal(result.user.email, 'custom@example.com');
    const cookie = await loginCookie(app, 'custom@example.com', 'custom-pass-123');
    const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, 1);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('second startup adds no user and no activity', async () => {
  const seedDir = makeSeedDir({ 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() });
  const { dir, dbPath, uploadsDir } = makeDb('seed-idem-');
  const first = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await first.app.ready();
  const r1 = seedDemoAccount({ db: first.db, services: first.services, opts: { seedDir }, env: {} });
  assert.equal(r1.seeded, true);
  await first.app.close();

  const second = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await second.app.ready();
  try {
    const r2 = seedDemoAccount({ db: second.db, services: second.services, opts: { seedDir }, env: {} });
    assert.equal(r2.seeded, false);
    assert.deepEqual(r2.imported, []);
    assert.deepEqual(r2.skipped, []);
    assert.equal(countRows(second.db, 'users'), 1);
    assert.equal(countRows(second.db, 'activities'), 2);
  } finally {
    await second.app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-seeded user blocks seeding', async () => {
  const seedDir = makeSeedDir({ 'ride.gpx': GPX_BYTES });
  const { dir, dbPath, uploadsDir } = makeDb('seed-block-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    services.users.register({ email: 'owner@example.com', password: 'owner-pass-123' });
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.equal(result.seeded, false);
    assert.equal(countRows(db, 'users'), 1);
    assert.equal(countRows(db, 'activities'), 0);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'demo@example.com', password: 'demo-password' },
    });
    assert.equal(denied.statusCode, 401);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACTIVITY_SEED=0 seeds nothing', async () => {
  const seedDir = makeSeedDir({ 'ride.gpx': GPX_BYTES });
  const { dir, dbPath, uploadsDir } = makeDb('seed-off-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: { ACTIVITY_SEED: '0' } });
    assert.equal(result.seeded, false);
    assert.equal(result.user, null);
    assert.equal(countRows(db, 'users'), 0);
    assert.equal(countRows(db, 'activities'), 0);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bad file warns once naming basename and others import', async () => {
  const seedDir = makeSeedDir({
    'good.gpx': GPX_BYTES,
    'broken.gpx': Buffer.from('this is not an activity file {{{', 'utf8'),
  });
  const { dir, dbPath, uploadsDir } = makeDb('seed-bad-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.join(' '));
  };
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.equal(result.seeded, true);
    assert.equal(result.imported.length, 1);
    assert.deepEqual(result.skipped, ['broken.gpx']);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('broken.gpx'), `warning should name file, got: ${warnings[0]}`);
    assert.equal(countRows(db, 'activities'), 1);
  } finally {
    console.warn = originalWarn;
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty dir creates user with zero activities plus login GET /activities empty', async () => {
  const seedDir = mkdtempSync(join(tmpdir(), 'seed-empty-'));
  const { dir, dbPath, uploadsDir } = makeDb('seed-empty-db-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.equal(result.seeded, true);
    assert.equal(result.user.email, 'demo@example.com');
    assert.deepEqual(result.imported, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(countRows(db, 'users'), 1);
    const cookie = await loginCookie(app, 'demo@example.com', 'demo-password');
    const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, 0);
    assert.deepEqual(list.json().activities, []);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sha256 hashes of raw_data unchanged after seed', async () => {
  const seedDir = makeSeedDir({ 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() });
  const { dir, dbPath, uploadsDir } = makeDb('seed-hash-');
  const before = hashDir(seedDir);
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.deepEqual(hashDir(seedDir), before);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plain buildApp creates no user', async () => {
  const uploadsDir = makeUploads('seed-pure-uploads-');
  const { app, db } = buildApp({ dbPath: ':memory:', uploadsDir, secret: SECRET });
  await app.ready();
  try {
    assert.equal(countRows(db, 'users'), 0);
  } finally {
    await app.close();
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('README check names demo login and raw_data workflow', async () => {
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');
  assert.ok(readme.includes('demo@example.com'), 'README should name the demo email');
  assert.ok(readme.includes('demo-password'), 'README should name the demo password');
  assert.ok(readme.includes('raw_data'), 'README should describe the raw_data workflow');
  assert.ok(readme.includes('DEMO_EMAIL'), 'README should document DEMO_EMAIL');
  assert.ok(readme.includes('DEMO_PASSWORD'), 'README should document DEMO_PASSWORD');
  assert.ok(readme.includes('ACTIVITY_SEED=0'), 'README should document the opt-out');
});
