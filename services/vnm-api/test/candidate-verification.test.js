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
import { writeBuildMarker } from '../src/services/buildArtifacts.js';
import { reconcileCandidatePromotions } from '../src/services/candidateVerification.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const viewer = { 'x-role': 'viewer', 'x-user': 'viewer-user' };
const exists = p => access(p).then(() => true, () => false);

async function fixture(t, { activePresent = true, launchMode = 'auto' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-cand-verify-'));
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
  const fetchCalls = [];
  globalThis.fetch = async (input, init) => {
    fetchCalls.push({ url: String(input), init });
    if (String(input).includes('/sdk/status')) {
      const u = new URL(String(input), 'http://x');
      const release = u.searchParams.get('targetRelease') || '8.5.2';
      const gv = process.env.GAME_ENGINE_VERSION || '8.4.0.12345';
      return new Response(JSON.stringify({ gameVersion: gv, release, targetRelease: release, configuredVersion: '8.5.2', status: 'cached', cached: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(input).includes('/verify-candidate')) {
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

  const id = 'b'.repeat(32);
  await prisma.game.create({ data: {
    id, directoryPath: join(games, 'GameDir'), directoryName: 'GameDir', extractedTitle: 'GameDir',
    buildStatus: activePresent ? 'built' : 'not_built', webArtifactState: activePresent ? 'present' : 'none',
    webBuildPath: activePresent ? '/web-builds/GameDir' : null, webBuildDirName: activePresent ? 'GameDir' : null,
    builtAt: activePresent ? new Date('2026-10-01T00:00:00Z') : null, builtSdkTarget: activePresent ? '8.5.2' : null,
    activeBuildJobId: activePresent ? 'prev-active-job' : null, launchMode,
  } });
  if (activePresent) {
    await mkdir(join(builds, 'GameDir'), { recursive: true });
    await writeFile(join(builds, 'GameDir', 'index.html'), 'ACTIVE_V1');
    await writeBuildMarker(join(builds, 'GameDir'), { gameId: id, jobId: 'prev-active-job', sdkTarget: '8.5.2' });
  }
  await prisma.user.create({ data: { id: 'admin-user', username: 'admin-test', passwordHash: 'x', role: 'admin' } });
  return { app, prisma, builds, gameId: id, fetchCalls };
}

async function stageCandidateFiles(builds, gameId, candidateId, tag) {
  const dir = join(builds, '.vnm-candidates', gameId, candidateId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.html'), tag);
  await writeBuildMarker(dir, { gameId, jobId: candidateId, sdkTarget: '8.5.2', candidateId });
  return dir;
}

const cbUrl = jobId => `/api/v1/internal/build/${jobId}/status`;
const getCand = (app, gameId, cid, headers = admin) =>
  app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers }).then(r => r.json().candidates.find(c => c.id === cid));

test('Playwright gate routes normal builds to candidate staging and auto-promotes only when both pass', async t => {
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  // (1) Build failure -> candidate record failed, not promoted, record retained.
  const f1 = await fixture(t);
  const q1 = await f1.app.inject({ method: 'POST', url: `/api/v1/build/${f1.gameId}`, headers: admin, payload: { slot: 'auto' } });
  assert.equal(q1.statusCode, 202, q1.body);
  assert.equal(q1.json().slot, 'candidate');
  const cid1 = q1.json().candidateId;
  assert.equal(q1.json().promoteOnPass, false, 'existing active build defaults auto-promotion to false');
  const gameBefore1 = await f1.prisma.game.findUnique({ where: { id: f1.gameId } });
  assert.equal(gameBefore1.buildStatus, 'built', 'active game buildStatus never flipped to queued by candidate staging');
  const fail1 = await f1.app.inject({ method: 'POST', url: cbUrl(q1.json().jobId), payload: { status: 'failed', error: 'SyntaxError in game/foo.rpy line 9', stage: 'web_build', exitCode: 1 } });
  assert.equal(fail1.statusCode, 200);
  const c1 = await getCand(f1.app, f1.gameId, cid1);
  assert.equal(c1.buildStatus, 'failed');
  assert.equal(c1.artifactsAvailable, false);
  assert.equal(c1.playwrightStatus, 'not-run');
  assert.equal(c1.failureSummary.primaryError, 'SyntaxError in game/foo.rpy line 9');
  const gAfter1 = await f1.prisma.game.findUnique({ where: { id: f1.gameId } });
  assert.equal(gAfter1.activeBuildJobId, 'prev-active-job');
  assert.equal(await (await import('node:fs/promises')).readFile(join(f1.builds, 'GameDir', 'index.html'), 'utf8'), 'ACTIVE_V1');

  // (2) Build pass + Playwright fail -> candidate kept with artifacts, not auto-promoted, manual Promote still allowed.
  const f2 = await fixture(t, { launchMode: 'native' });
  const q2 = await f2.app.inject({ method: 'POST', url: `/api/v1/build/${f2.gameId}`, headers: admin, payload: { slot: 'auto' } });
  const cid2 = q2.json().candidateId;
  await stageCandidateFiles(f2.builds, f2.gameId, cid2, 'CANDIDATE_PW_FAIL');
  await f2.app.inject({ method: 'POST', url: cbUrl(q2.json().jobId), payload: { status: 'building', stage: 'verifying' } });
  const midCand = await getCand(f2.app, f2.gameId, cid2);
  assert.equal(midCand.buildStatus, 'succeeded');
  assert.equal(midCand.playwrightStatus, 'running');
  assert.equal(midCand.artifactsAvailable, true, 'Test Play becomes available once staged');
  const promoteDuringVerify = await f2.app.inject({ method: 'POST', url: `/api/v1/library/${f2.gameId}/candidates/${cid2}/promote`, headers: admin });
  assert.equal(promoteDuringVerify.statusCode, 409);
  assert.equal(promoteDuringVerify.json().code, 'CANDIDATE_VERIFICATION_RUNNING');
  await f2.app.inject({
    method: 'POST', url: cbUrl(q2.json().jobId),
    payload: { status: 'done', webBuildPath: `/web-builds/.vnm-candidates/${f2.gameId}/${cid2}`, lane: 'py3-modern', playwrightStatus: 'failed', playwrightSummary: { status: 'failed', checks: { movieProbe: 'failed' } } },
  });
  const c2 = await getCand(f2.app, f2.gameId, cid2);
  assert.equal(c2.buildStatus, 'succeeded');
  assert.equal(c2.playwrightStatus, 'failed');
  const gAfter2 = await f2.prisma.game.findUnique({ where: { id: f2.gameId } });
  assert.equal(gAfter2.activeBuildJobId, 'prev-active-job', 'Playwright failure never replaces production');

  // (3) Build pass + Playwright pass + promoteOnPass=true -> auto-promoted atomically; manual launchMode respected.
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  const f3 = await fixture(t, { launchMode: 'native' });
  const q3 = await f3.app.inject({ method: 'POST', url: `/api/v1/build/${f3.gameId}`, headers: admin, payload: { slot: 'active', promoteOnPass: true } });
  assert.equal(q3.json().slot, 'candidate', 'Even slot=active stages into candidate while Playwright gate enabled');
  const cid3 = q3.json().candidateId;
  await stageCandidateFiles(f3.builds, f3.gameId, cid3, 'CANDIDATE_VERIFIED');
  const done3 = await f3.app.inject({
    method: 'POST', url: cbUrl(q3.json().jobId),
    payload: {
      status: 'done', webBuildPath: `/web-builds/.vnm-candidates/${f3.gameId}/${cid3}`,
      lane: 'py2-pyapp', offlineSupported: false, playwrightStatus: 'passed',
      playwrightSummary: { status: 'passed', metrics: { bootMs: 4200 } },
    },
  });
  assert.equal(done3.statusCode, 200, done3.body);
  const gAfter3 = await f3.prisma.game.findUnique({ where: { id: f3.gameId } });
  assert.equal(gAfter3.activeBuildJobId, q3.json().jobId, 'production pointer updated to verified build job');
  assert.equal(gAfter3.activeWebLane, 'py2-pyapp');
  assert.equal(gAfter3.activeWebOfflineSupported, false);
  assert.equal(gAfter3.launchMode, 'native', 'manual Gallery launchMode never clobbered by auto-promotion');
  assert.equal(await (await import('node:fs/promises')).readFile(join(f3.builds, 'GameDir', 'index.html'), 'utf8'), 'CANDIDATE_VERIFIED');
  assert.equal(await (await import('node:fs/promises')).readFile(join(f3.builds, '.vnm-candidates', f3.gameId, cid3, 'index.html'), 'utf8'), 'ACTIVE_V1', 'prior active build preserved reversibly');
  const marker3 = JSON.parse(await (await import('node:fs/promises')).readFile(join(f3.builds, 'GameDir', '.vnm-build.json'), 'utf8'));
  assert.equal(marker3.candidateId, cid3);

  // Duplicate done callback is ignored (no double swap back).
  await f3.app.inject({
    method: 'POST', url: cbUrl(q3.json().jobId),
    payload: { status: 'done', lane: 'py2-pyapp', playwrightStatus: 'passed' },
  });
  assert.equal(await (await import('node:fs/promises')).readFile(join(f3.builds, 'GameDir', 'index.html'), 'utf8'), 'CANDIDATE_VERIFIED');

  // (4) Build pass + Playwright pass + promoteOnPass=false -> promoted only on manual Promote.
  const f4 = await fixture(t);
  const q4 = await f4.app.inject({ method: 'POST', url: `/api/v1/build/${f4.gameId}`, headers: admin, payload: { slot: 'candidate' } });
  assert.equal(q4.json().promoteOnPass, false);
  const cid4 = q4.json().candidateId;
  await stageCandidateFiles(f4.builds, f4.gameId, cid4, 'CANDIDATE_MANUAL');
  await f4.app.inject({
    method: 'POST', url: cbUrl(q4.json().jobId),
    payload: { status: 'done', lane: 'py3-modern', playwrightStatus: 'passed', playwrightSummary: { status: 'passed' } },
  });
  const gBeforeManual = await f4.prisma.game.findUnique({ where: { id: f4.gameId } });
  assert.equal(gBeforeManual.activeBuildJobId, 'prev-active-job');
  const manual = await f4.app.inject({ method: 'POST', url: `/api/v1/library/${f4.gameId}/candidates/${cid4}/promote`, headers: admin });
  assert.equal(manual.statusCode, 200, manual.body);
  assert.equal((await f4.prisma.game.findUnique({ where: { id: f4.gameId } })).activeBuildJobId, q4.json().jobId);
});

test('Re-run Playwright route, verification callback, evidence auth, and destroy cleanup of sandbox saves', async t => {
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  const { app, prisma, builds, gameId } = await fixture(t);
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'candidate' } });
  const cid = q.json().candidateId;
  const candDir = await stageCandidateFiles(builds, gameId, cid, 'CAND_RERUN');
  await app.inject({ method: 'POST', url: cbUrl(q.json().jobId), payload: { status: 'done', lane: 'py3-modern', playwrightStatus: 'failed' } });

  // Seed sandbox saves on candidate domain and production-like default/py2 domains.
  const realDomain = (await prisma.webBuildCandidate.findUnique({ where: { id: cid } })).saveDomain;
  await prisma.saveDomainSnapshot.create({ data: { userId: 'admin-user', gameId, saveDomain: realDomain, payload: '{"version":1,"files":[]}', revision: 3 } });
  await prisma.saveDomainSnapshot.create({ data: { userId: 'admin-user', gameId, saveDomain: 'py2', payload: '{"version":1,"files":[]}', revision: 1 } });
  await prisma.saveDomainSnapshot.create({ data: { userId: 'admin-user', gameId, saveDomain: 'default', payload: '{"version":1,"files":[]}', revision: 1 } });

  // Viewer cannot trigger verification or fetch evidence.
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${cid}/verify`, headers: viewer })).statusCode, 403);

  const verifyRes = await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${cid}/verify`, headers: admin });
  assert.equal(verifyRes.statusCode, 202, verifyRes.body);
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cid } })).playwrightStatus, 'running');
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/library/${gameId}/candidates/${cid}/verify`, headers: admin })).statusCode, 409);

  // Evidence endpoints read from .vnm-evidence/<cid>/ (admin only).
  const evDir = join(builds, '.vnm-evidence', cid);
  await mkdir(evDir, { recursive: true });
  await writeFile(join(evDir, 'report.json'), JSON.stringify({ status: 'passed', checks: { boot: 'passed' } }));
  await writeFile(join(evDir, 'movie.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const repRes = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${cid}/evidence`, headers: admin });
  assert.equal(repRes.statusCode, 200);
  assert.equal(repRes.json().status, 'passed');
  const imgRes = await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${cid}/evidence/movie.png`, headers: admin });
  assert.equal(imgRes.statusCode, 200);
  assert.equal(imgRes.headers['content-type'], 'image/png');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${cid}/evidence/movie.png`, headers: viewer })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}/candidates/${cid}/evidence/..%2Freport.json`, headers: admin })).statusCode, 400);

  // Internal verification result callback with promoteOnPass=false does NOT auto-promote.
  const resultCb = await app.inject({
    method: 'POST', url: `/api/v1/internal/candidates/${cid}/verification`,
    payload: { gameId, playwrightStatus: 'passed', playwrightSummary: { status: 'passed' } },
  });
  assert.equal(resultCb.statusCode, 200, resultCb.body);
  assert.equal(resultCb.json().candidate.playwrightStatus, 'passed');
  assert.equal((await prisma.game.findUnique({ where: { id: gameId } })).activeBuildJobId, 'prev-active-job');

  // Destroy removes build files AND candidate sandbox saves, preserving default/py2 saves and record.
  const del = await app.inject({ method: 'DELETE', url: `/api/v1/library/${gameId}/candidates/${cid}`, headers: admin, payload: { reason: 'finished experiment' } });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(del.json().sandboxSavesDeleted, 1);
  assert.equal(await exists(candDir), false);
  const remaining = await prisma.saveDomainSnapshot.findMany({ where: { gameId } });
  assert.deepEqual(remaining.map(r => r.saveDomain).sort(), ['default', 'py2']);
  const retired = (await app.inject({ method: 'GET', url: `/api/v1/library/${gameId}`, headers: admin })).json().retiredBuilds.find(r => r.id === cid);
  assert.ok(retired, 'retired record kept');
  assert.equal(retired.removedReason, 'finished experiment');
});

test('Auto lane routing prepares pinned 7.6.3 host SDK via SDK job target override', async t => {
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  process.env.WEB_PLUGIN_REGISTRY = 'true';
  process.env.WEB_TEMPLATE_SHELL_HOOKS = 'true';
  process.env.WEB_LANE_ROUTING = 'true';
  process.env.GAME_ENGINE_VERSION = '7.4.6.1234567';
  const { app, gameId, prisma } = await fixture(t);
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${gameId}`, headers: admin, payload: { slot: 'auto' } });
  assert.equal(q.statusCode, 202, q.body);
  assert.equal(q.json().promoteOnPass, false, 'active build present defaults promoteOnPass to false even on auto lane routing');
  const row = await prisma.webBuildCandidate.findUnique({ where: { id: q.json().candidateId } });
  assert.equal(row.sdkTarget, '7.6.3');
  assert.equal(row.hostSdkVersion, '7.6.3');
  const wj = await prisma.workJob.findUnique({ where: { id: q.json().jobId } });
  assert.equal(JSON.parse(wj.input).sdkTarget, '7.6.3');
});

