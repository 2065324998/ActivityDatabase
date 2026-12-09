// Tests for the content-based smoke script (AC-10 test contract).
// Each kept contract line has its own test that fails without the change.
import assert from 'node:assert/strict';
import { test, before } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer as createNetServer } from 'node:net';
import { buildApp } from '../src/app.js';
import { runSmoke } from '../scripts/smoke.mjs';

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SMOKE_SCRIPT = join(ROOT, 'scripts', 'smoke.mjs');
const EXPECTED_PATH = join(ROOT, 'smoke', 'expected.json');
const FIXTURE_PATH = join(ROOT, 'smoke', 'fixture.gpx');

let expected;
let fixtureBytes;

before(() => {
  expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8'));
  fixtureBytes = readFileSync(FIXTURE_PATH);
});

function cliEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  return env;
}

async function runCli(env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SMOKE_SCRIPT], {
      env: cliEnv(env),
      timeout: 60000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

// Minimal stub of the server surface the smoke script touches. Serves the
// committed expected values unless an override is given, and records every
// DELETE so tests can prove cleanup scoping.
function startStub({ seriesOverride, averagesOverride, listHtmlOverride } = {}) {
  const state = { deletes: [], deletedIds: new Set() };
  const goodSeries = { activityId: 999, samples: expected.series, total: expected.sampleCount };
  const goodAverages = { activityId: 999, ...expected.averages };
  // Healthy-list fixture mirrors the AC-33 card: no file name, just the
  // card link plus the committed headline figures, derived from
  // expected.json the same way scripts/smoke.mjs derives them.
  const wantTime = `${Math.floor(expected.durationS / 60)}:${String(expected.durationS % 60).padStart(2, '0')}`;
  const wantDist = `${(expected.distanceM / 1000).toFixed(1)} km`;
  const goodHtml = `<html><body><div class="cards"><article class="card"><a class="card-link sport-other" href="/activities/999" aria-label="Workout, ${wantDist}"><div class="card-body"><p class="card-headline"><span>${wantDist}</span><span>${wantTime}</span></p></div></a></article></div></body></html>`;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    const cookies = ['ad_session=stub-session; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200'];
    const json = (status, body, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Set-Cookie': cookies, ...extraHeaders });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && path === '/api/health') return json(200, { ok: true });
    if (req.method === 'POST' && path === '/api/auth/register')
      return json(201, { ok: true, user: { id: 1 } });
    if (req.method === 'POST' && path === '/api/auth/login')
      return json(200, { ok: true, user: { id: 1 } });
    if (req.method === 'POST' && path === '/api/activities/upload')
      return json(201, {
        ok: true,
        activity: { id: 999, parse_status: 'parsed', sample_count: 3, duration_s: 120 },
      });
    if (path === '/api/activities/999/series')
      return json(200, seriesOverride ?? goodSeries);
    if (path === '/api/activities/999/averages')
      return json(200, averagesOverride ?? goodAverages);
    if (req.method === 'GET' && path === '/api/activities/999') {
      if (state.deletedIds.has(999)) return json(404, { error: 'not_found' });
      return json(200, {
        activity: { id: 999, parse_status: 'parsed', sample_count: 3, duration_s: 120 },
      });
    }
    if (req.method === 'DELETE' && path === '/api/activities/999') {
      state.deletes.push(path);
      state.deletedIds.add(999);
      return json(200, { ok: true });
    }
    if (req.method === 'DELETE') {
      state.deletes.push(path);
      return json(404, { error: 'not_found' });
    }
    if (req.method === 'GET' && path === '/api/activities')
      return json(200, { activities: [], total: 0, limit: 100, offset: 0 });
    if (req.method === 'GET' && path === '/activities') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': cookies });
      res.end(listHtmlOverride ?? goodHtml);
      return;
    }
    return json(404, { error: 'not_found' });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({
        baseUrl: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function closedPort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = createNetServer();
    srv.once('error', rejectPromise);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePromise(port));
    });
  });
}

