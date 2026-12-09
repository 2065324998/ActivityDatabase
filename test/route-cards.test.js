// AC-33 test contract: route cards for the activities list. Each kept case
// below maps to one line of the binding Test contract. Run with `npm test`.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { createServices } from '../src/services/index.js';
import { buildOutline, averageHr, simplifyPoints } from '../src/outline.js';
import { listPage } from '../src/ui/templates.js';
import {
  activityCard,
  formatDistance,
  formatDuration,
  formatPace,
  formatSwimPace,
  formatSpeed,
} from '../src/ui/components.js';

const ROOT = resolve(join(import.meta.dirname, '..'));

const GPX_ROUTE = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk><name>Outdoor ride</name><trkseg>
    <trkpt lat="51.000000" lon="0.000000"><ele>10</ele><time>2021-07-05T22:33:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>148</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>
    <trkpt lat="51.001000" lon="0.001000"><ele>11</ele><time>2021-07-05T22:34:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>150</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>
    <trkpt lat="51.002000" lon="0.002000"><ele>12</ele><time>2021-07-05T22:35:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>152</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>
  </trkseg></trk>
</gpx>`;

const TCX_HR_ONLY = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
<Activities><Activity Sport="Running"><Id>2021-07-14T21:25:00Z</Id>
<Lap StartTime="2021-07-14T21:25:00Z"><TotalTimeSeconds>1801</TotalTimeSeconds><DistanceMeters>5700</DistanceMeters><Calories>300</Calories><AverageHeartRateBpm><Value>123</Value></AverageHeartRateBpm><MaximumHeartRateBpm><Value>140</Value></MaximumHeartRateBpm><Track>
<Trackpoint><Time>2021-07-14T21:25:00Z</Time><HeartRateBpm><Value>120</Value></HeartRateBpm></Trackpoint>
<Trackpoint><Time>2021-07-14T21:26:00Z</Time><HeartRateBpm><Value>125</Value></HeartRateBpm></Trackpoint>
</Track></Lap></Activity></Activities></TrainingCenterDatabase>`;

