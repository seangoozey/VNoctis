import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectWebBuilds } from '../src/lib/webBuilds.js';

test('collectWebBuilds lists active first with its own jobId and SDK, then every retained build with SDK labels', () => {
  const game = {
    buildStatus: 'built',
    webArtifactState: 'present',
    webBuildDirName: 'game-dir',
    webBuildPath: '/web-builds/game-dir',
    builtSdkTarget: '7.6.3',
    builtAt: '2026-12-27T10:00:00.000Z',
    activeBuildJobId: 'job-promoted',
    buildJobId: 'job-older-failed',
    buildSource: 'builder',
    candidates: [
      { id: 'c1', dirName: '.vnm-candidates/g/c1', webBuildPath: '/web-builds/.vnm-candidates/g/c1', jobId: 'job-c1', sdkTarget: '7.4.11', builtAt: '2026-12-27T09:00:00.000Z', sizeBytes: '2048', verdict: 'working' },
      { id: 'c2', dirName: '.vnm-candidates/g/c2', webBuildPath: '/web-builds/.vnm-candidates/g/c2', jobId: 'job-c2', sdkTarget: '8.5.2', builtAt: '2026-12-26T09:00:00.000Z', sizeBytes: null, verdict: null },
    ],
  };
  const builds = collectWebBuilds(game);
  assert.equal(builds.length, 3);
  assert.equal(builds[0].isActive, true);
  assert.equal(builds[0].jobId, 'job-promoted', 'active card links to the job that produced these files, not latest job');
  assert.equal(builds[0].sdkLabel, 'SDK 7.6.3');
  assert.deepEqual(builds.slice(1).map(b => [b.candidateId, b.sdkLabel, b.sizeBytes, b.verdict]), [
    ['c1', 'SDK 7.4.11', 2048, 'working'],
    ['c2', 'SDK 8.5.2', null, 'untested'],
  ]);
});

test('collectWebBuilds keeps other builds listed even when active files were removed, and falls back to webBuildPath dir', () => {
  const removed = {
    buildStatus: 'built',
    webArtifactState: 'deleted',
    webBuildPath: '/web-builds/game-dir',
    directoryName: 'game-dir',
    candidates: [{ id: 'c1', sdkTarget: '7.6.3', webBuildPath: '/web-builds/.vnm-candidates/g/c1' }],
  };
  assert.equal(collectWebBuilds({ ...removed, webArtifactState: 'present' })[0].webBuildPath, '/web-builds/game-dir');
  const builds = collectWebBuilds(removed);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].isActive, false);
  assert.equal(builds[0].sdkLabel, 'SDK 7.6.3');

  const prebuilt = collectWebBuilds({ buildStatus: 'built', webArtifactState: 'present', buildSource: 'prebuilt-zip', webBuildPath: '/web-builds/z', builtAt: '2026-12-20' });
  assert.equal(prebuilt[0].sdkLabel, 'Prebuilt ZIP (SDK not recorded)');
});

test('BuildLog UI supports full-line viewing and collapsed progress groups', () => {
  const logPage = readFileSync(new URL('../src/pages/BuildLog.jsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useBuildLog.js', import.meta.url), 'utf8');
  assert.match(hook, /MAX_RETAINED_LOG_LINES/);
  assert.match(logPage, /groupLogLines/);
  assert.match(logPage, /log-show-all-toggle/);
  assert.match(logPage, /<details/);
  assert.doesNotMatch(logPage, /<details open/);
});

test('GameSdkStatus exposes downloaded SDK dropdown with Recommended and Target and no 7.6.3 text preset', () => {
  const sdkStatus = readFileSync(new URL('../src/components/GameSdkStatus.jsx', import.meta.url), 'utf8');
  assert.match(sdkStatus, /sdk-target-select/);
  assert.match(sdkStatus, /buildSdkTargetChoices/);
  assert.match(sdkStatus, /api\.get\('\/sdk'/);
  assert.doesNotMatch(sdkStatus, /sdk-target-763/);
  assert.doesNotMatch(sdkStatus, /sdk-target-input/);
});
