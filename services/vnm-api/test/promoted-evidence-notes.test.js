import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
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
import { writeBuildMarker } from '../src/services/buildArtifacts.js';
import { reconcileCandidatePromotions } from '../src/services/candidateVerification.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };

async function fixture(t, { activePresent = false, idChar = 'c' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-prom-ev-'));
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
    WEB_BUILDS_PATH: process.env.WEB_BUILDS_PATH, GAMES_PATH: process.env.GAMES_PATH,
    WEB_PLAYWRIGHT_GATE: process.env.WEB_PLAYWRIGHT_GATE,
    WEB_PLUGIN_REGISTRY: process.env.WEB_PLUGIN_REGISTRY,
    WEB_TEMPLATE_SHELL_HOOKS: process.env.WEB_TEMPLATE_SHELL_HOOKS,
    WEB_LANE_ROUTING: process.env.WEB_LANE_ROUTING,
    GAME_ENGINE_VERSION: process.env.GAME_ENGINE_VERSION,
  };
  process.env.WEB_BUILDS_PATH = builds;
  process.env.GAMES_PATH = games;
  process.env.GAME_ENGINE_VERSION = process.env.GAME_ENGINE_VERSION || '8.4.0.12345';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(input);
    if (u.includes('/sdk/status')) {
      return new Response(JSON.stringify({ gameVersion: '8.4.0.12345', release: '8.5.2', targetRelease: '8.5.2', configuredVersion: '8.5.2', status: 'cached', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.includes('/verify-candidate')) {
      return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { 'Content-Type': 'application/json' } });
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

  const id = idChar.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, `GameDir-${idChar}`), directoryName: `GameDir-${idChar}`, extractedTitle: `GameDir-${idChar}`,
    buildStatus: activePresent ? 'built' : 'not_built', webArtifactState: activePresent ? 'present' : 'none',
    webBuildPath: activePresent ? `/web-builds/GameDir-${idChar}` : null, webBuildDirName: activePresent ? `GameDir-${idChar}` : null,
    builtAt: activePresent ? new Date('2026-10-01T00:00:00Z') : null, builtSdkTarget: activePresent ? '8.5.2' : null,
    activeBuildJobId: activePresent ? 'prev-active-job' : null, launchMode: 'auto',
  } });
  if (activePresent) {
    await mkdir(join(builds, `GameDir-${idChar}`), { recursive: true });
    await writeFile(join(builds, `GameDir-${idChar}`, 'index.html'), 'ACTIVE_V1');
    await writeBuildMarker(join(builds, `GameDir-${idChar}`), { gameId: id, jobId: 'prev-active-job', sdkTarget: '8.5.2' });
  }
  return { app, prisma, builds, gameId: id };
}

async function queueBuiltCandidate(app, builds, gameId) {
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'candidate', lane: 'py3-modern' } });
  assert.equal(q.statusCode, 202, q.body);
  const { jobId, candidateId } = q.json();
  const rel = `.vnm-candidates/${gameId}/${candidateId}`;
  await mkdir(join(builds, rel), { recursive: true });
  await writeFile(join(builds, rel, 'index.html'), 'CAND_BUILD');
  await writeBuildMarker(join(builds, rel), { gameId, jobId, sdkTarget: '8.6.2', candidateId });
  const done = await app.inject({
    method: 'POST', url: `/api/v1/internal/build/${jobId}/status`, headers: admin,
    payload: { status: 'done', lane: 'py3-modern', hostSdkVersion: '8.6.2.1', playwrightStatus: 'passed', playwrightSummary: { status: 'passed', checks: { boot: 'passed' } } },
  });
  assert.equal(done.statusCode, 200, done.body);
  const evDir = join(builds, '.vnm-evidence', candidateId);
  await mkdir(evDir, { recursive: true });
  await writeFile(join(evDir, 'report.json'), JSON.stringify({ status: 'passed', checks: { boot: 'passed', movieProbe: 'passed' }, screenshots: ['before.png', 'menu.png'] }));
  await writeFile(join(evDir, 'menu.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return { jobId, candidateId };
}

test('first promotion keeps notes, record, and evidence accessible without a live candidate card', async t => {
  const { app, prisma, builds, gameId } = await fixture(t, { activePresent: false });
  const { jobId, candidateId } = await queueBuiltCandidate(app, builds, gameId);

  const meta = await app.inject({
    method: 'PATCH', url: `/api/v1/library/${gameId}/build-meta`, headers: admin,
    payload: { candidateId, label: 'First promote label', notes: 'runs, loads and saves (candidate note)' },
  });
  assert.equal(meta.statusCode, 200, meta.body);

  const p = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${candidateId}/promote`, headers: admin });
  assert.equal(p.statusCode, 200, p.body);

  const row = await prisma.webBuildCandidate.findUnique({ where: { id: candidateId } });
  assert.ok(row, 'candidate row is retained after promotion');
  assert.ok(row.promotedAt, 'row is marked promotedAt');
  assert.equal(row.notes, 'runs, loads and saves (candidate note)');
  assert.equal(row.jobId, jobId);

  let detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  assert.equal(detail.webBuildNotes, 'runs, loads and saves (candidate note)');
  assert.equal(detail.webBuildLabel, 'First promote label');
  assert.equal(detail.candidates.length, 0, 'promoted record is not offered as a live candidate with moved files');
  assert.equal(detail.promotedBuilds.length, 1);
  assert.equal(detail.promotedBuilds[0].id, candidateId);
  assert.equal(detail.promotedBuilds[0].notes, 'runs, loads and saves (candidate note)');
  assert.equal(detail.activeWebEvidenceCandidateId, candidateId);

  const evidenceId = detail.activeWebEvidenceCandidateId;
  const rep = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${evidenceId}/evidence`, headers: admin });
  assert.equal(rep.statusCode, 200, rep.body);
  assert.equal(rep.json().checks.movieProbe, 'passed');
  const png = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${evidenceId}/evidence/menu.png`, headers: admin });
  assert.equal(png.statusCode, 200);

  // Promoted record cannot be promoted/verified/deleted through candidate endpoints.
  for (const method of ['POST', 'DELETE']) {
    const url = method === 'POST'
      ? `/api/v1/library/${gameId}/candidates/${candidateId}/promote`
      : `/api/v1/library/${gameId}/candidates/${candidateId}`;
    const r = await app.inject({ method, url, headers: admin });
    assert.equal(r.statusCode, 409, `${method} ${url}: ${r.body}`);
    assert.equal(r.json().code, 'CANDIDATE_ALREADY_PROMOTED');
  }
  const v = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${candidateId}/verify`, headers: admin });
  assert.equal(v.statusCode, 409);
  assert.equal(v.json().code, 'CANDIDATE_ALREADY_PROMOTED');

  // History notes remain editable and reconcile does not touch promoted rows.
  const edit = await app.inject({
    method: 'PATCH', url: `/api/v1/library/${gameId}/build-meta`, headers: admin,
    payload: { candidateId, notes: 'updated historical note' },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  const r1 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.equal(r1.repairedRows, 0);
  detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  assert.equal(detail.promotedBuilds[0].notes, 'updated historical note');
});

