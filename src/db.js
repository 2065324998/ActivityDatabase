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
  source_filename TEXT NOT NULL,
  format TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  started_at TEXT,
  parse_status TEXT NOT NULL DEFAULT 'parsed',
  sample_count INTEGER NOT NULL DEFAULT 0,
  duration_s REAL,
  distance_m REAL,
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
  UNIQUE (activity_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_activities_user_started ON activities(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_activities_type ON activities(type);
CREATE INDEX IF NOT EXISTS idx_samples_activity_seq ON samples(activity_id, seq);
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
  return db;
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
