import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import buildRoutes from '../src/routes/build.js';
import internalRoutes from '../src/routes/internal.js';
import libraryRoutes from '../src/routes/library.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import { reconcileCandidatePromotions } from '../src/services/candidateVerification.js';
import { writeBuildMarker } from '../src/services/buildArtifacts.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-promo-slot-'));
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
  const prev = {
    WEB_BUILDS_PATH: process.env.WEB_BUILDS_PATH, WEB_PLAYWRIGHT_GATE: process.env.WEB_PLAYWRIGHT_GATE,
    WEB_PLUGIN_REGISTRY: process.env.WEB_PLUGIN_REGISTRY, WEB_TEMPLATE_SHELL_HOOKS: process.env.WEB_TEMPLATE_SHELL_HOOKS,
  };
  process.env.WEB_BUILDS_PATH = builds;
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  process.env.WEB_PLUGIN_REGISTRY = 'true';
  process.env.WEB_TEMPLATE_SHELL_HOOKS = 'true';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const u = new URL(String(input), 'http://x');
      const release = u.searchParams.get('targetRelease') || '7.6.3';
      return new Response(JSON.stringify({ gameVersion: '7.4.6', release, targetRelease: release, configuredVersion: '8.5.2', status: 'cached', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
  await app.register(libraryRoutes, { prefix: '/api/v1' });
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

  const id = 'e'.repeat(32);
  const oldBuiltAt = new Date('2026-12-27T00:14:00.000Z');
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'built', webArtifactState: 'present', webBuildPath: `/web-builds/GameDir`, webBuildDirName: 'GameDir',
    builtAt: oldBuiltAt, builtSdkTarget: '7.4.11', activeBuildJobId: 'prev-active-job',
    activeWebLane: null, activeWebOfflineSupported: true,
  } });
  await mkdir(join(builds, 'GameDir'), { recursive: true });
  await writeFile(join(builds, 'GameDir', 'index.html'), 'ACTIVE_OLD_7411');
  await writeBuildMarker(join(builds, 'GameDir'), {
    gameId: id, jobId: 'prev-active-job', builtAt: oldBuiltAt.toISOString(),
    sdkTarget: '7.4.11', hostSdkVersion: '7.4.11.2266', source: 'builder',
  });
  return { app, prisma, builds, gameId: id };
}

