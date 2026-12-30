import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectWebBuilds, candidateActionState, buildStateBadge, playwrightStateBadge } from '../src/lib/webBuilds.js';
import { laneDefaultForEngineVersion, laneHostRelease, laneBadgeInfo, defaultPromoteOnPass } from '../src/lib/lanes.js';

test('collectWebBuilds carries lane, host SDK, verification, and failure evidence onto cards', () => {
  const builds = collectWebBuilds({
    buildStatus: 'built', webArtifactState: 'present', builtSdkTarget: '8.5.2', activeWebLane: 'py3-modern',
    candidates: [
      {
        id: '11111111-2222-4333-8444-555555555555', sdkTarget: '7.4.11', hostSdkVersion: '7.6.3.23091805',
        lane: 'py2-pyapp', buildStatus: 'failed', playwrightStatus: 'not-run', removedAt: null, artifactsAvailable: false,
        failureSummary: { stage: 'web_build', primaryError: 'SyntaxError in foo.rpy' },
        normalizerSummary: { totalRewrites: 42 }, videoExternalizedCount: 12, offlineSupported: false,
        saveDomain: 'cand-0123456789ab', playwrightSummary: { status: 'failed', checks: { boot: 'failed' } },
      },
    ],
  });
  const c = builds[1];
  assert.equal(c.sdkLabel, 'SDK 7.6.3.23091805');
  assert.equal(c.sdkTarget, '7.4.11');
  assert.equal(c.lane, 'py2-pyapp');
  assert.equal(c.failureSummary.primaryError, 'SyntaxError in foo.rpy');
  assert.equal(c.normalizerSummary.totalRewrites, 42);
  assert.equal(c.videoExternalizedCount, 12);
  assert.equal(c.offlineSupported, false);
  assert.equal(c.saveDomain, 'cand-0123456789ab');
  assert.equal(c.artifactsAvailable, false);
  assert.equal(playwrightStateBadge(c.playwrightStatus).label, 'Not run');
  assert.equal(buildStateBadge('failed').label, 'Build failed ✗');
});

test('candidateActionState gates Test Play, Promote, Re-run verify, and Remove per lifecycle state', () => {
  const failed = candidateActionState({ buildStatus: 'failed', playwrightStatus: 'not-run', artifactsAvailable: false });
  assert.deepEqual([failed.canTestPlay, failed.canPromote, failed.canVerify, failed.canRemove], [false, false, false, true]);

  const building = candidateActionState({ buildStatus: 'building', playwrightStatus: 'not-run' });
  assert.deepEqual([building.canTestPlay, building.canPromote, building.canRemove], [false, false, false]);

  const verifying = candidateActionState({ buildStatus: 'succeeded', playwrightStatus: 'running', artifactsAvailable: true });
  assert.equal(verifying.canTestPlay, true, 'Test Play available as soon as staged while verification runs');
  assert.equal(verifying.canPromote, false, 'Promote disabled until verification finishes');
  assert.equal(verifying.canVerify, false, 'Duplicate verification disabled while running');

  const passed = candidateActionState({ buildStatus: 'succeeded', playwrightStatus: 'passed', artifactsAvailable: true });
  assert.equal(passed.canPromote, true);
  assert.equal(passed.promoteNeedsWarning, false);

  const pwFailed = candidateActionState({ buildStatus: 'succeeded', playwrightStatus: 'failed', artifactsAvailable: true });
  assert.equal(pwFailed.canTestPlay, true);
  assert.equal(pwFailed.canPromote, true, 'Admin manual override allowed after verification failure');
  assert.equal(pwFailed.promoteNeedsWarning, true);
});

test('lane routing preview and promoteOnPass defaults follow locked policy', () => {
  assert.equal(laneDefaultForEngineVersion('7.4.6.123', true), 'py2-pyapp');
  assert.equal(laneDefaultForEngineVersion('8.4.0.999', true), 'py3-modern');
  assert.equal(laneDefaultForEngineVersion('7.4.6', false), 'py3-modern');
  assert.equal(laneHostRelease('py2-pyapp'), '7.6.3');
  assert.equal(laneHostRelease('py3-modern'), '8.5.2');
  assert.equal(laneHostRelease('py3-modern', '8.6.2'), '8.6.2');
  assert.equal(laneHostRelease('py2-pyapp', '8.6.2'), '7.6.3');
  assert.equal(laneBadgeInfo('py2-pyapp').label, 'Py2 Native Runtime');
  assert.equal(laneBadgeInfo('py3-modern').label, 'Modern Py3');

  assert.equal(defaultPromoteOnPass('auto', '', true), true);
  assert.equal(defaultPromoteOnPass('active', '', true), true);
  assert.equal(defaultPromoteOnPass('candidate', '', true), false);
  assert.equal(defaultPromoteOnPass('auto', 'py2-pyapp', true), false);
  assert.equal(defaultPromoteOnPass('auto', '', false), false);
});

test('Build Options and candidate cards expose lane preview, promoteOnPass, and evidence controls', () => {
  const modal = readFileSync(new URL('../src/components/GameDetailModal.jsx', import.meta.url), 'utf8');
  assert.match(modal, /data-testid="build-lane-preview"/);
  assert.match(modal, /data-testid="build-lane-select"/);
  assert.match(modal, /data-testid="build-promote-on-pass"/);
  assert.match(modal, /data-testid="build-lane-host-cache"/);
  assert.match(modal, /lane: laneOverride/);
  assert.match(modal, /promoteOnPass: effectivePromote/);

  const section = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  assert.match(section, /data-testid="candidate-lane-badge"/);
  assert.match(section, /data-testid="candidate-playwright-badge"/);
  assert.match(section, /data-testid="candidate-verify"/);
  assert.ok(section.includes('data-testid={`${testIdPrefix}-evidence-button`}'));
  assert.ok(section.includes('testIdPrefix="candidate"'));
  assert.match(section, /candidate-failure-summary/);
  assert.match(section, /saves do not carry over on promotion/);

  const player = readFileSync(new URL('../src/pages/Player.jsx', import.meta.url), 'utf8');
  assert.match(player, /activeWebOfflineSupported === false/);
});
