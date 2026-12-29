import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { PrismaClient } from '@prisma/client';
import jobsRoutes from '../src/routes/jobs.js';
import buildRoutes from '../src/routes/build.js';
import internalRoutes from '../src/routes/internal.js';
import importRoutes from '../src/routes/import.js';
import libraryRoutes from '../src/routes/library.js';
import { createJobRunner } from '../src/services/jobRunner.js';
import { writeBuildMarker } from '../src/services/buildArtifacts.js';

const admin = { 'x-role': 'admin', 'x-user': 'admin-user' };
const viewer = { 'x-role': 'viewer', 'x-user': 'viewer-user' };
const exists = p => access(p).then(() => true, () => false);

function multipartBody(parts, boundary = 'vnm-test-boundary') {
  const chunks = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    chunks.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function makeZip(zipPath, entries) {
  const script = `import sys, zipfile
z = zipfile.ZipFile(sys.argv[1], 'w')
for item in sys.argv[2:]:
    path, _, content = item.partition('::')
    z.writestr(path, content)
z.close()`;
  execFileSync('python3', ['-c', script, zipPath, ...entries.map(([k, v]) => `${k}::${v}`)]);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-artifact-test-'));
  const games = join(root, 'games'), builds = join(root, 'web-builds');
  await mkdir(games, { recursive: true });
  await mkdir(builds, { recursive: true });
  const database = new DatabaseSync(join(root, 'test.db'));
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') database.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  database.exec('ALTER TABLE Game ADD COLUMN publishStatus TEXT NOT NULL DEFAULT "not_published"; ALTER TABLE Game ADD COLUMN publishedAt DATETIME; ALTER TABLE Game ADD COLUMN publishedVersion TEXT;');
  database.close();
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'test.db').replaceAll('\\', '/')}` } } });
  const app = Fastify({ logger: false });
  const prev = { WEB_BUILDS_PATH: process.env.WEB_BUILDS_PATH, GAMES_PATH: process.env.GAMES_PATH, SDK_TEST_RELEASE: process.env.SDK_TEST_RELEASE };
  process.env.WEB_BUILDS_PATH = builds;
  process.env.GAMES_PATH = games;
  process.env.SDK_TEST_RELEASE = '8.5.2';
  process.env.COVERS_PATH = join(root, 'covers');
  process.env.SCREENSHOTS_PATH = join(root, 'screenshots');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/sdk/status')) {
      const release = process.env.SDK_TEST_RELEASE || '8.5.2';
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
  const handlers = new Map();
  const origRegister = runner.register.bind(runner);
  runner.register = (kind, handler) => { handlers.set(kind, handler); return origRegister(kind, handler); };
  app.decorate('jobRunner', runner);
  await app.register(multipart);
  await app.register(jobsRoutes, { prefix: '/api/v1' });
  await app.register(buildRoutes, { prefix: '/api/v1' });
  await app.register(internalRoutes, { prefix: '/api/v1' });
  await app.register(importRoutes, { prefix: '/api/v1' });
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

  const seedGame = async (dirName = 'GameDir') => {
    const id = 'b'.repeat(32);
    const src = join(games, dirName);
    await mkdir(join(src, 'game'), { recursive: true });
    await writeFile(join(src, 'game', 'script.rpy'), 'label start:\n    return');
    await prisma.game.create({ data: { id, directoryPath: src, directoryName: dirName, extractedTitle: 'Test Game' } });
    const activeRoot = join(builds, dirName);
    await mkdir(activeRoot, { recursive: true });
    await writeFile(join(activeRoot, 'index.html'), '<html><head></head><body>ACTIVE ORIGINAL</body></html>');
    await writeBuildMarker(activeRoot, { gameId: id, jobId: 'old-job', builtAt: new Date().toISOString(), sdkTarget: '8.5.2', source: 'builder' });
    await prisma.game.update({ where: { id }, data: {
      buildStatus: 'built', webArtifactState: 'present', webBuildPath: `/web-builds/${dirName}`, webBuildDirName: dirName,
      builtAt: new Date(), builtSdkTarget: '8.5.2', builtPatchRevision: 0, webSaveDirectory: 'ActiveSaves',
    } });
    return { id, activeRoot };
  };

  const mockContext = id => ({
    directory: join(root, 'job-context', id), signal: new AbortController().signal,
    progress: async () => {}, log: async () => {},
  });

  return { app, prisma, root, games, builds, runner, handlers, seedGame, mockContext };
}

test('candidate build slots never clobber active state, promote reversibly, update verdict, and delete cleanly', async t => {
  const f = await fixture(t);
  const { app, prisma, builds } = f;
  const { id, activeRoot } = await f.seedGame();
  const auth = admin;

  // Slot=auto resolves to candidate when SDK target differs from active build.
  process.env.SDK_TEST_RELEASE = '7.4.11';
  const q1 = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: auth, payload: { slot: 'auto' } });
  assert.equal(q1.statusCode, 202, q1.body);
  assert.equal(q1.json().slot, 'candidate');
  const cand1 = q1.json().candidateId;
  assert.ok(cand1);
  assert.equal((await prisma.game.findUnique({ where: { id } })).buildStatus, 'built');

  // Slot=auto also resolves to candidate when usePatches=false even on same SDK.
  process.env.SDK_TEST_RELEASE = '8.5.2';
  const q2 = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: auth, payload: { slot: 'auto', usePatches: false } });
  assert.equal(q2.statusCode, 202, q2.body);
  assert.equal(q2.json().slot, 'candidate');

  // Slot=candidate explicit while another active build is in progress is allowed;
  // active build state is unaffected by candidate callbacks.
  const candRel = `.vnm-candidates/${id}/${cand1}`;
  const candAbs = join(builds, candRel);
  await mkdir(candAbs, { recursive: true });
  await writeFile(join(candAbs, 'index.html'), '<html><head></head><body>CANDIDATE NEW</body></html>');
  await writeFile(join(candAbs, 'size-filler.bin'), 'x'.repeat(1024));
  await writeBuildMarker(candAbs, { gameId: id, jobId: q1.json().jobId, builtAt: new Date().toISOString(), sdkTarget: '7.4.11', source: 'builder' });

  const cb = await app.inject({ method: 'POST', url: `/api/v1/internal/build/${q1.json().jobId}/status`, headers: auth,
    payload: { status: 'done', webBuildPath: `/web-builds/${candRel}`, saveDirectory: 'ShouldNotApply', sizeBytes: 1050 } });
  assert.equal(cb.statusCode, 200, cb.body);

  const gameAfterCand = await prisma.game.findUnique({ where: { id } });
  assert.equal(gameAfterCand.buildStatus, 'built');
  assert.equal(gameAfterCand.builtSdkTarget, '8.5.2');
  assert.equal(gameAfterCand.webSaveDirectory, 'ActiveSaves', 'candidate never changes active save destination');
  assert.equal(gameAfterCand.webArtifactState, 'present');
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /ACTIVE ORIGINAL/);

  // Detail includes candidates + artifact events for admin only.
  const detailAdmin = await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: auth });
  const bodyAdmin = detailAdmin.json();
  assert.equal(bodyAdmin.candidates.length, 2, 'built candidate plus still-queued candidate both have card records');
  assert.equal(bodyAdmin.candidates.find(c => c.id === cand1).id, cand1);
  const cand2FromQueue = bodyAdmin.candidates.find(c => c.id !== cand1);
  assert.equal(cand2FromQueue.id, q2.json().candidateId);
  assert.equal(cand2FromQueue.buildStatus, 'queued');
  assert.equal(typeof bodyAdmin.candidates.find(c => c.id === cand1).sizeBytes, 'number');
  assert.ok(bodyAdmin.artifactEvents.some(e => e.action === 'candidate-built'));
  const detailViewer = await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: viewer });
  assert.equal(detailViewer.json().candidates, undefined);

  // Candidate test-play metadata endpoint is admin-only.
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${id}/candidates/${cand1}`, headers: viewer })).statusCode, 403);
  const candGet = await app.inject({ method: 'GET', url: `/api/v1/library/${id}/candidates/${cand1}`, headers: auth });
  assert.equal(candGet.json().webBuildPath, `/web-builds/${candRel}`);

  // Verdict validation + update.
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cand1}/verdict`, headers: auth, payload: { verdict: 'great' } })).statusCode, 400);
  const v = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cand1}/verdict`, headers: auth, payload: { verdict: 'working' } });
  assert.equal(v.json().verdict, 'working');

  // Reversible promote: candidate becomes active, old active moves into candidate slot.
  const p1 = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cand1}/promote`, headers: auth });
  assert.equal(p1.statusCode, 200, p1.body);
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /CANDIDATE NEW/);
  assert.match(await readFile(join(candAbs, 'index.html'), 'utf8'), /ACTIVE ORIGINAL/);
  assert.equal(p1.json().game.builtSdkTarget, '7.4.11');
  assert.equal(p1.json().game.buildSource, 'builder');
  assert.equal(p1.json().game.activeBuildJobId, q1.json().jobId);
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cand1 } })).sdkTarget, '8.5.2');

  // Promote back restores original active build.
  const p2 = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cand1}/promote`, headers: auth });
  assert.equal(p2.statusCode, 200, p2.body);
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /ACTIVE ORIGINAL/);
  assert.equal(p2.json().game.builtSdkTarget, '8.5.2');

  // Clean up the second candidate created by q2 via simulated build + delete.
  const cand2 = q2.json().candidateId;
  const cand2Abs = join(builds, `.vnm-candidates/${id}/${cand2}`);
  await mkdir(cand2Abs, { recursive: true });
  await writeFile(join(cand2Abs, 'index.html'), 'q2');
  await writeFile(join(cand2Abs, 'blob.bin'), 'z'.repeat(2048));
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${q2.json().jobId}/status`, headers: auth, payload: { status: 'done', webBuildPath: `/web-builds/.vnm-candidates/${id}/${cand2}` } });
  const del = await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/candidates/${cand2}`, headers: auth });
  assert.equal(del.statusCode, 200, del.body);
  assert.ok(del.json().bytesFreed >= 2048);
  assert.equal(await exists(cand2Abs), false, 'files deleted from disk');
  const retired = await prisma.webBuildCandidate.findUnique({ where: { id: cand2 } });
  assert.ok(retired && retired.removedAt, 'record kept after files removed');
});

