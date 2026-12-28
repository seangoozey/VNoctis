import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSdkTargetChoices, DEFAULT_POLICY_VALUE, RECOMMENDED_SDK } from '../src/lib/sdkTargets.js';

test('SDK target choices order: Recommended first, then game Target, then other cached SDKs desc, then Default policy', () => {
  const choices = buildSdkTargetChoices({
    policy: null,
    targetRelease: '7.4.11',
    originalRelease: '7.4.4',
    cachedReleases: ['8.5.2', '7.4.11', '8.3.6', '7.6.3', '7.4.11', 'invalid'],
  });
  assert.deepEqual(choices.map(c => [c.value, c.label, c.kind]), [
    ['8.5.2', 'Recommended (8.5.2)', 'recommended'],
    ['7.4.4', 'Target (game original 7.4.4)', 'original'],
    ['8.3.6', 'SDK 8.3.6', 'cached'],
    ['7.6.3', 'SDK 7.6.3', 'cached'],
    ['7.4.11', 'SDK 7.4.11', 'cached'],
    [DEFAULT_POLICY_VALUE, 'Default policy (currently 7.4.11)', 'policy'],
  ]);
  assert.equal(RECOMMENDED_SDK, '8.5.2');
});

test('SDK target choices dedupe Recommended/Target overlap and keep an existing uncached override selectable', () => {
  const choices = buildSdkTargetChoices({
    policy: 'game-override',
    targetRelease: '7.6.3',
    originalRelease: '8.5.2',
    cachedReleases: ['8.5.2'],
  });
  assert.equal(choices[0].value, '8.5.2');
  assert.equal(choices.filter(c => c.value === '8.5.2').length, 1, 'original equal to Recommended deduped');
  assert.deepEqual(choices.map(c => c.value), ['8.5.2', '7.6.3', DEFAULT_POLICY_VALUE]);
  assert.match(choices[1].label, /not downloaded/);

  // Policy (non-override) selection maps selectValue to DEFAULT_POLICY_VALUE in component.
  assert.equal(choices[choices.length - 1].value, DEFAULT_POLICY_VALUE);
});

test('SDK target choices handle missing originalRelease without disturbing group order', () => {
  const choices = buildSdkTargetChoices({
    policy: 'game-override',
    targetRelease: '8.5.2',
    originalRelease: null,
    cachedReleases: ['8.4.1', '8.5.2'],
  });
  assert.deepEqual(choices.map(c => [c.kind, c.value]), [
    ['recommended', '8.5.2'],
    ['cached', '8.4.1'],
    ['policy', DEFAULT_POLICY_VALUE],
  ]);
  assert.equal(choices[0].label, 'Recommended (8.5.2)');
});
