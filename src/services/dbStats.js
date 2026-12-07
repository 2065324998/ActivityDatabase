import { hrtime } from 'node:process';

// Per-operation service-time stats over a rolling in-memory window.
// Timing lives in the service layer: service methods wrap their bodies
// with timed(), routes only read aggregates via getStats().
// Values are service time (they include validation, parsing and file
// work where the service does those), not pure database time.
// No table, no per-request logging, no new dependency.

export const MAX_SAMPLES_PER_OP = 512;

// Fixed operation keys. Every service-layer database operation maps to
// exactly one key, so the collector stays bounded (11 keys x 512 samples).
export const DB_STAT_OPS = [
  'user-create',
  'user-lookup',
  'activity-insert',
  'sample-insert',
  'activity-list',
  'activity-detail',
  'activity-update',
  'activity-delete',
  'series-query',
  'averages-query',
  'raw',
];

// Rolling buffers: op -> [{ ms, err }]. Bounded by MAX_SAMPLES_PER_OP.
const buffers = new Map(DB_STAT_OPS.map((op) => [op, []]));

function percentile(sorted, q) {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank];
}

function record(op, startNs, failed) {
  const buf = buffers.get(op);
  if (!buf) throw new Error(`unknown db stat op: ${op}`);
  buf.push({ ms: Number(hrtime.bigint() - startNs) / 1e6, err: failed ? 1 : 0 });
  while (buf.length > MAX_SAMPLES_PER_OP) buf.shift();
}

// Time fn under op. Records duration even when fn throws, marks the
// sample as an error, then rethrows the original error unchanged.
export function timed(op, fn) {
  const start = hrtime.bigint();
  let result;
  try {
    result = fn();
  } catch (err) {
    record(op, start, true);
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      (value) => {
        record(op, start, false);
        return value;
      },
      (err) => {
        record(op, start, true);
        throw err;
      },
    );
  }
  record(op, start, false);
  return result;
}

export function getStats() {
  const stats = {};
  for (const op of DB_STAT_OPS) {
    const buf = buffers.get(op);
    const values = buf.map((entry) => entry.ms).sort((a, b) => a - b);
    const total = values.reduce((sum, v) => sum + v, 0);
    stats[op] = {
      count: values.length,
      total,
      min: values.length ? values[0] : 0,
      max: values.length ? values[values.length - 1] : 0,
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
      errors: buf.reduce((sum, entry) => sum + entry.err, 0),
    };
  }
  return stats;
}

export function resetStats() {
  for (const op of DB_STAT_OPS) buffers.set(op, []);
}
