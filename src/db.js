import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL DEFAULT 'other',
  raw_sport TEXT,
  source_filename TEXT NOT NULL,
  format TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  started_at TEXT,
  parse_status TEXT NOT NULL DEFAULT 'parsed',
  sample_count INTEGER NOT NULL DEFAULT 0,
  duration_s REAL,
  distance_m REAL,
  lap_time_s REAL,
  lap_distance_m REAL,
  lap_calories REAL,
  lap_avg_hr REAL,
  lap_max_hr REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id INTEGER NOT NULL REFERENCES activities(id),
  seq INTEGER NOT NULL,
  t TEXT,
  elapsed_s REAL,
  lat REAL,
  lon REAL,
  ele_m REAL,
  hr_bpm REAL,
  speed_mps REAL,
  cadence REAL,
  power_w REAL,
  distance_m REAL,
  UNIQUE (activity_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_activities_user_started ON activities(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_activities_type ON activities(type);
CREATE INDEX IF NOT EXISTS idx_samples_activity_seq ON samples(activity_id, seq);

-- Demo-seed ledger (AC-30): one row per finished seed file, keyed by the
-- path relative to the seed dir (for example workouts/fit/a.fit in the
-- new layout, or a bare basename in flat ACTIVITY_SEED_DIR mode).
-- A path is never imported twice: the import loop skips recorded paths,
-- and the success row is written inside the same transaction as the
-- activity rows, so a crash either reimports one file or skips it, and
-- never records an import that did not commit.
CREATE TABLE IF NOT EXISTS seed_files (
  path TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  reason TEXT,
  activity_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function openDb(dbPath = ':memory:') {
  let db;
  if (dbPath !== ':memory:') {
    const full = resolve(dbPath);
    mkdirSync(dirname(full), { recursive: true });
    db = new DatabaseSync(full);
  } else {
    db = new DatabaseSync(dbPath);
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Idempotent migration for database files created before the TCX-fidelity
  // columns existed: nullable ADD COLUMN only, so every existing row stays
  // readable with null in the new fields.
  ensureColumn(db, 'activities', 'raw_sport', 'TEXT');
  ensureColumn(db, 'activities', 'lap_time_s', 'REAL');
  ensureColumn(db, 'activities', 'lap_distance_m', 'REAL');
  ensureColumn(db, 'activities', 'lap_calories', 'REAL');
  ensureColumn(db, 'activities', 'lap_avg_hr', 'REAL');
  ensureColumn(db, 'activities', 'lap_max_hr', 'REAL');
  ensureColumn(db, 'samples', 'distance_m', 'REAL');
  return db;
}

function ensureColumn(db, table, column, decl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
}

export function userByEmail(db, email) {
  return db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(email) ?? null;
}

export function createUser(db, email, passwordHash) {
  const info = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(email, passwordHash);
  return Number(info.lastInsertRowid);
}

export function tableExists(db, name) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

// Seed ledger helpers (AC-30). `recordSeedFile` runs in autocommit when the
// seed loop reports an unreadable file; the success row is instead written
// inline by `uploadForUser` inside the activity transaction (see
// src/services/activities.js), so it must stay a plain INSERT there: a
// duplicate path fails the whole transaction instead of adding a second
// activity row.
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
