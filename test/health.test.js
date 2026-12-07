import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { buildApp } from '../src/app.js';
import { UNAVAILABLE_REASON } from '../src/services/health.js';

let app;
let db;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'health-test-'));
  ({ app, db } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'health-test-secret-long-enough',
  }));
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function buildIsolatedApp() {
  const dir = mkdtempSync(join(tmpdir(), 'health-closed-'));
  const built = buildApp({ dbPath: ':memory:', uploadsDir: dir, secret: 'health-test-secret-long-enough' });
  return { ...built, dir };
}

function countRows(table) {
  return db.prepare(`SELECT COUNT(*) as n FROM ${table}`).get().n;
}

// Kept: healthy GET /api/health returns 200 with numeric queryTimeMs — metric line 1
test('healthy GET /api/health returns 200 with ok, status up, numeric queryTimeMs', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, 'up');
  assert.equal(typeof body.queryTimeMs, 'number');
  assert.ok(body.queryTimeMs >= 0);
});

// Kept: closed DB returns 503 with fixed reason — metric line 2
test('closed DB returns 503 with fixed safe reason', async () => {
  const t = buildIsolatedApp();
  await t.app.ready();
  t.db.close();
  const res = await t.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(res.statusCode, 503);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, 'down');
  assert.equal(body.reason, UNAVAILABLE_REASON);
  assert.equal(body.reason, 'database_unavailable');
  await t.app.close();
  rmSync(t.dir, { recursive: true, force: true });
});

// Kept: case-insensitive 503 body scan — metric line 2, guardrail 3
test('503 body leaks no path, stack, SQL, or SQLite text (case-insensitive)', async () => {
  const t = buildIsolatedApp();
  await t.app.ready();
  t.db.close();
  const res = await t.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(res.statusCode, 503);
  const lowered = res.body.toLowerCase();
  for (const needle of ['sqlite', 'select', '.db', 'stack', 'error:', 'errno', 'database sync', 'node:', '.js', '/', '\\']) {
    assert.ok(!lowered.includes(needle), `503 body must not contain ${needle}: ${res.body}`);
  }
  await t.app.close();
  rmSync(t.dir, { recursive: true, force: true });
});

// Kept: public no-cookie same shape plus zero writes — metric line 3, guardrail 1
test('GET /api/health is public and performs zero writes', async () => {
  const beforeCounts = {
    users: countRows('users'),
    activities: countRows('activities'),
    samples: countRows('samples'),
  };
  const unauthed = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(unauthed.statusCode, 200);
  const again = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(
    { users: countRows('users'), activities: countRows('activities'), samples: countRows('samples') },
    beforeCounts,
  );
  assert.equal(unauthed.json().ok, true);
});

// Kept: authed versus unauthed body equality — metric line 3
test('authed and unauthed GET /api/health share the same shape', async () => {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'health-shape@example.com', password: 'a-long-password-123' },
  });
  assert.equal(reg.statusCode, 201);
  const raw = reg.headers['set-cookie'];
  const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0];
  const authed = (await app.inject({ method: 'GET', url: '/api/health', headers: { cookie } })).json();
  const unauthed = (await app.inject({ method: 'GET', url: '/api/health' })).json();
  const { queryTimeMs: _a, ...authedShape } = authed;
  const { queryTimeMs: _u, ...unauthedShape } = unauthed;
  assert.deepEqual(authedShape, unauthedShape);
  assert.equal(typeof authed.queryTimeMs, 'number');
});

// ---- agent helpers ----

