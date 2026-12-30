import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultPromoteOnPass, shouldShowLegacySdkSection } from '../src/lib/lanes.js';
import { collectWebBuilds } from '../src/lib/webBuilds.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('promoteOnPass defaults off when an active web build is present, on for first build', () => {
  assert.equal(defaultPromoteOnPass('auto', '', true, false, false), true);
  assert.equal(defaultPromoteOnPass('auto', '', true, false, true), false);
  assert.equal(defaultPromoteOnPass('auto', '', true, true, false), false, 'monkeypatch block still wins');
  assert.equal(defaultPromoteOnPass('candidate', '', true, false, false), false, 'explicit candidate slot still defaults false');
});

test('legacy SDK section hidden in plugin mode and shown in legacy mode', () => {
  assert.equal(shouldShowLegacySdkSection({ pluginRegistry: true }), false);
  assert.equal(shouldShowLegacySdkSection({ pluginRegistry: false }), true);
  assert.equal(shouldShowLegacySdkSection(null), true);
  const modal = read('../src/components/GameDetailModal.jsx');
  assert.ok(modal.includes('lanePreviewSdk && !lanePreviewSdk.lanePreview?.flags?.pluginRegistry'));
  assert.ok(modal.includes('hasPresentWebArtifact(game)));'), 'defaultPromoteOnPass receives activePresent');
});

test('collectWebBuilds carries active build verification and plugin summary onto active entry', () => {
  const builds = collectWebBuilds({
    buildStatus: 'built', webArtifactState: 'present', builtSdkTarget: '7.6.3',
    activeWebLane: 'py2-pyapp', activeWebOfflineSupported: false,
    activeWebHostSdkVersion: '7.6.3.23091805',
    activeWebPlaywrightStatus: 'passed',
    activeWebPlaywrightSummary: { status: 'passed', checks: { boot: 'passed' } },
    activeWebPluginSummary: [{ id: 'pyapp_shell', status: 'applied' }],
    activeWebNormalizerSummary: { totalRewrites: 7869 },
    activeWebVideoExternalizedCount: 735,
    activeWebEvidenceCandidateId: 'd4432959-300b-4461-9232-7bbf30b3ac6d',
  });
  const a = builds[0];
  assert.equal(a.isActive, true);
  assert.equal(a.hostSdkVersion, '7.6.3.23091805');
  assert.equal(a.sdkLabel, 'SDK 7.6.3.23091805');
  assert.equal(a.playwrightStatus, 'passed');
  assert.equal(a.playwrightSummary.checks.boot, 'passed');
  assert.equal(a.pluginSummary.length, 1);
  assert.equal(a.normalizerSummary.totalRewrites, 7869);
  assert.equal(a.videoExternalizedCount, 735);
  assert.equal(a.evidenceCandidateId, 'd4432959-300b-4461-9232-7bbf30b3ac6d');
});

test('candidate cards use full-width stacked layout with plugin summary and evidence testids', () => {
  const status = read('../src/components/BuildStatusSection.jsx');
  assert.ok(status.includes('<div className="space-y-3 w-full">'));
  assert.ok(status.includes('<div className="w-full space-y-1.5">'));
  assert.ok(status.includes('function PluginSummaryBlock'));
  assert.ok(status.includes('data-testid={`${testIdPrefix}-verification-details`}'));
  assert.ok(status.includes('testIdPrefix="candidate"'));
  assert.ok(status.includes('testIdPrefix="active"'));
  assert.ok(status.includes('data-testid="active-playwright-badge"'));
  assert.ok(status.includes('game.activeWebHostSdkVersion || game.builtSdkTarget'));
  assert.ok(status.includes('Renderer: {pw.metrics?.renderer'));
  assert.ok(status.includes('local save roundtrip:'));
  // Evidence modal uses shared api client and avoids self-referencing const declarations
  // that trigger TDZ errors (esbuild minification must never emit `const X=await X.`).
  assert.ok(status.includes('await api.get(evidencePath, { signal: controller.signal })'));
  assert.ok(!status.includes('await rep.json()'));
});
