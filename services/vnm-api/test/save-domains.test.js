import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import savesRoutes from '../src/routes/saves.js';

const snapshot = (text = 'progress') => ({ version: 1, files: [
  { path: 'cult/1-1-LT1.save', mtime: 1700000000, data: Buffer.from(text).toString('base64') },
  { path: 'cult/persistent', mtime: 1700000001, data: 'AA==' },
] });

test('non-default save domains use isolated sidecar snapshots and leave legacy tables untouched', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vnm-save-domain-test-'));
  const dbPath = join(root, 'test.db');
  const database = new DatabaseSync(dbPath);
  const migrationsDir = join('prisma', 'migrations');
  for (const name of readdirSync(migrationsDir).filter(n => n !== 'migration_lock.toml').sort()) {
    database.exec(readFileSync(join(migrationsDir, name, 'migration.sql'), 'utf8'));
  }
  try {
    database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  } catch { /* columns already present in baseline */ }
  database.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });
  const app = Fastify({ logger: false });
  app.decorate('prisma', prisma);
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.authorization !== 'A') return reply.code(401).send({});
    request.user = { userId: 'A', role: 'user' };
  });
  await app.register(savesRoutes, { prefix: '/api/v1' });
  await app.ready();

  t.after(async () => {
    await app.close();
    await prisma.$disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  await prisma.user.create({ data: { id: 'A', username: 'A', passwordHash: 'unused' } });
  await prisma.$executeRawUnsafe('INSERT INTO Game (id,directoryPath,directoryName,extractedTitle,updatedAt,builtAt) VALUES (?,?,?,?,?,?)',
    'X', '/games/x', 'x', 'X Game', new Date(), new Date('2026-12-01T00:00:00.000Z'));

  const headers = { authorization: 'A' };
  const get = (suffix = '', domain = null) => app.inject({ method: 'GET',
    url: `/api/v1/games/X/saves${suffix}${domain ? `${suffix ? '&' : '?'}saveDomain=${domain}` : ''}`, headers });
  const put = (payload, domain = null) => app.inject({ method: 'PUT',
    url: `/api/v1/games/X/saves${domain ? `?saveDomain=${domain}` : ''}`, headers, payload });

  // Legacy default domain writes SaveSyncState and leaves sidecar empty.
  const legacyPut = await put({ revision: 0, uploadId: 'legacy-1', snapshot: snapshot('default save') });
  assert.equal(legacyPut.statusCode, 200, legacyPut.body);
  assert.equal(await prisma.saveSyncState.count({ where: { userId: 'A', gameId: 'X' } }), 1);
  assert.equal(await prisma.saveDomainSnapshot.count(), 0);

  // Mismatched buildVersion still 409s on default, never blocks a py2 domain directory.
  const legacyDir = await app.inject({ method: 'POST', url: '/api/v1/games/X/saves/directory', headers,
    payload: { directory: 'OldDir', buildVersion: '1999-01-01T00:00:00.000Z' } });
  assert.equal(legacyDir.statusCode, 409);
  assert.equal(legacyDir.json().code, 'SAVE_BUILD_CHANGED');

  const py2Dir = await app.inject({ method: 'POST', url: '/api/v1/games/X/saves/directory?saveDomain=py2', headers,
    payload: { directory: 'Py2GameDir', buildVersion: '1999-01-01T00:00:00.000Z' } });
  assert.equal(py2Dir.statusCode, 200, py2Dir.body);
  assert.deepEqual(py2Dir.json(), { directory: 'Py2GameDir' });

  // py2 full snapshot upload + revision rules.
  const py2Put1 = await put({ revision: 0, uploadId: 'py2-u1', snapshot: snapshot('py2 save 1') }, 'py2');
  assert.equal(py2Put1.statusCode, 200, py2Put1.body);
  assert.equal(py2Put1.json().revision, 1);
  assert.equal(py2Put1.json().disposition, 'current');

  const py2Get = await get('', 'py2');
  assert.equal(py2Get.statusCode, 200);
  const py2Body = py2Get.json();
  assert.equal(py2Body.revision, 1);
  assert.deepEqual(py2Body.snapshot, snapshot('py2 save 1'));
  assert.equal(py2Body.deltaUploads, false);
  assert.equal(py2Body.referenceUploads, false);
  assert.equal(py2Body.fileDownloads, false);
  assert.equal(py2Body.saveDirectory, 'Py2GameDir');
  assert.equal(py2Body.saveBuildVersion, null);
  assert.equal(py2Body.saveDomain, 'py2');

  // Directory update does not clobber saved snapshot on sidecar upsert.
  const py2GetAck = await get('?uploadId=py2-u1', 'py2');
  assert.equal(py2GetAck.json().acknowledgement?.revision, 1);

  // Idempotent retry with same uploadId and same payload at original base revision.
  const py2Retry = await put({ revision: 0, uploadId: 'py2-u1', snapshot: snapshot('py2 save 1') }, 'py2');
  assert.equal(py2Retry.statusCode, 200, py2Retry.body);
  assert.equal(py2Retry.json().revision, 1);

  // Delta and fileSnapshot are refused with SAVE_BASE_CHANGED so client sends full snapshot.
  const py2Delta = await put({ revision: 1, uploadId: 'py2-delta', delta: { version: 1, files: [], deleted: [] } }, 'py2');
  assert.equal(py2Delta.statusCode, 409);
  assert.equal(py2Delta.json().code, 'SAVE_BASE_CHANGED');

  // Stale base revision is rejected without bumping revision or overwriting data.
  const stale = await put({ revision: 0, uploadId: 'py2-stale', snapshot: snapshot('stale overwrite') }, 'py2');
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'SAVE_BASE_CHANGED');
  assert.deepEqual((await get('', 'py2')).json().snapshot, snapshot('py2 save 1'));

  // Correct next revision advances.
  const py2Put2 = await put({ revision: 1, uploadId: 'py2-u2', snapshot: snapshot('py2 save 2') }, 'py2');
  assert.equal(py2Put2.statusCode, 200);
  assert.equal(py2Put2.json().revision, 2);

  // Legacy default snapshot is untouched by all py2 traffic.
  const legacyGet = await get();
  assert.equal(legacyGet.json().revision, 1);
  assert.deepEqual(legacyGet.json().snapshot, snapshot('default save'));

  // Candidate sandbox domain and another sandbox are mutually isolated.
  const candA = 'cand-0123456789ab', candB = 'cand-fedcba987654';
  assert.equal((await get('', candA)).json().revision, 0);
  assert.equal((await get('', candA)).json().snapshot, null);
  const candPut = await put({ revision: 0, uploadId: 'cand-a-1', snapshot: snapshot('cand A') }, candA);
  assert.equal(candPut.statusCode, 200);
  assert.equal((await get('', candA)).json().revision, 1);
  assert.equal((await get('', candB)).json().revision, 0);
  assert.equal((await get('', 'py2')).json().revision, 2);

  // Invalid domain strings rejected; alternate-domain history operations blocked.
  assert.equal((await get('', 'evil')).statusCode, 400);
  assert.equal((await get('', '../x')).statusCode, 400);
  const history = await app.inject({ method: 'GET', url: '/api/v1/games/X/saves/history?saveDomain=py2', headers });
  assert.equal(history.statusCode, 400);
  assert.equal(history.json().code, 'SAVE_DOMAIN_UNSUPPORTED');

  // Sidecar rows never appear in legacy tables; cascade clean with user delete.
  assert.equal(await prisma.saveSyncState.count({ where: { userId: 'A', gameId: 'X' } }), 1);
  assert.equal(await prisma.saveDomainSnapshot.count(), 2);
  await prisma.user.delete({ where: { id: 'A' } });
  assert.equal(await prisma.saveDomainSnapshot.count(), 0);
});
