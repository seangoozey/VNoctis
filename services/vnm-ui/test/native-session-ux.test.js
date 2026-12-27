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
  assert.match(page, /else setStopped\(true\);\s*\} else if \(s\.status === 'exited'\) setStopped\(true\);/);
  assert.match(page, /onGameExit=\{\(\) => navigate\('\/', \{ replace: true \}\)\}/);
  const player = source('src/components/NativePlayer.jsx');
  assert.match(player, /msg\.type === 'game-exit'/);
  assert.match(player, /onGameExitRef\.current\?\.\(msg\.code\)/);
});

test('GameDetailModal offers direct Resume when a running native session exists', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /s\.gameId === gameId && \(s\.status === 'running' \|\| s\.status === 'starting'\)/);
  assert.match(modal, /data-testid=\{activeNativeSession \? 'native-resume-btn' : 'native-launch-open'\}/);
  assert.match(modal, /\{activeNativeSession \? '▶ Resume' : '▶ Native'\}/);
  assert.match(source('src/components/Navbar.jsx'), /data-testid="navbar-native-link"[\s\S]{0,700}<svg className="h-4 w-4"[\s\S]{0,1200}strokeWidth=\{2\}/);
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

test('NativePlayer maps takeover/admin/idle close codes and control messages to session-ended callback', () => {
  const player = source('src/components/NativePlayer.jsx');
  assert.match(player, /ev\.code === 4420\) \{ notifyEnded\('takeover'\)/);
  assert.match(player, /ev\.code === 4423\) \{ notifyEnded\('admin'\)/);
  assert.match(player, /ev\.code === 4424\) \{ notifyEnded\('idle'\)/);
  assert.match(player, /ev\.code === 4425\) \{ notifyEnded\('user'\)/);
  assert.match(player, /msg\.type === 'session-takeover'/);
  assert.match(player, /msg\.type === 'session-ended'/);
  assert.match(player, /if \(dead \|\| endedNotified \|\| !pc\) return;/);
});

test('NativePlayerPage shows explicit takeover, admin-stop, idle-stop, and disabled screens', () => {
  const page = source('src/pages/NativePlayerPage.jsx');
  assert.match(page, /Session opened on another device/);
  assert.match(page, /Ended by administrator/);
  assert.match(page, /Ended after inactivity/);
  assert.match(page, /Native streaming is disabled for your account/);
  assert.match(page, /data-testid=\{endCopy\.testId\}/);
  assert.match(page, /data-testid="native-takeover-reconnect"/);
  assert.match(page, /onSessionEnded=\{handleSessionEnded\}/);
  // Generic disconnect banner is gated behind showPlayer, which requires !endReason and nativeAllowed.
  assert.match(page, /const showPlayer = session && !stopped && nativeAllowed && !endReason/);
  // Admin and idle stopReason from status poll surface specific cards instead of silent redirect.
  assert.match(page, /s\.stopReason === 'admin'\) setEndReason\('admin'\)/);
  assert.match(page, /s\.stopReason === 'idle'\) setEndReason\('idle'\)/);
});

test('Web/native capability and running tags only render for users with native permission', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  const card = source('src/components/GameCard.jsx');
  const library = source('src/pages/Library.jsx');
  assert.match(modal, /nativePermitted && game\?\.nativeCapable === true && !nativeOnly/);
  assert.match(modal, /data-testid="modal-native-capable-tag"/);
  assert.match(modal, /data-testid="modal-native-running-badge"/);
  assert.match(card, /nativeAllowed && \(nativeRunning \|\| nativeOnly \|\| game\.nativeCapable === true\)/);
  assert.match(card, /data-testid="card-native-running"/);
  assert.match(library, /Boolean\(d\?\.enabled && d\?\.nativeAllowed !== false\)/);
  assert.match(library, /nativeAllowed=\{nativeAllowed\} nativeRunning=\{runningNativeIds\.has\(game\.id\)\}/);
});
