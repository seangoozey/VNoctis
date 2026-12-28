import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LAUNCH_MODES,
  LAUNCH_MODE_OPTIONS,
  NATIVE_PRESETS,
  DEFAULT_NATIVE_PRESET_ID,
  MIN_AUTO_WEB_SDK,
  effectiveLaunchMode,
  galleryPlayMode,
  isNativeOnlyGame,
  cardStatusMark,
  getNativePreset,
  matchNativePreset,
  readStoredNativePresetId,
  writeStoredNativePresetId,
} from '../src/lib/launchMode.js';
import {
  effectiveLaunchMode as apiEffectiveLaunchMode,
  galleryPlayMode as apiGalleryPlayMode,
} from '../../vnm-api/src/services/launchMode.js';

const source = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function withMockStorage(fn) {
  const store = new Map();
  const mock = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(k),
  };
  const prev = globalThis.localStorage;
  globalThis.localStorage = mock;
  try { fn(mock, store); } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

test('UI launch-mode policy stays identical to server policy and exposes 5 dropdown options', () => {
  assert.deepEqual(LAUNCH_MODES, ['auto', 'web', 'native', 'unplayable', 'untested']);
  assert.equal(LAUNCH_MODE_OPTIONS.length, 5);
  assert.equal(MIN_AUTO_WEB_SDK, '7.6.0');

  const fixtures = [
    { launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '8.5.2', nativeCapable: true },
    { launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.5.4', nativeCapable: true },
    { launchMode: 'auto', buildStatus: 'built', builtSdkTarget: null, webPreflightJson: JSON.stringify({ targetRelease: '7.4.11' }) },
    { launchMode: 'auto', buildStatus: 'not_built' },
    { launchMode: 'web', buildStatus: 'built' },
    { launchMode: 'web', buildStatus: 'failed' },
    { launchMode: 'native', buildStatus: 'failed', nativeCapable: true },
    { launchMode: 'native', buildStatus: 'built', nativeCapable: false },
    { launchMode: 'native', buildStatus: 'built', webPreflightJson: JSON.stringify({ nativeStream: { suitableForNativeStream: false } }) },
    { launchMode: 'native', buildStatus: 'built' },
    { launchMode: 'unplayable', buildStatus: 'built' },
    { launchMode: 'untested', buildStatus: 'built' },
  ];
  for (const game of fixtures) {
    for (const nativeAllowed of [true, false]) {
      assert.equal(effectiveLaunchMode(game), apiEffectiveLaunchMode(game));
      assert.equal(galleryPlayMode(game, { nativeAllowed }), apiGalleryPlayMode(game, { nativeAllowed }));
    }
    assert.equal(isNativeOnlyGame(game), effectiveLaunchMode(game) === 'native');
  }
});

test('native presets cover desktop/mobile 30/60 and persist last choice per user', () => {
  assert.equal(NATIVE_PRESETS.length, 4);
  assert.equal(DEFAULT_NATIVE_PRESET_ID, 'desktop-1080-30');
  assert.deepEqual(getNativePreset('mobile-720-30'), {
    id: 'mobile-720-30', label: '720p · 30 fps · 6 Mbps', shortLabel: '720p 30fps', resolution: '1280x720', gameFps: 30, bitrateMbps: 6,
  });
  assert.equal(matchNativePreset({ resolution: '1920x1080', gameFps: 60, bitrateMbps: 20 }).id, 'desktop-1080-60');
  assert.equal(matchNativePreset({ resolution: '1920x1080', gameFps: 45, bitrateMbps: 12 }), null);
  assert.equal(getNativePreset('unknown-id').id, DEFAULT_NATIVE_PRESET_ID);

  withMockStorage(() => {
    assert.equal(readStoredNativePresetId('u1'), 'desktop-1080-30');
    writeStoredNativePresetId('u1', 'mobile-720-30');
    assert.equal(readStoredNativePresetId('u1'), 'mobile-720-30');
    assert.equal(readStoredNativePresetId('u2'), 'desktop-1080-30', 'presets are per user');
    writeStoredNativePresetId('u1', 'bogus-preset');
    assert.equal(readStoredNativePresetId('u1'), 'mobile-720-30', 'invalid preset writes are ignored');
  });
});

test('Manager GameDetailModal has admin-only mode selector, dual test buttons, and hides Save History on native-only', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /\{isAdmin && \(\s*<>\s*<BuildStatusSection[\s\S]{0,250}<LaunchModeSelect/);
  assert.match(modal, /\{\(isAdmin \|\| effMode === 'web'\) && \(/);
  assert.match(modal, /\{\(isAdmin \|\| nativeOnly\) && nativePermitted/);
  assert.match(modal, /disabled=\{nativeKnownUnsupported\}/);
  assert.match(modal, /\{!nativeOnly && \(\s*<button onClick=\{\(\) => setShowSaveHistory\(true\)\}/);
  assert.match(modal, /\{showSaveHistory && game && !nativeOnly && <SaveHistoryModal/);
  assert.match(modal, /data-testid="modal-production-mode-badge"/);
  assert.match(modal, /<BuildStatusSection game=\{game\} compression=\{compression\}/);
  assert.match(modal, /\{isAdmin && \(\s*<>\s*<BuildStatusSection/);
  assert.doesNotMatch(modal, /setGame\(updated\)/, 'bare PATCH/DELETE responses must never overwrite enriched game with candidates/activeBuildJob');
});

test('Manager card status mark uses committed blue/green/yellow/red production colors and avoids cover overlays', () => {
  assert.deepEqual(
    [cardStatusMark({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '8.5.2' }).mode,
      cardStatusMark({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '8.5.2' }).glyph],
    ['web', 'check'],
  );
  const web = cardStatusMark({ launchMode: 'web', buildStatus: 'built' });
  assert.match(web.circleClass, /bg-blue-600/);
  assert.equal(web.glyph, 'check');

  const nat = cardStatusMark({ launchMode: 'native', buildStatus: 'failed' });
  assert.match(nat.circleClass, /bg-green-600/);
  assert.equal(nat.glyph, 'check');

  const unt = cardStatusMark({ launchMode: 'untested', buildStatus: 'built' });
  assert.match(unt.circleClass, /bg-yellow-500/);
  assert.equal(unt.glyph, 'question');

  const unp = cardStatusMark({ launchMode: 'unplayable', buildStatus: 'built' });
  assert.match(unp.circleClass, /bg-red-600/);
  assert.equal(unp.glyph, 'x');

  const autoLegacy = cardStatusMark({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.4.11' });
  assert.equal(autoLegacy.mode, 'untested');
  assert.equal(autoLegacy.glyph, 'question');

  const card = source('src/components/GameCard.jsx');
  assert.match(card, /data-testid="card-launch-status"/);
  assert.match(card, /flex-row items-center gap-1\.5 z-10/);
  assert.match(card, /data-testid="card-unmatched-tag"/);
  assert.doesNotMatch(card, /card-gallery-hidden-tag/);
  assert.doesNotMatch(card, /absolute bottom-2 left-2/);

  const bsec = source('src/components/BuildStatusSection.jsx');
  assert.match(bsec, /data-testid="build-status-section"/);
  assert.match(bsec, /game\.builtAt/);
  assert.match(bsec, /activeJob\.startedAt/);
  assert.match(bsec, /builtSdkTarget/);
  assert.match(bsec, /compressionText/);
  assert.match(bsec, /bd\?\.error/);
  assert.match(bsec, /data-testid="active-web-artifact-state"/);
  assert.match(bsec, /data-testid="active-web-artifact-size"/);
  assert.match(bsec, /candidate-test-play/);
  assert.match(bsec, /candidate-promote/);
  assert.match(bsec, /candidate-verdict-select/);
  assert.match(bsec, /web-build-zip/);
  assert.match(bsec, /build-artifacts/);
});

test('UI lifecycle helpers treat deleted/abandoned artifacts and prebuilt ZIPs distinctly from buildStatus', () => {
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', webArtifactState: 'deleted', builtSdkTarget: '8.5.2' }), 'untested');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'stale', webArtifactState: 'present', builtSdkTarget: '8.5.2' }), 'web');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', buildSource: 'prebuilt-zip', webArtifactState: 'present', builtSdkTarget: '8.5.2' }), 'untested');
  assert.equal(galleryPlayMode({ launchMode: 'web', buildStatus: 'built', webArtifactState: 'abandoned' }), null);
});

test('Gallery UI filters by production eligibility, uses Play/Resume with direct preset launch, no mode editor or NativeLaunchModal', () => {
  const hook = source('src/hooks/useGallery.js');
  assert.match(hook, /api\.get\('\/library\?forGallery=true'\)/);
  assert.doesNotMatch(hook, /buildStatus=built/);

  const gallery = source('src/pages/Gallery.jsx');
  assert.match(gallery, /useGalleryNative\(\)/);
  assert.doesNotMatch(gallery, /NativeLaunchModal/);
  assert.match(gallery, /data-testid="gallery-launch-error"/);

  const card = source('src/components/gallery/GalleryCard.jsx');
  assert.match(card, /NativePresetSelect/);
  assert.match(card, /data-testid="gallery-mode-badge"/);
  assert.match(card, /Play · Native/);
  assert.match(card, /onClick=\{\(e\) => e\.stopPropagation\(\)\}/);

  const modal = source('src/components/gallery/GalleryDetailModal.jsx');
  assert.doesNotMatch(modal, /NativeLaunchModal/);
  assert.match(modal, /nativePlay\.playGame\(game, \{ galleryPlayPath \}\)/);
  assert.match(modal, /\{!nativeOnly && \(\s*<button onClick=\{\(\) => setShowSaveHistory\(true\)\}/);
  assert.match(modal, /!isNativeOnlyGame\(game\) && <SaveHistoryModal/);
});

test('Native filter chip filters by native-only launchMode (never writes game.tags) and NativeLaunchModal remembers presets', () => {
  const filter = source('src/hooks/useFilterSort.js');
  assert.match(filter, /effectiveLaunchMode\(game\) === playModeFilter/);
  const block = filter.slice(filter.indexOf('// 3b. Production play mode filter'), filter.indexOf('// 4. Metadata filter'));
  assert.doesNotMatch(block, /game\.tags\s*=/);

  const sf = source('src/components/SearchAndFilter.jsx');
  assert.match(sf, /<FilterGroup label="Play">/);
  assert.match(sf, /\{ value: 'native', label: 'Native' \}/);

  const launch = source('src/components/NativeLaunchModal.jsx');
  assert.match(launch, /readStoredNativePresetId\(user\?\.userId \|\| user\?\.id\)/);
  assert.match(launch, /writeStoredNativePresetId\(user\?\.userId \|\| user\?\.id, matched\.id\)/);
});
