import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('no direct database access in src/app.js – metric 2', () => {
  const appSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'app.js'), 'utf8');
  const patterns = ['db.prepare', 'db.exec', 'DatabaseSync', 'new Database'];
  for (const pat of patterns) {
    assert.equal(appSrc.includes(pat), false, `src/app.js should not contain ${pat}`);
  }
  // Also regex with word boundaries to catch variations
  const regex = /db\.prepare|db\.exec|DatabaseSync|new Database/;
  assert.equal(regex.test(appSrc), false, 'grep should find zero matches');
});

test('all queries live under src/services – metric 2', () => {
  const servicesDir = join(import.meta.dirname, '..', 'src', 'services');
  const files = readdirSync(servicesDir).filter(f => f.endsWith('.js'));
  assert.ok(files.length >= 3, 'services dir should have at least 3 files');
  let found = 0;
  for (const f of files) {
    const content = readFileSync(join(servicesDir, f), 'utf8');
    if (content.includes('db.prepare') || content.includes('db.exec')) found++;
  }
  assert.ok(found >= 2, 'at least users and activities services should query db');
});
