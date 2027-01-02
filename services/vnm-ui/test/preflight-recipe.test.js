import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('Build Options exposes saved image lookup mode and sends it to preflight and build', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.ok(modal.includes('data-testid="legacy-image-lookup-section"'));
  assert.ok(modal.includes('data-testid="legacy-image-lookup-select"'));
  for (const value of ['value="auto"', 'value="on"', 'value="off"']) assert.ok(modal.includes(value));
  assert.ok(modal.includes('api.put(`/games/${gameId}/legacy-image-lookup`, { mode })'));
  assert.ok(modal.includes('legacyImageLookup: legacyImageLookupMode'));
  assert.ok(modal.includes('usePatches={buildOptions.usePatches !== false}'));
  assert.ok(modal.includes('compressAssets={buildOptions.compressAssets !== false}'));
  assert.ok(modal.includes('legacyImageLookup={legacyImageLookupMode}'));
  assert.ok(modal.includes('refreshTick={lookupRefreshTick}'));
});

test('Build Options surfaces active recipe diff and explicit overwrite confirmation on 409', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.ok(modal.includes('data-testid="build-recipe-diff-summary"'));
  assert.ok(modal.includes('buildPreflightData?.activeRecipeDiffers'));
  assert.ok(modal.includes('data-testid="build-confirm-active-recipe"'));
  assert.ok(modal.includes("buildError.code === 'ACTIVE_RECIPE_DIFFERS'"));
  assert.ok(modal.includes('confirmActiveRecipeRef.current = true;'));
  assert.ok(modal.includes('confirmActiveRecipeChange: true'));
});

test('WebPreflight sends recipe options to builder scans and names changed fields in stale banner', () => {
  const panel = source('src/components/WebPreflight.jsx');
  assert.ok(panel.includes("queryParams.set('usePatches', String(usePatches !== false))"));
  assert.ok(panel.includes("queryParams.set('compressAssets', String(compressAssets !== false))"));
  assert.ok(panel.includes('usePatches: usePatches !== false'));
  assert.ok(panel.includes('compressAssets: compressAssets !== false'));
  assert.ok(panel.includes('...(legacyImageLookup ? { legacyImageLookup } : {})'));
  assert.ok(panel.includes('[gameId, isAdmin, laneOverride, hostRelease, usePatches, compressAssets, refreshTick]'));
  assert.ok(panel.includes('data.staleReasons.join'));
  assert.ok(panel.includes('data-testid="preflight-stale-banner"'));
});
