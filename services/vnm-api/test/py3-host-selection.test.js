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
import preflightRoutes from '../src/routes/preflight.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import {
  resolveLaneScanTarget,
  resolvePy3HostDecision,
} from '../src/services/preflight.js';
import { registerBuildJobs } from '../src/services/buildJobs.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const ENV_KEYS = [
  'WEB_BUILDS_PATH', 'WEB_PLAYWRIGHT_GATE', 'WEB_PLUGIN_REGISTRY',
  'WEB_TEMPLATE_SHELL_HOOKS', 'WEB_LANE_ROUTING', 'PY3_MODERN_HOST_SDK',
];
const PLUGIN_FLAGS = { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'true', WEB_LANE_ROUTING: 'true' };

test('resolvePy3HostDecision precedence and preflight report freshness checks', () => {
  const flags = { pluginRegistry: true, laneRouting: true, py3ModernHostSdk: '8.6.2' };
  const report = {
    laneResolution: {
      lane: 'py3-modern', defaultPy3HostRelease: '8.6.2', autoHostRelease: '8.5.2',
      autoReason: 'keyword speakers', keywordSpeakerCount: 20,
    },
  };
  assert.equal(resolvePy3HostDecision({ lane: 'py3-modern', flags, preflightReport: report }).hostRelease, '8.5.2');
  assert.equal(resolvePy3HostDecision({ lane: 'py3-modern', flags, preflightReport: report }).source, 'preflight-auto');
  assert.equal(resolvePy3HostDecision({ lane: 'py3-modern', hostOverride: '8.6.2', flags, preflightReport: report }).hostRelease, '8.6.2');
  assert.equal(resolvePy3HostDecision({ lane: 'py3-modern', hostOverride: '8.5.2', flags }).source, 'override');
  assert.equal(resolvePy3HostDecision({ lane: 'py3-modern', flags, preflightReport: null }).hostRelease, '8.6.2');
  // Changed PY3_MODERN_HOST_SDK default invalidates stored Auto selection.
  assert.equal(
    resolvePy3HostDecision({ lane: 'py3-modern', flags: { ...flags, py3ModernHostSdk: '8.5.2' }, preflightReport: report }).source,
    'lane-default',
  );
  assert.throws(() => resolvePy3HostDecision({ lane: 'py3-modern', hostOverride: '9.9.9', flags }), /must be one of/);
  assert.throws(() => resolvePy3HostDecision({ lane: 'py2-pyapp', hostOverride: '8.5.2', flags }), /py3-modern/);

  assert.deepEqual(
    resolveLaneScanTarget(flags, '8.3.3', 'py3-modern', null, report),
    { laneMode: true, lane: 'py3-modern', hostRelease: '8.5.2' },
  );
  assert.deepEqual(
    resolveLaneScanTarget(flags, '8.3.3', 'py3-modern', '8.6.2', report),
    { laneMode: true, lane: 'py3-modern', hostRelease: '8.6.2' },
  );
});

