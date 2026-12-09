// First-run demo seed: on a fresh database (no users), create a demo
// account and import every workout file under `raw_data/workouts/`
// through the same ingest path an upload uses
// (`services.activities.uploadForUser`).
//
// New `raw_data/` layout (AC-30): only `workouts/` is scanned, recursively,
// so files land in any subfolder (`workouts/tcx`, `workouts/fit`, ...).
// `health`, `metrics`, `summaries`, `routes` and `plans` are never read.
//
// The import runs in the background: `seedDemoAccount` creates the demo
// user synchronously and returns at once with a `preload` promise, so the
// server binds `GET /api/health` first and the import never blocks
// startup. Each finished file is recorded in the `seed_files` ledger; a
// restart skips recorded paths, so a part-way-stopped import finishes on
// the next start without importing any file twice. The success row is
// written inside the activity transaction (see `uploadForUser`'s
// `seedPath`), so a crash either reimports one file or skips it.
//
// Runs once per database: skipped when a non-demo user already exists,
// and disabled entirely with `ACTIVITY_SEED=0`. Source files are only
// read, never moved, changed or deleted. An unparseable file is recorded
// with its reason and reported with one warning naming it; the rest still
// import.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// Seed ledger helpers live here (not in src/db.js) so db.js keeps its
// 4-export surface. `recordSeedFile` runs in autocommit when the seed loop
// reports an unreadable file; the success row is instead written inline by
// `uploadForUser` inside the activity transaction (see
// src/services/activities.js) as a plain INSERT: a duplicate path fails
// the whole transaction instead of adding a second activity row.
export function recordSeedFile(db, { path, status, reason = null, activityCount = 0 }) {
  db.prepare(
    `INSERT OR REPLACE INTO seed_files (path, status, reason, activity_count)
     VALUES (?, ?, ?, ?)`,
  ).run(path, status, reason, activityCount);
}

export function getSeedFile(db, path) {
  return db.prepare('SELECT path, status, reason, activity_count FROM seed_files WHERE path = ?').get(path) ?? null;
}

export function listSeedFiles(db) {
  return db.prepare('SELECT path, status, reason, activity_count FROM seed_files ORDER BY path').all();
}

export const DEMO_EMAIL_DEFAULT = 'demo@example.com';
export const DEMO_PASSWORD_DEFAULT = 'demo-password';

const SEEDABLE_EXTENSIONS = new Set(['.gpx', '.fit', '.tcx']);

function defaultSeedDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'raw_data');
}

export function resolveSeedConfig(env = process.env, opts = {}) {
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);
  const email = hasOwn(opts, 'email') && opts.email != null ? opts.email : (env.DEMO_EMAIL || DEMO_EMAIL_DEFAULT);
  const password =
    hasOwn(opts, 'password') && opts.password != null ? opts.password : (env.DEMO_PASSWORD || DEMO_PASSWORD_DEFAULT);
  const enabled =
    hasOwn(opts, 'enabled') && opts.enabled != null
      ? Boolean(opts.enabled)
      : String(env.ACTIVITY_SEED ?? '').trim() !== '0';
  const seedDir =
    hasOwn(opts, 'seedDir') && opts.seedDir != null ? opts.seedDir : (env.ACTIVITY_SEED_DIR || defaultSeedDir());
  return { email, password, enabled, seedDir };
}

// True when `seedDir` uses the new layout (a `workouts/` subfolder).
// A flat folder of files (legacy `ACTIVITY_SEED_DIR`) returns false and
// keeps the old top-level listing behavior.
export function isSeededLayout(seedDir) {
  if (!seedDir) return false;
  try {
    return statSync(join(seedDir, 'workouts')).isDirectory();
  } catch {
    return false;
  }
}

// Sorted seed-file paths relative to `seedDir`. New layout: every seedable
// file under `workouts/`, any subfolder depth. Flat mode: seedable files
// directly inside `seedDir`. Anything elsewhere (health, metrics,
// summaries, routes, plans) is never listed.
export function collectWorkoutFiles(seedDir) {
  if (!seedDir || !existsSync(seedDir)) return [];
  if (isSeededLayout(seedDir)) {
    const out = [];
    const walk = (dir, prefix) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(join(dir, entry.name), rel);
        } else if (entry.isFile() && SEEDABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
          out.push(`workouts/${rel}`);
        }
      }
    };
    walk(join(seedDir, 'workouts'), '');
    return out;
  }
  let names = [];
  try {
    names = readdirSync(seedDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => SEEDABLE_EXTENSIONS.has(extname(name).toLowerCase()))
      .sort();
  } catch {
    names = [];
  }
  return names;
}

