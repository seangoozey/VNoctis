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
import { summarizeMonkeypatchScreenFromJson, monkeypatchBlocksAutoPromote } from '../src/services/preflight.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };

async function fixture(t, monkeypatchLevel) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-mp-route-'));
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
      return new Response(JSON.stringify({ gameVersion: '8.4.0.1', release, targetRelease: release, status: 'cached', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  };

  app.decorate('prisma', prisma);
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-role']) request.user = { role: request.headers['x-role'], userId: 'admin-user' };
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

  const id = 'c'.repeat(32);
  const preflight = monkeypatchLevel ? {
    schemaVersion: 2,
    monkeypatchScreen: {
      level: monkeypatchLevel,
      highRisk: monkeypatchLevel === 'high-risk',
      nativeOnly: monkeypatchLevel === 'native-only',
      totalFindings: 1,
      summary: { nativeOnly: 0, highRisk: 1, review: 0, customStatements: 0 },
      statementNames: [],
      findings: [{ ruleId: 'engine-module-mutation', file: 'game/script.rpy', line: 12, symbol: 'renpy.loadsave.save', category: 'engine-core', level: 'high-risk' }],
    },
  } : { schemaVersion: 2, monkeypatchScreen: { level: 'none', highRisk: false, nativeOnly: false, findings: [] } };

  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'built', webArtifactState: 'present', webBuildPath: '/web-builds/GameDir', webBuildDirName: 'GameDir',
    builtAt: new Date('2026-10-01T00:00:00Z'), builtSdkTarget: '8.5.2', activeBuildJobId: 'prev-active',
    webPreflightJson: JSON.stringify(preflight),
  } });
  await mkdir(join(builds, 'GameDir'), { recursive: true });
  await writeFile(join(builds, 'GameDir', 'index.html'), 'ACTIVE_V1');
  return { app, prisma, builds, gameId: id };
}

async function buildAndPassPlaywright(app, builds, gameId, body) {
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: body });
  assert.equal(q.statusCode, 202, q.body);
  const { jobId, candidateId, promoteOnPass } = q.json();
  const dir = join(builds, '.vnm-candidates', gameId, candidateId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.html'), 'CAND_BUILD');
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${jobId}/status`, payload: { status: 'done', lane: 'py3-modern', playwrightStatus: 'passed' } });
  return { candidateId, promoteOnPass };
}

test('high-risk and native-only monkeypatch screening block auto-promotion but allow manual Promote', async t => {
  for (const level of ['high-risk', 'native-only']) {
    const { app, prisma, builds, gameId } = await fixture(t, level);
    // promoteOnPass defaults false; even explicit promoteOnPass true is blocked from AUTO promotion.
    const first = await buildAndPassPlaywright(app, builds, gameId, { slot: 'auto' });
    assert.equal(first.promoteOnPass, false);
    assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).activeBuildJobId, 'prev-active');

    const forced = await buildAndPassPlaywright(app, builds, gameId, { slot: 'auto', promoteOnPass: true });
    assert.equal(forced.promoteOnPass, true, 'explicit admin flag accepted for candidate record');
    assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).activeBuildJobId, 'prev-active', 'auto-promotion still hard-blocked by monkeypatch screen');

    const detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json();
    assert.equal(detail.monkeypatchScreen.level, level);
    assert.ok(detail.monkeypatchScreen.topFindings.length > 0);

    // Manual admin Promote after inspection succeeds.
    const manual = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${forced.candidateId}/promote`, headers: admin });
    assert.equal(manual.statusCode, 200, manual.body);
  }
});

test('review-level custom statements do not block auto-promotion and summary helpers parse safely', async t => {
  assert.equal(monkeypatchBlocksAutoPromote('{"monkeypatchScreen":{"level":"review"}}'), false);
  assert.equal(monkeypatchBlocksAutoPromote('not json'), false);
  assert.equal(summarizeMonkeypatchScreenFromJson(null), null);

  const { app, prisma, builds, gameId } = await fixture(t, 'review');
  await buildAndPassPlaywright(app, builds, gameId, { slot: 'auto', promoteOnPass: true });
  assert.notEqual((await prisma.game.findUnique({ where: { id: gameId } })).activeBuildJobId, 'prev-active');
});
