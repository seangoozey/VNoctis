import { gameSdkStatus, prepareGameSdk } from '../services/sdkJobs.js';

const builderUrl = () => process.env.BUILDER_URL || 'http://vnm-builder:3002';
const validGameId = id => /^[a-f0-9]{32}$/.test(id);
const adminOnly = { preHandler: async (request, reply) => {
  if (request.user?.role !== 'admin') return reply.code(request.user ? 403 : 401).send({ message: 'Admin access required.' });
} };

async function activeJobs(app) {
  const jobs = await app.prisma.workJob.findMany({
    where: { kind: 'sdk', status: { in: ['queued', 'running'] } },
    orderBy: { createdAt: 'asc' },
  });
  return jobs.map(job => ({ job, release: JSON.parse(job.input).release }));
}

export default async function sdkRoutes(app) {
  app.get('/games/:gameId/sdk', async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const status = await gameSdkStatus(app, game);
    const active = (await activeJobs(app)).find(item => item.release === status.release);
    return {
      ...status,
      ...(active ? { status: 'preparing', jobId: active.job.id, jobStatus: active.job.status } : {}),
    };
  });

  app.post('/games/:gameId/sdk/prepare', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const { status, job } = await prepareGameSdk(app, game, request.user.userId);
    if (!job) return { ...status, jobId: null };
    app.jobRunner.wake();
    return reply.code(202).send({ ...status, jobId: job.id, status: 'preparing' });
  });

  app.get('/sdk', adminOnly, async (request, reply) => {
    const response = await fetch(`${builderUrl()}/sdk`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return reply.code(response.status).send(await response.text());
    const result = await response.json();
    const active = await activeJobs(app);
    result.items = result.items.map(item => {
      const job = active.find(candidate => candidate.release === item.release)?.job;
      return { ...item, ...(job ? { jobId: job.id, jobStatus: job.status, removable: false } : {}) };
    });
    return result;
  });

  app.delete('/sdk/:release', adminOnly, async (request, reply) => {
    const { release } = request.params;
    if (!/^\d+\.\d+\.\d+$/.test(release)) return reply.code(400).send({ message: 'Invalid Ren\'Py release.' });
    const response = await fetch(`${builderUrl()}/sdk/${release}`, {
      method: 'DELETE', signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { message: text || `Builder request failed (${response.status})` }; }
    return reply.code(response.status).send(body);
  });
}
