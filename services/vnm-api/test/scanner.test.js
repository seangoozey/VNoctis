import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanGamesDirectory } from '../src/services/scanner.js';

test('startup orphan cleanup preserves installed patches and system directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-scanner-patches-'));
  const database = new DatabaseSync(join(root, 'test.db'));
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') database.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  database.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'test.db').replaceAll('\\', '/')}` } } });
  const previousStorage = process.env.WEB_BUILDS_PATH;
  const games = join(root, 'games'), builds = join(root, 'web-builds');
  process.env.WEB_BUILDS_PATH = builds;
  t.after(async () => {
    if (previousStorage === undefined) delete process.env.WEB_BUILDS_PATH;
    else process.env.WEB_BUILDS_PATH = previousStorage;
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const directoryName = 'source';
  const gameId = createHash('sha256').update(directoryName).digest('hex').slice(0, 32);
  const packageId = '00000000-0000-0000-0000-000000000000';
  const source = join(games, directoryName);
  await mkdir(join(source, 'game'), { recursive: true });
  await writeFile(join(source, 'game', 'script.rpy'), 'label start:\n    return');
  await prisma.game.create({ data: { id: gameId, directoryPath: source, directoryName, extractedTitle: 'Fixture' } });

  const text = 'label patched:\n    return';
  const patchFile = join(builds, '.vnm-patches', gameId, packageId, 'files', 'game', 'incest_patch.rpy');
  await mkdir(dirname(patchFile), { recursive: true });
  await writeFile(patchFile, text);
  await prisma.gamePatch.create({ data: { id: packageId, gameId, name: 'incest_patch.zip', position: 0,
    manifest: JSON.stringify({ files: [{ source: 'game/incest_patch.rpy', path: 'game/incest_patch.rpy', size: Buffer.byteLength(text), hash: createHash('sha256').update(text).digest('hex') }] }) } });

  const nativeStageFile = join(builds, '.vnm-native-stage', 'a1b2c3d4', 'files', 'game', 'mod.rpy');
  await mkdir(dirname(nativeStageFile), { recursive: true });
  await writeFile(nativeStageFile, text);

  for (const directory of ['logs', '.vnm-staging', '.vnm-jobs', '.vnm-native-bench', 'orphaned-build']) await mkdir(join(builds, directory), { recursive: true });
  await writeFile(join(builds, 'orphaned-build', '.vnm-build.json'), JSON.stringify({ version: 1, gameId: 'f'.repeat(32), source: 'builder' }));
  await writeFile(join(builds, 'stray-artifact'), 'old');
  const result = await scanGamesDirectory(games, prisma, { info() {}, warn() {} });

  await access(patchFile);
  await access(nativeStageFile);
  assert.equal(await prisma.gamePatch.count({ where: { gameId } }), 1);
  for (const directory of ['logs', '.vnm-staging', '.vnm-jobs', '.vnm-native-stage', '.vnm-native-bench']) await access(join(builds, directory));
  await assert.rejects(access(join(builds, 'orphaned-build')), 'marker-owned orphan directory is cleaned');
  await access(join(builds, 'stray-artifact'));
  assert.deepEqual(result.unmanaged, ['stray-artifact'], 'unmarked unmanaged entry is preserved and reported');
});

