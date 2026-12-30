import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import preflightRoutes from '../src/routes/preflight.js';
import { resolveLaneScanTarget } from '../src/services/preflight.js';

const gameId = 'b'.repeat(32);

async function fixture(t, fetchImpl) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-preflight-'));
  const dbPath = join(root, 'test.db');
  const db = new DatabaseSync(dbPath);
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') db.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  db.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  db.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });
  const app = Fastify();
  app.decorate('prisma', prisma);
  app.addHook('onRequest', async request => {
    const role = request.headers['x-role'];
    request.user = role ? { role } : undefined;
  });
  await app.register(preflightRoutes, { prefix: '/api/v1' });
  await prisma.game.create({
    data: { id: gameId, directoryPath: join(root, 'game-src'), directoryName: 'game-src', extractedTitle: 'Preflight Fixture' },
  });
  await prisma.gamePatch.create({
    data: { id: '11111111-1111-1111-1111-111111111111', gameId, name: 'on.zip', position: 0, enabled: true,
      manifest: JSON.stringify({ files: [{ source: 'game/a.rpy', path: 'game/a.rpy', size: 4, hash: 'x' }] }) },
  });
  await prisma.gamePatch.create({
    data: { id: '22222222-2222-2222-2222-222222222222', gameId, name: 'off.zip', position: 1, enabled: false,
      manifest: JSON.stringify({ files: [{ source: 'game/b.rpy', path: 'game/b.rpy', size: 4, hash: 'y' }] }) },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await app.close();
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });
  const send = (method, url, payload, role = 'admin') =>
    app.inject({ method, url, headers: role ? { 'x-role': role } : {}, payload });
  return { app, prisma, send };
}

