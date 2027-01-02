import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import buildRoutes from '../src/routes/build.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import { py3HostBlocksGame, resolveLaneScanTarget } from '../src/services/preflight.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const ENV_KEYS = [
  'WEB_BUILDS_PATH', 'WEB_PLAYWRIGHT_GATE', 'WEB_PLUGIN_REGISTRY',
  'WEB_TEMPLATE_SHELL_HOOKS', 'WEB_LANE_ROUTING', 'PY3_MODERN_HOST_SDK',
];

async function fixture(t, { engineVersion = '8.6.2.26112614', preflightReport = null, flags = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-py3-host-guard-'));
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
  const prev = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.WEB_BUILDS_PATH = builds;
  for (const [k, v] of Object.entries(flags)) process.env[k] = String(v);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const u = new URL(String(input), 'http://x');
      const release = u.searchParams.get('targetRelease') || '8.6.2';
      return new Response(JSON.stringify({
        gameVersion: engineVersion, release, targetRelease: release,
        configuredVersion: '8.6.2', status: 'cached', cached: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'untested',
    ...(preflightReport ? { webPreflightJson: JSON.stringify(preflightReport), webPreflightAt: new Date() } : {}),
  } });
  return { app, prisma, gameId: id };
}

const PLUGIN_FLAGS = { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'true', WEB_LANE_ROUTING: 'true' };

test('py3HostBlocksGame and resolveLaneScanTarget default host 8.6.2', () => {
  assert.equal(py3HostBlocksGame('8.6.2.26112614', '8.6.2'), false);
  assert.equal(py3HostBlocksGame('8.7.0.1', '8.6.2'), true);
  assert.equal(py3HostBlocksGame('8.5.2.26010301', '8.6.2'), false);
  assert.equal(py3HostBlocksGame(null, '8.6.2'), false);
  assert.deepEqual(resolveLaneScanTarget({ pluginRegistry: true, laneRouting: true }, '8.2.3'), {
    laneMode: true, lane: 'py3-modern', hostRelease: '8.6.2',
  });
});

test('Py3 game newer than default 8.6.2 host is refused with 409 before queuing SDK or build jobs', async t => {
  const f = await fixture(t, { engineVersion: '8.7.1.27010101', flags: PLUGIN_FLAGS });
  const res = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, 'PY3_HOST_BELOW_GAME_ENGINE');
  assert.match(res.json().message, /8\.7\.1.*8\.6\.2/);
  assert.equal(await f.prisma.workJob.count({ where: { kind: { in: ['build', 'sdk'] } } }), 0);
  assert.equal(await f.prisma.buildJob.count(), 0);
});

test('Py3 games equal or older than 8.6.2 host queue on 8.6.2 host; explicit newer PY3_MODERN_HOST_SDK lifts cap', async t => {
  const eq = await fixture(t, { engineVersion: '8.6.2.26112614', flags: PLUGIN_FLAGS });
  const rEq = await eq.app.inject({ method: 'POST', url: `/api/v1/build/${eq.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(rEq.statusCode, 202, rEq.body);
  assert.equal(JSON.parse((await eq.prisma.workJob.findUnique({ where: { id: rEq.json().jobId } })).input).sdkTarget, '8.6.2');

  const older = await fixture(t, { engineVersion: '8.2.3.24061702', flags: PLUGIN_FLAGS });
  const rOlder = await older.app.inject({ method: 'POST', url: `/api/v1/build/${older.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(rOlder.statusCode, 202, rOlder.body);
  assert.equal(JSON.parse((await older.prisma.workJob.findUnique({ where: { id: rOlder.json().jobId } })).input).sdkTarget, '8.6.2');

  const newerHost = await fixture(t, {
    engineVersion: '8.7.1.27010101',
    flags: { ...PLUGIN_FLAGS, PY3_MODERN_HOST_SDK: '8.7.1' },
  });
  const rNew = await newerHost.app.inject({ method: 'POST', url: `/api/v1/build/${newerHost.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(rNew.statusCode, 202, rNew.body);
  assert.equal(JSON.parse((await newerHost.prisma.workJob.findUnique({ where: { id: rNew.json().jobId } })).input).sdkTarget, '8.7.1');
});

test('cached .rpyc incompatibility report blocks matching host only, never stale host scans', async t => {
  const blockingReport = {
    targetRelease: '8.6.2', buildLane: 'py3-modern', buildBlocked: true,
    buildBlockReasons: ['Existing .rpyc scripts cannot be loaded by build host SDK 8.6.2: PyExpr py=131'],
    checks: { rpycAst: { hostCompatible: false } },
  };
  const blocked = await fixture(t, { engineVersion: null, preflightReport: blockingReport, flags: PLUGIN_FLAGS });
  // Override engineVersion to null-like unknown via gameVersion null in stub? engineVersion null -> py3HostBlocksGame false.
  const r1 = await blocked.app.inject({ method: 'POST', url: `/api/v1/build/${blocked.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(r1.statusCode, 409, r1.body);
  assert.equal(r1.json().code, 'RPYC_HOST_INCOMPATIBLE');

  const staleReport = { ...blockingReport, targetRelease: '8.5.2' };
  const notBlocked = await fixture(t, { engineVersion: '8.6.2.26112614', preflightReport: staleReport, flags: PLUGIN_FLAGS });
  const r2 = await notBlocked.app.inject({ method: 'POST', url: `/api/v1/build/${notBlocked.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(r2.statusCode, 202, r2.body);
});

test('py2-pyapp lane is unaffected by py3-modern host guard', async t => {
  const f = await fixture(t, { engineVersion: '7.5.1.22000001', flags: PLUGIN_FLAGS });
  const res = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate', lane: 'py2-pyapp' } });
  assert.equal(res.statusCode, 202, res.body);
  assert.equal(JSON.parse((await f.prisma.workJob.findUnique({ where: { id: res.json().jobId } })).input).sdkTarget, '7.6.3');
});
