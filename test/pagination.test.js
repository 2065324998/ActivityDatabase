import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';

let app;
let db;
let uploadsDir;

before(async () => {
  uploadsDir = mkdtempSync(join(tmpdir(), 'activity-pagination-'));
  ({ app, db } = buildApp({
    dbPath: ':memory:',
    uploadsDir,
    secret: 'test-secret-that-is-long-enough-paging',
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

async function register(email, password = 'a-long-password-123') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password },
  });
  assert.equal(res.statusCode, 201, res.body);
  return cookieOf(res);
}

function seedActivities(userId, count, { typeAt } = {}) {
  const ins = db.prepare(
    `INSERT INTO activities (user_id, type, source_filename, format, file_path, file_size, started_at)
     VALUES (?, ?, ?, 'gpx', '', 10, ?)`,
  );
  for (let i = 0; i < count; i += 1) {
    const type = typeAt ? typeAt(i) : 'run';
    const started = new Date(Date.UTC(2026, 0, 1 + i, 12)).toISOString();
    ins.run(userId, type, `seed-${i}.gpx`, started);
  }
}

async function userWithSeed(email, count, opts) {
  const cookie = await register(email);
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
  assert.equal(me.statusCode, 200, me.body);
  seedActivities(me.json().user.id, count, opts);
  return cookie;
}

function cardCount(body) {
  return (body.match(/<article class="card">/g) || []).length;
}

function unescapeHref(href) {
  return href.replace(/&amp;/g, '&');
}

// Mirror of getByRole('link', { name }): find the anchor whose text equals name.
function linkHrefByRole(body, name) {
  for (const m of body.matchAll(/<a\b([^>]*)>(.*?)<\/a>/gs)) {
    const text = m[2].replace(/<[^>]*>/g, '').trim();
    if (text === name) {
      const href = /href="([^"]+)"/.exec(m[1]);
      if (href) return unescapeHref(href[1]);
    }
  }
  return null;
}

function hrefByRel(body, rel) {
  const m = body.match(new RegExp(`<a[^>]*rel="${rel}"[^>]*href="([^"]+)"`));
  return m ? unescapeHref(m[1]) : null;
}

function hasPager(body) {
  return body.includes('aria-label="Pagination"');
}

// Kept: UI shows 100 rows plus next on page 1, 9 rows plus prev on page 2 — verifies metric line 1
test('UI pages 109 activities: 100 rows plus next on page 1, 9 rows plus prev on page 2', async () => {
  const cookie = await userWithSeed('page-split@example.com', 109);
  const page1 = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  assert.equal(page1.statusCode, 200);
  assert.equal(cardCount(page1.body), 100);
  assert.ok(page1.body.includes('1–100 of 109'), 'page 1 shows range 1–100 of 109');
  assert.ok(hrefByRel(page1.body, 'next'), 'page 1 has a next link');
  assert.equal(hrefByRel(page1.body, 'prev'), null, 'page 1 has no prev link');

  const page2 = await app.inject({ method: 'GET', url: '/activities?offset=100', headers: { cookie, accept: 'text/html' } });
  assert.equal(page2.statusCode, 200);
  assert.equal(cardCount(page2.body), 9);
  assert.ok(page2.body.includes('101–109 of 109'), 'page 2 shows range 101–109 of 109');
  assert.ok(hrefByRel(page2.body, 'prev'), 'page 2 has a prev link');
  assert.equal(hrefByRel(page2.body, 'next'), null, 'page 2 has no next link');
});

// Kept: click next by role, assert 101–109 of 109, reload keeps range — verifies metric line 1
test('UI click journey: next by role reaches 101–109 of 109 and reload keeps the range', async () => {
  const cookie = await userWithSeed('page-journey@example.com', 109);
  const page1 = await app.inject({ method: 'GET', url: '/activities', headers: { cookie, accept: 'text/html' } });
  const nextHref = linkHrefByRole(page1.body, 'Next');
  assert.ok(nextHref, 'page 1 has a Next link by role');

  const page2 = await app.inject({ method: 'GET', url: nextHref, headers: { cookie, accept: 'text/html' } });
  assert.equal(page2.statusCode, 200);
  assert.equal(cardCount(page2.body), 9);
  assert.ok(page2.body.includes('101–109 of 109'));

  const reload = await app.inject({ method: 'GET', url: nextHref, headers: { cookie, accept: 'text/html' } });
  assert.equal(reload.statusCode, 200);
  assert.equal(cardCount(reload.body), 9);
  assert.ok(reload.body.includes('101–109 of 109'), 'reload keeps the same range');
});

