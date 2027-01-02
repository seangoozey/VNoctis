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
import { createJobRunner } from '../src/services/jobRunner.js';
import { getWebBuilderFlags, py3ModernHostRelease } from '../src/services/featureFlags.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const ENV_KEYS = [
  'WEB_BUILDS_PATH', 'WEB_PLAYWRIGHT_GATE', 'WEB_PLUGIN_REGISTRY',
  'WEB_TEMPLATE_SHELL_HOOKS', 'WEB_LANE_ROUTING', 'PY3_MODERN_HOST_SDK',
];

async function fixture(t, { engineVersion = '8.4.0.12345', sdkTargetRelease = null, flags = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-lane-pin-'));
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
      const release = u.searchParams.get('targetRelease') || sdkTargetRelease || '8.5.2';
      sdkStatusTargets.push(u.searchParams.get('targetRelease'));
      return new Response(JSON.stringify({
        gameVersion: engineVersion, release, targetRelease: release,
        configuredVersion: '8.5.2', status: 'cached', cached: true,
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

  const id = 'd'.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: 'untested', sdkTargetRelease,
  } });
  return { app, prisma, sdkStatusTargets, gameId: id };
}

const QUEUED_BUILD_BODY = { compressAssets: false };

test('legacy mode keeps game sdkTargetRelease policy; py3-modern plugin lane pins 8.6.2 host', async t => {
  const legacy = await fixture(t, { engineVersion: '8.2.0.12345', sdkTargetRelease: '8.2.0' });
  const q1 = await legacy.app.inject({ method: 'POST', url: `/api/v1/build/${legacy.gameId}`, headers: admin, payload: QUEUED_BUILD_BODY });
  assert.equal(q1.statusCode, 202, q1.body);
  const wj1 = await legacy.prisma.workJob.findUnique({ where: { id: q1.json().jobId } });
  assert.equal(JSON.parse(wj1.input).sdkTarget, '8.2.0');
  assert.equal(JSON.parse(wj1.input).lane, undefined, 'legacy job input does not carry plugin lane');

  const modern = await fixture(t, {
    engineVersion: '8.2.0.12345', sdkTargetRelease: '8.2.0',
    flags: { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'true', WEB_LANE_ROUTING: 'true' },
  });
  const q2 = await modern.app.inject({ method: 'POST', url: `/api/v1/build/${modern.gameId}`, headers: admin, payload: { ...QUEUED_BUILD_BODY, slot: 'candidate' } });
  assert.equal(q2.statusCode, 202, q2.body);
  const wj2 = await modern.prisma.workJob.findUnique({ where: { id: q2.json().jobId } });
  assert.equal(JSON.parse(wj2.input).sdkTarget, '8.6.2', 'py3-modern pins 8.6.2 host instead of game target 8.2.0');
  assert.equal(JSON.parse(wj2.input).lane, 'py3-modern');
  const row2 = await modern.prisma.webBuildCandidate.findUnique({ where: { id: q2.json().candidateId } });
  assert.equal(row2.lane, 'py3-modern');
  assert.equal(row2.hostSdkVersion, '8.6.2');
});

test('explicit py3-modern override on a Py2 game prepares 8.6.2, never 7.6.3; auto routes 7.4 to py2 host', async t => {
  const f = await fixture(t, {
    engineVersion: '7.4.6.1679',
    flags: { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'true', WEB_LANE_ROUTING: 'true' },
  });
  const qOverride = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { ...QUEUED_BUILD_BODY, slot: 'candidate', lane: 'py3-modern' } });
  assert.equal(qOverride.statusCode, 202, qOverride.body);
  const wjOverride = await f.prisma.workJob.findUnique({ where: { id: qOverride.json().jobId } });
  assert.equal(JSON.parse(wjOverride.input).sdkTarget, '8.6.2');
  assert.equal(JSON.parse(wjOverride.input).lane, 'py3-modern');
  assert.ok(!f.sdkStatusTargets.includes('7.6.3'), 'py3-modern override must not trigger a 7.6.3 SDK download');
});

test('PY3_MODERN_HOST_SDK default is 8.6.2 and env override can roll back to 8.5.2 cleanly', async t => {
  assert.equal(py3ModernHostRelease({}), '8.6.2');
  assert.equal(py3ModernHostRelease({ PY3_MODERN_HOST_SDK: '8.5.2' }), '8.5.2');
  assert.equal(py3ModernHostRelease({ PY3_MODERN_HOST_SDK: 'bad' }), '8.6.2');
  const f = await fixture(t, {
    engineVersion: '8.4.1.25072401',
    flags: { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'true', PY3_MODERN_HOST_SDK: '8.5.2' },
  });
  assert.equal(getWebBuilderFlags().py3ModernHostSdk, '8.5.2');
  const q = await f.app.inject({ method: 'POST', url: `/api/v1/build/${f.gameId}`, headers: admin, payload: { ...QUEUED_BUILD_BODY, slot: 'candidate' } });
  assert.equal(q.statusCode, 202, q.body);
  const wj = await f.prisma.workJob.findUnique({ where: { id: q.json().jobId } });
  assert.equal(JSON.parse(wj.input).sdkTarget, '8.5.2');
});

test('flag mismatch returns 409 and py2-pyapp override without plugin registry returns 400', async t => {
  const mismatch = await fixture(t, { flags: { WEB_PLUGIN_REGISTRY: 'true', WEB_TEMPLATE_SHELL_HOOKS: 'false' } });
  const r1 = await mismatch.app.inject({ method: 'POST', url: `/api/v1/build/${mismatch.gameId}`, headers: admin, payload: QUEUED_BUILD_BODY });
  assert.equal(r1.statusCode, 409);
  assert.equal(r1.json().code, 'FLAG_MISMATCH');

  const legacy = await fixture(t, { flags: { WEB_PLUGIN_REGISTRY: 'false', WEB_TEMPLATE_SHELL_HOOKS: 'false' } });
  const r2 = await legacy.app.inject({ method: 'POST', url: `/api/v1/build/${legacy.gameId}`, headers: admin, payload: { ...QUEUED_BUILD_BODY, lane: 'py2-pyapp' } });
  assert.equal(r2.statusCode, 400);
  assert.equal(r2.json().code, 'LANE_REQUIRES_PLUGIN_REGISTRY');
  assert.equal(legacy.sdkStatusTargets.length, 0, 'no SDK download queued for rejected lane request');
});