const TCX_SUMMARY = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
<Activities><Activity Sport="Running"><Id>2021-08-01T07:00:00Z</Id>
<Lap StartTime="2021-08-01T07:00:00Z"><TotalTimeSeconds>4680</TotalTimeSeconds><DistanceMeters>16100</DistanceMeters><Calories>900</Calories></Lap>
</Activity></Activities></TrainingCenterDatabase>`;

let app;
let db;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-route-cards-'));
  ({ app, db } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'test-secret-that-is-long-enough-cards',
  }));
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(uploadsDir, { recursive: true, force: true });
});

function cookieOf(res) {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

async function apiRegister(email, password = 'a-long-password-123') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password } });
  assert.equal(res.statusCode, 201, res.body);
  return cookieOf(res);
}

async function apiUpload(cookie, filename, buf, extraQuery = '') {
  return app.inject({
    method: 'POST',
    url: `/api/activities/upload?filename=${filename}${extraQuery}`,
    headers: { cookie, 'Content-Type': 'application/octet-stream' },
    payload: buf,
  });
}

function visibleText(html) {
  return String(html).replace(/<[^>]*>/g, '');
}

function seedCardRow(overrides = {}) {
  return {
    id: 1,
    user_id: 1,
    type: 'ride',
    raw_sport: null,
    source_filename: 'ride.gpx',
    format: 'gpx',
    file_path: '1/ride.gpx',
    file_size: 10,
    started_at: '2021-07-05T22:33:00.000Z',
    parse_status: 'parsed',
    sample_count: 4868,
    duration_s: 7222,
    distance_m: 49900,
    lap_time_s: null,
    lap_distance_m: null,
    lap_calories: 1081,
    lap_avg_hr: null,
    lap_max_hr: null,
    outline_kind: 'route',
    outline_points: JSON.stringify([[0, 51], [0.001, 51.001], [0.002, 51.002]]),
    avg_hr: 150,
    created_at: '2021-07-06T00:00:00',
    ...overrides,
  };
}

// Journey loads GET /activities, asserts the range line and all three
// picture kinds on the rendered page.
test('journey: list shows range line plus route, heart-rate and summary pictures', async () => {
  const cookie = await apiRegister('cards-range@example.com');
  const route = await apiUpload(cookie, 'outdoor.gpx', Buffer.from(GPX_ROUTE, 'utf8'), '&type=ride');
  assert.equal(route.statusCode, 201, route.body);
  const hr = await apiUpload(cookie, 'treadmill.tcx', Buffer.from(TCX_HR_ONLY, 'utf8'));
  assert.equal(hr.statusCode, 201, hr.body);
  const summary = await apiUpload(cookie, 'summary.tcx', Buffer.from(TCX_SUMMARY, 'utf8'));
  assert.equal(summary.statusCode, 201, summary.body);

  // Push the total past one page with outline-carrying rows.
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
  const userId = me.json().user.id;
  const ins = db.prepare(
    `INSERT INTO activities (user_id, type, source_filename, format, file_path, file_size, started_at, outline_kind, outline_points, avg_hr)
     VALUES (?, 'run', 'seed.gpx', 'gpx', '', 10, ?, 'route', '[[0,51],[0.001,51.001]]', 140)`,
  );
  for (let i = 0; i < 98; i += 1) {
    ins.run(userId, new Date(Date.UTC(2020, 0, 1 + i, 12)).toISOString());
  }

  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('1–100 of 101'), 'range line shows on the first page');
  assert.ok(page.body.includes('data-outline="route"'), 'GPS card shows a route outline');
  assert.ok(page.body.includes('data-outline="hr"'), 'heart-rate-but-no-GPS card shows a heart-rate curve');
  assert.ok(page.body.includes('data-outline="summary"'), 'summary-only card shows the summary tile');
  assert.ok(page.body.includes('Summary only'), 'summary tile names itself');
});

// Journey from an empty store follows the upload link.
test('journey: empty store shows the upload link and it leads to upload', async () => {
  const cookie = await apiRegister('cards-empty@example.com');
  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('href="/activities/upload"'), 'empty state links the upload flow');
  const upload = await app.inject({ method: 'GET', url: '/activities/upload', headers: { cookie, accept: 'text/html' } });
  assert.equal(upload.statusCode, 200);
  assert.ok(upload.body.includes('action="/activities/upload"'), 'upload link lands on the upload form');
});

// Journey filters to no match, uses the clear link, and the list returns.
test('journey: no-match filter offers a clear link that restores the list', async () => {
  const cookie = await apiRegister('cards-nomatch@example.com');
  const up = await apiUpload(cookie, 'run.gpx', Buffer.from(GPX_ROUTE, 'utf8'), '&type=run');
  assert.equal(up.statusCode, 201, up.body);
  const id = up.json().activity.id;

  const empty = await app.inject({
    method: 'GET',
    url: '/activities?type=ride&from=2030-01-01&to=2030-02-01',
    headers: { cookie, accept: 'text/html' },
  });
  assert.equal(empty.statusCode, 200);
  assert.ok(empty.body.includes('No matching activities'), 'no-match state names itself');
  const clearMatch = /<a[^>]*href="\/activities"[^>]*>Clear filters<\/a>/.exec(empty.body);
  assert.ok(clearMatch, 'no-match state offers a way to clear the filter');

  const back = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(back.statusCode, 200);
  assert.ok(back.body.includes(`/activities/${id}`), 'cleared list shows the workout again');
});

// Assertion scans visible card text: no file name, internal id, ISO stamp,
// or raw seconds/metres; formatted figures render as in the brief.
test('assertion: cards show formatted figures, never raw values', async () => {
  const cookie = await apiRegister('cards-format@example.com');
  const buf = Buffer.from(GPX_ROUTE, 'utf8');
  const up = await apiUpload(cookie, 'secret-name-123.gpx', buf, '&type=ride&startedAt=2021-07-05T22:33:00Z');
  assert.equal(up.statusCode, 201, up.body);
  const id = up.json().activity.id;

  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  const text = visibleText(page.body);
  assert.ok(!text.includes('secret-name-123.gpx'), 'no file name in visible text');
  assert.ok(!text.includes(`#${id}`), 'no internal id in visible text');
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text), 'no ISO timestamp in visible text');
  assert.ok(!/Duration/.test(text), 'no raw duration row');
  assert.ok(!/Samples/.test(text), 'no raw sample count row');

  // Formatters render the brief's shapes.
  assert.equal(formatDistance(49900, 'ride'), '49.9 km');
  assert.equal(formatDistance(1000, 'swim'), '1,000 m');
  assert.equal(formatDuration(7222), '2:00:22');
  assert.equal(formatDuration(2006), '33:26');
  assert.equal(formatPace(3090, 10000), '5:09 /km');
  assert.equal(formatSwimPace(1218, 1000), '2:02 /100 m');
  assert.equal(formatSpeed(1262, 10800), '30.8 km/h');
});

