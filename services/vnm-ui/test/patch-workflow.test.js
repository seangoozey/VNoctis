import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('patch Build opens the shared Build Options dialog instead of starting a build', () => {
  const detail = source('src/components/GameDetailModal.jsx');
  const manager = source('src/components/PatchManagerModal.jsx');
  assert.match(detail, /const handleBuild = useCallback\(\(\) => \{\s*if \(buildTriggered\) return;\s*setShowBuildOptions\(true\);/);
  assert.match(detail, /<PatchManagerModal /);
  assert.match(detail, /onBuild=\{handleBuild\}/);
  assert.match(manager, /onClick=\{\(\) => \{ onClose\(\); onBuild\(\); \}\}/);
  assert.doesNotMatch(manager, /api\.post\([^\n]*\/build\//);
});