test('Startup reconciliation fixes DB marker mismatch and restores interrupted swap staging idempotently', async t => {
  process.env.WEB_PLAYWRIGHT_GATE = 'true';
  const { prisma, builds, gameId } = await fixture(t);
  const cid = '11111111-2222-4333-8444-555555555555';
  const candDir = await stageCandidateFiles(builds, gameId, cid, 'CAND_DISK_WON');
  await prisma.webBuildCandidate.create({
    data: { id: cid, gameId, dirName: `.vnm-candidates/${gameId}/${cid}`, jobId: 'job-cand-1', buildStatus: 'succeeded', sdkTarget: '8.5.2' },
  });

  // Case A: disk active folder has candidate's files & marker, DB still points to prev-active-job.
  const activeDir = join(builds, 'GameDir');
  await rm(activeDir, { recursive: true, force: true });
  await mkdir(activeDir, { recursive: true });
  await writeFile(join(activeDir, 'index.html'), 'CAND_DISK_WON');
  await writeBuildMarker(activeDir, { gameId, jobId: 'job-cand-1', sdkTarget: '8.5.2', candidateId: cid, lane: 'py2-pyapp' });

  const s1 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.equal(s1.syncedGames, 1);
  const g1 = await prisma.game.findUnique({ where: { id: gameId } });
  assert.equal(g1.activeBuildJobId, 'job-cand-1');
  assert.equal(g1.activeWebLane, 'py2-pyapp');
  const s2 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.equal(s2.syncedGames, 0, 'second run is a no-op');

  // Case B: interrupted swap left stagingSwap and removed activeDir; candidate dir empty/missing.
  const stagingSwap = join(builds, '.vnm-staging', `promote-${cid}`);
  await rm(activeDir, { recursive: true, force: true });
  await mkdir(stagingSwap, { recursive: true });
  await writeFile(join(stagingSwap, 'index.html'), 'STAGING_RESCUE');
  const s3 = await reconcileCandidatePromotions(prisma, console, builds);
  assert.ok(s3.restoredSwaps >= 1);
  const restoredActive = await exists(join(activeDir, 'index.html'));
  const restoredCand = await exists(join(candDir, 'index.html'));
  assert.ok(restoredActive || restoredCand, 'rescued files placed into a valid build slot');
  assert.equal(await exists(stagingSwap), false, 'staging swap dir drained after restore');
});