function emptyResult() {
  return { seeded: false, user: null, imported: [], skipped: [], preload: Promise.resolve({ imported: [], skipped: [] }) };
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function seedDemoAccount({ db, services, opts = {}, env = process.env } = {}) {
  void db;
  if (!services?.users || !services?.activities) {
    throw new Error('seedDemoAccount requires services { users, activities }');
  }
  const { email, password, enabled, seedDir } = resolveSeedConfig(env, opts);
  if (!enabled) return emptyResult();

  const normalizedEmail = String(email).toLowerCase();
  let user = null;
  let userCreated = false;
  if (!services.users.hasAny()) {
    try {
      user = services.users.register({ email: normalizedEmail, password: String(password) });
      userCreated = true;
    } catch (err) {
      if (err?.code === 'email_taken' || err?.message === 'email_taken') {
        user = services.users.getByEmail(normalizedEmail);
        if (!user) return emptyResult();
      } else {
        throw err;
      }
    }
  } else {
    // A database that already has users only resumes: the demo account's
    // own unfinished import continues, any other owner's database is left
    // alone. Resume is gated on the `seed_files` ledger, not on `hasAny()`.
    user = services.users.getByEmail(normalizedEmail);
    if (!user) return emptyResult();
  }

  const files = collectWorkoutFiles(seedDir);
  let recorded;
  try {
    recorded = new Set(listSeedFiles(db).map((row) => row.path));
  } catch {
    recorded = new Set();
  }
  const pending = files.filter((rel) => !recorded.has(rel));
  const seeded = userCreated || pending.length > 0;

  const imported = [];
  const skipped = [];
  const stopAfter = opts.stopAfter ?? opts.maxFiles ?? null;
  const onFile = typeof opts.onFile === 'function' ? opts.onFile : null;
  let attempted = 0;

  const preload = (async () => {
    for (const rel of pending) {
      if (stopAfter != null && attempted >= stopAfter) break;
      // Re-check the ledger per file: a concurrent seed (or a retry of a
      // path recorded after the initial snapshot) must not double-import.
      try {
        if (getSeedFile(db, rel)) continue;
      } catch {
        // A ledger read failure must not skip the file silently; fall
        // through and let the import (or its ledger write) surface it.
      }
      attempted += 1;
      let outcome;
      try {
        const buffer = readFileSync(join(seedDir, rel));
        // The ledger keys on the relative path but the upload takes the
        // bare basename: nested paths must not trip `invalid_filename`.
        const result = services.activities.uploadForUser(user.id, {
          filename: basename(rel),
          buffer,
          seedPath: rel,
        });
        // One upload can yield several activities (multi-`<Activity>` TCX):
        // record every row, all sharing the one stored raw file.
        const rows = result.activities ?? [result];
        for (const row of rows) {
          imported.push({ file: rel, id: row.id });
        }
        outcome = { status: 'imported', count: rows.length };
      } catch (err) {
        const reason = err?.message || 'unreadable';
        try {
          recordSeedFile(db, { path: rel, status: 'skipped', reason, activityCount: 0 });
        } catch {
          // Best effort: the warning below still reports the file, and the
          // next start retries it since no ledger row committed.
        }
        skipped.push({ file: rel, reason });
        console.warn(`[activity-database] seed: skipping unparseable file ${rel}: ${reason}`);
        outcome = { status: 'skipped', reason };
      }
      // Outside the try/catch: a throwing hook aborts the loop and rejects
      // the preload (used by tests to simulate a part-way stop), instead
      // of being misreported as another file skip.
      if (onFile) await onFile(rel, outcome);
      // Yield between files so request handling (including GET
      // /api/health) stays responsive while the import continues.
      // `uploadForUser` itself stays synchronous: yielding mid-transaction
      // would hold the write lock across event-loop turns.
      await yieldToEventLoop();
    }
    return { imported, skipped };
  })();

  return { seeded, user, imported, skipped, preload };
}
