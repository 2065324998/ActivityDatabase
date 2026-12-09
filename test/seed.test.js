import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { seedDemoAccount, collectWorkoutFiles, isSeededLayout } from '../src/seed.js';
import { listSeedFiles, recordSeedFile } from '../src/db.js';
import { parseFit } from '../src/fit.js';
import { buildValidFit } from './fitBuilder.js';

// AC-30 Test contract: every Kept case below maps to a metric or guardrail
// line. Each test awaits `result.preload`: the import runs in the
// background, so assertions on `imported`/`skipped` before the await would
// be vacuous.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = join(REPO_ROOT, 'src', 'server.js');
const RAW_DATA_DIR = join(REPO_ROOT, 'raw_data');
const SECRET = 'test-secret-that-is-long-enough';
const GPX_BYTES = readFileSync(join(REPO_ROOT, 'smoke', 'fixture.gpx'));

// The four export-truncated files named in the work item: their FIT headers
// promise far more data than the file holds, so ingest reports
// `fit_truncated` for each.
const TRUNCATED_NAMES = [
  'dado0583_20246135880.fit',
  'dado0583_2699558100.fit',
  'dado0583_2702264833.fit',
  'dado0583_2707563614.fit',
];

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
      if (res.ok) return Date.now() - start;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`server at ${base} never became healthy`);
    await delay(150);
  }
}

function fitBytes(count = 3) {
  return buildValidFit({ count });
}

// A FIT buffer whose header promises more data than the file holds, so
// ingest fails it with `fit_truncated` exactly like the four real ones.
function truncatedFitBytes() {
  const buf = Buffer.from(buildValidFit({ count: 1 }));
  buf.writeUInt32LE(buf.length + 5000, 4);
  return buf;
}

function makeDb(prefix = 'seed-db-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, dbPath: join(dir, 'activity.db'), uploadsDir: join(dir, 'uploads') };
}

// entries: { 'relative/path': bytes } — parent dirs are created, so nested
// `workouts/subdir` layouts are one call.
function makeSeedDir(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'seed-raw-'));
  for (const [rel, bytes] of Object.entries(entries)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
  }
  return dir;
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

// Recursive content fingerprint: path, size and mtime of every file. Any
// write, move or delete under the dir changes it.
function snapshotDir(dir) {
  const out = [];
  const walk = (rel) => {
    const full = rel ? join(dir, rel) : dir;
    const entries = readdirSync(full, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile()) {
        const st = statSync(join(dir, child));
        out.push(`${child}:${st.size}:${Number(st.mtimeMs)}`);
      }
    }
  };
  walk('');
  return createHash('sha256').update(out.join('\n')).digest('hex');
}

function ignoreNoise(fn) {
  const original = console.warn;
  const messages = [];
  console.warn = (...args) => {
    messages.push(args.join(' '));
  };
  return {
    messages,
    restore() {
      console.warn = original;
    },
  };
}