test('fresh-instance `npm run smoke` exits 0, prints one summary line — verifies metric line 1', async () => {
  const env = cliEnv({
    SMOKE_EMAIL: 'fresh-smoke@example.com',
    SMOKE_PASSWORD: 'a-long-fresh-password-1',
  });
  delete env.SMOKE_BASE_URL;
  let stdout = '';
  let stderr = '';
  try {
    const out = await execFileAsync('npm', ['run', '--silent', 'smoke'], {
      env,
      cwd: ROOT,
      timeout: 90000,
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (err) {
    assert.fail(`npm run smoke failed: ${err.stdout ?? ''}${err.stderr ?? ''}`);
  }
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1, `expected one SMOKE line, got: ${JSON.stringify(stdout)}`);
  assert.match(lines[0], /^SMOKE ok=1 checks=9$/);
}, { timeout: 120000 });

test('second run signs in to the existing account and still exits 0 with zero left — verifies metric line 1', async () => {
  const uploadsDir = mkdtempSync(join(tmpdir(), 'smoke-reuse-'));
  const { app } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'test-secret-that-is-long-enough',
  });
  await app.ready();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const creds = {
    email: 'reuse-smoke@example.com',
    password: 'a-long-reuse-password-1',
    expected,
    fixtureBytes,
    strictEmpty: false,
  };
  try {
    const first = await runSmoke(baseUrl, creds);
    assert.equal(first.ok, true);
    const second = await runSmoke(baseUrl, creds);
    assert.equal(second.ok, true);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: creds.email, password: creds.password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const list = await fetch(`${baseUrl}/api/activities`, { headers: { cookie } });
    assert.equal((await list.json()).total, 0);
  } finally {
    await app.close();
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('cleanup after `average` failure still deletes its id — verifies metric line 1', async () => {
  const stub = await startStub({
    averagesOverride: { activityId: 999, ...expected.averages, avgHr: 999 },
  });
  try {
    const creds = {
      email: 'cleanup-smoke@example.com',
      password: 'a-long-cleanup-password-1',
      expected,
      fixtureBytes,
    };
    await assert.rejects(runSmoke(stub.baseUrl, creds), (err) => err?.check === 'average');
    assert.deepEqual(stub.state.deletes, ['/api/activities/999']);
  } finally {
    await stub.close();
  }
});

test('wrong `average` from server exits non-zero naming `average` — verifies metric line 2', async () => {
  const stub = await startStub({
    averagesOverride: { activityId: 999, ...expected.averages, avgHr: 999 },
  });
  try {
    const r = await runCli({
      SMOKE_BASE_URL: stub.baseUrl,
      SMOKE_EMAIL: 'avg-smoke@example.com',
      SMOKE_PASSWORD: 'a-long-avg-password-1',
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /check=average/);
  } finally {
    await stub.close();
  }
});

test('dropped samples exit non-zero naming `series` — verifies metric line 2', async () => {
  const stub = await startStub({
    seriesOverride: { activityId: 999, samples: expected.series.slice(0, 2), total: 2 },
  });
  try {
    const r = await runCli({
      SMOKE_BASE_URL: stub.baseUrl,
      SMOKE_EMAIL: 'series-smoke@example.com',
      SMOKE_PASSWORD: 'a-long-series-password-1',
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /check=series/);
  } finally {
    await stub.close();
  }
});

test('refused `SMOKE_BASE_URL` exits non-zero naming `connect` — verifies metric line 2', async () => {
  const port = await closedPort();
  const r = await runCli({
    SMOKE_BASE_URL: `http://127.0.0.1:${port}`,
    SMOKE_EMAIL: 'connect-smoke@example.com',
    SMOKE_PASSWORD: 'a-long-connect-password-1',
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /check=connect/);
});

test('list page without the activity card exits non-zero naming `ui-list` — verifies metric line 3', async () => {
  const stub = await startStub({
    listHtmlOverride: '<html><body><table><tr><td>someone-elses-ride.gpx</td></tr></table></body></html>',
  });
  try {
    const r = await runCli({
      SMOKE_BASE_URL: stub.baseUrl,
      SMOKE_EMAIL: 'ui-smoke@example.com',
      SMOKE_PASSWORD: 'a-long-ui-password-1',
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /check=ui-list/);
  } finally {
    await stub.close();
  }
});

test('expected values are committed JSON, not computed by app code — verifies metric line 4', () => {
  assert.equal(expected.sampleCount, 3);
  assert.equal(expected.durationS, 120);
  assert.equal(expected.series.length, 3);
  assert.equal(expected.averages.avgHr, 130);
  assert.equal(expected.averages.maxHr, 140);
  const script = readFileSync(SMOKE_SCRIPT, 'utf8');
  for (const banned of ['gpx.js', 'samples.js', 'ingest.js', 'haversine', '../src/']) {
    assert.ok(!script.includes(banned), `smoke script must not use app code (${banned})`);
  }
  const fixture = readFileSync(FIXTURE_PATH, 'utf8');
  assert.ok(fixture.includes('Smoke check ride'));
  assert.equal((fixture.match(/<trkpt/g) || []).length, 3);
});

test('syntax gate for the smoke script passes — verifies metric line 5', async () => {
  const { stderr } = await execFileAsync(process.execPath, ['--check', SMOKE_SCRIPT], {
    timeout: 30000,
  });
  assert.equal(stderr, '');
});

test('only the created smoke id is ever deleted — verifies guardrail 1', async () => {
  const stub = await startStub();
  try {
    const result = await runSmoke(stub.baseUrl, {
      email: 'scoped-smoke@example.com',
      password: 'a-long-scoped-password-1',
      expected,
      fixtureBytes,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(stub.state.deletes, ['/api/activities/999']);
  } finally {
    await stub.close();
  }
});

test('credentials come only from the environment and never appear in logs — verifies guardrail 2', async () => {
  const email = `env-only-${Date.now()}@example.com`;
  const password = `env-only-secret-${Date.now()}-x9q`;
  const stub = await startStub();
  try {
    const r = await runCli({ SMOKE_BASE_URL: stub.baseUrl, SMOKE_EMAIL: email, SMOKE_PASSWORD: password });
    assert.equal(r.code, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.ok(!r.stdout.includes(password), 'password leaked to stdout');
    assert.ok(!r.stderr.includes(password), 'password leaked to stderr');
    assert.ok(!r.stdout.includes(email), 'email leaked to stdout');
    assert.ok(!r.stderr.includes(email), 'email leaked to stderr');
  } finally {
    await stub.close();
  }
  const script = readFileSync(SMOKE_SCRIPT, 'utf8');
  assert.ok(script.includes('process.env.SMOKE_EMAIL'));
  assert.ok(script.includes('process.env.SMOKE_PASSWORD'));
});

test('no new runtime dependency and a `smoke` script exist — verifies guardrail 3', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['fastify']);
  assert.equal(pkg.scripts?.smoke, 'node scripts/smoke.mjs');
});