// Fixture with no heart rate shows "—" in place, never 0.
test('fixture with no heart rate renders a dash, never zero', async () => {
  const cookie = await apiRegister('cards-nohr@example.com');
  const up = await apiUpload(cookie, 'nohr.gpx', Buffer.from(GPX_ROUTE, 'utf8'), '&type=ride');
  assert.equal(up.statusCode, 201, up.body);

  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  // The GPX fixture carries HR, so blank it at the row level the way a
  // heart-rate-less file stores: NULL average, NULL lap HR.
  const row = { ...seedCardRow(), avg_hr: null, lap_avg_hr: null };
  const html = activityCard(row);
  const hrCell = /<dt>Heart rate<\/dt><dd>(.*?)<\/dd>/.exec(html);
  assert.ok(hrCell, 'card has a heart-rate figure cell');
  assert.equal(hrCell[1], '—', 'missing heart rate shows a dash');
  assert.ok(!html.includes('♥ 0'), 'missing heart rate is never shown as 0');
  assert.ok(page.body.includes('♥ 150'), 'a file with heart rate still shows its figure');
});

// Automated 100-card render stays under 100 ms and under 300 KB.
test('perf: 100 cards render server-side under 100 ms and 300 KB', () => {
  const pts = [];
  for (let i = 0; i < 100; i += 1) pts.push([i * 0.001, 51 + i * 0.001]);
  const outline = JSON.stringify(pts);
  const rows = [];
  for (let i = 0; i < 100; i += 1) {
    rows.push(seedCardRow({ id: i + 1, outline_points: outline }));
  }
  const t0 = performance.now();
  const html = listPage({ activities: rows, query: {}, total: 3278, user: null, limit: 100, offset: 0 });
  const ms = performance.now() - t0;
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(ms < 100, `100 cards rendered in ${ms.toFixed(1)} ms, over the 100 ms budget`);
  assert.ok(bytes < 300 * 1024, `100 cards weigh ${bytes} bytes, over the 300 KB budget`);
});

// Journey tabs to one card link (single tab stop), sees a focus ring, and
// Enter (GET on the link target) reaches the detail page.
test('journey: each card is one keyboard-focusable link with a visible focus ring', async () => {
  const cookie = await apiRegister('cards-focus@example.com');
  const up = await apiUpload(cookie, 'focus.gpx', Buffer.from(GPX_ROUTE, 'utf8'), '&type=ride');
  const id = up.json().activity.id;

  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  const articles = [...page.body.matchAll(/<article class="card"[^>]*>(.*?)<\/article>/gs)];
  assert.ok(articles.length > 0, 'page renders cards');
  for (const m of articles) {
    const links = [...m[1].matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>/g)];
    assert.equal(links.length, 1, 'each card holds exactly one link (one tab stop)');
  }
  const css = readFileSync(join(ROOT, 'public', 'app.css'), 'utf8');
  assert.ok(css.includes('.card-link:focus-visible'), 'stylesheet draws a visible focus ring on the card link');

  const target = `/activities/${id}`;
  assert.ok(page.body.includes(`href="${target}"`), 'card link targets the detail page');
  const detail = await app.inject({ method: 'GET', url: target, headers: { cookie, accept: 'text/html' } });
  assert.equal(detail.statusCode, 200, 'following the card link (Enter) reaches detail');
});

// Assertion checks the accessible name holds sport, date and distance.
test('assertion: card accessible name holds sport, date and distance', () => {
  const html = activityCard(seedCardRow());
  const m = /<a[^>]*aria-label="([^"]+)"[^>]*>/.exec(html);
  assert.ok(m, 'card link carries an accessible name');
  assert.ok(m[1].includes('Ride'), 'name holds the sport');
  assert.ok(m[1].includes('2021'), 'name holds the date');
  assert.ok(m[1].includes('49.9 km'), 'name holds the distance');
});

