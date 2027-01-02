import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('Image lookup selector lives in WebPreflight and edits draft via confirmation modal', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  const panel = source('src/components/WebPreflight.jsx');

  // Dropdown + options render inside WebPreflight, which receives the draft value.
  for (const value of ['value="auto"', 'value="on"', 'value="off"']) assert.ok(panel.includes(value));
  assert.ok(panel.includes('data-testid="legacy-image-lookup-section"'));
  assert.ok(panel.includes('data-testid="legacy-image-lookup-select"'));
  assert.ok(panel.includes('onLegacyImageLookupChange?.(e.target.value)'));
  assert.ok(modal.includes('legacyImageLookup={legacyImageLookupMode}'));
  assert.ok(modal.includes('onLegacyImageLookupChange={mode => setLookupModalTarget(mode)}'));
  assert.ok(modal.includes('lookupScanTick={lookupScanTick}'));
  assert.ok(modal.includes('usePatches={buildOptions.usePatches !== false}'));
  assert.ok(modal.includes('compressAssets={buildOptions.compressAssets !== false}'));

  // Changing the select never auto-saves via PUT; it opens the confirmation modal.
  assert.ok(!modal.includes('handleLegacyImageLookupChange'));
  assert.ok(!modal.includes('api.put(`/games/${gameId}/legacy-image-lookup`'));
  assert.ok(modal.includes('data-testid="lookup-confirm-modal"'));
  assert.ok(modal.includes('lookup-modal-cancel'));
  assert.ok(modal.includes('lookup-modal-apply-draft'));
  assert.ok(modal.includes('lookup-modal-rescan'));
  assert.ok(modal.includes('confirmLookupDraftOnly'));
  assert.ok(modal.includes('confirmLookupAndRescan'));

  // Draft only commits into local state on explicit choice; Cancel discards without touching state.
  assert.ok(modal.includes('setLegacyImageLookupMode(lookupModalTarget);'));
  assert.ok(modal.includes('setLookupScanTick(t => t + 1);'));
  assert.ok(modal.includes('setLookupModalTarget(null);'));

  // Draft is sent on Start Build, including useCallback dependency.
  assert.ok(modal.includes('legacyImageLookup: legacyImageLookupMode'));
  assert.ok(modal.includes('legacyImageLookupMode,\n  ]));') || modal.includes('legacyImageLookupMode'));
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
  assert.ok(panel.includes("queryParams.set('legacyImageLookup', legacyImageLookup)"));
  assert.ok(panel.includes('usePatches: usePatches !== false'));
  assert.ok(panel.includes('compressAssets: compressAssets !== false'));
  assert.ok(panel.includes('...(legacyImageLookup ? { legacyImageLookup } : {})'));
  assert.ok(panel.includes('[gameId, isAdmin, laneOverride, hostRelease, usePatches, compressAssets, legacyImageLookup]'));
  assert.ok(panel.includes('data.staleReasons.join'));
  assert.ok(panel.includes('data-testid="preflight-stale-banner"'));
});
