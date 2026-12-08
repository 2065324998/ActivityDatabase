// First-run demo seed: on a fresh database (no users), create a demo
// account and import every activity file in `raw_data/` through the same
// ingest path an upload uses (`services.activities.uploadForUser`).
//
// Runs once: skipped when any user already exists, and disabled entirely
// with `ACTIVITY_SEED=0`. Source files are only read, never moved,
// changed or deleted. An unparseable file is skipped with one warning
// naming it; the rest still import.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function emptyResult() {
  return { seeded: false, user: null, imported: [], skipped: [] };
}

export function seedDemoAccount({ db, services, opts = {}, env = process.env } = {}) {
  void db;
  if (!services?.users || !services?.activities) {
    throw new Error('seedDemoAccount requires services { users, activities }');
  }
  const { email, password, enabled, seedDir } = resolveSeedConfig(env, opts);
  if (!enabled) return emptyResult();
  if (services.users.hasAny()) return emptyResult();

  const normalizedEmail = String(email).toLowerCase();
  let user;
  try {
    user = services.users.register({ email: normalizedEmail, password: String(password) });
  } catch (err) {
    if (err?.code === 'email_taken' || err?.message === 'email_taken') {
      return { seeded: false, user: services.users.getByEmail(normalizedEmail), imported: [], skipped: [] };
    }
    throw err;
  }

  let names = [];
  try {
    if (seedDir && existsSync(seedDir)) {
      names = readdirSync(seedDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter((name) => SEEDABLE_EXTENSIONS.has(extname(name).toLowerCase()))
        .sort();
    }
  } catch {
    names = [];
  }

  const imported = [];
  const skipped = [];
  for (const name of names) {
    try {
      const buffer = readFileSync(join(seedDir, name));
      const result = services.activities.uploadForUser(user.id, { filename: name, buffer });
      // One upload can yield several activities (multi-`<Activity>` TCX):
      // record every row, all sharing the one stored raw file.
      for (const row of result.activities ?? [result]) {
        imported.push({ file: name, id: row.id });
      }
    } catch {
      skipped.push(name);
      console.warn(`[activity-database] seed: skipping unparseable file ${name}`);
    }
  }
  return { seeded: true, user, imported, skipped };
}
