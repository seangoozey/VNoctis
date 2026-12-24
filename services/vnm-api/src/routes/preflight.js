import { randomUUID } from 'node:crypto';
import {
  builderPreflightUrl,
  loadEnabledPatches,
  preflightPayload,
  responseError,
} from '../services/preflight.js';

const validGameId = id => /^[a-f0-9]{32}$/.test(id);
const adminOnly = { preHandler: async (request, reply) => {
  if (request.user?.role !== 'admin') return reply.code(request.user ? 403 : 401).send({ message: 'Admin access required.' });
} };

export default async function preflightRoutes(app) {
  app.get('/games/:gameId/preflight', async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    return preflightPayload(app, game);
  });

  app.post('/games/:gameId/preflight', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const patches = await loadEnabledPatches(app.prisma, gameId);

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
    const updated = await app.prisma.game.update({
      where: { id: gameId },
      data: { webPreflightJson: JSON.stringify(report), webPreflightAt: new Date() },
    });
    return preflightPayload(app, updated);
  });

  app.post('/games/:gameId/preflight/lint', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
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
    return preflightPayload(app, updated);
  });
}
