// AC-12 test contract: seeded benchmark identity, counts, schema,
// cleanup, CLI stdout, isolation, and guardrails. All runs use a tiny
// seed (2 activities x 5 samples) so `npm test` stays fast.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createServices } from '../src/services/index.js';
import {
  DATASET_NAME,
  DATASET_VERSION,
  DEFAULT_SEED,
  datasetChecksum,
  generateDataset,
} from '../bench/generator.js';
import { runBench } from '../scripts/bench.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '..');
const TINY = { seed: 42, activities: 2, samplesPerActivity: 5 };

function benchDirs() {
  return new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('bench-')));
}

test('two-run identity: checksum, row counts, name, version match', async () => {
  const a = await runBench(TINY);
  const b = await runBench(TINY);
  assert.equal(a.dataset.checksum, b.dataset.checksum);
  assert.deepEqual(a.dataset.rowCounts, b.dataset.rowCounts);
  assert.equal(a.dataset.rowCounts.activities, 2);
  assert.equal(a.dataset.rowCounts.samples, 10);
  assert.equal(a.dataset.name, b.dataset.name);
  assert.equal(a.dataset.version, b.dataset.version);
});

test('reads run over exactly the data writes loaded', async () => {
  const report = await runBench(TINY);
  assert.equal(report.dataset.rowCounts.activities, TINY.activities);
  assert.equal(report.dataset.rowCounts.samples, TINY.activities * TINY.samplesPerActivity);

  // Independent verification through the same service layer on the same
  // deterministic bytes: every read op returns the expected row counts.
  const scratch = mkdtempSync(join(tmpdir(), 'bench-verify-'));
  let db = null;
  try {
    const uploadsRoot = join(scratch, 'uploads');
    db = openDb(join(scratch, 'v.db'));
    const services = createServices({ db, uploadsRoot });
    const user = services.users.register({ email: 'bench-verify@example.com', password: 'a-long-password-123' });
    const dataset = generateDataset(TINY.seed, TINY);
    const rows = [];
    for (const item of dataset.activities) {
      const created = services.activities.uploadForUser(user.id, { filename: item.filename, buffer: item.gpx });
      rows.push(services.activities.getForUser(user.id, created.id));
    }
    const list = services.activities.listForUser(user.id, {});
    assert.equal(list.total, TINY.activities);
    assert.equal(list.rows.length, TINY.activities);
    for (const row of rows) {
      const detail = services.activities.getForUser(user.id, row.id);
      assert.ok(detail);
      assert.equal(detail.sample_count, TINY.samplesPerActivity);
      const rawPath = services.samples.getRawFilePath(detail);
      assert.ok(readFileSync(resolve(rawPath)).length > 0);
      const series = services.samples.getSeriesForActivity(detail, {});
      assert.equal(series.total, TINY.samplesPerActivity);
      assert.equal(series.rows.length, TINY.samplesPerActivity);
      const avg = services.samples.getAveragesForActivity(detail, {});
      assert.equal(avg.sample_count, TINY.samplesPerActivity);
    }
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('report schema: per-op name/count/min/p50/p95/max/throughput ordered', async () => {
  const report = await runBench(TINY);
  assert.equal(report.dataset.name, DATASET_NAME);
  assert.equal(report.dataset.version, DATASET_VERSION);
  assert.ok(typeof report.dataset.checksum === 'string' && report.dataset.checksum.length === 64);
  assert.deepEqual(Object.keys(report.dataset).sort(), ['checksum', 'name', 'rowCounts', 'version']);
  assert.deepEqual(Object.keys(report.dataset.rowCounts).sort(), ['activities', 'samples']);
  assert.equal(report.environment.nodeVersion, process.version);
  assert.equal(report.environment.platform, process.platform);
  assert.deepEqual(Object.keys(report.environment).sort(), ['nodeVersion', 'platform']);
  const names = report.operations.map((op) => op.name);
  assert.deepEqual(names, ['activity-upload', 'activity-list', 'activity-detail', 'raw-read', 'series', 'averages']);
  for (const op of report.operations) {
    assert.deepEqual(Object.keys(op).sort(), ['count', 'max', 'min', 'name', 'p50', 'p95', 'throughput']);
    assert.ok(Number.isFinite(op.count) && op.count > 0);
    for (const k of ['min', 'p50', 'p95', 'max', 'throughput']) {
      assert.ok(Number.isFinite(op[k]) && op[k] >= 0, `${op.name}.${k}`);
    }
    assert.ok(op.min <= op.p50 && op.p50 <= op.p95 && op.p95 <= op.max, `${op.name} ordering`);
  }
  const byName = Object.fromEntries(report.operations.map((op) => [op.name, op]));
  assert.equal(byName['activity-upload'].count, TINY.activities);
  assert.equal(byName['activity-detail'].count, TINY.activities);
  assert.equal(byName['series'].count, TINY.activities);
  assert.equal(byName['averages'].count, TINY.activities);
});

test('scratch removal inside os.tmpdir only: no leftovers', async () => {
  const before = benchDirs();
  await runBench(TINY);
  const after = benchDirs();
  assert.deepEqual([...after].sort(), [...before].sort());
});

test('CLI prints parseable JSON report', () => {
  const out = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts', 'bench.mjs'), '--activities', '2', '--samples', '5'],
    { encoding: 'utf8', timeout: 120000 },
  );
  const report = JSON.parse(out);
  assert.ok(report.dataset && report.environment && Array.isArray(report.operations));
  assert.equal(report.dataset.rowCounts.activities, 2);
  assert.equal(report.dataset.rowCounts.samples, 10);
});

test('package.json test script never invokes scripts/bench.mjs', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!String(pkg.scripts.test).includes('bench.mjs'), 'test script must not invoke bench');
  assert.ok(String(pkg.scripts.bench).includes('scripts/bench.mjs'));
});

