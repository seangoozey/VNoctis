import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import preflightRoutes from '../src/routes/preflight.js';
import buildRoutes from '../src/routes/build.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import { buildBuildRecipe, diffBuildRecipes, hashBuildRecipe } from '../src/services/buildRecipe.js';

const gameId = 'c'.repeat(32);

test('buildRecipe hashing is canonical, patch-order-aware, and excludes cache-bypass flags', () => {
  const base = buildBuildRecipe({
    lane: 'py3-modern', hostRelease: '8.6.2', compressAssets: true, usePatches: true,
    patchIds: ['p2', 'p1'], patchRevision: 3, legacyImageLookup: 'auto', pluginRegistry: true,
  });
  const reorderedKeys = buildBuildRecipe({
    pluginOverrides: {}, legacyImageLookup: 'auto', lane: 'py3-modern', hostRelease: '8.6.2',
    patchRevision: 3, patchIds: ['p2', 'p1'], compressAssets: true, usePatches: true, pluginRegistry: true,
  });
  assert.equal(hashBuildRecipe(base), hashBuildRecipe(reorderedKeys));
  assert.match(hashBuildRecipe(base), /^[0-9a-f]{64}$/);

  const swappedOrder = buildBuildRecipe({
    lane: 'py3-modern', hostRelease: '8.6.2', patchIds: ['p1', 'p2'], patchRevision: 3, pluginRegistry: true,
  });
  assert.notEqual(hashBuildRecipe(base), hashBuildRecipe(swappedOrder), 'patch application order must affect recipe hash');

  const diffLookups = buildBuildRecipe({ lane: 'py3-modern', hostRelease: '8.6.2', legacyImageLookup: 'on', pluginRegistry: true });
  const diffRef = buildBuildRecipe({ lane: 'py3-modern', hostRelease: '8.6.2', legacyImageLookup: 'auto', pluginRegistry: true });
  assert.deepEqual(diffBuildRecipes(diffLookups, diffRef), ['image lookup mode']);
  const diffNone = diffBuildRecipes(diffRef, buildBuildRecipe({ lane: 'py3-modern', hostRelease: '8.6.2', pluginRegistry: true }));
  assert.deepEqual(diffNone, []);

  // usePatches=false suppresses patch IDs and revision so stale patch counters never pollute an unpatched recipe.
  const noPatches = buildBuildRecipe({ usePatches: false, patchIds: ['p1'], patchRevision: 99 });
  assert.deepEqual(noPatches.patchIds, []);
  assert.equal(noPatches.patchRevision, 0);
});