test('preflight scan is admin-only, includes only enabled patches, persists and flags target drift', async t => {
  let currentTarget = '7.4.11';
  let scanCalls = 0;
  let lastScanBody = null;
  const report = {
    riskLevel: 'high', targetRelease: '7.4.11',
    findings: [{ level: 'high', code: 'legacy-video-stripped', title: 'Videos stripped', detail: '112 videos' }],
  };
  const { send } = await fixture(t, async (url, init = {}) => {
    const href = String(url);
    if (href.includes('/sdk/status')) {
      return new Response(JSON.stringify({ gameVersion: '7.4.4.1', targetRelease: currentTarget, release: currentTarget, cached: true }), { status: 200 });
    }
    if (href.endsWith('/preflight') && init.method === 'POST') {
      scanCalls += 1;
      lastScanBody = JSON.parse(init.body);
      return new Response(JSON.stringify(report), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const base = `/api/v1/games/${gameId}/preflight`;
  const initial = await send('GET', base, undefined, 'viewer');
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.json().report, null);
  assert.equal((await send('POST', base, {}, 'viewer')).statusCode, 403);
  assert.equal((await send('POST', base, {}, null)).statusCode, 401);

  const created = await send('POST', base, {});
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().report.riskLevel, 'high');
  assert.equal(created.json().staleTarget, false);
  assert.equal(lastScanBody.patches.length, 1);
  assert.equal(lastScanBody.patches[0].name, 'on.zip');
  assert.equal(lastScanBody.sdkTarget, null);
  assert.equal(scanCalls, 1);

  // Cached GET does not re-run the static scan.
  const cached = await send('GET', base, undefined, 'viewer');
  assert.equal(cached.json().report.riskLevel, 'high');
  assert.equal(scanCalls, 1);

  // SDK policy override makes the stored report stale.
  currentTarget = '8.5.2';
  const drifted = await send('GET', base, undefined, 'viewer');
  assert.equal(drifted.json().staleTarget, true);
  assert.equal(drifted.json().currentTargetRelease, '8.5.2');

  // Invalid ID / missing game
  assert.equal((await send('GET', '/api/v1/games/nothex/preflight')).statusCode, 400);
  assert.equal((await send('GET', `/api/v1/games/${'c'.repeat(32)}/preflight`)).statusCode, 404);
});

test('lint preflight forwards 409, persists completed results, and cancels on timeout', async t => {
  let mode = 'ok';
  const calls = [];
  const lintResult = {
    status: 'completed', exitCode: 0, issueCount: 3, issues: ['a', 'b', 'c'], issuesTruncated: false,
    targetRelease: '7.4.11', sdkVersion: '7.4.11',
  };
  const { send } = await fixture(t, async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method || 'GET' });
    if (href.includes('/sdk/status')) {
      return new Response(JSON.stringify({ targetRelease: '7.4.11', release: '7.4.11' }), { status: 200 });
    }
    if (href.endsWith('/preflight/lint') && init.method === 'POST') {
      if (mode === '409') return new Response(JSON.stringify({ detail: "Ren'Py SDK 7.4.11 is not cached." }), { status: 409 });
      if (mode === 'timeout') {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Response(JSON.stringify(lintResult), { status: 200 });
    }
    if (href.includes('/preflight/lint/') && init.method === 'DELETE') {
      return new Response(JSON.stringify({ status: 'cancelling' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const url = `/api/v1/games/${gameId}/preflight/lint`;
  mode = '409';
  const conflict = await send('POST', url, { timeoutSeconds: 120 });
  assert.equal(conflict.statusCode, 409);
  assert.match(conflict.json().message, /not cached/);

  mode = 'ok';
  const ok = await send('POST', url, {});
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().lint.issueCount, 3);
  assert.equal(ok.json().lintTargetStale, false);

  mode = 'timeout';
  const timedOut = await send('POST', url, { timeoutSeconds: 30 });
  assert.equal(timedOut.statusCode, 504);
  assert.match(timedOut.json().message, /timed out/i);
  const cancels = calls.filter(c => c.method === 'DELETE' && c.href.includes('/preflight/lint/'));
  assert.equal(cancels.length, 1);
  // Timed-out run must not overwrite the previously stored lint result.
  const after = await send('GET', `/api/v1/games/${gameId}/preflight`, undefined, 'viewer');
  assert.equal(after.json().lint.issueCount, 3);
});

test('lane scan target resolution mirrors lane host pinning and explicit overrides', () => {
  const laneFlags = { pluginRegistry: true, laneRouting: true, py3ModernHostSdk: '8.5.2', flagMismatch: false };
  assert.deepEqual(resolveLaneScanTarget(laneFlags, '7.5.1', null), { laneMode: true, lane: 'py2-pyapp', hostRelease: '7.6.3' });
  assert.deepEqual(resolveLaneScanTarget(laneFlags, '7.5.1', 'py3-modern'), { laneMode: true, lane: 'py3-modern', hostRelease: '8.5.2' });
  assert.deepEqual(resolveLaneScanTarget({ ...laneFlags, laneRouting: false }, '7.5.1', null), { laneMode: true, lane: 'py3-modern', hostRelease: '8.5.2' });
  assert.equal(resolveLaneScanTarget({ pluginRegistry: false }, '7.5.1', null).laneMode, false);
  assert.equal(resolveLaneScanTarget({ ...laneFlags, flagMismatch: true }, '7.5.1', null).laneMode, false);
});

test('plugin lane preflight compares staleness to lane host SDK and honors ?lane override', async t => {
  const prev = {
    plugin: process.env.WEB_PLUGIN_REGISTRY,
    shell: process.env.WEB_TEMPLATE_SHELL_HOOKS,
    routing: process.env.WEB_LANE_ROUTING,
  };
  process.env.WEB_PLUGIN_REGISTRY = 'true';
  process.env.WEB_TEMPLATE_SHELL_HOOKS = 'true';
  process.env.WEB_LANE_ROUTING = 'true';
  t.after(() => {
    for (const [key, envName] of [['plugin', 'WEB_PLUGIN_REGISTRY'], ['shell', 'WEB_TEMPLATE_SHELL_HOOKS'], ['routing', 'WEB_LANE_ROUTING']]) {
      if (prev[key] === undefined) delete process.env[envName];
      else process.env[envName] = prev[key];
    }
  });

  let lastBody = null;
  let reportToReturn = {
    riskLevel: 'high', targetRelease: '7.5.1', buildLane: null,
    findings: [{ level: 'high', code: 'legacy-video-stripped', title: 'Videos stripped', detail: '401 videos' }],
  };
  const { prisma, send } = await fixture(t, async (url, init = {}) => {
    const href = String(url);
    if (href.includes('/sdk/status')) {
      return new Response(JSON.stringify({ gameVersion: '7.5.1', targetRelease: '7.5.1', release: '7.5.1', cached: true }), { status: 200 });
    }
    if (href.endsWith('/preflight') && init.method === 'POST') {
      lastBody = JSON.parse(init.body);
      return new Response(JSON.stringify(reportToReturn), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });
  await prisma.game.update({ where: { id: gameId }, data: { webPreflightJson: JSON.stringify(reportToReturn) } });

  const base = `/api/v1/games/${gameId}/preflight`;
  assert.equal((await send('GET', `${base}?lane=bogus`)).statusCode, 400);
  assert.equal((await send('POST', base, { lane: 'bogus' })).statusCode, 400);

  // Legacy 7.5.1 report is stale against pinned lane host 7.6.3 even though legacy targetRelease also 7.5.1.
  const initial = await send('GET', base);
  assert.equal(initial.json().staleTarget, true);
  assert.equal(initial.json().currentScanTargetRelease, '7.6.3');
  assert.equal(initial.json().currentScanLane, 'py2-pyapp');

  // Scan default lane -> builder returns 7.6.3 report; immediately fresh (not falsely stale).
  reportToReturn = { riskLevel: 'low', targetRelease: '7.6.3', buildLane: 'py2-pyapp', findings: [] };
  const scanned = await send('POST', base, {});
  assert.equal(scanned.statusCode, 200);
  assert.equal(scanned.json().staleTarget, false);
  assert.equal(scanned.json().lanePluginMode, true);

  // Same report is stale if admin selects py3-modern lane override in Build Options.
  const modernView = await send('GET', `${base}?lane=py3-modern`);
  assert.equal(modernView.json().staleTarget, true);
  assert.equal(modernView.json().currentScanTargetRelease, '8.5.2');

  reportToReturn = { riskLevel: 'low', targetRelease: '8.5.2', buildLane: 'py3-modern', findings: [] };
  const scannedModern = await send('POST', base, { lane: 'py3-modern' });
  assert.equal(lastBody.lane, 'py3-modern');
  assert.equal(scannedModern.json().staleTarget, false);
});

test('overlapping preflight POST scans for one game are serialized on the API', async t => {
  let inFlight = 0;
  let maxInFlight = 0;
  let call = 0;
  const { send } = await fixture(t, async (url, init = {}) => {
    const href = String(url);
    if (href.includes('/sdk/status')) {
      return new Response(JSON.stringify({ gameVersion: '7.5.1', targetRelease: '7.5.1', release: '7.5.1' }), { status: 200 });
    }
    if (href.endsWith('/preflight') && init.method === 'POST') {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      call += 1;
      const myCall = call;
      await new Promise(resolve => setTimeout(resolve, myCall === 1 ? 80 : 10));
      inFlight -= 1;
      return new Response(JSON.stringify({ riskLevel: 'low', targetRelease: '7.6.3', buildLane: 'py2-pyapp', marker: myCall, findings: [] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const base = `/api/v1/games/${gameId}/preflight`;
  const [first, second] = await Promise.all([send('POST', base, {}), send('POST', base, {})]);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(maxInFlight, 1, 'builder scans for same game never overlap');
  const after = (await send('GET', base)).json();
  assert.equal(after.report.marker, 2, 'second (latest) scan result is the stored report');
});
