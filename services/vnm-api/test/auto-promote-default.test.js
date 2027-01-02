import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import buildRoutes from '../src/routes/build.js';
import internalRoutes from '../src/routes/internal.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import { writeBuildMarker } from '../src/services/buildArtifacts.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };

async function fixture(t, activePresent) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-ap-def-'));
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
  const prev = { WEB_BUILDS_PATH: process.env.WEB_BUILDS_PATH, WEB_PLAYWRIGHT_GATE: process.env.WEB_PLAYWRIGHT_GATE };
  process.env.WEB_BUILDS_PATH = builds;
  process.env.WEB_PLAYWRIGHT_GATE = 'true';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const u = new URL(String(input), 'http://x');
      const release = u.searchParams.get('targetRelease') || '8.5.2';
      return new Response(JSON.stringify({ gameVersion: '8.4.0', release, targetRelease: release, configuredVersion: '8.5.2', status: 'cached', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  };

  app.decorate('prisma', prisma);
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-role']) request.user = { role: request.headers['x-role'], userId: request.headers['x-user'] || 'admin-user' };
  });
  const runner = createJobRunner(app, { storage: join(root, 'imports'), logs: join(root, 'logs') });
  runner.wake = () => {};
  app.decorate('jobRunner', runner);
  await app.register(buildRoutes, { prefix: '/api/v1' });
  await app.register(internalRoutes, { prefix: '/api/v1' });
  await app.ready();

  t.after(async () => {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await runner.stop();
    await app.close();
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const id = 'f'.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: activePresent ? 'built' : 'not_built', webArtifactState: activePresent ? 'present' : 'none',
    webBuildPath: activePresent ? `/web-builds/GameDir` : null, webBuildDirName: activePresent ? 'GameDir' : null,
    builtAt: activePresent ? new Date('2026-12-01T00:00:00Z') : null, builtSdkTarget: activePresent ? '8.5.2' : null,
    activeBuildJobId: activePresent ? 'prev-job' : null, launchMode: 'auto',
  } });
  if (activePresent) {
    await mkdir(join(builds, 'GameDir'), { recursive: true });
    await writeFile(join(builds, 'GameDir', 'index.html'), 'OLD_ACTIVE');
    await writeBuildMarker(join(builds, 'GameDir'), { gameId: id, jobId: 'prev-job', sdkTarget: '8.5.2' });
  }
  return { app, prisma, builds, gameId: id };
}

test('auto-promote defaults to off over existing active build and on when no active build exists', async t => {
  // 1. Active present: build + Playwright pass keeps candidate unpromoted by default.
  const a = await fixture(t, true);
  const qa = await a.app.inject({ method: 'POST', url: `/api/v1/build/${a.gameId}`, headers: admin, payload: { slot: 'auto' } });
  assert.equal(qa.statusCode, 202, qa.body);
  assert.equal(qa.json().promoteOnPass, false);
  const { jobId: ja, candidateId: ca } = qa.json();
  const dirA = join(a.builds, '.vnm-candidates', a.gameId, ca);
  await mkdir(dirA, { recursive: true });
  await writeFile(join(dirA, 'index.html'), 'NEW_VERIFIED_CANDIDATE');
  await writeBuildMarker(dirA, { gameId: a.gameId, jobId: ja, sdkTarget: '8.5.2', candidateId: ca });
  await a.app.inject({ method: 'POST', url: `/api/v1/internal/build/${ja}/status`, payload: { status: 'done', lane: 'py3-modern', playwrightStatus: 'passed', playwrightSummary: { status: 'passed' } } });
  assert.equal((await a.prisma.game.findUnique({ where: { id: a.gameId } })).activeBuildJobId, 'prev-job', 'existing active build preserved by default');
  assert.equal(await readFile(join(a.builds, 'GameDir', 'index.html'), 'utf8'), 'OLD_ACTIVE');
  assert.equal(await readFile(join(dirA, 'index.html'), 'utf8'), 'NEW_VERIFIED_CANDIDATE');

  // 2. No active build present: default promotes on double pass.
  const b = await fixture(t, false);
  const qb = await b.app.inject({ method: 'POST', url: `/api/v1/build/${b.gameId}`, headers: admin, payload: { slot: 'auto' } });
  assert.equal(qb.statusCode, 202, qb.body);
  assert.equal(qb.json().promoteOnPass, true);
  const { jobId: jb, candidateId: cb } = qb.json();
  const dirB = join(b.builds, '.vnm-candidates', b.gameId, cb);
  await mkdir(dirB, { recursive: true });
  await writeFile(join(dirB, 'index.html'), 'FIRST_WEB_BUILD');
  await writeBuildMarker(dirB, { gameId: b.gameId, jobId: jb, sdkTarget: '8.5.2', candidateId: cb });
  await b.app.inject({ method: 'POST', url: `/api/v1/internal/build/${jb}/status`, payload: { status: 'done', lane: 'py3-modern', playwrightStatus: 'passed', playwrightSummary: { status: 'passed' } } });
  assert.equal((await b.prisma.game.findUnique({ where: { id: b.gameId } })).activeBuildJobId, jb);
  assert.equal(await readFile(join(b.builds, 'GameDir', 'index.html'), 'utf8'), 'FIRST_WEB_BUILD');
});
