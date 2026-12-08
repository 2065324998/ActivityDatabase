import { buildApp } from './app.js';
import { seedDemoAccount } from './seed.js';

const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || '127.0.0.1';
const { app, db, services } = buildApp();

// First-run demo seed: on a database with no users this creates the demo
// account and imports raw_data/ before the server accepts traffic, so the
// first login already lists data. It is a no-op on a database that already
// has a user, and `ACTIVITY_SEED=0` disables it entirely.
seedDemoAccount({ db, services });

try {
  await app.listen({ port, host });
  console.log(`activity-database listening on http://${host}:${port}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