test('fixed seed 42 with no network', () => {
  assert.equal(DEFAULT_SEED, 42);
  const a = generateDataset();
  const b = generateDataset(42);
  assert.equal(datasetChecksum(a), datasetChecksum(b));
  for (const file of ['bench/generator.js', 'scripts/bench.mjs']) {
    const src = readFileSync(join(ROOT, file), 'utf8');
    assert.ok(!src.includes('fetch('), `${file} must not use fetch`);
    // No network imports or endpoints (the http:// inside the GPX xmlns
    // namespace literal is inert XML text, not a request target).
    assert.ok(!src.includes('node:http'), `${file} must not import http`);
    assert.ok(!/https:\/\/[a-z]/i.test(src.replace(/topografix\.com/g, '')), `${file} must not call network hosts`);
  }
});

test('sentinel ACTIVITY_DB and ACTIVITY_UPLOADS untouched', async () => {
  const sentinelDb = join(tmpdir(), 'bench-sentinel-activity.db');
  const sentinelUploads = join(tmpdir(), 'bench-sentinel-uploads');
  assert.ok(!existsSync(sentinelDb));
  assert.ok(!existsSync(sentinelUploads));
  process.env.ACTIVITY_DB = sentinelDb;
  process.env.ACTIVITY_UPLOADS = sentinelUploads;
  try {
    await runBench(TINY);
  } finally {
    delete process.env.ACTIVITY_DB;
    delete process.env.ACTIVITY_UPLOADS;
  }
  assert.ok(!existsSync(sentinelDb), 'bench must not touch ACTIVITY_DB');
  assert.ok(!existsSync(sentinelUploads), 'bench must not touch ACTIVITY_UPLOADS');
});

test('report has no threshold field', async () => {
  const report = await runBench(TINY);
  const text = JSON.stringify(report);
  assert.ok(!text.includes('threshold'), 'no pass/fail threshold in this item');
  assert.ok(!('threshold' in report));
});

test('no new runtime dependency', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
});