// Static check: server-rendered HTML and inline SVG only — no map tiles,
// no client-side chart library, no new runtime dependency.
test('static: SSR-only guardrail holds with no new dependency', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
  const sources = ['src/app.js', 'src/db.js', 'src/ingest.js', 'src/outline.js', 'src/services/activities.js',
    'src/ui/components.js', 'src/ui/templates.js', 'src/ui/charts.js', 'src/ui/layout.js']
    .map((f) => readFileSync(join(ROOT, f), 'utf8')).join('\n');
  for (const needle of ['openstreetmap', 'leaflet', 'mapbox', 'tile.open', '/tiles/', 'chart.js', 'plotly', 'd3.js', 'highcharts']) {
    assert.ok(!sources.toLowerCase().includes(needle), `source must not reference ${needle}`);
  }
  assert.ok(sources.includes('<svg'), 'cards render inline SVG');
  assert.ok(!sources.includes('<script src'), 'no client-side script is loaded');
});

// Migration opens old NULL rows and rerunning the backfill stays stable.
test('migration: old rows stay readable and backfill reruns cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'activity-cards-migrate-'));
  try {
    const file = join(dir, 'old.db');
    const olddb = openDb(file);
    const svc = createServices({ db: olddb, uploadsRoot: join(dir, 'uploads') });
    const user = svc.users.register({ email: 'old@example.com', password: 'a-long-password-123' });
    // Legacy-shaped row: every pre-AC-33 column, NULL in the new ones.
    const info = olddb.prepare(
      `INSERT INTO activities (user_id, type, source_filename, format, file_path, file_size, started_at, parse_status, sample_count)
       VALUES (?, 'ride', 'old.gpx', 'gpx', '', 10, '2021-07-05T22:33:00Z', 'parsed', 2)`,
    ).run(user.id);
    const aid = Number(info.lastInsertRowid);
    olddb.prepare(
      `INSERT INTO samples (activity_id, seq, t, elapsed_s, lat, lon, hr_bpm) VALUES (?, 0, '2021-07-05T22:33:00Z', 0, 51.0, 0.0, 150)`,
    ).run(aid);
    olddb.prepare(
      `INSERT INTO samples (activity_id, seq, t, elapsed_s, lat, lon, hr_bpm) VALUES (?, 1, '2021-07-05T22:34:00Z', 60, 51.001, 0.001, 152)`,
    ).run(aid);

    const before = svc.activities.listForUser(user.id, {});
    assert.equal(before.total, 1, 'old row stays readable');
    assert.equal(before.rows[0].outline_kind, null, 'old row migrates to NULL outline');

    const first = svc.activities.backfillOutlines();
    assert.equal(first.updated, 1, 'backfill fills the old row');
    const filled = svc.activities.getForUser(user.id, aid);
    assert.equal(filled.outline_kind, 'route', 'GPS row gains a route outline');
    assert.ok(JSON.parse(filled.outline_points).length <= 100, 'outline caps at 100 points');
    assert.equal(filled.avg_hr, 151, 'backfill stores the import-time average heart rate');

    const second = svc.activities.backfillOutlines();
    assert.equal(second.updated, 0, 'rerun finds nothing left to fill');
    const stable = svc.activities.getForUser(user.id, aid);
    assert.equal(stable.outline_points, filled.outline_points, 'rerun leaves values stable');
    olddb.close();

    // The published entry point reruns cleanly against the same file.
    execFileSync('npm', ['run', '--silent', 'backfill:outlines'], {
      cwd: ROOT,
      env: { ...process.env, ACTIVITY_DB: file, ACTIVITY_UPLOADS: join(dir, 'uploads') },
      timeout: 60000,
      stdio: 'pipe',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Integration: GET /api/activities paging and filters keep working with no
// outline leak into the JSON shape.
test('integration: JSON API paging and filters unchanged with no outline leak', async () => {
  const cookie = await apiRegister('cards-api@example.com');
  const buf = Buffer.from(GPX_ROUTE, 'utf8');
  const a1 = (await apiUpload(cookie, 'f1.gpx', buf, '&type=run&startedAt=2026-01-01T00:00:00Z')).json().activity;
  const a2 = (await apiUpload(cookie, 'f2.gpx', buf, '&type=ride&startedAt=2026-02-01T00:00:00Z')).json().activity;
  assert.ok(a1.id && a2.id);

  const page = await app.inject({ method: 'GET', url: '/api/activities?limit=1', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  const json = page.json();
  assert.equal(json.total, 2);
  assert.equal(json.activities.length, 1);
  assert.ok(json.next && json.next.includes('offset=1'), 'paging links keep working');
  for (const row of json.activities) {
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'outline_kind'), 'no outline_kind leak');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'outline_points'), 'no outline_points leak');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'avg_hr'), 'no avg_hr leak');
  }

  const filtered = await app.inject({ method: 'GET', url: '/api/activities?type=ride', headers: { cookie } });
  assert.equal(filtered.json().total, 1);
  assert.equal(filtered.json().activities[0].id, a2.id);

  const single = await app.inject({ method: 'GET', url: `/api/activities/${a1.id}`, headers: { cookie } });
  assert.ok(!Object.prototype.hasOwnProperty.call(single.json().activity, 'outline_kind'), 'single view stays clean');
});

