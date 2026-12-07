import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp } from './app.js';
import { seedDemoAccount } from './seed.js';

export async function start({ port, host, dbPath, uploadsDir, secret, seed } = {}) {
  const buildOpts = {};
  if (dbPath !== undefined) buildOpts.dbPath = dbPath;
  if (uploadsDir !== undefined) buildOpts.uploadsDir = uploadsDir;
  if (secret !== undefined) buildOpts.secret = secret;
  const { app, db, services } = buildApp(buildOpts);
  seedDemoAccount({ db, services, opts: seed ?? {} });
  const listenPort = port !== undefined ? port : Number(process.env.PORT || 3001);
  const listenHost = host !== undefined ? host : process.env.HOST || '127.0.0.1';
  await app.listen({ port: listenPort, host: listenHost });
  console.log(`activity-database listening on http://${listenHost}:${listenPort}`);
  return { app, db, services };
}

const invokedAsCli =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedAsCli) {
  try {
    await start();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
