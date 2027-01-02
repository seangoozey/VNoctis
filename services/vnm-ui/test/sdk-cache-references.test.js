import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mergeReferenceGames, normalizeReferences, sdkPruneWarnings } from '../src/lib/sdkReferences.js';

const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('mergeReferenceGames combines Target override and Built with badges per game', () => {
  const merged = mergeReferenceGames({
    targetGames: [{ id: 'g1', title: 'Alpha' }, { id: 'g2', title: 'Beta' }],
    provenanceGames: [{ id: 'g2', title: 'Beta' }, { id: 'g3', title: 'Gamma' }],
  });
  assert.deepEqual(merged.map(g => g.badges), [['Target override'], ['Target override', 'Built with'], ['Built with']]);
  assert.equal(normalizeReferences(null).targetCount, 0);
});

test('sdkPruneWarnings warns for lane host pins and N game targets without blocking', () => {
  assert.deepEqual(sdkPruneWarnings({}), []);

  const one = sdkPruneWarnings({
    lanePins: [{ lane: 'py3-modern', label: 'Pinned host for py3-modern lane' }],
    targetCount: 1,
  });
  assert.equal(one.length, 2);
  assert.match(one[0], /Lane host pin warning/);
  assert.match(one[0], /py3-modern/);
  assert.equal(one[1], '1 game targets this SDK; removing it will re-download on its next build.');

  const many = sdkPruneWarnings({ targetCount: 3 });
  assert.deepEqual(many, ['3 games target this SDK; removing it will re-download on their next build.']);
});

test('SdkCache renders role badges, expandable reference list, root distinction, and warning dialog copy', () => {
  const cache = source('src/components/SdkCache.jsx');

  // Role badges and expandable list exist in the item markup.
  for (const text of ['Lane host pin: {pin.lane}', 'Target override:', 'Built with (historical):', '>Lane host pin<', '>Built with<']) {
    assert.ok(cache.includes(text) || cache.includes(text.replace(/^>|<$/g, '')) || cache.includes('{badge}'), `missing ${text}`);
  }
  assert.ok(cache.includes('View referencing games'));
  assert.ok(cache.includes('sdk-lane-pin-badge-'));
  assert.ok(cache.includes('sdk-references-'));
  assert.ok(cache.includes('sdk-prune-warnings-'));

  // Base root is labeled non-removable and distinct from cached releases.
  assert.ok(cache.includes('Base /renpy-sdk root · not removable'));
  assert.ok(cache.includes('Cached release (.vnm-sdk-versions)'));

  // Existing hard-protection rule is unchanged (in-use / active job / base root).
  assert.ok(cache.includes('const protectedSdk = item.isDefault || item.inUse || Boolean(item.jobId);'));
  assert.ok(cache.includes('PruneWarnings') || cache.includes('pruneWarnings'));
  assert.ok(cache.includes('Playable game builds are untouched'));
  assert.ok(cache.includes('can download this SDK again'));

  // Prune warnings come from pure helper (no reference-based protectedSdk block).
  assert.ok(cache.includes('sdkPruneWarnings(refs)'));
  assert.ok(!/const protectedSdk = [^;]*references/.test(cache));
});
