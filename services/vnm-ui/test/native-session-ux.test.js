import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('native screens use app ConfirmModal instead of window.confirm', () => {
  for (const file of [
    'src/pages/NativePlayerPage.jsx',
    'src/components/NativeSessionsPanel.jsx',
    'src/components/NativeBenchPanel.jsx',
  ]) {
    assert.doesNotMatch(source(file), /window\.confirm\(/, `${file} must not call window.confirm`);
    assert.match(source(file), /ConfirmModal/);
  }
  const modal = source('src/components/ConfirmModal.jsx');
  assert.match(modal, /data-testid="confirm-modal"/);
  assert.match(modal, /role="dialog"/);
  assert.match(modal, /e\.key === 'Escape'/);
});

test('End session stops in background and returns to Library immediately', () => {
  const page = source('src/pages/NativePlayerPage.jsx');
  const start = page.indexOf('const confirmEndSession = () => {');
  assert.ok(start >= 0, 'confirmEndSession handler exists');
  const body = page.slice(start, page.indexOf('const handleStartDefault'));
  // Stop request must not be awaited before navigate; navigation replaces history entry.
  assert.doesNotMatch(body, /await api\.post\(`\/native\/sessions\/\$\{sid\}\/stop`\); setStopped/);
  assert.match(body, /api\.post\(`\/native\/sessions\/\$\{sid\}\/stop`\)/);
  assert.match(body, /navigate\('\/', \{ replace: true \}\);/);
  assert.ok(body.indexOf("navigate('/', { replace: true })") < body.length, 'navigates immediately');
});

test('session termination and game-exit return player page to Library', () => {
  const page = source('src/pages/NativePlayerPage.jsx');
  assert.match(page, /s\.status === 'stopped' \|\| s\.status === 'exited'/);
  assert.match(page, /onGameExit=\{\(\) => navigate\('\/', \{ replace: true \}\)\}/);
  const player = source('src/components/NativePlayer.jsx');
  assert.match(player, /msg\.type === 'game-exit'/);
  assert.match(player, /onGameExitRef\.current\?\.\(msg\.code\)/);
});

test('GameDetailModal offers direct Resume when a running native session exists', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /s\.gameId === gameId && \(s\.status === 'running' \|\| s\.status === 'starting'\)/);
  assert.match(modal, /data-testid=\{activeNativeSession \? 'native-resume-btn' : 'native-launch-open'\}/);
  assert.match(modal, /\{activeNativeSession \? 'Resume' : 'Native'\}/);
  assert.match(modal, /data-testid=\{activeNativeSession \? 'native-resume-btn' : 'native-launch-open'\}[\s\S]{0,450}<svg className="w-4 h-4"/);
  assert.match(source('src/components/NativeLaunchModal.jsx'), /inline-flex items-center gap-2/);
  assert.match(modal, /navigate\(`\/play-native\/\$\{gameId\}\?session=\$\{activeNativeSession\.id\}`\)/);
});

test('launch modal and player surface runtime build progress and allow long cold builds', () => {
  const launch = source('src/components/NativeLaunchModal.jsx');
  assert.match(launch, /data-testid="native-start-progress"/);
  assert.match(launch, /ri === 'building' \|\| ri === 'pulling'/);
  assert.match(launch, /st\?\.runtimeImage\?\.status/);
  const player = source('src/components/NativePlayer.jsx');
  assert.match(player, /Date\.now\(\) \+ 900_000/);
  assert.match(player, /s\.status === 'stopped' \|\| s\.status === 'exited' \|\| s\.status === 'error'/);
  const page = source('src/pages/NativePlayerPage.jsx');
  assert.match(page, /runtimeImageStatus === 'building'/);
  assert.match(page, /Building native game runtime image on server/);
});
