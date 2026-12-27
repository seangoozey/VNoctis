import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migratePatchStorage } from '../src/services/patchStorageMigration.js';
import { patchStorage, legacyPatchStorage } from '../src/services/patches.js';

const gameId = 'c'.repeat(32), pkgId = '11111111-1111-1111-1111-111111111111';

function withEnv(t, root) {
  const prevWeb = process.env.WEB_BUILDS_PATH, prevPatch = process.env.PATCH_STORAGE_PATH;
  process.env.WEB_BUILDS_PATH = join(root, 'web-builds');
  process.env.PATCH_STORAGE_PATH = join(root, 'patches-store');
  t.after(() => {
    if (prevWeb === undefined) delete process.env.WEB_BUILDS_PATH; else process.env.WEB_BUILDS_PATH = prevWeb;
    if (prevPatch === undefined) delete process.env.PATCH_STORAGE_PATH; else process.env.PATCH_STORAGE_PATH = prevPatch;
  });
}

async function seedLegacyPackage(root, { corrupt = false } = {}) {
  const pkgDir = join(legacyPatchStorage(), gameId, pkgId);
  await mkdir(join(pkgDir, 'files', 'game'), { recursive: true });
  const bytes = Buffer.from('label update:\n    return\n');
  await writeFile(join(pkgDir, 'files', 'game', 'mod.rpy'), corrupt ? Buffer.from('corrupted') : bytes);
  const meta = { name: 'mod.zip', files: [{ source: 'game/mod.rpy', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') }] };
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify(meta));
  const dbFiles = [{ source: 'game/mod.rpy', path: 'game/mod.rpy', size: meta.files[0].size, hash: meta.files[0].hash }];
  return { pkgDir, dbManifest: JSON.stringify({ files: dbFiles }) };
}

test('verified patch storage migration moves packages and removes legacy dir only after hash verification', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-patch-mig-'));
  withEnv(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const { pkgDir, dbManifest } = await seedLegacyPackage(root);
  let removed = false;
  const prisma = { gamePatch: { findMany: async () => [{ id: pkgId, gameId, manifest: dbManifest }] } };

  assert.equal(patchStorage(), join(root, 'patches-store'));
  const result = await migratePatchStorage(prisma, { info() {} });
  assert.equal(result.migrated, true);
  assert.equal(result.verifiedPatches, 1);

  await assert.rejects(stat(legacyPatchStorage()), 'legacy .vnm-patches removed after verification');
  const moved = await readFile(join(patchStorage(), gameId, pkgId, 'files', 'game', 'mod.rpy'), 'utf8');
  assert.match(moved, /label update/);
  assert.equal(await readFile(join(pkgDir, 'files', 'game', 'mod.rpy'), 'utf8').catch(() => null), null);

  // Idempotent second run when legacy dir is gone
  const second = await migratePatchStorage(prisma, { info() {} });
  assert.equal(second.migrated, false);
  assert.ok(removed === false);
});

test('corrupt or missing patch file blocks migration and leaves legacy storage untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-patch-mig-bad-'));
  withEnv(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  await seedLegacyPackage(root, { corrupt: true });
  const prisma = { gamePatch: { findMany: async () => [{ id: pkgId, gameId, manifest: (await import('node:fs')).readFileSync(join(legacyPatchStorage(), gameId, pkgId, 'package.json'), 'utf8').replace('"source":', '"source":') }] } };
  const meta = JSON.parse(await readFile(join(legacyPatchStorage(), gameId, pkgId, 'package.json'), 'utf8'));
  prisma.gamePatch.findMany = async () => [{ id: pkgId, gameId, manifest: JSON.stringify({ files: [{ source: 'game/mod.rpy', path: 'game/mod.rpy', size: 28, hash: meta.files[0].hash }] }) }];

  await assert.rejects(migratePatchStorage(prisma, { info() {} }), /verification failed/);
  assert.ok(await stat(join(legacyPatchStorage(), gameId, pkgId, 'files', 'game', 'mod.rpy')).catch(() => null), 'legacy file preserved on verification failure');
});

test('patchStorage defaults to legacy path when PATCH_STORAGE_PATH is unset', (t) => {
  const prevWeb = process.env.WEB_BUILDS_PATH, prevPatch = process.env.PATCH_STORAGE_PATH;
  process.env.WEB_BUILDS_PATH = '/tmp/wb-test';
  delete process.env.PATCH_STORAGE_PATH;
  t.after(() => {
    if (prevWeb === undefined) delete process.env.WEB_BUILDS_PATH; else process.env.WEB_BUILDS_PATH = prevWeb;
    if (prevPatch !== undefined) process.env.PATCH_STORAGE_PATH = prevPatch;
  });
  assert.equal(patchStorage(), legacyPatchStorage());
  assert.equal(patchStorage(), join('/tmp/wb-test', '.vnm-patches'));
});
