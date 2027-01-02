import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildFolderSelection, normalizeRelativePath, uploadFolderToServer } from '../src/utils/folderUpload.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('buildFolderSelection normalizes paths, derives root folder and byte totals', () => {
  assert.equal(normalizeRelativePath('/MyGame\\game/script.rpy'), 'MyGame/game/script.rpy');
  const files = [
    { name: 'script.rpy', size: 10, webkitRelativePath: 'MyGame/game/script.rpy' },
    { name: 'options.rpy', size: 25, webkitRelativePath: 'MyGame/game/options.rpy' },
  ];
  const sel = buildFolderSelection(files);
  assert.equal(sel.rootName, 'MyGame');
  assert.equal(sel.entries.length, 2);
  assert.equal(sel.totalBytes, 35);
  assert.equal(sel.entries[0].relPath, 'MyGame/game/script.rpy');

  // Dropped entries shape ({ file, fullPath }) also supported.
  const fromDrop = buildFolderSelection([
    { file: { size: 5 }, fullPath: '/DroppedGame/game/init.rpy' },
    { file: { size: 7 }, fullPath: '/DroppedGame/game/../escape.rpy' },
  ]);
  assert.equal(fromDrop.rootName, 'DroppedGame');
  assert.equal(fromDrop.entries.length, 1, 'paths with .. segments excluded');
  assert.equal(fromDrop.totalBytes, 5);
});

test('uploadFolderToServer batches encoded relative filenames and posts completion once', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    const body = opts.method === 'DELETE' ? {} : { ok: true, ...(String(url).endsWith('/complete') ? { jobId: 'job-123', status: 'queued' } : { filesWritten: 1 }) };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    globalThis.localStorage = { getItem: () => 'tok', removeItem() {} };
    const entries = Array.from({ length: 5 }, (_, i) => ({ file: new Blob(['abc']), relPath: `Root/game/f${i}.txt` }));
    const progress = [];
    const result = await uploadFolderToServer({ entries, rootName: 'Root', uploadId: '123e4567-e89b-12d3-a456-426614174000', batchSize: 2, onProgress: p => progress.push(p.sentFiles) });
    assert.equal(result.jobId, 'job-123');
    assert.deepEqual(progress, [2, 4, 5]);
    assert.equal(calls.length, 4, '3 batches + 1 completion call');
    assert.equal(calls[3].opts.method, 'POST');
    assert.match(String(calls[3].url), /\/library\/import-folder\/123e4567-e89b-12d3-a456-426614174000\/complete$/);
    // Verify first batch encodes '/' as %2F in multipart filenames.
    const formData = calls[0].opts.body;
    const values = formData.getAll('files');
    assert.equal(values.length, 2);
    assert.match(values[0].name, /%2F/);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.localStorage;
  }
});

test('UI contracts for candidate test-play, artifact manager, and folder import wiring', () => {
  const player = source('src/pages/Player.jsx');
  assert.match(player, /searchParams\.get\('candidate'\)/);
  assert.match(player, /data-testid="candidate-test-banner"/);
  assert.match(player, /candidate\.webBuildPath \+ '\/index\.html'/);
  assert.ok(player.indexOf('if (isCandidateMode) {') < player.indexOf('prepareGameCache(game)'), 'candidate branch runs before prepareGameCache');

  const useBuild = source('src/hooks/useBuildStatus.js');
  assert.match(useBuild, /slot: 'active'/);
  assert.match(useBuild, /webArtifactState !== 'present'/);

  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /data-testid="mode-switch-artifact-prompt"/);
  assert.match(modal, /data-testid="mode-prompt-keep"/);
  assert.match(modal, /data-testid="mode-prompt-remove"/);
  assert.match(modal, /data-testid="mode-prompt-abandon"/);
  assert.match(modal, /data-testid="build-slot-select"/);
  assert.match(modal, /onChange=\{handleCompressionChange\}/);

  const importModal = source('src/components/ImportGameModal.jsx');
  assert.match(importModal, /data-testid="import-folder-tab"/);
  assert.match(importModal, /data-testid="import-folder-input"/);
  assert.match(importModal, /uploadFolderToServer/);
});

test('modal focus stability, Build… replacement of Build & Play, and log polling abort guards', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.doesNotMatch(modal, /Build & Play/);
  assert.match(modal, /🔨 Build…/);
  assert.match(modal, /onClick=\{!isBuilt && isAdmin \? handleBuild : handlePlay\}/);
  assert.match(modal, /onCloseRef\.current\?\.\(\)/);
  assert.match(modal, /\}, \[showSaveHistory, showPatches, showNativeLaunch, showBuildOptions\]\);/);
  assert.doesNotMatch(modal, /\[onClose, showSaveHistory/);

  const library = source('src/pages/Library.jsx');
  assert.match(library, /const handleModalClose = useCallback\(/);
  assert.match(library, /setRunningNativeIds\(prev =>/);

  const player = source('src/pages/Player.jsx');
  assert.match(player, /<BuildProgress\s+gameId=\{gameId\}/);

  const logHook = source('src/hooks/useBuildLog.js');
  assert.doesNotMatch(logHook, /\bpoll\(\);/);
  assert.match(logHook, /controller\.signal\.aborted/);
});