test('scanner marks sourceMissing without deleting rows, detects .rpa-only games, and guards empty mounts and ZIPs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-scanner-lifecycle-'));
  const database = new DatabaseSync(join(root, 'test.db'));
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') database.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  database.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'test.db').replaceAll('\\', '/')}` } } });
  const previousStorage = process.env.WEB_BUILDS_PATH;
  const games = join(root, 'games'), builds = join(root, 'web-builds');
  process.env.WEB_BUILDS_PATH = builds;
  t.after(async () => {
    if (previousStorage === undefined) delete process.env.WEB_BUILDS_PATH;
    else process.env.WEB_BUILDS_PATH = previousStorage;
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const mkGame = async (dirName) => {
    const p = join(games, dirName);
    await mkdir(join(p, 'game'), { recursive: true });
    return p;
  };
  const pA = await mkGame('GameA');
  await writeFile(join(pA, 'game', 'archive.rpa'), 'RPA-3.0 fake archive');
  const pB = await mkGame('GameB');
  await writeFile(join(pB, 'game', 'script.rpy'), 'label start:\n    return');
  // A stray prebuilt web ZIP inside a game folder must never be auto-imported.
  await writeFile(join(pB, 'web.zip'), 'not a real zip');

  const silent = { info() {}, warn() {} };
  const first = await scanGamesDirectory(games, prisma, silent);
  assert.equal(first.found, 2, '.rpa-only folder is a valid Ren\'Py project');
  assert.equal(first.imported, 0);
  assert.equal(await prisma.game.count(), 2);
  assert.ok((await prisma.game.findMany()).every((g) => !g.sourceMissing));

  const activeDir = join(builds, 'GameB');
  await mkdir(activeDir, { recursive: true });
  await writeFile(join(builds, 'GameB', 'index.html'), '<html><head></head></html>');
  await prisma.game.updateMany({ where: { directoryName: 'GameB' }, data: { buildStatus: 'built', webArtifactState: 'present', webBuildPath: '/web-builds/GameB' } });

  // Remove GameB's source folder: DB row, patch row, build files must survive.
  const gameB = await prisma.game.findFirstOrThrow({ where: { directoryName: 'GameB' } });
  await prisma.gamePatch.create({ data: { id: '11111111-1111-1111-1111-111111111111', gameId: gameB.id, name: 'p.zip', position: 0, manifest: '{"files":[]}' } });
  await rm(pB, { recursive: true, force: true });
  const second = await scanGamesDirectory(games, prisma, silent);
  assert.equal(second.removed, 1);
  const afterMissing = await prisma.game.findUnique({ where: { id: gameB.id } });
  assert.equal(afterMissing.sourceMissing, true);
  assert.equal(afterMissing.buildStatus, 'built');
  assert.equal(await prisma.gamePatch.count({ where: { gameId: gameB.id } }), 1);
  await access(join(builds, 'GameB', 'index.html'));

  // Restore GameB -> sourceMissing cleared.
  const restored = await mkGame('GameB');
  await writeFile(join(restored, 'game', 'script.rpy'), 'label start:\n    return');
  await scanGamesDirectory(games, prisma, silent);
  assert.equal((await prisma.game.findUnique({ where: { id: gameB.id } })).sourceMissing, false);

  // Empty mount guard: deleting all game folders must NOT mark everything missing.
  await rm(pA, { recursive: true, force: true });
  await rm(restored, { recursive: true, force: true });
  const guard = await scanGamesDirectory(games, prisma, silent);
  assert.equal(guard.skipped, true);
  assert.equal(guard.removed, 0);
  assert.ok((await prisma.game.findMany()).every((g) => !g.sourceMissing));

  // Completely unreadable games path also skips without deleting.
  const missing = await scanGamesDirectory(join(root, 'does-not-exist'), prisma, silent);
  assert.equal(missing.skipped, true);
  assert.equal(await prisma.game.count(), 2);
});

test('VNM_AUTO_DISCOVER_SOURCE_FOLDERS gates new folder adoption while still tracking existing games missing/present state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-scanner-autodisc-'));
  const database = new DatabaseSync(join(root, 'test.db'));
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') database.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  database.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'test.db').replaceAll('\\', '/')}` } } });
  const prevStorage = process.env.WEB_BUILDS_PATH;
  const prevDiscover = process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS;
  const games = join(root, 'games'), builds = join(root, 'web-builds');
  await mkdir(games, { recursive: true });
  await mkdir(builds, { recursive: true });
  process.env.WEB_BUILDS_PATH = builds;
  t.after(async () => {
    if (prevStorage === undefined) delete process.env.WEB_BUILDS_PATH; else process.env.WEB_BUILDS_PATH = prevStorage;
    if (prevDiscover === undefined) delete process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS; else process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS = prevDiscover;
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  async function makeGameFolder(name) {
    const dir = join(games, name);
    await mkdir(join(dir, 'game'), { recursive: true });
    await writeFile(join(dir, 'game', 'script.rpy'), 'label start:\n    return\n');
    return dir;
  }

  // 1. Default (unset): manual drop is auto-adopted.
  delete process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS;
  await makeGameFolder('DefaultDrop');
  await scanGamesDirectory(games, prisma, { info: () => {}, warn: () => {} });
  assert.equal(await prisma.game.count({ where: { directoryName: 'DefaultDrop' } }), 1);

  // 2. Flag false: manual drop NOT adopted, while existing registered game missing/present state still tracks.
  process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS = 'false';
  await makeGameFolder('StrictDrop');
  const defaultDir = join(games, 'DefaultDrop');
  await rm(defaultDir, { recursive: true, force: true });
  await scanGamesDirectory(games, prisma, { info: () => {}, warn: () => {} });
  assert.equal(await prisma.game.count({ where: { directoryName: 'StrictDrop' } }), 0, 'unregistered folder not created when flag is false');
  const existingGame = await prisma.game.findFirst({ where: { directoryName: 'DefaultDrop' } });
  assert.ok(existingGame, 'existing DB row never deleted');
  assert.equal(existingGame.sourceMissing, true, 'missing existing game still marked sourceMissing');

  await makeGameFolder('DefaultDrop');
  await scanGamesDirectory(games, prisma, { info: () => {}, warn: () => {} });
  const restored = await prisma.game.findUnique({ where: { id: existingGame.id } });
  assert.equal(restored.sourceMissing, false, 'reappearing registered game marked present even with auto-discover off');
});