test('promoted candidate slot repurposing never mixes promoted verification with displaced build files', async t => {
  const { app, prisma, builds, gameId } = await fixture(t);
  const qDefault = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'auto' } });
  assert.equal(qDefault.statusCode, 202, qDefault.body);
  assert.equal(qDefault.json().promoteOnPass, false, 'default auto-promote is off while an active build is present');
  // Cancel default queued job status via callback so explicit opt-in build can queue cleanly.
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${qDefault.json().jobId}/status`, payload: { status: 'failed', error: 'superseded test setup' } });
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'auto', promoteOnPass: true } });
  assert.equal(q.statusCode, 202, q.body);
  assert.equal(q.json().promoteOnPass, true, 'explicit opt-in promoteOnPass honored');
  const { jobId, candidateId } = q.json();
  const candDir = join(builds, '.vnm-candidates', gameId, candidateId);
  await mkdir(candDir, { recursive: true });
  await writeFile(join(candDir, 'index.html'), 'CANDIDATE_PYAPP_763');
  await writeBuildMarker(candDir, { gameId, jobId, sdkTarget: '7.6.3.23091805', lane: 'py2-pyapp', candidateId });

  const done = await app.inject({
    method: 'POST', url: `/api/v1/internal/build/${jobId}/status`,
    payload: {
      status: 'done', lane: 'py2-pyapp', hostSdkVersion: '7.6.3.23091805', offlineSupported: false,
      playwrightStatus: 'passed', normalizerSummary: { totalRewrites: 7869 },
      playwrightSummary: { status: 'passed', checks: { boot: 'passed', movieProbe: 'passed' }, metrics: { bootMs: 9205 } },
    },
  });
  assert.equal(done.statusCode, 200, done.body);

  // New candidate really became the active build on disk and in Game DB fields.
  const game = await prisma.game.findUnique({ where: { id: gameId } });
  assert.equal(game.activeBuildJobId, jobId);
  assert.equal(game.activeWebLane, 'py2-pyapp');
  assert.equal(game.activeWebOfflineSupported, false);
  assert.match(await readFile(join(builds, 'GameDir', 'index.html'), 'utf8'), /CANDIDATE_PYAPP_763/);

  // Slot row now describes the displaced 7.4.11 files — zero stale verification metadata.
  const detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  const slotCard = detail.candidates.find(c => c.id === candidateId);
  assert.ok(slotCard);
  assert.equal(slotCard.sdkTarget, '7.4.11');
  assert.equal(slotCard.hostSdkVersion, '7.4.11.2266');
  assert.equal(slotCard.lane, null);
  assert.equal(slotCard.playwrightStatus, 'not-run');
  assert.equal(slotCard.playwrightSummary, null);
  assert.equal(slotCard.normalizerSummary, null);
  assert.equal(slotCard.promoteOnPass, false);
  assert.equal(slotCard.webBuildPath, `/web-builds/.vnm-candidates/${gameId}/${candidateId}`);
  // Test Play path served for this candidate holds the exact files the card describes.
  assert.match(await readFile(join(candDir, 'index.html'), 'utf8'), /ACTIVE_OLD_7411/);
  const slotMarker = JSON.parse(await readFile(join(candDir, '.vnm-build.json'), 'utf8'));
  assert.equal(slotMarker.sdkTarget, '7.4.11');
  assert.equal(slotMarker.hostSdkVersion, '7.4.11.2266');

  // Active marker carries lane/offlineSupported so startup reconciliation stays correct.
  const activeMarker = JSON.parse(await readFile(join(builds, 'GameDir', '.vnm-build.json'), 'utf8'));
  assert.equal(activeMarker.lane, 'py2-pyapp');
  assert.equal(activeMarker.offlineSupported, false);
  assert.equal(activeMarker.hostSdkVersion, '7.6.3.23091805');
});

test('startup reconciliation repairs legacy mixed candidate rows idempotently and leaves healthy rows alone', async t => {
  const { prisma, builds, gameId } = await fixture(t);
  const mixedId = '11111111-2222-4333-8444-555555555555';
  const healthyId = '22222222-2222-4333-8444-555555555555';

  const mixedDir = join(builds, '.vnm-candidates', gameId, mixedId);
  await mkdir(mixedDir, { recursive: true });
  await writeFile(join(mixedDir, 'index.html'), 'OLD_FILES');
  await writeBuildMarker(mixedDir, { gameId, jobId: 'old-job', sdkTarget: '7.4.11' });
  await prisma.webBuildCandidate.create({ data: {
    id: mixedId, gameId, dirName: `.vnm-candidates/${gameId}/${mixedId}`, jobId: 'old-job',
    sdkTarget: '7.4.11', hostSdkVersion: '7.6.3.23091805', lane: null,
    buildStatus: 'succeeded', playwrightStatus: 'passed',
    playwrightSummary: JSON.stringify({ status: 'passed', checks: { boot: 'passed' } }),
  } });

  const healthyDir = join(builds, '.vnm-candidates', gameId, healthyId);
  await mkdir(healthyDir, { recursive: true });
  await writeFile(join(healthyDir, 'index.html'), 'HEALTHY_FILES');
  await writeBuildMarker(healthyDir, { gameId, jobId: 'healthy-job', sdkTarget: '7.6.3.23091805', lane: 'py2-pyapp', candidateId: healthyId });
  await prisma.webBuildCandidate.create({ data: {
    id: healthyId, gameId, dirName: `.vnm-candidates/${gameId}/${healthyId}`, jobId: 'healthy-job',
    sdkTarget: '7.6.3', hostSdkVersion: '7.6.3.23091805', lane: 'py2-pyapp',
    buildStatus: 'succeeded', playwrightStatus: 'passed',
    playwrightSummary: JSON.stringify({ status: 'passed' }),
  } });

  const r1 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.equal(r1.repairedRows, 1);
  const fixed = await prisma.webBuildCandidate.findUnique({ where: { id: mixedId } });
  assert.equal(fixed.playwrightStatus, 'not-run');
  assert.equal(fixed.playwrightSummary, null);
  assert.equal(fixed.hostSdkVersion, '7.4.11');

  const untouched = await prisma.webBuildCandidate.findUnique({ where: { id: healthyId } });
  assert.equal(untouched.playwrightStatus, 'passed');
  assert.ok(untouched.playwrightSummary);

  const r2 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.equal(r2.repairedRows, 0, 'second reconciliation is a no-op');
});

test('evidence ENOENT returns explicit path detail, not misleading generic message', async t => {
  const { app, prisma, gameId } = await fixture(t);
  const cid = '33333333-2222-4333-8444-555555555555';
  await prisma.webBuildCandidate.create({ data: {
    id: cid, gameId, dirName: `.vnm-candidates/${gameId}/${cid}`, buildStatus: 'succeeded',
  } });
  const res = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${cid}/evidence`, headers: admin });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, 'EVIDENCE_NOT_FOUND');
  assert.ok(res.json().message.includes(`.vnm-evidence/${cid}/report.json`));
});
