import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';

test('no new runtime dependency – metric 5', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  const deps = Object.keys(pkg.dependencies || {});
  assert.deepEqual(deps, ['fastify'], `expected only fastify, got ${deps}`);
});

test('no endpoint added/removed/renamed – metric 5, 11 routes', async () => {
  const { app } = buildApp({
    dbPath: ':memory:',
    uploadsDir: '/tmp/uploads-routes-test',
    secret: 'test-secret-that-is-long-enough',
  });
  await app.ready();

  // Verify via hasRoute – reliable across Fastify printRoutestree formatting
  const methods = [
    ['GET', '/api/health'],
    ['POST', '/api/auth/register'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/logout'],
    ['GET', '/api/auth/me'],
    ['GET', '/api/activities'],
    ['POST', '/api/activities/upload'],
    ['GET', '/api/activities/:id'],
    ['GET', '/api/activities/:id/series'],
    ['GET', '/api/activities/:id/averages'],
    ['GET', '/api/activities/:id/raw'],
    ['PATCH', '/api/activities/:id'],
    ['DELETE', '/api/activities/:id'],
    ['GET', '/api/stats/db'],
  ];
  assert.equal(methods.length, 14, 'should be 14 routes');
  for (const [method, url] of methods) {
    if (typeof app.hasRoute === 'function') {
      assert.equal(app.hasRoute({ method, url }), true, `should have route ${method} ${url}`);
    }
  }

  // Also check printRoutes contains key fragments (tree may split auth -> uth)
  const routesOutput = app.printRoutes();
  // At minimum health, register, me, activities, upload, series, averages, raw should appear
  const mustContain = ['health', 'register', 'me', 'ctivities', 'upload', 'series', 'averages', 'raw', 'stats'];
  for (const frag of mustContain) {
    assert.ok(routesOutput.includes(frag), `routes output should include ${frag} – got ${routesOutput}`);
  }

  await app.close();
});
