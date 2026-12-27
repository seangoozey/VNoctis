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
  await writeFile(join(builds, 'stray-artifact'), 'old');
  await scanGamesDirectory(games, prisma, { info() {}, warn() {} });

  await access(patchFile);
  await access(nativeStageFile);
  assert.equal(await prisma.gamePatch.count({ where: { gameId } }), 1);
  for (const directory of ['logs', '.vnm-staging', '.vnm-jobs', '.vnm-native-stage', '.vnm-native-bench']) await access(join(builds, directory));
  await assert.rejects(access(join(builds, 'orphaned-build')));
  await assert.rejects(access(join(builds, 'stray-artifact')));
});
