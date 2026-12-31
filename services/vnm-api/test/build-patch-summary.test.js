import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import libraryRoutes from '../src/routes/library.js';
import { patchSummaryFromWorkInput, serializeCandidate } from '../src/services/buildArtifacts.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };

test('patchSummaryFromWorkInput distinguishes patched, unpatched and unknown inputs', () => {
  assert.equal(patchSummaryFromWorkInput(null), null);
  assert.equal(patchSummaryFromWorkInput({}), null);
  assert.deepEqual(patchSummaryFromWorkInput({ usePatches: false, patches: [{ name: 'X' }], patchRevision: 2 }), {
    patched: false, count: 0, names: [], revision: 2,
  });
  assert.deepEqual(patchSummaryFromWorkInput({ patches: [{ name: 'A' }, { name: 'B' }], patchRevision: 5 }), {
    patched: true, count: 2, names: ['A', 'B'], revision: 5,
  });
  assert.equal(patchSummaryFromWorkInput({ patches: [], patchRevision: 0 }).patched, false);
  assert.equal(serializeCandidate({ id: 'c', patches: { patched: true, count: 1, names: ['A'] } }).patches.patched, true);
});

test('game detail exposes per-build patch summaries and promotion persists them in marker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-patch-summary-'));
  const games = join(root, 'games'), builds = join(root, 'web-builds');
  await mkdir(games, { recursive: true });
  await mkdir(builds, { recursive: true });
  const database = new DatabaseSync(join(root, 'test.db'));
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') database.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  try {
    database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  } catch { /* already present */ }
  database.close();
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'test.db').replaceAll('\\', '/')}` } } });
  const app = Fastify({ logger: false });
  const prevBuilds = process.env.WEB_BUILDS_PATH, prevGames = process.env.GAMES_PATH;
  process.env.WEB_BUILDS_PATH = builds;
  process.env.GAMES_PATH = games;
  app.decorate('prisma', prisma);
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-role']) request.user = { role: request.headers['x-role'], userId: 'admin-user' };
  });
  await app.register(libraryRoutes, { prefix: '/api/v1' });
  await app.ready();

  t.after(async () => {
    if (prevBuilds === undefined) delete process.env.WEB_BUILDS_PATH; else process.env.WEB_BUILDS_PATH = prevBuilds;
    if (prevGames === undefined) delete process.env.GAMES_PATH; else process.env.GAMES_PATH = prevGames;
    await app.close();
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const gameId = 'b'.repeat(32);
  await prisma.game.create({ data: {
    id: gameId, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'built', webArtifactState: 'present', webBuildPath: '/web-builds/GameDir', webBuildDirName: 'GameDir',
  } });

  const specs = [
    { cid: randomUUID(), jobId: 'job-patched-1', input: { usePatches: true, patchRevision: 3, patches: [{ id: 'p1', name: 'AlphaPatch', files: ['game/a.rpy'] }, { id: 'p2', name: 'BetaPatch', files: ['game/b.rpy'] }] } },
    { cid: randomUUID(), jobId: 'job-unpatched-2', input: { usePatches: false, patchRevision: 4, patches: [] } },
  ];
  for (const s of specs) {
    await prisma.workJob.create({ data: { id: s.jobId, kind: 'build', gameId, title: 'Build', input: JSON.stringify(s.input), status: 'succeeded' } });
    const dirName = `.vnm-candidates/${gameId}/${s.cid}`;
    await mkdir(join(builds, dirName), { recursive: true });
    await writeFile(join(builds, dirName, 'index.html'), `<html>${s.cid}</html>`);
    await prisma.webBuildCandidate.create({ data: { id: s.cid, gameId, dirName, jobId: s.jobId, buildStatus: 'succeeded', playwrightStatus: 'passed' } });
  }

  let detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  const byId = new Map(detail.candidates.map(c => [c.id, c]));
  assert.equal(byId.get(specs[0].cid).patches.patched, true);
  assert.deepEqual(byId.get(specs[0].cid).patches.names, ['AlphaPatch', 'BetaPatch']);
  assert.equal(byId.get(specs[1].cid).patches.patched, false);
  assert.equal(detail.activeWebPatches, null, 'active build without job/marker record has unknown patches');

  const promote = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${specs[0].cid}/promote`, headers: admin });
  assert.equal(promote.statusCode, 200, promote.body);

  detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  assert.equal(detail.activeWebPatches?.patched, true);
  assert.deepEqual(detail.activeWebPatches?.names, ['AlphaPatch', 'BetaPatch']);
  const marker = JSON.parse(await readFile(join(builds, detail.webBuildDirName, '.vnm-build.json'), 'utf8'));
  assert.equal(marker.patches?.patched, true);
  assert.deepEqual(marker.patches?.names, ['AlphaPatch', 'BetaPatch']);
});