test('layout scan: only workouts/ is collected, any subfolder', () => {
  const dir = makeSeedDir({
    'workouts/a.gpx': GPX_BYTES,
    'workouts/subdir/nested.fit': fitBytes(),
    'workouts/deep/deeper/b.tcx': GPX_BYTES,
    'health/c.gpx': GPX_BYTES,
    'metrics/d.gpx': GPX_BYTES,
    'notes.txt': Buffer.from('not seedable'),
  });
  try {
    assert.equal(isSeededLayout(dir), true);
    assert.deepEqual(collectWorkoutFiles(dir), [
      'workouts/a.gpx',
      'workouts/deep/deeper/b.tcx',
      'workouts/subdir/nested.fit',
    ]);
    const flat = makeSeedDir({ 'x.gpx': GPX_BYTES, 'y.fit': fitBytes() });
    try {
      assert.equal(isSeededLayout(flat), false);
      assert.deepEqual(collectWorkoutFiles(flat), ['x.gpx', 'y.fit']);
    } finally {
      rmSync(flat, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nested workouts/subdir file imports via basename', async () => {
  const seedDir = makeSeedDir({
    'workouts/top.gpx': GPX_BYTES,
    'workouts/subdir/nested.fit': fitBytes(),
  });
  const { dir, dbPath, uploadsDir } = makeDb('seed-nested-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    const { imported, skipped } = await result.preload;
    assert.deepEqual(skipped, []);
    assert.equal(imported.length, 2);
    const rows = db.prepare('SELECT source_filename FROM activities ORDER BY source_filename').all();
    // The ledger keys on the relative path, but the stored upload keeps the
    // bare basename — no `invalid_filename` from the subdir prefix.
    assert.deepEqual(rows.map((r) => r.source_filename), ['nested.fit', 'top.gpx']);
    assert.deepEqual(
      listSeedFiles(db).map((r) => r.path),
      ['workouts/subdir/nested.fit', 'workouts/top.gpx'],
    );
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt file records name plus reason without halting preload', async () => {
  const seedDir = makeSeedDir({
    'good.gpx': GPX_BYTES,
    'broken.gpx': Buffer.from('this is not an activity file {{{', 'utf8'),
    'cut.fit': truncatedFitBytes(),
  });
  const { dir, dbPath, uploadsDir } = makeDb('seed-corrupt-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  const noise = ignoreNoise();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    const { imported, skipped } = await result.preload;
    assert.equal(imported.length, 1);
    assert.equal(imported[0].file, 'good.gpx');
    assert.deepEqual(skipped, [
      { file: 'broken.gpx', reason: 'not_gpx_tcx' },
      { file: 'cut.fit', reason: 'fit_truncated' },
    ]);
    assert.deepEqual(
      listSeedFiles(db).map((r) => [r.path, r.status, r.reason]),
      [
        ['broken.gpx', 'skipped', 'not_gpx_tcx'],
        ['cut.fit', 'skipped', 'fit_truncated'],
        ['good.gpx', 'imported', null],
      ],
    );
    assert.equal(countRows(db, 'activities'), 1);
    assert.ok(noise.messages.some((m) => m.includes('broken.gpx')));
    assert.ok(noise.messages.some((m) => m.includes('cut.fit')));
  } finally {
    noise.restore();
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workout-format file under raw_data/health is not imported', async () => {
  const seedDir = makeSeedDir({
    'workouts/a.gpx': GPX_BYTES,
    'health/b.gpx': GPX_BYTES,
    'health/daily/c.fit': fitBytes(),
  });
  const { dir, dbPath, uploadsDir } = makeDb('seed-health-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    const { imported, skipped } = await result.preload;
    assert.equal(imported.length, 1);
    assert.deepEqual(skipped, []);
    assert.equal(countRows(db, 'activities'), 1);
    assert.deepEqual(
      listSeedFiles(db).map((r) => r.path),
      ['workouts/a.gpx'],
    );
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics, summaries, routes and plans files are ignored', async () => {
  const seedDir = makeSeedDir({
    'workouts/a.gpx': GPX_BYTES,
    'metrics/b.gpx': GPX_BYTES,
    'summaries/c.tcx': GPX_BYTES,
    'routes/d.fit': fitBytes(),
    'plans/e.gpx': GPX_BYTES,
  });
  const { dir, dbPath, uploadsDir } = makeDb('seed-ignore-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    const { imported, skipped } = await result.preload;
    assert.equal(imported.length, 1);
    assert.deepEqual(skipped, []);
    assert.equal(countRows(db, 'activities'), 1);
    assert.deepEqual(
      listSeedFiles(db).map((r) => r.path),
      ['workouts/a.gpx'],
    );
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/health answers ok while the preload count is still partial', async () => {
  const entries = {};
  for (let i = 0; i < 8; i++) entries[`f${i}.gpx`] = GPX_BYTES;
  const seedDir = makeSeedDir(entries);
  const { dir, dbPath, uploadsDir } = makeDb('seed-healthduring-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    let filesDone = 0;
    const result = seedDemoAccount({
      db,
      services,
      opts: {
        seedDir,
        onFile: async () => {
          filesDone += 1;
          if (filesDone === 1) {
            // The loop awaits this hook, so the preload is provably still
            // in flight and the count provably partial right here. A
            // blocking seed could never reach this state.
            const start = Date.now();
            const health = await app.inject({ method: 'GET', url: '/api/health' });
            assert.equal(health.statusCode, 200);
            assert.equal(health.json().ok, true);
            assert.ok(Date.now() - start < 5000, 'health must answer within 5 s during preload');
            const cookie = await loginCookie(app, 'demo@example.com', 'demo-password');
            const list = await app.inject({
              method: 'GET',
              url: '/api/activities?limit=1000',
              headers: { cookie },
            });
            assert.equal(list.statusCode, 200);
            assert.ok(list.json().total >= 1 && list.json().total < 8, `count must be partial, got ${list.json().total}`);
          }
        },
      },
      env: {},
    });
    assert.ok(result.preload instanceof Promise);
    let settled = false;
    result.preload.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    // Only microtasks have run: the file-per-macrotask loop cannot be done.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false);
    const { imported, skipped } = await result.preload;
    assert.equal(filesDone, 8);
    assert.equal(imported.length, 8);
    assert.deepEqual(skipped, []);
    assert.equal(countRows(db, 'activities'), 8);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/health stays ok after the preload rejects', async () => {
  const entries = {};
  for (let i = 0; i < 4; i++) entries[`f${i}.gpx`] = GPX_BYTES;
  const seedDir = makeSeedDir(entries);
  const { dir, dbPath, uploadsDir } = makeDb('seed-fail-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  const noise = ignoreNoise();
  try {
    let filesDone = 0;
    const result = seedDemoAccount({
      db,
      services,
      opts: {
        seedDir,
        onFile: async () => {
          filesDone += 1;
          if (filesDone === 2) throw new Error('simulated-seed-abort');
        },
      },
      env: {},
    });
    await assert.rejects(result.preload, /simulated-seed-abort/);
    // The two finished files stay committed; the rest never ran.
    assert.equal(countRows(db, 'activities'), 2);
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().ok, true);
  } finally {
    noise.restore();
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deterministic stop after N files then restart imports each file once', async () => {
  const entries = {};
  for (let i = 0; i < 6; i++) entries[`workouts/f${i}.gpx`] = GPX_BYTES;
  const seedDir = makeSeedDir(entries);
  const { dir, dbPath, uploadsDir } = makeDb('seed-resume-');
  const first = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await first.app.ready();
  try {
    const stopped = seedDemoAccount({ db: first.db, services: first.services, opts: { seedDir, stopAfter: 3 }, env: {} });
    assert.equal(stopped.seeded, true);
    const part = await stopped.preload;
    assert.equal(part.imported.length, 3);
    assert.deepEqual(part.skipped, []);
    assert.equal(countRows(first.db, 'activities'), 3);
    assert.equal(listSeedFiles(first.db).length, 3);
  } finally {
    await first.app.close();
  }

  // Next start: the ledger skips the three finished files and imports only
  // the remaining three — every file exactly once.
  const second = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await second.app.ready();
  try {
    const resumed = seedDemoAccount({ db: second.db, services: second.services, opts: { seedDir }, env: {} });
    assert.equal(resumed.seeded, true);
    assert.equal(resumed.user.email, 'demo@example.com');
    const rest = await resumed.preload;
    assert.equal(rest.imported.length, 3);
    assert.deepEqual(rest.skipped, []);
    assert.equal(countRows(second.db, 'activities'), 6);
    assert.equal(listSeedFiles(second.db).length, 6);
    const perFile = second.db
      .prepare('SELECT source_filename, COUNT(*) AS n FROM activities GROUP BY source_filename')
      .all();
    assert.equal(perFile.length, 6);
    for (const row of perFile) assert.equal(row.n, 1);
  } finally {
    await second.app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same ledger path never creates a second activity on restart', async () => {
  const seedDir = makeSeedDir({ 'x.gpx': GPX_BYTES });
  const { dir, dbPath, uploadsDir } = makeDb('seed-dup-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    // The ledger already records this path as imported (as a finished
    // earlier run would have left it): the file must not import again.
    recordSeedFile(db, { path: 'x.gpx', status: 'imported', reason: null, activityCount: 1 });
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    const { imported, skipped } = await result.preload;
    assert.deepEqual(imported, []);
    assert.deepEqual(skipped, []);
    assert.equal(countRows(db, 'activities'), 0);
    assert.equal(listSeedFiles(db).length, 1);
  } finally {
    await app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('second startup with a complete ledger adds no user and no activity', async () => {
  const seedDir = makeSeedDir({ 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() });
  const { dir, dbPath, uploadsDir } = makeDb('seed-idem-');
  const first = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await first.app.ready();
  const r1 = seedDemoAccount({ db: first.db, services: first.services, opts: { seedDir }, env: {} });
  assert.equal(r1.seeded, true);
  await r1.preload;
  await first.app.close();

  const second = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await second.app.ready();
  try {
    const r2 = seedDemoAccount({ db: second.db, services: second.services, opts: { seedDir }, env: {} });
    assert.equal(r2.seeded, false);
    const { imported, skipped } = await r2.preload;
    assert.deepEqual(imported, []);
    assert.deepEqual(skipped, []);
    assert.equal(countRows(second.db, 'users'), 1);
    assert.equal(countRows(second.db, 'activities'), 2);
  } finally {
    await second.app.close();
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flat ACTIVITY_SEED_DIR imports as before', async () => {
  const seedDir = makeSeedDir({ 'a-ride.gpx': GPX_BYTES, 'b-run.fit': fitBytes() });
  const { dir, dbPath, uploadsDir } = makeDb('seed-flat-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: {}, env: { ACTIVITY_SEED_DIR: seedDir } });
    assert.equal(result.seeded, true);
    const { imported, skipped } = await result.preload;
    assert.equal(imported.length, 2);
    assert.deepEqual(skipped, []);
    const cookie = await loginCookie(app, 'demo@example.com', 'demo-password');
    const list = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, 2);
  } finally {
    await app.close();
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
    await result.preload;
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
    await result.preload;
    assert.equal(countRows(db, 'users'), 0);
    assert.equal(countRows(db, 'activities'), 0);
  } finally {
    await app.close();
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
    await result.preload;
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

test('empty dir creates user with zero activities plus login GET /activities empty', async () => {
  const seedDir = mkdtempSync(join(tmpdir(), 'seed-empty-'));
  const { dir, dbPath, uploadsDir } = makeDb('seed-empty-db-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  try {
    const result = seedDemoAccount({ db, services, opts: { seedDir }, env: {} });
    assert.equal(result.seeded, true);
    assert.equal(result.user.email, 'demo@example.com');
    const { imported, skipped } = await result.preload;
    assert.deepEqual(imported, []);
    assert.deepEqual(skipped, []);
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

test('plain buildApp creates no user', async () => {
  const uploadsDir = mkdtempSync(join(tmpdir(), 'seed-pure-uploads-'));
  const { app, db } = buildApp({ dbPath: ':memory:', uploadsDir, secret: SECRET });
  await app.ready();
  try {
    assert.equal(countRows(db, 'users'), 0);
  } finally {
    await app.close();
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('boot through src/server.js answers health fast then seeds in background', async () => {
  const entries = { 'workouts/subdir/nested.fit': fitBytes(200) };
  for (let i = 0; i < 12; i++) entries[`workouts/w${i}.fit`] = fitBytes(300);
  const seedDir = makeSeedDir(entries);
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
    const healthMs = await waitForHealth(base);
    assert.ok(healthMs < 5000, `health answered in ${healthMs} ms, must be under 5 s`);
    // The import continues in the background: poll until the demo user
    // reaches the full count of 13 files.
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'demo@example.com', password: 'demo-password' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = String(loginRes.headers.get('set-cookie')).split(';')[0];
    const start = Date.now();
    for (;;) {
      const listRes = await fetch(`${base}/api/activities`, { headers: { cookie } });
      assert.equal(listRes.status, 200);
      const total = (await listRes.json()).total;
      if (total === 13) break;
      if (Date.now() - start > 120000) throw new Error(`background seed stalled at ${total}/13`);
      await delay(250);
    }
    // Still healthy after the background import finished.
    const again = await fetch(`${base}/api/health`);
    assert.equal(again.status, 200);
    assert.equal((await again.json()).ok, true);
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

test('no new runtime dependency plus syntax gate over touched files', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
  const files = [
    'src/seed.js',
    'src/db.js',
    'src/server.js',
    'src/services/activities.js',
    'src/fit.js',
    'test/seed.test.js',
  ];
  for (const rel of files) {
    await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--check', join(REPO_ROOT, rel)], (err) => (err ? reject(err) : resolve()));
    });
  }
});

test('README check names demo login and raw_data/workouts workflow', async () => {
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('demo@example.com'), 'README should name the demo email');
  assert.ok(readme.includes('demo-password'), 'README should name the demo password');
  assert.ok(readme.includes('raw_data/workouts/'), 'README should point demo files at raw_data/workouts/');
  assert.ok(readme.includes('DEMO_EMAIL'), 'README should document DEMO_EMAIL');
  assert.ok(readme.includes('DEMO_PASSWORD'), 'README should document DEMO_PASSWORD');
  assert.ok(readme.includes('ACTIVITY_SEED=0'), 'README should document the opt-out');
});

test('full import: 113 TCX plus readable FIT with four fit_truncated reports', async () => {
  // Expected counts are computed from the data, not hardcoded: every TCX
  // `<Activity>` block becomes one activity, and every FIT file that parses
  // becomes one activity — only the truncated ones are reported instead.
  const tcxDir = join(RAW_DATA_DIR, 'workouts', 'tcx');
  let tcxExpected = 0;
  for (const name of readdirSync(tcxDir).sort()) {
    if (!name.toLowerCase().endsWith('.tcx')) continue;
    const text = readFileSync(join(tcxDir, name), 'utf8');
    const blocks = text.match(/<(?:\w+:)?Activity\b[^>]*>/gi) ?? [];
    tcxExpected += blocks.length > 1 ? blocks.length : 1;
  }
  assert.equal(tcxExpected, 113);
  const fitDir = join(RAW_DATA_DIR, 'workouts', 'fit');
  const fitNames = readdirSync(fitDir).sort();
  let fitExpected = 0;
  const unreadable = [];
  for (const name of fitNames) {
    try {
      parseFit(readFileSync(join(fitDir, name)));
      fitExpected += 1;
    } catch (err) {
      unreadable.push({ file: `workouts/fit/${name}`, reason: err.message });
    }
  }
  assert.deepEqual(
    unreadable.map((u) => u.file).sort(),
    TRUNCATED_NAMES.map((n) => `workouts/fit/${n}`).sort(),
  );

  const before = snapshotDir(RAW_DATA_DIR);
  const { dir, dbPath, uploadsDir } = makeDb('seed-full-');
  const { app, db, services } = buildApp({ dbPath, uploadsDir, secret: SECRET });
  await app.ready();
  const noise = ignoreNoise();
  try {
    const result = seedDemoAccount({ db, services, opts: {}, env: {} });
    assert.equal(result.seeded, true);
    assert.equal(result.user.email, 'demo@example.com');
    const { imported, skipped } = await result.preload;
    assert.equal(imported.length, tcxExpected + fitExpected);
    assert.deepEqual(
      skipped.map((s) => [s.file, s.reason]).sort(),
      unreadable.map((u) => [u.file, u.reason]).sort(),
    );
    for (const name of TRUNCATED_NAMES) {
      const row = skipped.find((s) => s.file === `workouts/fit/${name}`);
      assert.ok(row, `expected ${name} in skipped`);
      assert.equal(row.reason, 'fit_truncated');
    }
    assert.equal(countRows(db, 'activities'), tcxExpected + fitExpected);
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM activities WHERE format = 'tcx'").get().n),
      tcxExpected,
    );
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM activities WHERE format = 'fit'").get().n),
      fitExpected,
    );
    // Every collected path finished exactly once; nothing outside
    // workouts/ was ever recorded.
    const ledger = listSeedFiles(db);
    assert.equal(ledger.length, collectWorkoutFiles(RAW_DATA_DIR).length);
    assert.ok(ledger.every((r) => r.path.startsWith('workouts/')));
    assert.ok(ledger.every((r) => r.status === 'imported' || r.status === 'skipped'));

    const cookie = await loginCookie(app, 'demo@example.com', 'demo-password');
    const list = await app.inject({ method: 'GET', url: '/api/activities?limit=5', headers: { cookie } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, tcxExpected + fitExpected);

    // Guardrail: raw_data/ is only read, never written, moved or deleted.
    assert.equal(snapshotDir(RAW_DATA_DIR), before);
  } finally {
    noise.restore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