test('active build evidence works when candidate row was deleted by pre-fix promotion (marker or workJob match)', async t => {
  const { app, prisma, builds, gameId } = await fixture(t, { activePresent: false, idChar: 'd' });
  const { candidateId } = await queueBuiltCandidate(app, builds, gameId);

  const p = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${candidateId}/promote`, headers: admin });
  assert.equal(p.statusCode, 200, p.body);
  // Simulate pre-fix state where the row was deleted after promotion.
  await prisma.webBuildCandidate.delete({ where: { id: candidateId } });
  assert.equal(await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${candidateId}/evidence`, headers: admin }).then(r => r.statusCode), 200);

  // Also works when marker lacks candidateId but the producing WorkJob input carries it.
  await writeBuildMarker(join(builds, `GameDir-d`), { gameId, jobId: 'some-job', sdkTarget: '8.6.2' });
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${candidateId}/evidence`, headers: admin })).statusCode, 200);

  // Unknown or other-game IDs still 404 and cannot be spoofed by substring in another game's job input.
  const otherId = '44444444-5555-4666-8777-888888888888';
  const foreign = await fixture(t, { activePresent: false, idChar: 'e' });
  await prisma.webBuildCandidate.create({ data: {
    id: otherId, gameId: foreign.gameId, dirName: `.vnm-candidates/${foreign.gameId}/${otherId}`, buildStatus: 'succeeded',
  } });
  // Put foreign candidateId inside a decoy JSON field (not the top-level candidateId key).
  await prisma.workJob.create({
    data: { id: 'decoy-job', gameId, kind: 'build', status: 'done', title: 'decoy', input: JSON.stringify({ note: otherId }) },
  });
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${otherId}/evidence`, headers: admin })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/99999999-9999-4999-8999-999999999999/evidence`, headers: admin })).statusCode, 404);
});

test('promote button draft auto-save helper saves dirty notes before swap (slot-swap invariants unchanged)', async t => {
  const { app, builds, gameId } = await fixture(t, { activePresent: true, idChar: 'f' });
  const { candidateId } = await queueBuiltCandidate(app, builds, gameId);
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${gameId}/build-meta`, headers: admin, payload: { notes: 'old active note' } });
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${gameId}/build-meta`, headers: admin, payload: { candidateId, notes: 'new candidate note' } });
  const p = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${candidateId}/promote`, headers: admin });
  assert.equal(p.statusCode, 200, p.body);
  const detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
  assert.equal(detail.webBuildNotes, 'new candidate note');
  assert.equal(detail.candidates.length, 1);
  assert.equal(detail.candidates[0].notes, 'old active note');
  assert.equal(detail.promotedBuilds.length, 0);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${candidateId}/evidence`, headers: admin })).statusCode, 200);
});
