import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { PrismaClient } from '@prisma/client';
import buildRoutes from '../src/routes/build.js';
import internalRoutes from '../src/routes/internal.js';
import libraryRoutes from '../src/routes/library.js';
import { createJobRunner } from '../src/services/jobRunner.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const viewer = { 'x-role': 'viewer', 'x-user': 'viewer-user' };
const exists = p => access(p).then(() => true, () => false);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-cand-lifecycle-'));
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
  const prev = { WEB_BUILDS_PATH: process.env.WEB_BUILDS_PATH, GAMES_PATH: process.env.GAMES_PATH, SDK_TEST_RELEASE: process.env.SDK_TEST_RELEASE,
    WEB_PLUGIN_REGISTRY: process.env.WEB_PLUGIN_REGISTRY, WEB_TEMPLATE_SHELL_HOOKS: process.env.WEB_TEMPLATE_SHELL_HOOKS };
  process.env.WEB_BUILDS_PATH = builds;
  process.env.GAMES_PATH = games;
  process.env.WEB_PLUGIN_REGISTRY = 'true';
  process.env.WEB_TEMPLATE_SHELL_HOOKS = 'true';
  process.env.SDK_TEST_RELEASE = '7.6.3';
  process.env.COVERS_PATH = join(root, 'covers');
  process.env.SCREENSHOTS_PATH = join(root, 'screenshots');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const requestedTarget = new URL(String(input), 'http://localhost').searchParams.get('targetRelease');
      const release = requestedTarget || process.env.SDK_TEST_RELEASE || '7.6.3';
      return new Response(JSON.stringify({ gameVersion: `${release}.1`, release, targetRelease: release, configuredVersion: release, status: 'configured', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  };

  app.decorate('prisma', prisma);
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-role']) request.user = { role: request.headers['x-role'], userId: request.headers['x-user'] || 'user' };
  });
  const runner = createJobRunner(app, { storage: join(root, 'imports'), logs: join(root, 'logs') });
  runner.wake = () => {};
  app.decorate('jobRunner', runner);
  await app.register(multipart);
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

  const id = 'a'.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'built', webArtifactState: 'present', webBuildPath: '/web-builds/GameDir', webBuildDirName: 'GameDir',
    builtAt: new Date('2026-10-01T00:00:00Z'), builtSdkTarget: '8.5.2',
  } });
  return { app, prisma, builds, gameId: id };
}

