import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPACT_MAX, EXPANDED_MIN, layoutModeOf } from '../src/shared/layout/policy.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function cssFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? cssFiles(path) : name.endsWith('.css') ? [path] : [];
  });
}

test('единая шкала: compact / regular / expanded', () => {
  assert.equal(COMPACT_MAX, 759.98);
  assert.equal(EXPANDED_MIN, 1200);
  assert.equal(layoutModeOf(320), 'compact');
  assert.equal(layoutModeOf(759), 'compact');
  assert.equal(layoutModeOf(760), 'regular');
  assert.equal(layoutModeOf(820), 'regular');
  assert.equal(layoutModeOf(1199), 'regular');
  assert.equal(layoutModeOf(1200), 'expanded');
});

test('в CSS нет разъехавшихся порогов раскладки', () => {
  // До единой политики в разделах жили 640, 760, 860/861, 899, 900 и 1000 — теперь порог один.
  // Допустимы только микроправки для очень узких экранов (≤600) и один осознанный случай:
  // тесная шапка/колода «Офиса» на 899 — содержимому нужно больше места, чем списку.
  const offenders = [];
  for (const file of cssFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/@media\s*\(max-width:\s*(\d+(?:\.\d+)?)px/g)) {
      const value = match[1];
      if (value === String(COMPACT_MAX)) continue;
      if (Number(value) <= 600) continue;
      if (value === '899' && file.endsWith('workspace.css')) continue;
      offenders.push(`${file.split(/[\\/]/).slice(-2).join('/')}: ${value}px`);
    }
  }
  assert.deepEqual(offenders, []);
});
