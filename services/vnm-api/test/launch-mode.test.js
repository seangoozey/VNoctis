import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import libraryRoutes from '../src/routes/library.js';
import internalRoutes from '../src/routes/internal.js';
import {
  LAUNCH_MODES,
  MIN_AUTO_WEB_SDK,
  effectiveLaunchMode,
  galleryPlayMode,
  autoMeetsWebMinSpec,
} from '../src/services/launchMode.js';

const ids = Object.fromEntries(
  ['AutoWeb', 'LegacyTarget', 'OldPrebuilt', 'NativeOnly', 'Unplayable', 'Untested', 'HiddenNative', 'NativeUncapable'].map((k, i) => [
    k,
    (i + 1).toString(16).repeat(32),
  ])
);

function preflightJson(suitable = true, targetRelease = '8.5.2') {
  return JSON.stringify({ targetRelease, nativeStream: { suitableForNativeStream: suitable, windowsOnlyNativePlugins: 0 } });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-launchmode-'));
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
  app.addHook('onRequest', async (request) => {
    request.user = {
      userId: request.headers['x-user'] || 'user-1',
      role: request.headers['x-role'] || 'admin',
      nativeStreamAllowed: request.headers['x-native'] !== '0',
    };
  });
  await app.register(libraryRoutes, { prefix: '/api/v1' });
  await app.register(internalRoutes);

  const mk = (key, data) => prisma.game.create({ data: { id: ids[key], directoryPath: join(root, data.directoryName), metadataSource: 'auto', extractedTitle: key, webArtifactState: data.buildStatus === 'built' ? 'present' : 'none', ...data } });
  await mk('AutoWeb', { directoryName: 'auto-web', launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '8.5.2' });
  await mk('LegacyTarget', { directoryName: 'legacy', launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.4.11' });
  await mk('OldPrebuilt', { directoryName: 'old-prebuilt', launchMode: 'auto', buildStatus: 'built', builtSdkTarget: null });
  await mk('NativeOnly', { directoryName: 'native-only', launchMode: 'native', buildStatus: 'failed', webPreflightJson: preflightJson(true) });
  await mk('Unplayable', { directoryName: 'unplayable', launchMode: 'unplayable', buildStatus: 'built' });
  await mk('Untested', { directoryName: 'untested', launchMode: 'untested', buildStatus: 'not_built' });
  await mk('HiddenNative', { directoryName: 'hidden-native', launchMode: 'native', buildStatus: 'built', hidden: true, webPreflightJson: preflightJson(true) });
  await mk('NativeUncapable', { directoryName: 'native-uncapable', launchMode: 'native', buildStatus: 'built', webPreflightJson: preflightJson(false) });

  t.after(async () => {
    await app.close();
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const send = (method, url, payload, extraHeaders = {}) =>
    app.inject({ method, url, headers: { 'x-role': 'admin', ...extraHeaders }, payload });
  return { app, prisma, send };
}

test('launchMode resolver rules for auto, web, native, unplayable and untested', () => {
  assert.deepEqual(LAUNCH_MODES, ['auto', 'web', 'native', 'unplayable', 'untested']);
  assert.equal(MIN_AUTO_WEB_SDK, '7.6.0');

  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.6.0' }), 'web');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.5.9' }), 'untested');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '7.4.11' }), 'untested');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: '8.5.2.26010301' }), 'web');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: null }), 'web');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'built', builtSdkTarget: null, webPreflightJson: preflightJson(true, '7.4.11') }), 'untested');
  assert.equal(effectiveLaunchMode({ launchMode: 'auto', buildStatus: 'failed', builtSdkTarget: '8.5.2' }), 'untested');

  assert.equal(galleryPlayMode({ launchMode: 'web', buildStatus: 'built' }), 'web');
  assert.equal(galleryPlayMode({ launchMode: 'web', buildStatus: 'failed' }), null);
  assert.equal(galleryPlayMode({ launchMode: 'native', buildStatus: 'failed', nativeCapable: true }), 'native');
  assert.equal(galleryPlayMode({ launchMode: 'native', buildStatus: 'built', nativeCapable: true }, { nativeAllowed: false }), null);
  assert.equal(galleryPlayMode({ launchMode: 'native', nativeCapable: false }), null);
  assert.equal(galleryPlayMode({ launchMode: 'unplayable', buildStatus: 'built' }), null);
  assert.equal(galleryPlayMode({ launchMode: 'untested', buildStatus: 'built' }), null);
  assert.equal(autoMeetsWebMinSpec({ buildStatus: 'built', builtSdkTarget: 'not-a-version' }), false);
  assert.equal(autoMeetsWebMinSpec({ buildStatus: 'built', webArtifactState: 'deleted', builtSdkTarget: '8.5.2' }), false);
  assert.equal(autoMeetsWebMinSpec({ buildStatus: 'built', webArtifactState: 'abandoned', builtSdkTarget: '8.5.2' }), false);
  assert.equal(autoMeetsWebMinSpec({ buildStatus: 'built', buildSource: 'prebuilt-zip', builtSdkTarget: '8.5.2' }), false);
  assert.equal(galleryPlayMode({ launchMode: 'web', buildStatus: 'built', webArtifactState: 'deleted' }), null);
});

test('PATCH launchMode validates enum, persists, preserves metadataSource and serializer exposes modes', async t => {
  const { prisma, send } = await fixture(t);
  for (const mode of LAUNCH_MODES) {
    const res = await send('PATCH', `/api/v1/library/${ids.AutoWeb}`, { launchMode: mode });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().launchMode, mode);
    assert.ok(['web', 'native', 'unplayable', 'untested'].includes(res.json().effectiveLaunchMode));
  }
  const dbGame = await prisma.game.findUnique({ where: { id: ids.AutoWeb } });
  assert.equal(dbGame.metadataSource, 'auto', 'launchMode-only update must not mark metadata manually edited');

  const bad = await send('PATCH', `/api/v1/library/${ids.AutoWeb}`, { launchMode: 'bogus' });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, 'INVALID_LAUNCH_MODE');
});