async function fixture(t, { flags = {}, onBuilderPreflight = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-pf-recipe-'));
  const builds = join(root, 'web-builds');
  await mkdir(builds, { recursive: true });
  const dbPath = join(root, 'test.db');
  const db = new DatabaseSync(dbPath);
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') db.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  db.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  db.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });
  const app = Fastify({ logger: false });
  const env = {
    WEB_PLUGIN_REGISTRY: 'true',
    WEB_TEMPLATE_SHELL_HOOKS: 'true',
    WEB_LANE_ROUTING: 'false',
    WEB_PLAYWRIGHT_GATE: 'false',
    PY3_MODERN_HOST_SDK: '8.6.2',
    WEB_BUILDS_PATH: builds,
    SDK_TEST_RELEASE: '8.6.2',
    ...flags,
  };
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);

  const originalFetch = globalThis.fetch;
  let lastBuilderPreflightBody = null;
  globalThis.fetch = async (input, init = {}) => {
    const href = String(input);
    if (href.includes('/sdk/status')) {
      const release = new URL(href).searchParams.get('targetRelease') || process.env.SDK_TEST_RELEASE || '8.6.2';
      return new Response(JSON.stringify({
        gameVersion: release === '7.6.3' ? '7.5.1.1' : '8.5.2.26010301',
        release, targetRelease: release, configuredVersion: '8.5.2', cached: true, status: 'configured',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (href.endsWith('/preflight') && init.method === 'POST') {
      lastBuilderPreflightBody = JSON.parse(init.body);
      const custom = onBuilderPreflight ? onBuilderPreflight(lastBuilderPreflightBody) : {};
      return new Response(JSON.stringify({
        riskLevel: 'low', targetRelease: lastBuilderPreflightBody.hostOverride || (lastBuilderPreflightBody.lane === 'py2-pyapp' ? '7.6.3' : '8.6.2'),
        buildLane: lastBuilderPreflightBody.lane || 'py3-modern', hostOverride: lastBuilderPreflightBody.hostOverride || null,
        findings: [], buildBlocked: false, ...custom,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch in preflight-recipe test: ${href} ${init.method || 'GET'}`);
  };

  app.decorate('prisma', prisma);
  app.addHook('onRequest', async request => {
    if (request.headers['x-role']) request.user = { role: request.headers['x-role'], userId: 'u1' };
  });
  const runner = createJobRunner(app, { storage: join(root, 'imports'), logs: join(root, 'logs') });
  runner.wake = () => {};
  app.decorate('jobRunner', runner);
  await app.register(preflightRoutes, { prefix: '/api/v1' });
  await app.register(buildRoutes, { prefix: '/api/v1' });
  await prisma.game.create({
    data: { id: gameId, directoryPath: join(root, 'src'), directoryName: 'src', extractedTitle: 'Recipe Fixture' },
  });
  await prisma.gamePatch.create({
    data: { id: '11111111-1111-1111-1111-111111111111', gameId, name: 'first.zip', position: 0, enabled: true, manifest: '{"files":[]}' },
  });
  await prisma.gamePatch.create({
    data: { id: '22222222-2222-2222-2222-222222222222', gameId, name: 'second.zip', position: 1, enabled: true, manifest: '{"files":[]}' },
  });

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

  const send = (method, url, payload, role = 'admin') =>
    app.inject({ method, url, headers: role ? { 'x-role': role } : {}, payload });

  const writeActiveMarkerForJob = async (jobId, dirName = 'src') => {
    const work = await prisma.workJob.findUnique({ where: { id: jobId } });
    const input = JSON.parse(work.input);
    const dir = join(builds, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.vnm-build.json'), JSON.stringify({
      version: 1, jobId, recipeHash: input.recipeHash, buildRecipe: input.buildRecipe,
    }));
    await prisma.game.update({
      where: { id: gameId },
      data: {
        webArtifactState: 'present', buildStatus: 'built', webBuildDirName: dirName,
        webBuildPath: `/web-builds/${dirName}`, builtSdkTarget: input.sdkTarget || '8.6.2',
        activeBuildJobId: jobId, buildJobId: jobId,
      },
    });
    return input;
  };

  return {
    send, prisma, builds, writeActiveMarkerForJob,
    lastBuilderBody: () => lastBuilderPreflightBody,
  };
}

test('legacyImageLookup defaults to auto, persists via admin PUT, and validates input', async t => {
  const { send, prisma } = await fixture(t);
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).legacyImageLookup, 'auto');
  assert.equal((await send('PUT', `/api/v1/games/${gameId}/legacy-image-lookup`, { mode: 'off' }, 'viewer')).statusCode, 403);
  assert.equal((await send('PUT', `/api/v1/games/${gameId}/legacy-image-lookup`, { mode: 'sometimes' })).statusCode, 400);
  const ok = await send('PUT', `/api/v1/games/${gameId}/legacy-image-lookup`, { mode: 'off' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().legacyImageLookup, 'off');
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).legacyImageLookup, 'off');
});

test('preflight recipe freshness flags patch, compression, and lookup mode changes with human labels', async t => {
  const { send, prisma, lastBuilderBody } = await fixture(t);
  const base = `/api/v1/games/${gameId}/preflight`;
  const laneQ = 'lane=py3-modern&hostRelease=8.6.2';

  const scanned = await send('POST', base, { lane: 'py3-modern', hostRelease: '8.6.2', usePatches: true, compressAssets: true });
  assert.equal(scanned.statusCode, 200);
  assert.equal(scanned.json().staleTarget, false);
  assert.equal(scanned.json().recipeTracked, true);
  assert.equal(scanned.json().report.recipeHash, scanned.json().currentRecipeHash);
  assert.equal(lastBuilderBody().patches.length, 2, 'builder scans only enabled patches');
  assert.equal(lastBuilderBody().legacyImageLookup, 'auto');

  const getFresh = await send('GET', `${base}?${laneQ}`, undefined, 'viewer');
  assert.equal(getFresh.json().staleTarget, false);

  const getNoPatches = await send('GET', `${base}?${laneQ}&usePatches=false`);
  assert.equal(getNoPatches.json().staleTarget, true);
  assert.ok(getNoPatches.json().recipeDiffFields.includes('patches'));
  assert.ok(getNoPatches.json().staleReasons.length > 0);

  // Rescan with usePatches=false -> builder receives zero patches and new report matches unpatched view only.
  const scannedNoPatches = await send('POST', base, { lane: 'py3-modern', hostRelease: '8.6.2', usePatches: false });
  assert.equal(scannedNoPatches.statusCode, 200);
  assert.equal(lastBuilderBody().patches.length, 0);
  assert.equal(lastBuilderBody().compressAssets, true);
  assert.equal(scannedNoPatches.json().staleTarget, false);
  assert.equal(scannedNoPatches.json().report.buildRecipe.usePatches, false);
  assert.equal((await send('GET', `${base}?${laneQ}&usePatches=false`)).json().staleTarget, false);
  assert.equal((await send('GET', `${base}?${laneQ}`)).json().staleTarget, true);

  // Draft lookup mode via GET query marks recipe-stale without writing game row and without scanTargetStale.
  const draftLookup = await send('GET', `${base}?${laneQ}&usePatches=false&legacyImageLookup=on`);
  assert.equal(draftLookup.json().staleTarget, true);
  assert.equal(draftLookup.json().scanTargetStale, false, 'recipe-only staleness must not be reported as host target staleness');
  assert.ok(draftLookup.json().recipeDiffFields.includes('image lookup mode'));
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).legacyImageLookup, 'auto', 'draft query must not persist lookup mode');
  assert.equal((await send('GET', `${base}?legacyImageLookup=bogus`)).statusCode, 400);

  // Change image lookup policy on game -> stale with specific label until rescanned.
  await send('PUT', `/api/v1/games/${gameId}/legacy-image-lookup`, { mode: 'on' });
  const afterLookup = await send('GET', `${base}?${laneQ}&usePatches=false`);
  assert.equal(afterLookup.json().staleTarget, true);
  assert.ok(afterLookup.json().recipeDiffFields.includes('image lookup mode'));

  // POST body legacyImageLookup persists on game and stamps matching hash.
  const rescanOn = await send('POST', base, { lane: 'py3-modern', hostRelease: '8.6.2', usePatches: false, legacyImageLookup: 'on' });
  assert.equal(rescanOn.json().staleTarget, false);
  assert.equal(lastBuilderBody().legacyImageLookup, 'on');
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).legacyImageLookup, 'on');

  // Bad legacyImageLookup on POST rejected before builder call.
  assert.equal((await send('POST', base, { legacyImageLookup: 'bogus' })).statusCode, 400);

  // patchRevision bump invalidates patched preflight.
  const rescanPatched = await send('POST', base, { lane: 'py3-modern', hostRelease: '8.6.2', usePatches: true, compressAssets: true });
  assert.equal(rescanPatched.json().staleTarget, false);
  await prisma.game.update({ where: { id: gameId }, data: { patchRevision: { increment: 1 } } });
  const staleAfterRevision = await send('GET', `${base}?${laneQ}&usePatches=true`);
  assert.equal(staleAfterRevision.json().staleTarget, true);
  assert.ok(staleAfterRevision.json().recipeDiffFields.includes('patches'));
});

test('build slot routing and 409 guard protect active builds whose recipe differs', async t => {
  const { send, prisma, writeActiveMarkerForJob } = await fixture(t, { flags: { WEB_PLAYWRIGHT_GATE: 'false' } });
  const url = `/api/v1/build/${gameId}`;

  const b1 = await send('POST', url, { slot: 'auto', compressAssets: true });
  assert.equal(b1.statusCode, 202, JSON.stringify(b1.json()));
  assert.equal(b1.json().slot, 'active');
  await writeActiveMarkerForJob(b1.json().jobId, 'src');

  // Same recipe on auto -> still active (no pointless candidate reroute).
  const b2 = await send('POST', url, { slot: 'auto', compressAssets: true });
  assert.equal(b2.statusCode, 202, JSON.stringify(b2.json()));
  assert.equal(b2.json().slot, 'active');
  // Simulate b2 finishing so its queued active build does not block subsequent requests with BUILD_IN_PROGRESS.
  await prisma.workJob.updateMany({ where: { id: b2.json().jobId }, data: { status: 'done' } });
  await prisma.game.update({ where: { id: gameId }, data: { buildStatus: 'built' } });

  // Different compression recipe on auto (gate off) -> rerouted to candidate automatically.
  const b3 = await send('POST', url, { slot: 'auto', compressAssets: false });
  assert.equal(b3.statusCode, 202);
  assert.equal(b3.json().slot, 'candidate');

  // Direct slot:'active' overwrite with changed recipe -> 409 ACTIVE_RECIPE_DIFFERS and no WorkJob created.
  const beforeCount = await prisma.workJob.count({ where: { kind: 'build' } });
  const blocked = await send('POST', url, { slot: 'active', compressAssets: false });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().code, 'ACTIVE_RECIPE_DIFFERS');
  assert.ok(blocked.json().diffFields.includes('asset compression'));
  assert.equal(await prisma.workJob.count({ where: { kind: 'build' } }), beforeCount);

  // Explicit confirmation allows active build and records recipe + legacyImageLookup in job input.
  const confirmed = await send('POST', url, { slot: 'active', compressAssets: false, confirmActiveRecipeChange: true, legacyImageLookup: 'off' });
  assert.equal(confirmed.statusCode, 202);
  assert.equal(confirmed.json().slot, 'active');
  const work = await prisma.workJob.findUnique({ where: { id: confirmed.json().jobId } });
  const input = JSON.parse(work.input);
  assert.equal(input.legacyImageLookup, 'off');
  assert.equal(input.buildRecipe.legacyImageLookup, 'off');
  assert.equal(input.buildRecipe.compressAssets, false);
  assert.match(input.recipeHash, /^[0-9a-f]{64}$/);
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).legacyImageLookup, 'off');

  assert.equal((await send('POST', url, { legacyImageLookup: 'bogus' })).statusCode, 400);
});

test('playwrightGate keeps routing all builds to candidate regardless of recipe match', async t => {
  const { send, writeActiveMarkerForJob } = await fixture(t, { flags: { WEB_PLAYWRIGHT_GATE: 'true' } });
  const url = `/api/v1/build/${gameId}`;
  const b1 = await send('POST', url, { slot: 'auto' });
  assert.equal(b1.statusCode, 202, JSON.stringify(b1.json()));
  await writeActiveMarkerForJob(b1.json().jobId, 'src');
  const b2 = await send('POST', url, { slot: 'active', compressAssets: false });
  assert.equal(b2.statusCode, 202, JSON.stringify(b2.json()));
  assert.equal(b2.json().slot, 'candidate');
});