test('candidate rows exist from queue, failed builds stay as history, and explicit retirement is admin-only', async t => {
  const { app, prisma, builds, gameId } = await fixture(t);

  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { lane: 'bogus' } })).statusCode, 400);

  // Explicit candidate with lane override: promoteOnPass defaults to false, and py2-pyapp pins host 7.6.3.
  process.env.SDK_TEST_RELEASE = '8.5.2';
  const q1 = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin,
    payload: { slot: 'candidate', lane: 'py2-pyapp', buildLabel: 'Py2 trial' } });
  assert.equal(q1.statusCode, 202, q1.body);
  const cand1 = q1.json().candidateId;
  assert.ok(cand1);

  let row1 = await prisma.webBuildCandidate.findUnique({ where: { id: cand1 } });
  assert.equal(row1.buildStatus, 'queued');
  assert.equal(row1.lane, 'py2-pyapp');
  assert.equal(row1.promoteOnPass, false);
  assert.equal(row1.label, 'Py2 trial');
  assert.equal(row1.sdkTarget, '7.6.3');
  assert.equal(row1.hostSdkVersion, '7.6.3');

  const listed = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates`, headers: admin });
  assert.equal(listed.statusCode, 200);
  const serialized1 = listed.json().find(c => c.id === cand1);
  assert.equal(serialized1.lane, 'py2-pyapp');
  assert.equal(serialized1.buildStatus, 'queued');
  assert.equal(serialized1.artifactsAvailable, false);
  assert.match(serialized1.saveDomain, /^cand-[0-9a-f]{12}$/);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates`, headers: viewer })).statusCode, 403);

  // Building callback updates candidate, never the active game's buildStatus.
  const job1 = q1.json().jobId;
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${job1}/status`, payload: { status: 'building', stage: 'building' } });
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cand1 } })).buildStatus, 'building');
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).buildStatus, 'built');

  // Failed callback records failure summary without auto-removing the record or setting removedAt.
  const fail = await app.inject({ method: 'POST', url: `/api/v1/internal/build/${job1}/status`,
    payload: { status: 'failed', error: 'web_build failed: syntax error at line 42', stage: 'building' } });
  assert.equal(fail.statusCode, 200, fail.body);
  row1 = await prisma.webBuildCandidate.findUnique({ where: { id: cand1 } });
  assert.equal(row1.buildStatus, 'failed');
  assert.equal(row1.removedAt, null);
  assert.match(JSON.parse(row1.failureSummary).primaryError, /syntax error at line 42/);
  assert.ok(row1.completedAt);

  // Admin notes/labels work on failed candidates and survive.
  const meta = await app.inject({ method: 'PATCH', url: `/api/v1/library/${gameId}/build-meta`, headers: admin,
    payload: { candidateId: cand1, notes: '7.4 script syntax fails on 7.6 lexer' } });
  assert.equal(meta.statusCode, 200, meta.body);

  // Failed candidates cannot be promoted.
  const cand1Dir = join(builds, '.vnm-candidates', gameId, cand1);
  await mkdir(cand1Dir, { recursive: true });
  await writeFile(join(cand1Dir, 'index.html'), 'partial failed output');
  const promoteFailed = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${cand1}/promote`, headers: admin });
  assert.equal(promoteFailed.statusCode, 409);
  assert.equal(promoteFailed.json().code, 'CANDIDATE_BUILD_FAILED');

  // Detail view includes failed candidate in active candidates list (not retired).
  const detail = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin });
  const body = detail.json();
  assert.ok(body.candidates.some(c => c.id === cand1 && c.buildStatus === 'failed'));
  assert.equal(body.candidates.find(c => c.id === cand1).notes, '7.4 script syntax fails on 7.6 lexer');
  assert.ok(!body.retiredBuilds.some(c => c.id === cand1));
  assert.ok(body.artifactEvents.some(e => e.action === 'candidate-failed'));
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).buildStatus, 'built', 'active game status unaffected');

  // Viewer cannot delete; admin delete retires files and records reason while preserving failure record.
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/library/${gameId}/candidates/${cand1}`, headers: viewer })).statusCode, 403);
  const del = await app.inject({ method: 'DELETE', url: `/api/v1/library/${gameId}/candidates/${cand1}`, headers: admin, payload: { reason: 'Py2 lexer mismatch confirmed' } });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(await exists(cand1Dir), false);
  const retired = await prisma.webBuildCandidate.findUnique({ where: { id: cand1 } });
  assert.ok(retired.removedAt);
  assert.equal(retired.removedReason, 'Py2 lexer mismatch confirmed');
  assert.equal(retired.buildStatus, 'failed', 'failure outcome preserved after retirement');
  const detailAfter = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  assert.ok(!detailAfter.candidates.some(c => c.id === cand1));
  assert.ok(detailAfter.retiredBuilds.some(c => c.id === cand1 && c.notes === '7.4 script syntax fails on 7.6 lexer'));

  // Second candidate succeeds: promoteOnPass defaults true on slot=auto, false on explicit slot=candidate.
  process.env.SDK_TEST_RELEASE = '8.5.2';
  const q2 = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'candidate' } });
  const cand2 = q2.json().candidateId;
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cand2 } })).promoteOnPass, false);
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${q2.json().jobId}/status`, payload: { status: 'done', sizeBytes: 2048 } });
  const row2 = await prisma.webBuildCandidate.findUnique({ where: { id: cand2 } });
  assert.equal(row2.buildStatus, 'succeeded');
  assert.ok(row2.builtAt && row2.completedAt);

  const q3 = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin,
    payload: { slot: 'candidate', promoteOnPass: true, lane: 'py3-modern' } });
  assert.equal(q3.statusCode, 202, q3.body);
  const cand3 = q3.json().candidateId;
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cand3 } })).promoteOnPass, true);

  // Cancelling a queued candidate job marks the candidate cancelled too.
  app.jobRunner.cancel = async () => true;
  await prisma.workJob.update({ where: { id: q3.json().jobId }, data: { stage: 'builder-queued' } });
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) return new Response(JSON.stringify({ targetRelease: '8.5.2' }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const cancelRes = await app.inject({ method: 'DELETE', url: `/api/v1/build/${q3.json().jobId}`, headers: admin });
  assert.equal(cancelRes.statusCode, 200, cancelRes.body);
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cand3 } })).buildStatus, 'cancelled');
});
