// Content-based smoke test for a running ActivityDatabase instance.
//
// Usage:
//   SMOKE_BASE_URL=http://127.0.0.1:3001 SMOKE_EMAIL=... SMOKE_PASSWORD=... npm run smoke
//   npm run smoke   (boots a fresh server on temp dirs when SMOKE_BASE_URL is unset)
//
// The script registers (or signs in to) a dedicated smoke account, uploads
// smoke/fixture.gpx, checks the stored activity, its series and its averages
// against smoke/expected.json, checks the HTML list page shows the activity
// name, then deletes what it created. It prints one SMOKE summary line on
// success and `SMOKE FAIL check=<name>` on stderr with exit 1 on the first
// mismatch. Credentials come only from the environment and are never logged.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const DEFAULT_FIXTURE = join(HERE, '..', 'smoke', 'fixture.gpx');
const DEFAULT_EXPECTED = join(HERE, '..', 'smoke', 'expected.json');
const SERVER_ENTRY = join(ROOT, 'src', 'server.js');

export class SmokeFail extends Error {
  constructor(check) {
    super(`smoke check failed: ${check}`);
    this.check = check;
  }
}

function check(name, cond) {
  if (!cond) throw new SmokeFail(name);
}

// Minimal cookie jar: the server uses a single `ad_session` cookie.
function storeCookies(jar, res) {
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];
  for (const line of setCookies) {
    const pair = String(line).split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function smokeFetch(jar, url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (jar.size) headers.cookie = cookieHeader(jar);
  const res = await fetch(url, { ...opts, headers });
  storeCookies(jar, res);
  return res;
}

function closeEnough(a, b, tol) {
  return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= tol;
}

function sampleMatches(actual, want, floatTol) {
  for (const key of Object.keys(want)) {
    const w = want[key];
    const a = actual?.[key];
    if (w === null) {
      if (a !== null) return false;
    } else if (typeof w === 'number' && key === 'speed_mps') {
      if (!closeEnough(a, w, floatTol)) return false;
    } else if (a !== w) {
      return false;
    }
  }
  return true;
}

// Run the smoke journey against a live base URL. Only ever touches the
// smoke account's own activities (auth cookie scoping is enforced
// server-side). Returns { ok: true, checks } or throws SmokeFail naming
// the first failing check. When strictEmpty is true (fresh boot mode) it
// also asserts the account holds zero activities at the end; in target-URL
// mode cleanup is scoped to the created id so overlapping timer runs do
// not fail each other (run timers serially on one account).
export async function runSmoke(
  baseUrl,
  { email, password, expected, fixtureBytes, strictEmpty = false } = {},
) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const jar = new Map();
  const floatTol = Number(expected.floatTolerance ?? 0.02);
  const distTol = Number(expected.distanceTolerance ?? 1.0);
  let done = 0;
  let activityId = null;

  async function cleanup() {
    if (activityId == null) return;
    try {
      await smokeFetch(jar, `${base}/api/activities/${activityId}`, { method: 'DELETE' });
    } catch {
      // best-effort: the original failure is what the caller reports
    }
  }

  try {
    // connect: the instance must answer at all.
    let health;
    try {
      health = await smokeFetch(jar, `${base}/api/health`);
    } catch {
      throw new SmokeFail('connect');
    }
    check('connect', health.ok);
    done += 1;

    // auth: register the smoke account, or sign in when it already exists.
    let authed = false;
    try {
      const reg = await smokeFetch(jar, `${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      if (reg.status === 201) {
        authed = true;
      } else if (reg.status === 409) {
        const login = await smokeFetch(jar, `${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        authed = login.ok;
      }
    } catch {
      throw new SmokeFail('connect');
    }
    check('auth', authed);
    done += 1;

    // upload the committed fixture.
    const up = await smokeFetch(
      jar,
      `${base}/api/activities/upload?filename=${encodeURIComponent(expected.fileName)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: fixtureBytes,
      },
    );
    check('upload', up.status === 201);
    const upBody = await up.json().catch(() => null);
    activityId = upBody?.activity?.id;
    check('upload', Number.isInteger(activityId));
    done += 1;

    // stored activity matches the fixture's known values.
    const actRes = await smokeFetch(jar, `${base}/api/activities/${activityId}`);
    check('activity', actRes.ok);
    const actBody = await actRes.json().catch(() => null);
    const activity = actBody?.activity;
    check(
      'activity',
      activity &&
        activity.parse_status === 'parsed' &&
        activity.sample_count === expected.sampleCount &&
        activity.duration_s === expected.durationS,
    );
    done += 1;

    // series matches row for row.
    const seriesRes = await smokeFetch(jar, `${base}/api/activities/${activityId}/series`);
    check('series', seriesRes.ok);
    const seriesBody = await seriesRes.json().catch(() => null);
    const samples = seriesBody?.samples;
    check(
      'series',
      Array.isArray(samples) &&
        samples.length === expected.series.length &&
        seriesBody.total === expected.sampleCount &&
        expected.series.every((want, i) => sampleMatches(samples[i], want, floatTol)),
    );
    done += 1;

    // averages match the committed expected values.
    const avgRes = await smokeFetch(jar, `${base}/api/activities/${activityId}/averages`);
    check('average', avgRes.ok);
    const a = await avgRes.json().catch(() => null);
    const want = expected.averages;
    check(
      'average',
      a &&
        a.sampleCount === want.sampleCount &&
        a.durationS === want.durationS &&
        a.avgHr === want.avgHr &&
        a.maxHr === want.maxHr &&
        a.avgCadence === want.avgCadence &&
        (a.avgPower ?? null) === (want.avgPower ?? null) &&
        a.parseStatus === want.parseStatus &&
        a.firstT === want.firstT &&
        a.lastT === want.lastT &&
        closeEnough(a.distanceM, want.distanceM, distTol) &&
        closeEnough(a.avgSpeed, want.avgSpeed, floatTol) &&
        closeEnough(a.maxSpeed, want.maxSpeed, floatTol),
    );
    done += 1;

    // the UI list page shows a card for the uploaded activity. Since AC-33
    // the cards show no file name, so assert the card link plus the
    // committed headline figures (from expected.json, not from src/).
    const listRes = await smokeFetch(jar, `${base}/activities`, {
      headers: { Accept: 'text/html' },
    });
    check('ui-list', listRes.ok);
    const html = await listRes.text();
    const wantTime = `${Math.floor(expected.durationS / 60)}:${String(expected.durationS % 60).padStart(2, '0')}`;
    const wantDist = `${(expected.distanceM / 1000).toFixed(1)} km`;
    check('ui-list', html.includes(`/activities/${activityId}`));
    check('ui-list', html.includes(wantTime) && html.includes(wantDist));
    done += 1;

    // delete what we created; the id must be gone afterwards.
    const delRes = await smokeFetch(jar, `${base}/api/activities/${activityId}`, {
      method: 'DELETE',
    });
    check('delete', delRes.ok);
    const gone = await smokeFetch(jar, `${base}/api/activities/${activityId}`);
    check('delete', gone.status === 404);
    activityId = null;
    done += 1;

    // fresh-boot mode only: the smoke account must hold zero activities.
    // Target-URL mode skips this so overlapping timer runs on one account
    // do not fail each other; schedule timers serially instead.
    if (strictEmpty) {
      const all = await smokeFetch(jar, `${base}/api/activities`);
      check('empty', all.ok);
      check('empty', (await all.json().catch(() => null))?.total === 0);
      done += 1;
    }

    return { ok: true, checks: done };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function getFreePort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = createServer();
    srv.once('error', rejectPromise);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePromise(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new SmokeFail('connect');
    await delay(150);
  }
}

// Boot a fresh server on temp dirs and run the journey against it with
// the full `empty` check. Sets PORT, HOST, ACTIVITY_DB, ACTIVITY_UPLOADS
// and SESSION_SECRET explicitly since src/server.js reads them.
async function runBootMode({ email, password, expected, fixtureBytes }) {
  const port = await getFreePort();
  const scratch = mkdtempSync(join(tmpdir(), 'smoke-boot-'));
  const dbPath = join(scratch, 'activity.db');
  const uploadsDir = join(scratch, 'uploads');
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ACTIVITY_DB: dbPath,
      ACTIVITY_UPLOADS: uploadsDir,
      SESSION_SECRET: randomBytes(32).toString('hex'),
    },
    stdio: 'ignore',
  });
  child.on('error', () => {
    // surfaced as a `connect` failure by the health wait below
  });
  try {
    await waitForHealth(baseUrl);
    return await runSmoke(baseUrl, {
      email,
      password,
      expected,
      fixtureBytes,
      strictEmpty: true,
    });
  } finally {
    child.kill('SIGTERM');
    await delay(250);
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  // Credentials come only from the environment. When unset, boot a throwaway
  // account: the email is a fixed non-secret default and the password is a
  // random per-run value, so no secret ever lives in the repo.
  const email = process.env.SMOKE_EMAIL || 'smoke@example.com';
  const password = process.env.SMOKE_PASSWORD || randomBytes(24).toString('hex');
  const expected = JSON.parse(readFileSync(process.env.SMOKE_EXPECTED || DEFAULT_EXPECTED, 'utf8'));
  const fixtureBytes = readFileSync(process.env.SMOKE_FIXTURE || DEFAULT_FIXTURE);
  const target = process.env.SMOKE_BASE_URL || '';

  try {
    const result = target
      ? await runSmoke(target, { email, password, expected, fixtureBytes, strictEmpty: false })
      : await runBootMode({ email, password, expected, fixtureBytes });
    console.log(`SMOKE ok=1 checks=${result.checks}`);
  } catch (err) {
    const name = err instanceof SmokeFail ? err.check : 'connect';
    process.stderr.write(`SMOKE FAIL check=${name}\n`);
    process.exitCode = 1;
  }
}

const invokedAsCli =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  await main();
}
