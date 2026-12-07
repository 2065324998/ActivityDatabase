#!/usr/bin/env node
// Health agent: polls GET <base-url>/api/health, logs one line per check,
// exits non-zero after N consecutive failures, logs UP on recovery.
import { writeSync } from 'node:fs';

function log(line) {
  writeSync(1, `${line}\n`);
}

function parseArgs(argv) {
  const out = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      out[arg.slice(2)] = argv[i + 1] !== undefined ? argv[++i] : 'true';
    }
  }
  return out;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const args = parseArgs(process.argv.slice(2));

if (args.help === 'true' || args.h === 'true') {
  log('usage: node scripts/health-agent.js --url <base-url> [--interval-ms N] [--fail-threshold N] [--timeout-ms N] [--max-checks N]');
  process.exit(0);
}

const baseUrl = String(
  args.url ?? process.env.HEALTH_URL ?? 'http://127.0.0.1:3001',
).replace(/\/+$/, '');
const target = baseUrl.endsWith('/api/health') ? baseUrl : `${baseUrl}/api/health`;
const intervalMs = Math.max(0, num(args['interval-ms'] ?? process.env.HEALTH_INTERVAL_MS, 5000));
const failThreshold = Math.max(1, Math.floor(num(args['fail-threshold'] ?? process.env.HEALTH_FAIL_THRESHOLD, 3)));
const timeoutMs = Math.max(1, num(args['timeout-ms'] ?? process.env.HEALTH_TIMEOUT_MS, 4000));
const maxChecks = Math.max(1, Math.floor(num(args['max-checks'] ?? process.env.HEALTH_MAX_CHECKS, Number.POSITIVE_INFINITY)));

let consecutiveFailures = 0;
let checks = 0;
let stopped = false;

process.on('SIGINT', () => { stopped = true; });
process.on('SIGTERM', () => { stopped = true; });

async function pollOnce() {
  const start = Date.now();
  try {
    const res = await fetch(target, { signal: AbortSignal.timeout(timeoutMs) });
    await res.text();
    const ms = Date.now() - start;
    if (res.ok) {
      log(`[health] ${new Date().toISOString()} status=up code=${res.status} ms=${ms}`);
      return true;
    }
    log(`[health] ${new Date().toISOString()} status=down code=${res.status} ms=${ms}`);
    return false;
  } catch (err) {
    const ms = Date.now() - start;
    const code = err?.name === 'TimeoutError' ? 'timeout' : 'error';
    log(`[health] ${new Date().toISOString()} status=down code=${code} ms=${ms}`);
    return false;
  }
}

async function run() {
  for (;;) {
    if (stopped) process.exit(0);
    const up = await pollOnce();
    checks += 1;
    if (up) {
      if (consecutiveFailures > 0) log('[health] UP after downtime');
      consecutiveFailures = 0;
    } else {
      consecutiveFailures += 1;
      if (consecutiveFailures >= failThreshold) {
        log(`[health] DOWN after ${consecutiveFailures} consecutive failures`);
        process.exit(1);
      }
    }
    if (checks >= maxChecks) process.exit(0);
    await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
  }
}

await run();
