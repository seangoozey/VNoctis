import { gameSdkStatus, prepareGameSdk } from '../services/sdkJobs.js';
import { getWebBuilderFlags } from '../services/featureFlags.js';
import { SUPPORTED_PY3_HOSTS, resolvePy3HostDecision } from '../services/preflight.js';
import { annotateSdkReferences } from '../services/sdkReferences.js';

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

async function sdkStatusPayload(app, game) {
  const status = await gameSdkStatus(app, game);
  const target = status.targetRelease || status.release;
  const active = (await activeJobs(app)).find(item => item.release === target);
  const gameVersion = typeof status.gameVersion === 'string' ? status.gameVersion : null;
  const major = gameVersion ? parseInt(gameVersion.split('.')[0], 10) : null;
  const defaultLane = Number.isFinite(major) && major < 8 ? 'py2-pyapp' : 'py3-modern';
  const flags = getWebBuilderFlags();
  let preflightReport = null;
  try { preflightReport = game.webPreflightJson ? JSON.parse(game.webPreflightJson) : null; } catch { preflightReport = null; }
  const autoHostDecision = resolvePy3HostDecision({ lane: 'py3-modern', flags, preflightReport });
  const lr = preflightReport?.laneResolution;
  const preflightAutoApplies = lr?.lane === 'py3-modern'
    && lr.defaultPy3HostRelease === (flags.py3ModernHostSdk || '8.6.2')
    && SUPPORTED_PY3_HOSTS.includes(lr.autoHostRelease);
  return {
    ...status,
    legacyImageLookup: game.legacyImageLookup || 'auto',
    ...(active ? { status: 'preparing', jobId: active.job.id, jobStatus: active.job.status } : {}),
    lanePreview: {
      defaultLane,
      lanes: {
        'py3-modern': {
          hostRelease: flags.py3ModernHostSdk,
          autoHostRelease: autoHostDecision.hostRelease,
          autoHostSource: autoHostDecision.source,
          autoHostReason: preflightAutoApplies && autoHostDecision.source === 'preflight-auto' ? (lr.autoReason || autoHostDecision.reason) : null,
          supportedHosts: SUPPORTED_PY3_HOSTS,
          keywordSpeakerCount: preflightAutoApplies ? Number(lr.keywordSpeakerCount || 0) : 0,
          offlineSupported: true,
          label: 'Modern Py3',
        },
        'py2-pyapp': { hostRelease: '7.6.3', offlineSupported: false, label: 'Py2 Native Runtime' },
      },
      flags,
    },
  };
}

export default async function sdkRoutes(app) {
  app.get('/games/:gameId/sdk', async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    return sdkStatusPayload(app, game);
  });

  app.put('/games/:gameId/sdk/policy', adminOnly, async (request, reply) => {
    const { gameId } = request.params;
    if (!validGameId(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    const game = await app.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const target = request.body?.targetRelease ?? null;
    if (target !== null && (typeof target !== 'string' || !/^\d+\.\d+\.\d+$/.test(target))) {
      return reply.code(400).send({ message: 'targetRelease must be null or an exact major.minor.patch release.' });
    }
    const updated = await app.prisma.game.update({ where: { id: gameId }, data: { sdkTargetRelease: target } });
    return sdkStatusPayload(app, updated);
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
    const games = await app.prisma.game.findMany({
      select: { id: true, vndbTitle: true, extractedTitle: true, sdkTargetRelease: true, builtSdkTarget: true },
    });
    let candidates = [];
    try {
      candidates = await app.prisma.webBuildCandidate.findMany({
        where: { removedAt: null },
        select: { gameId: true, sdkTarget: true, hostSdkVersion: true },
      });
    } catch { candidates = []; }
    const annotated = annotateSdkReferences(result.items, games, candidates);
    result.items = annotated.map(item => {
      const job = active.find(candidate => candidate.release === item.release)?.job;
      return { ...item, ...(job ? { jobId: job.id, jobStatus: job.status, removable: false } : {}) };
    });
    return result;
  });

  app.post('/sdk/support/:kind', { ...adminOnly, bodyLimit: 512 * 1024 * 1024 + 1024 * 1024 }, async (request, reply) => {
    const { kind } = request.params;
    if (!['web', 'native'].includes(kind)) return reply.code(400).send({ message: 'Invalid Live2D SDK archive type.' });
    const data = await request.file({ limits: { fileSize: 512 * 1024 * 1024, files: 1 } });
    if (!data) return reply.code(400).send({ message: 'Select a Cubism SDK .zip archive.' });

    const chunks = [];
    let size = 0;
    for await (const chunk of data.file) {
      size += chunk.length;
      chunks.push(chunk);
    }
    if (data.file.truncated || size > 512 * 1024 * 1024) {
      return reply.code(413).send({ message: 'Live2D SDK zip exceeds the 512 MB limit.' });
    }
    if (!size) return reply.code(400).send({ message: 'The uploaded Live2D SDK zip is empty.' });

    const response = await fetch(`${builderUrl()}/sdk/support/${kind}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: Buffer.concat(chunks),
      signal: AbortSignal.timeout(300000),
    });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { message: text || `Builder request failed (${response.status})` }; }
    if (!response.ok && body.detail && !body.message) body.message = body.detail;
    return reply.code(response.status).send(body);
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
