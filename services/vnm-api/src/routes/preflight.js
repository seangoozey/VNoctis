import { randomUUID } from 'node:crypto';
import {
  SUPPORTED_PY3_HOSTS,
  VALID_PREFLIGHT_LANES,
  builderPreflightUrl,
  loadEnabledPatches,
  preflightPayload,
  responseError,
} from '../services/preflight.js';

import { normalizeImageLookupMode, VALID_IMAGE_LOOKUP_MODES } from '../services/buildRecipe.js';

const validGameId = id => /^[a-f0-9]{32}$/.test(id);
const validLane = lane => lane === undefined || lane === null || VALID_PREFLIGHT_LANES.includes(lane);
const validHostRelease = h => h === undefined || h === null || SUPPORTED_PY3_HOSTS.includes(h);

function parseBoolOption(raw, defaultValue) {
  if (raw === undefined || raw === null) return defaultValue;
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return null;
}
const adminOnly = { preHandler: async (request, reply) => {
  if (request.user?.role !== 'admin') return reply.code(request.user ? 403 : 401).send({ message: 'Admin access required.' });
} };

// Serialize per-game scans so an overlapping manual click cannot interleave and
// overwrite a newer stored report with an older scan's result.
const scanLocks = new Map();
function withGameScanLock(gameId, fn) {
  const prev = scanLocks.get(gameId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  scanLocks.set(gameId, run);
  return run.finally(() => { if (scanLocks.get(gameId) === run) scanLocks.delete(gameId); });
}

export default async function preflightRoutes(app) {
  app.get('/games/:gameId/preflight', async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const expectedLane = request.query?.lane || null;
    if (!validLane(request.query?.lane)) return reply.code(400).send({ message: 'lane must be py3-modern or py2-pyapp.' });
    const hostRelease = request.query?.hostRelease || null;
    if (!validHostRelease(request.query?.hostRelease)) return reply.code(400).send({ message: 'hostRelease must be 8.5.2 or 8.6.2 when provided.' });
    if (hostRelease && expectedLane === 'py2-pyapp') return reply.code(400).send({ message: 'hostRelease override is only supported on py3-modern.' });
    const usePatches = parseBoolOption(request.query?.usePatches, true);
    const compressAssets = parseBoolOption(request.query?.compressAssets, true);
    if (usePatches === null || compressAssets === null) return reply.code(400).send({ message: 'usePatches and compressAssets must be true or false.' });
    const rawLookupQuery = request.query?.legacyImageLookup;
    if (rawLookupQuery !== undefined && !VALID_IMAGE_LOOKUP_MODES.includes(rawLookupQuery)) {
      return reply.code(400).send({ message: `legacyImageLookup must be one of: ${VALID_IMAGE_LOOKUP_MODES.join(', ')}.` });
    }
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    return preflightPayload(app, game, expectedLane, hostRelease, {
      usePatches, compressAssets, ...(rawLookupQuery ? { legacyImageLookup: rawLookupQuery } : {}),
    });
  });

  app.post('/games/:gameId/preflight', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const lane = request.body?.lane || null;
    if (!validLane(request.body?.lane)) return reply.code(400).send({ message: 'lane must be py3-modern or py2-pyapp.' });
    const hostRelease = request.body?.hostRelease || null;
    if (!validHostRelease(request.body?.hostRelease)) return reply.code(400).send({ message: 'hostRelease must be 8.5.2 or 8.6.2 when provided.' });
    if (hostRelease && lane === 'py2-pyapp') return reply.code(400).send({ message: 'hostRelease override is only supported on py3-modern.' });
    const usePatches = parseBoolOption(request.body?.usePatches, true);
    const compressAssets = parseBoolOption(request.body?.compressAssets, true);
    if (usePatches === null || compressAssets === null) return reply.code(400).send({ message: 'usePatches and compressAssets must be booleans.' });
    let bodyLookupMode = null;
    if (request.body?.legacyImageLookup !== undefined && request.body?.legacyImageLookup !== null) {
      try { bodyLookupMode = normalizeImageLookupMode(request.body.legacyImageLookup); }
      catch (err) { return reply.code(err.statusCode || 400).send({ message: err.message }); }
    }
    return withGameScanLock(gameId, async () => {
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const effectiveLookup = bodyLookupMode !== null
      ? bodyLookupMode
      : (VALID_IMAGE_LOOKUP_MODES.includes(game.legacyImageLookup) ? game.legacyImageLookup : 'auto');
    const enabledPatches = usePatches ? await loadEnabledPatches(app.prisma, gameId) : [];
    const patches = usePatches ? enabledPatches : [];

    let response;
    try {
      response = await fetch(builderPreflightUrl('/preflight'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gamePath: game.directoryPath,
          gameId,
          sdkTarget: game.sdkTargetRelease || null,
          patches,
          ...(lane ? { lane } : {}),
          ...(hostRelease ? { hostOverride: hostRelease } : {}),
          legacyImageLookup: effectiveLookup,
          compressAssets,
        }),
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      return reply.code(504).send({ message: err?.name === 'TimeoutError' ? 'Preflight scan timed out.' : `Builder unreachable: ${err.message}` });
    }
    if (!response.ok) {
      const err = await responseError(response);
      return reply.code(response.status).send({ message: err.message });
    }
    const report = await response.json();
    const stamped = await preflightPayload(
      app,
      { ...game, webPreflightJson: JSON.stringify(report), legacyImageLookup: effectiveLookup },
      lane,
      hostRelease,
      { usePatches, compressAssets, legacyImageLookup: effectiveLookup, enabledPatches, stampReportRecipe: true },
    );
    const updated = await app.prisma.game.update({
      where: { id: gameId },
      data: {
        webPreflightJson: JSON.stringify(stamped.report),
        webPreflightAt: new Date(),
        ...(game.legacyImageLookup !== effectiveLookup ? { legacyImageLookup: effectiveLookup } : {}),
      },
    });
    return preflightPayload(app, updated, lane, hostRelease, { usePatches, compressAssets, legacyImageLookup: effectiveLookup, enabledPatches });
    });
  });

  app.put('/games/:gameId/legacy-image-lookup', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const mode = request.body?.mode ?? request.body?.legacyImageLookup;
    if (!VALID_IMAGE_LOOKUP_MODES.includes(mode)) {
      return reply.code(400).send({ message: `mode must be one of: ${VALID_IMAGE_LOOKUP_MODES.join(', ')}.` });
    }
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const updated = game.legacyImageLookup === mode
      ? game
      : await app.prisma.game.update({ where: { id: gameId }, data: { legacyImageLookup: mode } });
    return { legacyImageLookup: updated.legacyImageLookup || 'auto' };
  });

  app.post('/games/:gameId/preflight/lint', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    if (!validLane(request.body?.lane)) return reply.code(400).send({ message: 'lane must be py3-modern or py2-pyapp.' });
    const lane = request.body?.lane || null;
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const rawTimeout = Number(request.body?.timeoutSeconds ?? 180);
    const timeoutSeconds = Number.isFinite(rawTimeout) ? Math.min(Math.max(Math.round(rawTimeout), 30), 600) : 180;
    const patches = await loadEnabledPatches(app.prisma, gameId);
    const jobId = randomUUID();

    let response;
    try {
      response = await fetch(builderPreflightUrl('/preflight/lint'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId,
          gamePath: game.directoryPath,
          gameId,
          sdkTarget: game.sdkTargetRelease || null,
          timeoutSeconds,
          patches,
          ...(lane ? { lane } : {}),
        }),
        signal: AbortSignal.timeout((timeoutSeconds + 45) * 1000),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        try {
          await fetch(builderPreflightUrl(`/preflight/lint/${jobId}`), {
            method: 'DELETE',
            signal: AbortSignal.timeout(5000),
          });
        } catch { /* Best-effort cancellation. */ }
        return reply.code(504).send({ message: `Lint check timed out after ${timeoutSeconds} seconds.` });
      }
      return reply.code(502).send({ message: `Builder unreachable: ${err.message}` });
    }
    if (!response.ok) {
      const err = await responseError(response);
      return reply.code(response.status).send({ message: err.message });
    }
    const lint = await response.json();
    const updated = await app.prisma.game.update({
      where: { id: gameId },
      data: { webLintJson: JSON.stringify(lint), webLintAt: new Date() },
    });
    return preflightPayload(app, updated, lane);
  });
}
