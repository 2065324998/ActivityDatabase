// Backfill card outlines for activities imported before AC-33.
// Reads each outline-less row's samples once and stores the same
// import-time values new uploads get. Rerunning is safe: rows that
// already have an outline are skipped, and rewriting the rest writes
// identical values. Raw files under raw_data/ are never touched.
import { openDb } from '../src/db.js';
import { createServices } from '../src/services/index.js';

const dbPath = process.env.ACTIVITY_DB || './data/activity.db';
const uploadsRoot = process.env.ACTIVITY_UPLOADS || './data/uploads';

const db = openDb(dbPath);
const services = createServices({ db, uploadsRoot });
try {
  const { updated } = services.activities.backfillOutlines();
  console.log(`backfill:outlines updated ${updated} activities`);
} finally {
  db.close();
}
