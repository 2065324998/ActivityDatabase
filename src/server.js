import { buildApp } from './app.js';
import { seedDemoAccount } from './seed.js';

const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || '127.0.0.1';
const { app, db, services } = buildApp();

try {
  await app.listen({ port, host });
  console.log(`activity-database listening on http://${host}:${port}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// First-run demo seed starts AFTER the server accepts traffic, so GET
// /api/health answers while the import continues in the background. On a
// database with no users this creates the demo account and imports
// raw_data/workouts/; it resumes an unfinished import on restart, is a
// no-op on a database whose users are all seeded, and `ACTIVITY_SEED=0`
// disables it entirely. Production never awaits the promise; a rejection
// is logged, never silent and never fatal to request serving.
const seed = seedDemoAccount({ db, services });
if (seed?.preload && typeof seed.preload.catch === 'function') {
  seed.preload.catch((err) => {
    console.warn('[activity-database] seed: background import failed:', err?.message || err);
  });
}
