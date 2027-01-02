import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('patch manager has no rebuild button and points patched/unpatched choice to Build Options', () => {
  const detail = source('src/components/GameDetailModal.jsx');
  const manager = source('src/components/PatchManagerModal.jsx');
  assert.match(detail, /<PatchManagerModal /);
  assert.doesNotMatch(detail, /<PatchManagerModal [^>]*onBuild=/);
  assert.doesNotMatch(manager, /onBuild/);
  assert.doesNotMatch(manager, /Rebuild needed|Rebuild afterward/);
  assert.doesNotMatch(manager, />\s*(Rebuild|Build)\s*<\/button>/);
  assert.match(manager, /You do not need to rebuild/);
  assert.match(manager, /Existing builds are unchanged/);
  assert.doesNotMatch(manager, /api\.post\([^\n]*\/build\//);
});

test('Build Options still offers the per-build Apply enabled patches toggle', () => {
  const detail = source('src/components/GameDetailModal.jsx');
  assert.match(detail, /Apply enabled patches to this build/);
  assert.match(detail, /checked=\{buildOptions\.usePatches !== false\}/);
});