test('build artifact removal and abandonment keep history and metadata, leave Gallery, and rebuild restores them', async t => {
  const { app, prisma, builds } = await fixture(t);
  const dir = 'RemoveMe';
  const id = 'c'.repeat(32);
  await prisma.game.create({ data: { id, directoryPath: join(builds, '..', dir), directoryName: dir, extractedTitle: 'Remove Me', buildStatus: 'built', webArtifactState: 'present', builtAt: new Date('2026-12-01T00:00:00Z'), builtSdkTarget: '8.5.2', webBuildPath: `/web-builds/${dir}` } });
  await mkdir(join(builds, dir), { recursive: true });
  await writeFile(join(builds, dir, 'index.html'), '<html><head></head></html>');
  await writeFile(join(builds, dir, 'asset.bin'), 'm'.repeat(4096));
  await mkdir(join(builds, 'logs'), { recursive: true });
  await writeFile(join(builds, 'logs', 'keep-me.log'), 'log history');

  const galBefore = (await app.inject({ method: 'GET', url: '/api/v1/library?forGallery=true', headers: admin })).json();
  assert.ok(galBefore.some(g => g.id === id));

  // Switching to native launchMode never deletes files by itself.
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}`, headers: admin, payload: { launchMode: 'native' } });
  assert.equal(await exists(join(builds, dir, 'index.html')), true);

  // Remove artifacts.
  const rmRes = await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/build-artifacts`, headers: admin, payload: { state: 'deleted', reason: 'No longer needed for web' } });
  assert.equal(rmRes.statusCode, 200, rmRes.body);
  const afterRm = rmRes.json();
  assert.equal(afterRm.webArtifactState, 'deleted');
  assert.equal(afterRm.buildStatus, 'built', 'last job outcome unchanged');
  assert.equal(afterRm.builtSdkTarget, '8.5.2');
  assert.ok(afterRm.builtAt, 'builtAt preserved');
  assert.equal(afterRm.webArtifactReason, 'No longer needed for web');
  assert.ok(afterRm.webArtifactFreedBytes >= 4096);
  assert.equal(await exists(join(builds, dir)), false);
  assert.equal(await exists(join(builds, 'logs', 'keep-me.log')), true);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin })).json().artifactEvents[0].action, 'removed');

  // Viewer cannot remove artifacts.
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/build-artifacts`, headers: viewer, payload: { state: 'deleted' } })).statusCode, 403);

  // Back on auto: deleted web artifact means no Gallery web play.
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}`, headers: admin, payload: { launchMode: 'auto' } });
  const galAfter = (await app.inject({ method: 'GET', url: '/api/v1/library?forGallery=true', headers: admin })).json();
  assert.ok(!galAfter.some(g => g.id === id), 'deleted web artifact off Gallery');

  // Active rebuild via slot=active restores present state and Gallery visibility.
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'active' } });
  assert.equal(q.statusCode, 202, q.body);
  assert.equal(q.json().slot, 'active');
  await mkdir(join(builds, dir), { recursive: true });
  await writeFile(join(builds, dir, 'index.html'), '<html><head></head><body>REBUILT</body></html>');
  const done = await app.inject({ method: 'POST', url: `/api/v1/internal/build/${q.json().jobId}/status`, headers: admin, payload: { status: 'done', webBuildPath: `/web-builds/${dir}`, saveDirectory: 'GameSaves', sizeBytes: 500 } });
  assert.equal(done.statusCode, 200, done.body);
  const restored = await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin });
  assert.equal(restored.json().webArtifactState, 'present');
  assert.equal(restored.json().webArtifactReason, null);
  assert.equal(restored.json().buildSource, 'builder');
  assert.ok((await app.inject({ method: 'GET', url: '/api/v1/library?forGallery=true', headers: admin })).json().some(g => g.id === id));

  // Failed rebuild keeps prior active files and present artifact state.
  const qFail = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'active' } });
  const fail = await app.inject({ method: 'POST', url: `/api/v1/internal/build/${qFail.json().jobId}/status`, headers: admin, payload: { status: 'failed', error: 'compile failed' } });
  assert.equal(fail.statusCode, 200, fail.body);
  const afterFail = await prisma.game.findUnique({ where: { id } });
  assert.equal(afterFail.buildStatus, 'built', 'prior playable build keeps status built');
  assert.equal(afterFail.webArtifactState, 'present');

  // Abandon state works too.
  const ab = await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/build-artifacts`, headers: admin, payload: { state: 'abandoned' } });
  assert.equal(ab.json().webArtifactState, 'abandoned');
});

test('explicit prebuilt web ZIP import validates atomically and starts Untested under auto', async t => {
  const f = await fixture(t);
  const { app, builds, root } = f;
  const { id, activeRoot } = await f.seedGame('ZipTarget');

  // Invalid ZIP (not a web build) fails without touching active build.
  const badZip = join(root, 'bad.zip');
  makeZip(badZip, [['readme.txt', 'hello']]);
  const badBody = multipartBody([{ name: 'file', filename: 'bad.zip', data: readFileSync(badZip) }]);
  const badRes = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/web-build-zip`, headers: { ...admin, 'content-type': badBody.contentType }, payload: badBody.payload });
  assert.equal(badRes.statusCode, 400, badRes.body);
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /ACTIVE ORIGINAL/);

  // Malicious zip-slip entry is rejected and never written.
  const evilZip = join(root, 'evil.zip');
  makeZip(evilZip, [['../escaped.html', 'evil'], ['index.html', '<html><head></head></html>']]);
  const evilBody = multipartBody([{ name: 'file', filename: 'evil.zip', data: readFileSync(evilZip) }]);
  const evilRes = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/web-build-zip`, headers: { ...admin, 'content-type': evilBody.contentType }, payload: evilBody.payload });
  assert.equal(evilRes.statusCode, 400);
  assert.equal(await exists(join(builds, 'escaped.html')), false);
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /ACTIVE ORIGINAL/);

  // Valid nested prebuilt web ZIP succeeds atomically.
  const okZip = join(root, 'ok.zip');
  makeZip(okZip, [['RenpyWeb/index.html', '<html><head></head><body>ZIP IMPORTED</body></html>'], ['RenpyWeb/renpy.js', 'var renpy = {};']]);
  const okBody = multipartBody([{ name: 'file', filename: 'ok.zip', data: readFileSync(okZip) }]);
  const okRes = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/web-build-zip`, headers: { ...admin, 'content-type': okBody.contentType }, payload: okBody.payload });
  assert.equal(okRes.statusCode, 200, okRes.body);
  assert.equal(okRes.json().game.buildSource, 'prebuilt-zip');
  assert.equal(okRes.json().game.webArtifactState, 'present');
  assert.equal(okRes.json().game.effectiveLaunchMode, 'untested');
  assert.match(await readFile(join(activeRoot, 'index.html'), 'utf8'), /ZIP IMPORTED/);
  assert.ok(await exists(join(activeRoot, 'renpy.js')));

  // Auto hides prebuilt zip from Gallery until admin explicitly sets Web.
  const galAuto = (await app.inject({ method: 'GET', url: '/api/v1/library?forGallery=true', headers: admin })).json();
  assert.ok(!galAuto.some(g => g.id === id));
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}`, headers: admin, payload: { launchMode: 'web' } });
  const galWeb = (await app.inject({ method: 'GET', url: '/api/v1/library?forGallery=true', headers: admin })).json();
  const found = galWeb.find(g => g.id === id);
  assert.ok(found);
  assert.equal(found.galleryPlayMode, 'web');
});

test('folder upload batches + shared finalization match archive import behavior and block collisions/traversal', async t => {
  const { app, prisma, games, handlers, mockContext } = await fixture(t);
  const token = randomUUID();

  // Traversal path rejected and staging removed.
  const trav = multipartBody([{ name: 'files', filename: encodeURIComponent('../evil.rpy'), data: 'bad' }]);
  const travRes = await app.inject({ method: 'POST', url: `/api/v1/library/import-folder/${token}`, headers: { ...admin, 'content-type': trav.contentType }, payload: trav.payload });
  assert.equal(travRes.statusCode, 400);
  assert.equal(await exists(join(games, '.vnm-staging', `folder-${token}`)), false);

  // Batch 1 and batch 2 of valid folder files.
  for (const parts of [
    [{ name: 'files', filename: encodeURIComponent('MyFolder/game/script.rpy'), data: 'label start:\n    return' }],
    [{ name: 'files', filename: encodeURIComponent('MyFolder/game/options.rpy'), data: 'define config.name = "Folder Uploaded Title"' }],
  ]) {
    const b = multipartBody(parts);
    const r = await app.inject({ method: 'POST', url: `/api/v1/library/import-folder/${token}`, headers: { ...admin, 'content-type': b.contentType }, payload: b.payload });
    assert.equal(r.statusCode, 200, r.body);
  }
  const comp = await app.inject({ method: 'POST', url: `/api/v1/library/import-folder/${token}/complete`, headers: admin, payload: { rootName: 'MyFolder' } });
  assert.equal(comp.statusCode, 202, comp.body);
  const jobId = comp.json().jobId;
  const work = await prisma.workJob.findUnique({ where: { id: jobId } });
  const input = JSON.parse(work.input);
  await handlers.get('import')({ id: jobId }, input, mockContext(jobId));

  const imported = await prisma.game.findFirst({ where: { directoryName: 'MyFolder' } });
  assert.ok(imported);
  assert.equal(imported.extractedTitle, 'Folder Uploaded Title');
  assert.equal(imported.sourceMissing, false);
  assert.ok(imported.sourceLastSeenAt);
  assert.ok(await exists(join(games, 'MyFolder', 'game', 'script.rpy')));
  assert.equal(await exists(join(games, '.vnm-staging', `folder-${token}`)), false, 'staging cleaned after finalize');

  // Collision with existing folder returns 409.
  const token2 = randomUUID();
  const b2 = multipartBody([{ name: 'files', filename: encodeURIComponent('MyFolder/game/other.rpy'), data: 'label x: pass' }]);
  await app.inject({ method: 'POST', url: `/api/v1/library/import-folder/${token2}`, headers: { ...admin, 'content-type': b2.contentType }, payload: b2.payload });
  const comp2 = await app.inject({ method: 'POST', url: `/api/v1/library/import-folder/${token2}/complete`, headers: admin, payload: { rootName: 'MyFolder' } });
  assert.equal(comp2.statusCode, 409);
  assert.equal(comp2.json().code, 'FOLDER_EXISTS');

  // Archive import runs the same shared finalizer and produces the same registration shape.
  const zipPath = join(games, '..', 'ArchiveGame.zip');
  makeZip(zipPath, [['ArchiveGame/game/script.rpy', 'label start:\n    return'], ['ArchiveGame/game/options.rpy', 'define config.name = "Archive Title"']]);
  const archId = randomUUID();
  await handlers.get('import')({ id: archId }, { name: 'ArchiveGame.zip', archive: zipPath }, mockContext(archId));
  const archGame = await prisma.game.findFirst({ where: { directoryName: 'ArchiveGame' } });
  assert.ok(archGame);
  assert.equal(archGame.extractedTitle, 'Archive Title');
  assert.equal(archGame.sourceMissing, false);
  assert.equal(typeof archGame.sourceLastSeenAt?.getTime, 'function');
});

test('unmanaged build entries are listed for admins and removed only on explicit cleanup', async t => {
  const { app, builds } = await fixture(t);
  await mkdir(join(builds, 'mystery-dir'), { recursive: true });
  await writeFile(join(builds, 'mystery-dir', 'file.bin'), 'a'.repeat(500));
  await mkdir(join(builds, '.vnm-hidden-sys'), { recursive: true });

  const listViewer = await app.inject({ method: 'GET', url: '/api/v1/library/unmanaged-build-entries', headers: viewer });
  assert.equal(listViewer.statusCode, 403);
  const list = await app.inject({ method: 'GET', url: '/api/v1/library/unmanaged-build-entries', headers: admin });
  assert.equal(list.statusCode, 200);
  const names = list.json().entries.map(e => e.name);
  assert.ok(names.includes('mystery-dir'));
  assert.ok(!names.includes('.vnm-hidden-sys'));

  // Active or .vnm- names cannot be smuggled into cleanup.
  const bad = await app.inject({ method: 'POST', url: '/api/v1/library/unmanaged-build-entries/cleanup', headers: admin, payload: { names: ['logs', '.vnm-hidden-sys', '../games'] } });
  assert.equal(bad.statusCode, 200);
  assert.equal(bad.json().removed.length, 0);
  assert.ok(await exists(join(builds, '.vnm-hidden-sys')));

  const clean = await app.inject({ method: 'POST', url: '/api/v1/library/unmanaged-build-entries/cleanup', headers: admin, payload: { names: ['mystery-dir'] } });
  assert.equal(clean.json().removed.length, 1);
  assert.ok(clean.json().bytesFreed >= 500);
  assert.equal(await exists(join(builds, 'mystery-dir')), false);
});

test('activeBuildJob tracks promoted job, path fallback finds old active, and launchMode changes never drop build records', async t => {
  const f = await fixture(t);
  const { app, prisma, builds } = f;
  const { id, activeRoot } = await f.seedGame('FallbackDir');
  // Simulate legacy record where webBuildDirName wasn't recorded and active path lives at webBuildPath basename.
  await prisma.game.update({ where: { id }, data: { webBuildDirName: null, webBuildPath: '/web-builds/FallbackDir', buildJobId: null } });

  // Create a candidate build and promote it.
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'candidate' } });
  const cid = q.json().candidateId;
  const jobId = q.json().jobId;
  const candDir = join(builds, `.vnm-candidates/${id}/${cid}`);
  await mkdir(candDir, { recursive: true });
  await writeFile(join(candDir, 'index.html'), '<html><head></head><body>FROM CANDIDATE</body></html>');
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${jobId}/status`, headers: admin, payload: { status: 'done', webBuildPath: `/web-builds/.vnm-candidates/${id}/${cid}` } });

  const p = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cid}/promote`, headers: admin });
  assert.equal(p.statusCode, 200, p.body);
  const detail = p.json().game;
  // Promote response `game` comes from prisma update (no activeBuildJob field); fetch GET /library/:id:
  const full = await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin });
  const body = full.json();
  assert.ok(body.activeBuildJob, 'activeBuildJob returned for promoted candidate job');
  assert.equal(body.activeBuildJob.id, jobId);
  assert.equal(body.activeBuildJob.status, 'done');
  assert.equal(body.candidates.length, 1, 'old active build retained as a build card via webBuildPath fallback');
  assert.equal(body.candidates[0].sdkTarget, '8.5.2');

  // Switching launchMode web -> native -> web never destroys build records or candidate files.
  for (const mode of ['web', 'native', 'web']) {
    const r = await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}`, headers: admin, payload: { launchMode: mode } });
    assert.equal(r.statusCode, 200);
    const d = await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin });
    assert.equal(d.json().candidates.length, 1, `candidate records intact for launchMode=${mode}`);
  }
  assert.equal(await exists(join(builds, 'FallbackDir', 'index.html')), true);
  assert.ok((await readFile(join(builds, 'FallbackDir', 'index.html'), 'utf8')).includes('FROM CANDIDATE'));
  assert.ok(activeRoot); // original activeRoot was legacy path; FallbackDir holds promoted content.
});