test('GET /library?forGallery=true filters by production mode and native permission', async t => {
  const { prisma, send } = await fixture(t);

  const gal = (await send('GET', '/api/v1/library?forGallery=true', undefined, { 'x-native': '1' })).json();
  const galIds = gal.map((g) => g.id);
  assert.ok(galIds.includes(ids.AutoWeb), 'auto + built on >=7.6 target appears');
  assert.ok(galIds.includes(ids.OldPrebuilt), 'pre-existing built game without recorded SDK target stays visible');
  assert.ok(galIds.includes(ids.NativeOnly), 'explicit native-only appears even when web build failed');
  assert.ok(!galIds.includes(ids.LegacyTarget), 'legacy target auto game is Untested and off Gallery');
  assert.ok(!galIds.includes(ids.Unplayable));
  assert.ok(!galIds.includes(ids.Untested));
  assert.ok(!galIds.includes(ids.HiddenNative));
  assert.ok(!galIds.includes(ids.NativeUncapable));

  const nativeItem = gal.find((g) => g.id === ids.NativeOnly);
  assert.equal(nativeItem.galleryPlayMode, 'native');
  const webItem = gal.find((g) => g.id === ids.AutoWeb);
  assert.equal(webItem.galleryPlayMode, 'web');

  // User without native permission does not get native-only games on Gallery
  const noNative = (await send('GET', '/api/v1/library?forGallery=true', undefined, { 'x-native': '0' })).json();
  assert.ok(!noNative.some((g) => g.id === ids.NativeOnly));
  assert.ok(noNative.some((g) => g.id === ids.AutoWeb));

  // Manager default listing still includes non-production and failed-build games
  // Detail endpoint exposes buildDetails (when/how/result) for the modal Build Status section
  const jobId = 'job-detail-1';
  await prisma.buildJob.create({ data: { id: jobId, gameId: ids.NativeOnly, status: 'failed', startedAt: new Date('2026-12-20T10:00:00Z'), completedAt: new Date('2026-12-20T10:02:30Z'), error: 'boom in packaging' } });
  await prisma.workJob.create({
    data: { id: jobId, kind: 'build', title: 'Build', status: 'failed', input: JSON.stringify({ compressAssets: true, forceRecompress: false, sdkTarget: '8.5.2', patchRevision: 2, patches: [{ id: 'p1', name: 'mod-a.zip' }] }) },
  });
  await prisma.game.update({ where: { id: ids.NativeOnly }, data: { buildJobId: jobId } });
  const detail = (await send('GET', `/api/v1/library/${ids.NativeOnly}`)).json();
  assert.equal(detail.buildDetails.sdkTarget, '8.5.2');
  assert.equal(detail.buildDetails.compressAssets, true);
  assert.deepEqual(detail.buildDetails.patchNames, ['mod-a.zip']);
  assert.equal(detail.buildDetails.error, 'boom in packaging');
  assert.equal(detail.buildDetails.jobStatus, 'failed');

  const lib = (await send('GET', '/api/v1/library')).json();
  assert.equal(lib.length, 7); // all except HiddenNative
  assert.ok(lib.some((g) => g.id === ids.Unplayable));
  assert.ok(lib.some((g) => g.id === ids.LegacyTarget));
});

test('build completion callback records builtSdkTarget from snapshotted work input and auto re-evaluates', async t => {
  const { prisma, send } = await fixture(t);
  const jobId = 'job-lm-1';
  await prisma.buildJob.create({ data: { id: jobId, gameId: ids.Untested, status: 'building' } });
  await prisma.workJob.create({
    data: { id: jobId, kind: 'build', title: 'Build', status: 'running', input: JSON.stringify({ patchRevision: 4, sdkTarget: '7.5.4' }) },
  });
  await prisma.game.update({ where: { id: ids.Untested }, data: { buildJobId: jobId, launchMode: 'auto' } });

  const res = await send('POST', `/internal/build/${jobId}/status`, { status: 'done', webBuildPath: '/web-builds/x/index.html', saveDirectory: 'saves/x' });
  assert.equal(res.statusCode, 200);
  const updated = await prisma.game.findUnique({ where: { id: ids.Untested } });
  assert.equal(updated.buildStatus, 'built');
  assert.equal(updated.builtPatchRevision, 4);
  assert.equal(updated.builtSdkTarget, '7.5.4');
  assert.equal(effectiveLaunchMode(updated), 'untested', 'legacy 7.5 target SDK does not auto-qualify under 7.6 minimum');

  // A second build on 8.5.2 flips auto to Web production
  const job2 = 'job-lm-2';
  await prisma.buildJob.create({ data: { id: job2, gameId: ids.Untested, status: 'building' } });
  await prisma.workJob.create({
    data: { id: job2, kind: 'build', title: 'Build', status: 'running', input: JSON.stringify({ patchRevision: 4, sdkTarget: '8.5.2' }) },
  });
  await prisma.game.update({ where: { id: ids.Untested }, data: { buildJobId: job2 } });
  await send('POST', `/internal/build/${job2}/status`, { status: 'done', webBuildPath: '/web-builds/x/index.html', saveDirectory: 'saves/x' });
  const after = await prisma.game.findUnique({ where: { id: ids.Untested } });
  assert.equal(after.builtSdkTarget, '8.5.2');
  assert.equal(effectiveLaunchMode(after), 'web');
});