async function fixture(t, { engineVersion = '8.3.3.24111502', preflightReport = null, flags = PLUGIN_FLAGS } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-py3-hsel-'));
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

  const sdkStatusTargets = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const u = new URL(String(input), 'http://x');
      const release = u.searchParams.get('targetRelease') || '8.6.2';
      sdkStatusTargets.push(u.searchParams.get('targetRelease'));
      return new Response(JSON.stringify({
        gameVersion: engineVersion, release, targetRelease: release,
        configuredVersion: '8.6.2', status: 'cached', cached: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(input).endsWith('/preflight')) {
      return new Response(JSON.stringify({ buildLane: 'py3-modern', targetRelease: '8.5.2', findings: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
  await app.register(preflightRoutes, { prefix: '/api/v1' });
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

  const id = 'b'.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'untested',
    ...(preflightReport ? { webPreflightJson: JSON.stringify(preflightReport), webPreflightAt: new Date() } : {}),
  } });
  return { app, prisma, gameId: id, sdkStatusTargets };
}

test('POST /build honors explicit py3 hostRelease override and Auto preflight host', async t => {
  const autoReport = {
    buildLane: 'py3-modern', targetRelease: '8.5.2', buildBlocked: false,
    laneResolution: {
      lane: 'py3-modern', defaultPy3HostRelease: '8.6.2', autoHostRelease: '8.5.2',
      autoReason: 'keyword speakers', keywordSpeakerCount: 20,
    },
    checks: {},
  };
  const f = await fixture(t, { preflightReport: autoReport });
  // Auto uses preflight-resolved 8.5.2 host and enables safety-net fallback.
  const rAuto = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate' } });
  assert.equal(rAuto.statusCode, 202, rAuto.body);
  const wjAuto = JSON.parse((await f.prisma.workJob.findUnique({ where: { id: rAuto.json().jobId } })).input);
  assert.equal(wjAuto.hostSdkVersion, '8.5.2');
  assert.equal(wjAuto.sdkTarget, '8.5.2');
  assert.equal(wjAuto.allowHostFallback, true);

  const rManual = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { compressAssets: false, slot: 'candidate', hostRelease: '8.6.2' } });
  assert.equal(rManual.statusCode, 202, rManual.body);
  const wjManual = JSON.parse((await f.prisma.workJob.findUnique({ where: { id: rManual.json().jobId } })).input);
  assert.equal(wjManual.hostSdkVersion, '8.6.2');
  assert.equal(wjManual.allowHostFallback, false, 'explicit override must not silently build on a different host');
});

test('POST /build rejects invalid hostRelease or py2-pyapp host override with 400 and no jobs', async t => {
  const f = await fixture(t, { engineVersion: '8.3.3' });
  const rBad = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { hostRelease: '9.9.9' } });
  assert.equal(rBad.statusCode, 400);
  assert.equal(rBad.json().code, 'INVALID_HOST_RELEASE');
  const rPy2 = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { lane: 'py2-pyapp', hostRelease: '8.5.2' } });
  assert.equal(rPy2.statusCode, 400);
  assert.equal(rPy2.json().code, 'INVALID_HOST_RELEASE');
  assert.equal(await f.prisma.workJob.count(), 0);
});

test('preflight hostOverride param is forwarded to builder and drives staleness comparison', async t => {
  const stored = {
    buildLane: 'py3-modern', targetRelease: '8.5.2', hostOverride: null,
    laneResolution: {
      lane: 'py3-modern', defaultPy3HostRelease: '8.6.2', autoHostRelease: '8.5.2',
      autoReason: 'keyword speakers', keywordSpeakerCount: 20,
    },
    findings: [],
  };
  const f = await fixture(t, { preflightReport: stored });
  const g1 = await f.app.inject({ method: 'GET', url: `/api/v1/games/${f.gameId}/preflight` });
  assert.equal(g1.statusCode, 200, g1.body);
  assert.equal(g1.json().staleTarget, false, 'matching Auto preflight must not be stale');

  const g2 = await f.app.inject({ method: 'GET', url: `/api/v1/games/${f.gameId}/preflight?hostRelease=8.6.2` });
  assert.equal(g2.json().staleTarget, true, 'switching manual host override makes prior scan stale');
  assert.equal(g2.json().currentScanTargetRelease, '8.6.2');

  const bad = await f.app.inject({ method: 'POST', url: `/api/v1/games/${f.gameId}/preflight`, headers: admin, payload: { lane: 'py2-pyapp', hostRelease: '8.5.2' } });
  assert.equal(bad.statusCode, 400);
});

test('registerBuildJobs forwards hostSdkVersion and allowHostFallback to builder POST /build', async () => {
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (input, init) => {
    captured = { url: String(input), body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ jobId: 'j1' }), { status: 202 });
  };
  try {
    let handler = null;
    const app = {
      prisma: { game: { findUnique: async () => ({ id: 'g1', buildJobId: 'j1', directoryPath: '/games/g1' }) } },
      jobRunner: { register: (kind, fn) => { assert.equal(kind, 'build'); handler = fn; } },
    };
    registerBuildJobs(app);
    await handler(
      { id: 'j1', gameId: 'g1' },
      { compressAssets: false, lane: 'py3-modern', hostSdkVersion: '8.5.2', allowHostFallback: true },
      { signal: new AbortController().signal, progress: async () => {}, log: async () => {} },
    );
    assert.equal(captured.url.endsWith('/build'), true);
    assert.equal(captured.body.hostSdkVersion, '8.5.2');
    assert.equal(captured.body.allowHostFallback, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
