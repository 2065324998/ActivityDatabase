import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function listJsFiles(dir) {
  const out = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listJsFiles(p));
    else if (e.isFile() && e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('grep BEGIN IMMEDIATE count==1 and location src/services/activities.js – guardrail 2', () => {
  const srcDir = join(import.meta.dirname, '..', 'src');
  const files = listJsFiles(srcDir);
  const matches = [];
  for (const f of files) {
    const content = readFileSync(f, 'utf8');
    if (content.includes('BEGIN IMMEDIATE')) {
      matches.push(f);
    }
  }
  assert.equal(matches.length, 1, `expected exactly 1 file with BEGIN IMMEDIATE, got ${matches.length}: ${matches.join(', ')}`);
  const rel = matches[0].replace(/\\/g, '/');
  assert.ok(rel.endsWith('src/services/activities.js'), `expected location src/services/activities.js, got ${rel}`);
});

test('transaction contains file-write, path-update, sample inserts in one place – guardrail 2', () => {
  const activitiesPath = join(import.meta.dirname, '..', 'src', 'services', 'activities.js');
  const content = readFileSync(activitiesPath, 'utf8');
  assert.ok(content.includes("BEGIN IMMEDIATE"), 'should have BEGIN');
  assert.ok(content.includes('COMMIT'), 'should have COMMIT');
  assert.ok(content.includes('ROLLBACK'), 'should have ROLLBACK');
  assert.ok(content.includes('writeFileSync'), 'should have file write inside transaction block');
  assert.ok(content.includes('unlinkSync'), 'should have file cleanup on rollback');
  assert.ok(content.includes('INSERT INTO samples'), 'should have sample inserts inside same transaction');
});
