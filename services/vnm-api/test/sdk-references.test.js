import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import sdkRoutes from '../src/routes/sdk.js';
import { annotateSdkReferences, sdkReleaseOf } from '../src/services/sdkReferences.js';

const G1 = 'a'.repeat(32);
const G2 = 'b'.repeat(32);
const G3 = 'c'.repeat(32);

const cachedItems = () => [
  { release: '8.5.2', version: '8.5.2.26010301', sizeBytes: 1000, isDefault: true, removable: false, inUse: false },
  { release: '8.6.2', version: '8.6.2.26112614', sizeBytes: 2000, isDefault: false, removable: true, inUse: false },
  { release: '7.6.3', version: '7.6.3.23091805', sizeBytes: 1500, isDefault: false, removable: true, inUse: false },
];

const sampleGames = () => [
  { id: G1, extractedTitle: 'AlphaCode', sdkTargetRelease: '8.6.2', builtSdkTarget: '8.5.2' },
  { id: G2, vndbTitle: 'BetaVN', extractedTitle: 'BetaCode', sdkTargetRelease: '8.6.2', builtSdkTarget: '8.6.2' },
  { id: G3, extractedTitle: 'GammaCode', sdkTargetRelease: null, builtSdkTarget: null },
];

const sampleCandidates = () => [
  { gameId: G3, sdkTarget: '8.6.2', hostSdkVersion: '8.6.2.26112614' },
];

test('sdkReleaseOf normalizes full engine versions to 3-part releases', () => {
  assert.equal(sdkReleaseOf('8.6.2.26112614'), '8.6.2');
  assert.equal(sdkReleaseOf('7.6.3'), '7.6.3');
  assert.equal(sdkReleaseOf('unknown'), null);
  assert.equal(sdkReleaseOf(null), null);
});

test('annotateSdkReferences separates target overrides, lane pins, and historical provenance', () => {
  const annotated = annotateSdkReferences(cachedItems(), sampleGames(), sampleCandidates(), { PY3_MODERN_HOST_SDK: '8.6.2' });
  const root = annotated.find(i => i.release === '8.5.2');
  const modern = annotated.find(i => i.release === '8.6.2');
  const py2 = annotated.find(i => i.release === '7.6.3');

  // Base root is clearly distinguished from prunable cache releases.
  assert.equal(root.isBaseRoot, true);
  assert.equal(root.cacheRole, 'base-root');
  assert.equal(root.references.provenanceCount, 1, 'G1 builtSdkTarget matches 8.5.2 base root');
  assert.equal(modern.cacheRole, 'cache-release');

  // Lane pins attach once per lane, never by listing every game in that lane.
  assert.deepEqual(py2.references.lanePins, [{ lane: 'py2-pyapp', label: 'Pinned py2-pyapp host' }]);
  assert.equal(py2.references.targetCount, 0);
  assert.equal(py2.references.provenanceCount, 0);
  assert.deepEqual(modern.references.lanePins, [{ lane: 'py3-modern', label: 'Pinned host for py3-modern lane' }]);

  // Target overrides only come from explicit sdkTargetRelease.
  assert.equal(modern.references.targetCount, 2);
  assert.deepEqual(modern.references.targetGames.map(g => g.title), ['AlphaCode', 'BetaVN']);

  // Provenance combines active builtSdkTarget and candidate hostSdkVersion/sdkTarget.
  assert.equal(modern.references.provenanceCount, 2);
  const g3 = modern.references.provenanceGames.find(g => g.id === G3);
  assert.deepEqual([...g3.via].sort(), ['hostSdkVersion', 'sdkTarget']);
  assert.equal(modern.references.gameCount, 3, 'unique union of target and provenance games');

  // Custom PY3_MODERN_HOST_SDK pin moves the lane pin role accordingly.
  const customPin = annotateSdkReferences(cachedItems(), [], [], { PY3_MODERN_HOST_SDK: '8.5.2' });
  assert.equal(customPin.find(i => i.release === '8.5.2').references.lanePins[0].lane, 'py3-modern');
  assert.equal(customPin.find(i => i.release === '8.6.2').references.lanePins.length, 0);
});

test('GET /sdk attaches references and active-job protection; prune is never blocked by references and 409 passes through', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/sdk') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ items: cachedItems() }), { status: 200 });
    }
    if (url.endsWith('/sdk/8.6.2') && init?.method === 'DELETE') {
      return new Response(JSON.stringify({ removed: true, release: '8.6.2' }), { status: 200 });
    }
    if (url.endsWith('/sdk/7.6.3') && init?.method === 'DELETE') {
      return new Response(JSON.stringify({ detail: 'Ren\'Py SDK 7.6.3 is in use or downloading' }), { status: 409 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    const role = request.headers['x-role'] || 'admin';
    request.user = { userId: 'u1', role };
  });
  app.prisma = {
    game: { findMany: async () => sampleGames() },
    webBuildCandidate: { findMany: async () => sampleCandidates() },
    workJob: {
      findMany: async () => [{ id: 'job-active-1', input: JSON.stringify({ release: '8.6.2' }) }],
    },
  };
  await app.register(sdkRoutes, { prefix: '/api/v1' });
  t.after(() => app.close());

  assert.equal((await app.inject({ url: '/api/v1/sdk', headers: { 'x-role': 'viewer' } })).statusCode, 403);

  const res = await app.inject({ url: '/api/v1/sdk' });
  assert.equal(res.statusCode, 200);
  const modern = res.json().items.find(i => i.release === '8.6.2');
  assert.equal(modern.references.targetCount, 2);
  assert.equal(modern.references.lanePins[0].lane, 'py3-modern');
  assert.equal(modern.removable, false, 'active download job still hard-protects removal');
  assert.equal(modern.jobId, 'job-active-1');

  // Referenced by targets/lane pin but not an active job: DELETE is forwarded and allowed.
  const removed = await app.inject({ method: 'DELETE', url: '/api/v1/sdk/8.6.2' });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().removed, true);

  // Builder 409 in-use response passes through with status intact.
  const busy = await app.inject({ method: 'DELETE', url: '/api/v1/sdk/7.6.3' });
  assert.equal(busy.statusCode, 409);
  assert.match(JSON.stringify(busy.json()), /in use or downloading/);
});