// Ingest proves raw_data/ files are only read: uploading a real demo FIT
// leaves the source tree byte-identical.
test('ingest: raw_data/ files are only read, never written', async () => {
  const cookie = await apiRegister('cards-raw@example.com');
  const fitDir = join(ROOT, 'raw_data', 'workouts', 'fit');
  const names = readdirSync(fitDir).filter((n) => n.endsWith('.fit')).sort();
  assert.ok(names.length > 0, 'demo FIT files exist');
  const name = names[0];
  const full = join(fitDir, name);
  const beforeFiles = readdirSync(fitDir).length;
  const beforeStat = statSync(full);
  const beforeBytes = readFileSync(full);

  const up = await apiUpload(cookie, name, readFileSync(full));
  assert.equal(up.statusCode, 201, up.body);
  // The card is labelled from the type the import gave the file (since AC-31,
  // the FIT session's sport); anything but ride or run reads "Workout".
  const type = up.json().activity.type;
  const label = { ride: 'Ride', run: 'Run' }[type] ?? 'Workout';
  const page = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.ok(page.body.includes(label), `FIT card of type ${type} shows ${label}`);

  assert.equal(readdirSync(fitDir).length, beforeFiles, 'no file added or removed under raw_data/');
  const afterStat = statSync(full);
  assert.equal(afterStat.size, beforeStat.size, 'source file size unchanged');
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'source file untouched');
  assert.deepEqual(readFileSync(full), beforeBytes, 'source bytes identical');
});

// Unit edges for the outline helpers.
test('unit: simplifyPoints caps at 100 and keeps its ends', () => {
  assert.deepEqual(simplifyPoints([]), []);
  assert.deepEqual(simplifyPoints([7]), [7]);
  const big = Array.from({ length: 4868 }, (_, i) => i);
  const thin = simplifyPoints(big);
  assert.equal(thin.length, 100);
  assert.equal(thin[0], 0);
  assert.equal(thin[thin.length - 1], 4867);
});

test('unit: buildOutline kinds and gap handling', () => {
  assert.deepEqual(buildOutline([], 'parsed'), { kind: null, points: [] });
  assert.deepEqual(buildOutline([{ lat: 51, lon: 0, hr_bpm: 150 }], 'summary'), { kind: null, points: [] });
  const single = buildOutline([{ lat: 51, lon: 0, hr_bpm: 150 }], 'parsed');
  assert.equal(single.kind, 'hr', 'one positioned point is not a route');
  const route = buildOutline(
    [{ lat: 51, lon: 0 }, { lat: 51.001, lon: 0.001 }, { lat: null, lon: null }],
    'parsed',
  );
  assert.equal(route.kind, 'route');
  assert.equal(route.points.length, 2, 'unpositioned samples never join the route');
  const hr = buildOutline(
    [{ hr_bpm: 120 }, { hr_bpm: null }, { hr_bpm: 130 }],
    'parsed',
  );
  assert.equal(hr.kind, 'hr');
  assert.deepEqual(hr.points, [120, null, 130], 'gaps stay gaps');
  assert.equal(averageHr([{ hr_bpm: null }, {}]), null, 'no heart rate is null, never 0');
});
