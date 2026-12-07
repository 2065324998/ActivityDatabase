// Benchmark: load a fixed seeded dataset through the service layer and
// time writes plus reads. Prints one JSON report to stdout; no threshold.
//
// Isolation: everything lives under one mkdtempSync dir inside os.tmpdir()
// (db file + uploadsRoot). Never reads ACTIVITY_DB / ACTIVITY_UPLOADS.
// Cleanup runs in `finally` (close db, rmSync scratch).
//
// Timing separation: own performance.now() wall clock per op; inner `timed`
// stats from src/services/dbStats.js are ignored so activity-insert and
// sample-insert never double count. Generation time (tGen) is excluded.

import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

// Measured cost note: per-op wall-clock latencies in ms; throughput is
// ops/sec = count / (totalMs / 1000), computed per op independently.
function summarize(name, durationsMs) {
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const total = sorted.reduce((a, b) => a + b, 0);
  return {
    name,
    count: sorted.length,
    min: sorted.length ? sorted[0] : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
    throughput: total > 0 ? (sorted.length / (total / 1000)) : 0,
  };
}

export async function runBench(opts = {}) {
  const seed = Number(opts.seed ?? DEFAULT_SEED);
  const numActivities = Number(opts.activities ?? 20);
  const samplesPerActivity = Number(opts.samplesPerActivity ?? opts.samples ?? 200);
  // Build bytes before any clock starts (tGen excluded from results).
  const dataset = generateDataset(seed, { activities: numActivities, samplesPerActivity });
  const checksum = datasetChecksum({ name: dataset.name, version: dataset.version, activities: dataset.activities.map((a) => ({ filename: a.filename, gpx: a.gpx })) });

  const scratch = mkdtempSync(join(tmpdir(), 'bench-'));
  let db = null;
  try {
    const dbPath = join(scratch, 'bench.db');
    const uploadsRoot = join(scratch, 'uploads');
    mkdirSync(uploadsRoot, { recursive: true });
    db = openDb(dbPath);
    const services = createServices({ db, uploadsRoot });

    const user = services.users.register({
      email: `bench-${seed}-${Date.now()}@example.com`,
      password: 'a-long-benchmark-password-123',
    });

    // Writes: one uploadForUser call per activity (parse + file write +
    // insert path through the app service layer).
    const uploadDurations = [];
    const activityRows = [];
    for (const item of dataset.activities) {
      const t0 = performance.now();
      const created = services.activities.uploadForUser(user.id, {
        filename: item.filename,
        buffer: item.gpx,
      });
      uploadDurations.push(performance.now() - t0);
      const row = services.activities.getForUser(user.id, created.id);
      activityRows.push(row);
    }

    // Reads over exactly the data writes loaded.
    const listDurations = [];
    {
      const t0 = performance.now();
      services.activities.listForUser(user.id, {});
      listDurations.push(performance.now() - t0);
    }

    const detailDurations = [];
    for (const row of activityRows) {
      const t0 = performance.now();
      services.activities.getForUser(user.id, row.id);
      detailDurations.push(performance.now() - t0);
    }

    // raw-read measures real file IO (readFileSync on the resolved path),
    // not the path join in getRawFilePath.
    const rawDurations = [];
    for (const row of activityRows) {
      const p = resolve(services.samples.getRawFilePath(row));
      const t0 = performance.now();
      readFileSync(p);
      rawDurations.push(performance.now() - t0);
    }

    const seriesDurations = [];
    for (const row of activityRows) {
      const t0 = performance.now();
      services.samples.getSeriesForActivity(row, { limit: samplesPerActivity + 10 });
      seriesDurations.push(performance.now() - t0);
    }

    const avgDurations = [];
    for (const row of activityRows) {
      const t0 = performance.now();
      services.samples.getAveragesForActivity(row, {});
      avgDurations.push(performance.now() - t0);
    }

    const totalSamples = activityRows.reduce((a, r) => a + (r.sample_count ?? 0), 0);
    return {
      dataset: {
        name: DATASET_NAME,
        version: DATASET_VERSION,
        rowCounts: { activities: activityRows.length, samples: totalSamples },
        checksum,
      },
      environment: { nodeVersion: process.version, platform: process.platform },
      operations: [
        summarize('activity-upload', uploadDurations),
        summarize('activity-list', listDurations),
        summarize('activity-detail', detailDurations),
        summarize('raw-read', rawDurations),
        summarize('series', seriesDurations),
        summarize('averages', avgDurations),
      ],
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // best-effort
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--seed' && argv[i + 1] !== undefined) out.seed = Number(argv[++i]);
    else if ((a === '--activities' || a === '--num-activities') && argv[i + 1] !== undefined) out.activities = Number(argv[++i]);
    else if ((a === '--samples' || a === '--samples-per-activity') && argv[i + 1] !== undefined) out.samplesPerActivity = Number(argv[++i]);
  }
  return out;
}

const invokedAsCli =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  const report = await runBench(parseArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