function startFakeServer(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function serverUrl(server) {
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

function runAgent(args, { timeoutMs = 20000 } = {}) {
  const child = spawn('node', [resolve('scripts/health-agent.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += String(d); });
  child.stderr.on('data', (d) => { stderr += String(d); });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`agent did not exit in time. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return { child, done, output: () => ({ stdout, stderr }) };
}

function checkLines(stdout) {
  return stdout.split('\n').filter((l) => l.includes('status='));
}

// Kept: agent logs one line per check, DOWN + non-zero exit, UP on recovery — metric line 4
test('agent logs one line per check, DOWN with non-zero exit, UP on recovery', async () => {
  // DOWN path: always failing server
  const failing = await startFakeServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"ok":false}');
  });
  try {
    const r = await runAgent([
      '--url', serverUrl(failing),
      '--interval-ms', '20',
      '--fail-threshold', '3',
      '--timeout-ms', '2000',
    ]).done;
    assert.equal(r.code, 1);
    assert.ok(checkLines(r.stdout).length >= 3, `expected >=3 check lines, got: ${r.stdout}`);
    assert.match(r.stdout, /DOWN after 3 consecutive failures/);
  } finally {
    failing.close();
  }

  // Recovery path: fail twice, then succeed
  let n = 0;
  const flapping = await startFakeServer((_req, res) => {
    n += 1;
    if (n <= 2) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"ok":false}');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"status":"up","queryTimeMs":1}');
    }
  });
  try {
    const r = await runAgent([
      '--url', serverUrl(flapping),
      '--interval-ms', '20',
      '--fail-threshold', '3',
      '--timeout-ms', '2000',
      '--max-checks', '4',
    ]).done;
    assert.equal(r.code, 0);
    assert.equal(checkLines(r.stdout).length, 4);
    assert.match(r.stdout, /UP after downtime/);
    assert.doesNotMatch(r.stdout, /DOWN after/);
  } finally {
    flapping.close();
  }
});

// Kept: timeout aborts fetch via AbortSignal.timeout and counts as failure — metric line 4
test('agent timeout aborts the fetch and counts as failure', async () => {
  assert.match(readFileSync(resolve('scripts/health-agent.js'), 'utf8'), /AbortSignal\.timeout/);
  const slow = await startFakeServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    }, 800);
  });
  try {
    const r = await runAgent([
      '--url', serverUrl(slow),
      '--interval-ms', '20',
      '--fail-threshold', '2',
      '--timeout-ms', '100',
    ]).done;
    assert.equal(r.code, 1);
    assert.match(r.stdout, /code=timeout/);
    assert.match(r.stdout, /DOWN after 2 consecutive failures/);
  } finally {
    slow.close();
  }
});

// Kept: recovery resets counter after N-1 failures — metric line 4
test('agent resets the failure counter on recovery', async () => {
  // fail, fail, ok, fail, fail, ok with threshold 3: never DOWN
  const pattern = [500, 500, 200, 500, 500, 200];
  let n = 0;
  const server = await startFakeServer((_req, res) => {
    const code = pattern[Math.min(n, pattern.length - 1)];
    n += 1;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(code === 200 ? '{"ok":true}' : '{"ok":false}');
  });
  try {
    const r = await runAgent([
      '--url', serverUrl(server),
      '--interval-ms', '20',
      '--fail-threshold', '3',
      '--timeout-ms', '2000',
      '--max-checks', '6',
    ]).done;
    assert.equal(r.code, 0);
    assert.equal(checkLines(r.stdout).length, 6);
    assert.doesNotMatch(r.stdout, /DOWN after/);
  } finally {
    server.close();
  }
});

// Kept: live server plus npm run health journey — metric lines 1, 4, 5
test('live server plus npm run health journey', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-live-'));
  const { app: live, db: liveDb } = buildApp({
    dbPath: ':memory:',
    uploadsDir: dir,
    secret: 'health-live-secret-long-enough',
  });
  await live.listen({ port: 0, host: '127.0.0.1' });
  const addr = live.server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const direct = await fetch(`${base}/api/health`);
    assert.equal(direct.status, 200);
    const body = await direct.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'up');

    const r = await new Promise((resolve, reject) => {
      execFile(
        'npm',
        ['run', 'health', '--', '--url', base, '--interval-ms', '50', '--timeout-ms', '2000', '--max-checks', '3'],
        { timeout: 30000 },
        (err, stdout, stderr) => {
          if (err && err.code === undefined) {
            reject(new Error(`npm run health failed: ${err.message} stdout=${stdout} stderr=${stderr}`));
            return;
          }
          resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
    assert.equal(r.code, 0);
    assert.equal(checkLines(r.stdout).length, 3);
    assert.match(r.stdout, /status=up/);
  } finally {
    await live.close();
    try { liveDb.close(); } catch { /* onClose already closed it */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
