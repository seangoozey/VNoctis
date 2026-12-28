import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '../src/hooks/useApi.js';

test('api wrapper prefers specific body.message over generic Fastify body.error (e.g. Conflict)', async () => {
  const prevFetch = globalThis.fetch;
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, removeItem: () => {}, setItem: () => {} };
  const respond = (status, body) => {
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    respond(409, { statusCode: 409, error: 'Conflict', message: 'Patch "Main Mod" is missing its uploaded file "game/x.rpy". Remove and re-upload this patch, or disable it before building.' });
    await assert.rejects(api.post('/build/abc'), err => {
      assert.equal(err.status, 409);
      assert.match(err.message, /Main Mod.*missing.*disable it/);
      assert.notEqual(err.message, 'Conflict');
      return true;
    });

    respond(409, { code: 'PATCH_FILE_MISSING', message: 'Patch "Main Mod" is missing its uploaded file "game/x.rpy".' });
    await assert.rejects(api.post('/build/abc'), err => {
      assert.equal(err.code, 'PATCH_FILE_MISSING');
      assert.match(err.message, /missing its uploaded file/);
      return true;
    });

    // Fallback when only `error` exists.
    respond(409, { error: 'Conflict' });
    await assert.rejects(api.post('/build/abc'), err => err.message === 'Conflict');

    respond(409, { code: 'BUILD_IN_PROGRESS', message: 'A web build for this game is already queued or running. Cancel it from Jobs or wait for it to finish.' });
    await assert.rejects(api.post('/build/abc'), err => {
      assert.equal(err.code, 'BUILD_IN_PROGRESS');
      assert.match(err.message, /already queued or running/);
      return true;
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('GameDetailModal keeps Build Options open with inline error instead of fatal modal Failed to load state', () => {
  const modal = readFileSync(new URL('../src/components/GameDetailModal.jsx', import.meta.url), 'utf8');
  const confirmBlock = modal.match(/const handleConfirmBuild = useCallback\(async \(\) => \{([\s\S]*?)\n  \}, \[/);
  assert.ok(confirmBlock, 'handleConfirmBuild found');
  assert.doesNotMatch(confirmBlock[1], /\bsetError\(/, 'build queue failure must not call fatal modal setError');
  assert.match(confirmBlock[1], /setBuildError\(\{ message:/);
  assert.match(modal, /data-testid="build-options-error"/);
  assert.match(modal, /data-testid="build-error-disable-patches"/);
  assert.match(modal, /\{buildSubmitting \? 'Queueing…' : '🔨 Start Build'\}/);
});

test('Build start handler uses synchronous ref lock to prevent same-tick double-submit 202+409 pair', () => {
  const modal = readFileSync(new URL('../src/components/GameDetailModal.jsx', import.meta.url), 'utf8');
  const block = modal.match(/const handleConfirmBuild = useCallback\(async \(\) => \{([\s\S]*?)\n  \}, \[/);
  assert.ok(block);
  assert.match(block[1], /if \(buildTriggered \|\| buildSubmittingRef\.current\) return;/);
  assert.match(block[1], /buildSubmittingRef\.current = true;/);
  assert.match(block[1], /buildSubmittingRef\.current = false;/);
});
