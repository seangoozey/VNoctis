import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('Image lookup stays automatic in Build Options and WebPreflight (no manual mode UI)', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  const panel = source('src/components/WebPreflight.jsx');

  for (const text of [modal, panel]) {
    assert.ok(!text.includes('legacy-image-lookup-section'));
    assert.ok(!text.includes('legacy-image-lookup-select'));
    assert.ok(!text.includes('lookup-confirm-modal'));
  }
  assert.ok(!modal.includes('lookupModalTarget'));
  assert.ok(!modal.includes('legacyImageLookupMode'));
  assert.ok(!modal.includes('lookupScanTick'));
  assert.ok(!panel.includes('legacyImageLookup'));
  // Build relies on server-side default (game.legacyImageLookup, default auto).
  assert.ok(!modal.includes('legacyImageLookup:'));
});

test('Recipe-only staleness never suppresses host scanTargetStale build blocks', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.ok(modal.includes('buildPreflightData?.scanTargetStale ?? buildPreflightData?.staleTarget'));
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
  assert.ok(panel.includes('[gameId, isAdmin, laneOverride, hostRelease, usePatches, compressAssets]'));
  assert.ok(panel.includes('data.staleReasons.join'));
  assert.ok(panel.includes('data-testid="preflight-stale-banner"'));
});