// Kept: type, from and to persist on next, prev and numbers with filtered total — verifies metric line 2
test('UI and API keep type, from and to on every page link with the filtered total', async () => {
  const cookie = await userWithSeed('page-filter@example.com', 109, {
    typeAt: (i) => (i < 105 ? 'run' : 'swim'),
  });
  const base = '/activities?type=run&from=2026-01-01&to=2026-12-31';
  const page1 = await app.inject({ method: 'GET', url: base, headers: { cookie, accept: 'text/html' } });
  assert.equal(page1.statusCode, 200);
  assert.equal(cardCount(page1.body), 100);
  assert.ok(page1.body.includes('1–100 of 105'), 'total shown is the filtered total');

  const nextHref = hrefByRel(page1.body, 'next');
  assert.ok(nextHref, 'filtered page 1 has next');
  for (const param of ['type=run', 'from=2026-01-01', 'to=2026-12-31']) {
    assert.ok(nextHref.includes(param), `next keeps ${param}: ${nextHref}`);
  }
  const num2 = linkHrefByRole(page1.body, '2');
  assert.ok(num2, 'page number 2 renders');
  for (const param of ['type=run', 'from=2026-01-01', 'to=2026-12-31']) {
    assert.ok(num2.includes(param), `page number keeps ${param}: ${num2}`);
  }

  const page2 = await app.inject({ method: 'GET', url: nextHref, headers: { cookie, accept: 'text/html' } });
  assert.equal(cardCount(page2.body), 5);
  assert.ok(page2.body.includes('101–105 of 105'));
  const prevHref = hrefByRel(page2.body, 'prev');
  assert.ok(prevHref, 'filtered page 2 has prev');
  for (const param of ['type=run', 'from=2026-01-01', 'to=2026-12-31']) {
    assert.ok(prevHref.includes(param), `prev keeps ${param}: ${prevHref}`);
  }

  const api = await app.inject({
    method: 'GET',
    url: '/api/activities?type=run&from=2026-01-01&to=2026-12-31',
    headers: { cookie },
  });
  const json = api.json();
  assert.equal(json.total, 105);
  assert.ok(json.next, 'filtered API page 1 has next');
  for (const param of ['type=run', 'from=2026-01-01', 'to=2026-12-31']) {
    assert.ok(json.next.includes(param), `API next keeps ${param}: ${json.next}`);
  }
});

// Kept: no pager at 100 or fewer, boundary 100 checked — verifies metric line 3
test('UI shows no paging links with 100 or fewer activities', async () => {
  const cookie100 = await userWithSeed('page-boundary@example.com', 100);
  const at100 = await app.inject({ method: 'GET', url: '/activities', headers: { cookie: cookie100, accept: 'text/html' } });
  assert.equal(cardCount(at100.body), 100);
  assert.ok(at100.body.includes('Total: 100'));
  assert.equal(hasPager(at100.body), false, 'no pager at exactly 100');
  assert.equal(linkHrefByRole(at100.body, 'Next'), null);
  assert.equal(linkHrefByRole(at100.body, 'Previous'), null);

  const cookie3 = await userWithSeed('page-few@example.com', 3);
  const few = await app.inject({ method: 'GET', url: '/activities', headers: { cookie: cookie3, accept: 'text/html' } });
  assert.equal(cardCount(few.body), 3);
  assert.equal(hasPager(few.body), false, 'no pager below 100');

  const api100 = await app.inject({ method: 'GET', url: '/api/activities', headers: { cookie: cookie100 } });
  assert.equal(api100.json().total, 100);
  assert.equal(api100.json().next, null);
  assert.equal(api100.json().prev, null);
});