test('POST /build repairs stale queued buildStatus flag without active jobs and still 409s real active jobs with code', async t => {
  const f = await fixture(t);
  const { app, prisma } = f;
  const { id } = await f.seedGame('StaleFlagGame');

  // Simulate stale denormalized flag: game says 'queued' but no BuildJob/WorkJob is active.
  await prisma.game.update({ where: { id }, data: { buildStatus: 'queued' } });
  await prisma.workJob.deleteMany({ where: { gameId: id } });
  await prisma.buildJob.deleteMany({ where: { gameId: id } });

  const r1 = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'active' } });
  assert.equal(r1.statusCode, 202, r1.body);

  // Now there IS a real queued build job: duplicate submission returns 409 with code and clear message.
  const r2 = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'active' } });
  assert.equal(r2.statusCode, 409);
  assert.equal(r2.json().code, 'BUILD_IN_PROGRESS');
  assert.match(r2.json().message, /already queued or running/);
});

test('build labels/notes, buildLabel input, promotion label swap, and non-destructive candidate retire keep evidence', async t => {
  const f = await fixture(t);
  const { app, prisma, builds } = f;
  const { id } = await f.seedGame('LabNotesGame');

  // 1. Queue candidate build with a buildLabel -> snapshotted into WorkJob.input and WebBuildCandidate.label on completion.
  const q = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'candidate', buildLabel: 'Initial candidate label' } });
  assert.equal(q.statusCode, 202, q.body);
  const cid = q.json().candidateId;
  const jobId = q.json().jobId;
  const candDir = `.vnm-candidates/${id}/${cid}`;
  await mkdir(join(builds, candDir), { recursive: true });
  await writeFile(join(builds, candDir, 'index.html'), '<html><head></head><body>CAND</body></html>');
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${jobId}/status`, headers: admin, payload: { status: 'done', webBuildPath: `/web-builds/${candDir}` } });

  let candRow = await prisma.webBuildCandidate.findUnique({ where: { id: cid } });
  assert.equal(candRow.label, 'Initial candidate label');

  // 2. Edit label + notes via build-meta (candidate and active).
  const p1 = await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}/build-meta`, headers: admin, payload: { candidateId: cid, label: '7.4.11 codec test', notes: 'Boots but video missing; codec H.264 not decoded' } });
  assert.equal(p1.statusCode, 200, p1.body);
  const p2 = await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}/build-meta`, headers: admin, payload: { candidateId: null, label: 'Active baseline', notes: 'Known good web build' } });
  assert.equal(p2.statusCode, 200);

  // 3. Promote candidate -> candidate label/notes move to active Game, old active label/notes move into slot.
  const promo = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cid}/promote`, headers: admin });
  assert.equal(promo.statusCode, 200, promo.body);
  let detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin })).json();
  assert.equal(detail.webBuildLabel, '7.4.11 codec test');
  assert.equal(detail.webBuildNotes, 'Boots but video missing; codec H.264 not decoded');
  assert.equal(detail.candidates.length, 1, 'old active moved into slot');
  assert.equal(detail.candidates[0].label, 'Active baseline');
  assert.equal(detail.candidates[0].notes, 'Known good web build');

  // 4. Build a fresh candidate to test Destroy with reason keeps everything.
  const q2 = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'candidate', buildLabel: 'Doomed build' } });
  const cid2 = q2.json().candidateId, job2 = q2.json().jobId;
  const cand2Dir = `.vnm-candidates/${id}/${cid2}`;
  await mkdir(join(builds, cand2Dir), { recursive: true });
  await writeFile(join(builds, cand2Dir, 'index.html'), 'doomed');
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${job2}/status`, headers: admin, payload: { status: 'done', webBuildPath: `/web-builds/${cand2Dir}` } });
  await app.inject({ method: 'PATCH', url: `/api/v1/library/${id}/build-meta`, headers: admin, payload: { candidateId: cid2, notes: 'Limitation: audio codec unsupported' } });
  await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cid2}/verdict`, headers: admin, payload: { verdict: 'broken' } });

  const del = await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/candidates/${cid2}`, headers: admin, payload: { reason: 'Audio stutters on mobile Safari' } });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(await exists(join(builds, cand2Dir)), false, 'build files deleted from disk');

  detail = (await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin })).json();
  assert.equal(detail.candidates.length, 1, 'removed candidate no longer in live candidate list');
  assert.equal(detail.retiredBuilds.length, 1, 'removed candidate appears in retiredBuilds');
  const rb = detail.retiredBuilds[0];
  assert.equal(rb.id, cid2);
  assert.equal(rb.label, 'Doomed build');
  assert.equal(rb.notes, 'Limitation: audio codec unsupported');
  assert.equal(rb.verdict, 'broken');
  assert.equal(rb.jobId, job2, 'log jobId link preserved on retired build');
  assert.equal(rb.removedReason, 'Audio stutters on mobile Safari');

  // Promote on retired candidate is refused cleanly; second DELETE is idempotent and still keeps record.
  const p3 = await app.inject({ method: 'POST', url: `/api/v1/library/${id}/candidates/${cid2}/promote`, headers: admin });
  assert.equal(p3.statusCode, 409);
  assert.equal(p3.json().code, 'CANDIDATE_FILES_REMOVED');
  const del2 = await app.inject({ method: 'DELETE', url: `/api/v1/library/${id}/candidates/${cid2}`, headers: admin, payload: { reason: 'again' } });
  assert.equal(del2.statusCode, 200);
  assert.equal((await prisma.webBuildCandidate.findUnique({ where: { id: cid2 } })).removedReason, 'Audio stutters on mobile Safari');
});

test('GET /jobs/:id/log honors maxBytes page size for fast catch-up', async t => {
  const f = await fixture(t);
  const { app, prisma, builds } = f;
  const job = await prisma.workJob.create({ data: { id: 'log-page-job', kind: 'build', status: 'done', stage: 'done', title: 'Log job', input: '{}' } });
  const logsDir = join(builds, 'logs');
  await mkdir(logsDir, { recursive: true });
  const text = 'L'.repeat(200000) + '\n';
  await writeFile(join(logsDir, `${job.id}.log`), text);
  const r = await app.inject({ method: 'GET', url: `/api/v1/jobs/${job.id}/log?offset=0&maxBytes=1048576`, headers: admin });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json();
  assert.equal(j.size, Buffer.byteLength(text));
  assert.equal(j.offset, j.size, 'single large page reads whole log in one request');
  assert.equal(j.done, true);
});

test('failed candidate builds keep a candidate failure card and appear in failedBuilds alongside failed active builds', async t => {
  const f = await fixture(t);
  const { app, prisma } = f;
  const { id } = await f.seedGame('FailedHistoryGame');

  const qc = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'candidate', buildLabel: 'Try SDK 9.9.9' } });
  assert.equal(qc.statusCode, 202);
  const failCand = await app.inject({ method: 'POST', url: `/api/v1/internal/build/${qc.json().jobId}/status`, headers: admin, payload: { status: 'failed', error: 'Compile error in script.rpy: syntax error' } });
  assert.equal(failCand.statusCode, 200);

  // Failed active rebuild on game with prior active files leaves buildStatus 'built' via buildFailureStatus.
  await prisma.game.update({ where: { id }, data: { buildStatus: 'built', builtAt: new Date('2026-12-01T00:00:00Z'), webBuildPath: '/web-builds/FailedHistoryGame', webArtifactState: 'present' } });
  const qa = await app.inject({ method: 'POST', url: `/api/v1/build/${id}`, headers: admin, payload: { slot: 'active', buildLabel: 'Try active rebuild' } });
  await app.inject({ method: 'POST', url: `/api/v1/internal/build/${qa.json().jobId}/status`, headers: admin, payload: { status: 'failed', error: 'web_build command failed with exit code 1' } });

  const body = (await app.inject({ method: 'GET', url: `/api/v1/library/${id}`, headers: admin })).json();
  assert.equal(body.candidates.length, 1, 'failed candidate keeps its candidate card for inspection');
  assert.equal(body.candidates[0].buildStatus, 'failed');
  assert.equal(body.candidates[0].artifactsAvailable, false);
  assert.equal(body.candidates[0].removedAt, null, 'failed candidate is never auto-removed');
  assert.equal(body.retiredBuilds.length, 0, 'failed candidate is not retired until admin explicitly retires it');
  assert.equal(body.failedBuilds.length, 2, 'both failed builds listed in failedBuilds');
  const fc = body.failedBuilds.find(x => x.jobId === qc.json().jobId);
  assert.ok(fc, 'failed candidate job present');
  assert.equal(fc.label, 'Try SDK 9.9.9');
  assert.equal(fc.slot, 'candidate');
  assert.match(fc.error, /Compile error/);
  const fa = body.failedBuilds.find(x => x.jobId === qa.json().jobId);
  assert.equal(fa.slot, 'active');
  assert.match(fa.error, /exit code 1/);
});