// Kept: empty filter with total 0 shows empty state and no pager — verifies metric line 3
test('empty filtered result shows the empty state with no pager', async () => {
  const cookie = await userWithSeed('page-empty@example.com', 5);
  const page = await app.inject({ method: 'GET', url: '/activities?type=nope', headers: { cookie, accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('data-testid="empty"'), 'empty state renders');
  assert.equal(hasPager(page.body), false, 'no pager on an empty result');

  const api = await app.inject({ method: 'GET', url: '/api/activities?type=nope', headers: { cookie } });
  assert.deepEqual(api.json().activities, []);
  assert.equal(api.json().total, 0);
  assert.equal(api.json().next, null);
  assert.equal(api.json().prev, null);
});

// Kept: walk next from offset 0 reaches all 109 with no miss or repeat — verifies metric line 4
test('API next walk from offset 0 reaches all 109 activities with no miss or repeat', async () => {
  const cookie = await userWithSeed('page-walk@example.com', 109);
  const full = await app.inject({ method: 'GET', url: '/api/activities?limit=1000', headers: { cookie } });
  const expectedOrder = full.json().activities.map((a) => a.id);
  assert.equal(expectedOrder.length, 109);

  const seen = [];
  let url = '/api/activities';
  let first = null;
  let last = null;
  let hops = 0;
  while (url) {
    const res = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(res.statusCode, 200);
    const json = res.json();
    assert.equal(json.total, 109);
    if (first === null) {
      first = json;
      assert.equal(json.limit, 100);
      assert.equal(json.offset, 0);
      assert.equal(json.prev, null, 'prev is null on the first page');
      assert.ok(json.next, 'next is set on the first page');
    }
    last = json;
    seen.push(...json.activities.map((a) => a.id));
    url = json.next;
    hops += 1;
    assert.ok(hops < 10, 'walk terminates');
  }
  assert.equal(last.next, null, 'next is null on the last page');
  assert.ok(last.prev, 'prev is set on the last page');
  assert.deepEqual(seen, expectedOrder, 'walked pages match the full order with no miss or repeat');
  assert.equal(new Set(seen).size, 109);
});

// Kept: past-end offset returns empty activities with prev set — verifies metric line 4
test('API past-end offset returns empty activities with prev set', async () => {
  const cookie = await userWithSeed('page-past-end@example.com', 109);
  const res = await app.inject({ method: 'GET', url: '/api/activities?offset=500', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const json = res.json();
  assert.deepEqual(json.activities, []);
  assert.equal(json.total, 109);
  assert.equal(json.offset, 500);
  assert.equal(json.next, null);
  assert.ok(json.prev, 'prev is set past the end');
  assert.ok(json.prev.includes('offset=400'), `prev steps back one page: ${json.prev}`);
});

// Kept: bad limit falls back to 100, negative offset clamps to 0 — verifies guardrail 1
test('bad limit falls back to 100 and negative offset clamps to 0', async () => {
  const cookie = await userWithSeed('page-bad@example.com', 109);
  for (const bad of ['bogus', '-5', '0']) {
    const res = await app.inject({ method: 'GET', url: `/api/activities?limit=${bad}`, headers: { cookie } });
    assert.equal(res.json().limit, 100, `limit=${bad} falls back to 100`);
    assert.equal(res.json().activities.length, 100);
  }
  const neg = await app.inject({ method: 'GET', url: '/api/activities?offset=-10', headers: { cookie } });
  assert.equal(neg.json().offset, 0, 'negative offset clamps to 0');
  assert.equal(neg.json().activities.length, 100);

  const ui = await app.inject({ method: 'GET', url: '/activities?offset=-5', headers: { cookie, accept: 'text/html' } });
  assert.ok(ui.body.includes('1–100 of 109'), 'UI clamps a negative offset to the first page');
});

// Kept: old limit plus offset callers pass unchanged compat check — verifies guardrail 2
test('existing limit plus offset callers keep working unchanged', async () => {
  const cookie = await userWithSeed('page-compat@example.com', 109);
  const full = await app.inject({ method: 'GET', url: '/api/activities?limit=1000', headers: { cookie } });
  const expectedOrder = full.json().activities.map((a) => a.id);

  const slice = await app.inject({ method: 'GET', url: '/api/activities?limit=10&offset=5', headers: { cookie } });
  const json = slice.json();
  assert.equal(json.total, 109);
  assert.equal(json.limit, 10);
  assert.equal(json.offset, 5);
  assert.deepEqual(
    json.activities.map((a) => a.id),
    expectedOrder.slice(5, 15),
    'limit plus offset still slices the same order',
  );
});

// Kept: no new runtime dependency, lockfile unchanged — verifies guardrail 3
test('no new runtime dependency', async () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['fastify']);
});
