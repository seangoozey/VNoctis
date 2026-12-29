/**
 * Internal route plugin.
 *
 * These endpoints are used for inter-service communication:
 *   - Builder callbacks (build status & log lines)
 *   - Client-side error reporting from the UI
 *
 * They are NOT protected by authentication (skipped in the onRequest hook).
 *
 * @param {import('fastify').FastifyInstance} fastify
 */
import { writeTransaction } from '../services/saveHistory.js';
import { autoPromoteIfEligible, applyCandidateVerificationResult } from '../services/candidateVerification.js';
import { candidateSandboxDomain } from '../services/buildArtifacts.js';

export default async function internalRoutes(fastify) {
  // ── Client-side error reporting ───────────────────────────
  /**
   * POST /internal/client-error
   *
   * Accepts error reports from the UI's ErrorBoundary and logs them
   * server-side so they appear in the persistent log file and Docker logs.
   *
   * Rate-limited to 100 requests per minute to prevent log flooding.
   * Body capped at 64 KB.
   */
  fastify.post('/internal/client-error', {
    config: {
      rateLimit: {
        max: 100,
        timeWindow: '1 minute',
      },
    },
    bodyLimit: 65536,
  }, async (request, reply) => {
    const { message, stack, componentStack, url, userAgent } = request.body || {};

    if (!message || typeof message !== 'string') {
      return reply.code(400).send({ code: 'INVALID_BODY', message: 'Body must include a "message" string.' });
    }

    fastify.log.error(
      {
        source: 'client',
        errorMessage: message.slice(0, 1024),
        stack: typeof stack === 'string' ? stack.slice(0, 4096) : undefined,
        componentStack: typeof componentStack === 'string' ? componentStack.slice(0, 2048) : undefined,
        url: typeof url === 'string' ? url.slice(0, 256) : undefined,
        userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 256) : undefined,
      },
      'Client-side error reported'
    );

    return { ok: true };
  });

  /**
   * POST /internal/build/:jobId/status
   *
   * Called by vnm-builder whenever the build status changes.
   *
   * Body: { status: 'building'|'done'|'failed', error?: string, webBuildPath?: string }
   *
   * Updates both the BuildJob and the associated Game record.
   */
  fastify.post('/internal/build/:jobId/status', async (request, reply) => {
    const { jobId } = request.params;
    const { status, error, webBuildPath, stage, saveDirectory = null, sizeBytes = null } = request.body || {};

    if (saveDirectory !== null && (typeof saveDirectory !== 'string' || !saveDirectory || saveDirectory.length > 400 ||
        /[\\:\x00-\x1f]/.test(saveDirectory) || saveDirectory.split('/').some(p => !p || p === '.' || p === '..') ||
        saveDirectory.split('/')[0] === 'tokens')) {
      return reply.code(400).send({ code: 'INVALID_SAVE_DIRECTORY', message: 'Invalid build save directory.' });
    }

    if (!status || !['building', 'done', 'failed'].includes(status)) {
      return reply.code(400).send({
        code: 'INVALID_STATUS',
        message: `status must be one of: building, done, failed. Got "${status}".`,
      });
    }

    // Find the build job
    const job = await fastify.prisma.buildJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return reply.code(404).send({
        code: 'JOB_NOT_FOUND',
        message: `Build job "${jobId}" not found.`,
      });
    }

    if (['done', 'failed', 'cancelled'].includes(job.status)) return { ok: true, ignored: true };

    const now = new Date();

    // ── Update BuildJob ───────────────────────────────────
    const jobUpdate = { status };

    if (status === 'building') {
      if (!job.startedAt) jobUpdate.startedAt = now;
    }

    if (status === 'done' || status === 'failed') {
      jobUpdate.completedAt = now;
    }

    if (status === 'failed' && error) {
      jobUpdate.error = error;
    }

    if (status === 'done') {
      jobUpdate.logPath = `/web-builds/logs/${jobId}.log`;
    }

    const work = typeof fastify.prisma.workJob?.findUnique === 'function'
      ? await fastify.prisma.workJob.findUnique({ where: { id: jobId } }).catch(() => null)
      : null;
    let workInput = {};
    try { workInput = work?.input ? JSON.parse(work.input) : {}; } catch { workInput = {}; }
    const candidateId = typeof workInput.candidateId === 'string' && workInput.candidateId ? workInput.candidateId : null;
    const gameRecord = await fastify.prisma.game.findUnique({
      where: { id: job.gameId },
      select: {
        id: true, directoryName: true, webBuildDirName: true, webArtifactState: true,
        buildStatus: true, webBuildPath: true, builtAt: true,
      },
    });

    // ── Update associated Game (active jobs only; candidate jobs never clobber active state) ──
    const gameUpdate = {};

    if (status === 'building' && !candidateId) {
      gameUpdate.buildStatus = 'building';
    }

    if (status === 'done' && !candidateId) {
      gameUpdate.builtPatchRevision = workInput.usePatches === false ? -1 : (workInput.patchRevision || 0);
      gameUpdate.builtSdkTarget = typeof workInput.sdkTarget === 'string' && workInput.sdkTarget ? workInput.sdkTarget : null;
      gameUpdate.buildStatus = 'built';
      gameUpdate.builtAt = now;
      gameUpdate.webSaveDirectory = saveDirectory;
      gameUpdate.webArtifactState = 'present';
      gameUpdate.webArtifactUpdatedAt = now;
      gameUpdate.webArtifactReason = null;
      gameUpdate.buildSource = 'builder';
      gameUpdate.activeBuildJobId = jobId;
      gameUpdate.webBuildLabel = typeof workInput.buildLabel === 'string' && workInput.buildLabel ? workInput.buildLabel : null;
      gameUpdate.webBuildNotes = null;
      gameUpdate.activeWebLane = request.body?.lane || workInput.lane || null;
      gameUpdate.activeWebOfflineSupported = request.body?.offlineSupported !== undefined ? Boolean(request.body.offlineSupported) : null;
      gameUpdate.webBuildDirName = webBuildPath ? String(webBuildPath).split('/').filter(Boolean).pop() : (gameRecord?.webBuildDirName || gameRecord?.directoryName);
      if (webBuildPath) {
        gameUpdate.webBuildPath = webBuildPath;
      }
    }

    if (status === 'failed' && !candidateId) {
      gameUpdate.buildStatus = await buildFailureStatus(gameRecord);
      // A failed rebuild never flips webArtifactState: prior files on disk remain
      // present unless the admin explicitly removed or abandoned them.
    }

    const sizeValue = Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) >= 0 ? BigInt(Math.floor(Number(sizeBytes))) : null;

    // Publish completion and its destination together, using the save writer's
    // queue so imports cannot observe half of a completed build callback.
    const accepted = await writeTransaction(fastify.prisma, async tx => {
      const changed = await tx.buildJob.updateMany({ where: { id: jobId, status: { in: ['queued', 'building'] } }, data: jobUpdate });
      if (!changed.count) return false;
    await tx.workJob.updateMany({ where: { id: jobId, status: { in: ['queued', 'running'] } }, data: {
      status: status === 'building' ? 'running' : status,
      stage: status === 'building' ? (['unpacking-rpa', 'optimizing', 'packaging', 'publishing', 'building', 'verifying'].includes(stage) ? stage : 'building') : status,
      ...(status !== 'building' ? { completedAt: now } : {}),
      ...(error ? { error: String(error).slice(0, 4000) } : {}),
    } });

      if (candidateId) {
        if (tx.webBuildCandidate) {
          const dirName = workInput.targetSubdir || `.vnm-candidates/${job.gameId}/${candidateId}`;
          const reqBody = request.body || {};
          const buildLabel = typeof workInput.buildLabel === 'string' && workInput.buildLabel ? workInput.buildLabel : null;
          const lane = reqBody.lane || workInput.lane || null;
          const hostSdkVersion = reqBody.hostSdkVersion || workInput.hostSdkVersion || workInput.sdkTarget || null;
          const promoteOnPass = typeof workInput.promoteOnPass === 'boolean' ? workInput.promoteOnPass : false;
          const toJsonText = (v) => (v == null ? undefined : typeof v === 'string' ? v : JSON.stringify(v));
          const existing = await tx.webBuildCandidate.findUnique({ where: { id: candidateId } }).catch(() => null);

          if (status === 'building') {
            const isVerifying = stage === 'verifying';
            await tx.webBuildCandidate.updateMany({
              where: { id: candidateId, gameId: job.gameId, buildStatus: { in: ['queued', 'building', 'succeeded'] } },
              data: isVerifying
                ? { buildStatus: 'succeeded', playwrightStatus: 'running' }
                : { buildStatus: 'building' },
            });
            return true;
          }

          if (status === 'done') {
            const pwStatus = ['passed', 'failed', 'timeout', 'error', 'not-run'].includes(reqBody.playwrightStatus) ? reqBody.playwrightStatus : 'not-run';
            const shared = {
              dirName, jobId, sdkTarget: workInput.sdkTarget || null, hostSdkVersion,
              sizeBytes: sizeValue, buildStatus: 'succeeded', failureSummary: null,
              builtAt: now, completedAt: now, lane, sourceProfile: reqBody.sourceProfile ?? workInput.sourceProfile ?? null,
              promoteOnPass,
              playwrightStatus: pwStatus,
              ...(reqBody.playwrightSummary !== undefined ? { playwrightSummary: toJsonText(reqBody.playwrightSummary) } : {}),
              verifiedAt: pwStatus !== 'not-run' ? now : null,
              saveDomain: existing?.saveDomain || candidateSandboxDomain({ id: candidateId }),
              ...(reqBody.offlineSupported !== undefined ? { offlineSupported: Boolean(reqBody.offlineSupported) } : {}),
              ...(reqBody.videoExternalizedCount !== undefined ? { videoExternalizedCount: Number(reqBody.videoExternalizedCount) || 0 } : {}),
              ...(reqBody.normalizerSummary !== undefined ? { normalizerSummary: toJsonText(reqBody.normalizerSummary) } : {}),
              ...(reqBody.pluginSummary !== undefined ? { pluginSummary: toJsonText(reqBody.pluginSummary) } : {}),
            };
            await tx.webBuildCandidate.upsert({
              where: { id: candidateId },
              create: {
                ...shared, id: candidateId, gameId: job.gameId, builtAt: now, verdict: 'untested',
                label: buildLabel, playwrightStatus: 'not-run',
              },
              update: { ...shared, ...(buildLabel ? { label: buildLabel } : {}) },
            });
            if (tx.gameArtifactEvent && (!existing || existing.buildStatus !== 'succeeded')) {
              await tx.gameArtifactEvent.create({ data: {
                gameId: job.gameId, action: 'candidate-built', actorUserId: work?.ownerId || null,
                previousSdkTarget: workInput.sdkTarget || null, reason: `Candidate SDK ${workInput.sdkTarget || 'unknown'}`,
              } }).catch(() => {});
            }
            return true;
          }

          // Failed candidate: keep a durable failure record (never auto-removed).
          const failureSummary = JSON.stringify({
            stage: typeof stage === 'string' && stage ? stage : 'web_build',
            exitCode: Number.isInteger(request.body?.exitCode) ? request.body.exitCode : null,
            primaryError: String(error || 'Build failed').slice(0, 500),
          });
          const failedUpdate = { buildStatus: 'failed', completedAt: now, failureSummary, sizeBytes: sizeValue };
          await tx.webBuildCandidate.upsert({
            where: { id: candidateId },
            create: {
              id: candidateId, gameId: job.gameId, dirName, jobId,
              sdkTarget: workInput.sdkTarget || null, hostSdkVersion, lane, label: buildLabel,
              verdict: 'untested', promoteOnPass, playwrightStatus: 'not-run', ...failedUpdate,
            },
            update: failedUpdate,
          });
          if (tx.gameArtifactEvent && (!existing || existing.buildStatus !== 'failed')) {
            await tx.gameArtifactEvent.create({ data: {
              gameId: job.gameId, action: 'candidate-failed', actorUserId: work?.ownerId || null,
              previousSdkTarget: workInput.sdkTarget || null, reason: String(error || 'Candidate build failed').slice(0, 500),
            } }).catch(() => {});
          }
        }
        return true;
      }

      const gameChanged = await tx.game.updateMany({ where: { id: job.gameId, buildJobId: jobId }, data: gameUpdate });
      // Do not invalidate a newer build's runtime destination on a stale callback.
      if (status === 'done' && gameChanged.count) await tx.saveRuntimeDirectory.deleteMany({ where: { gameId: job.gameId } });
      return true;
    });
    if (!accepted) return { ok: true, ignored: true };

    if (candidateId && status === 'done') {
      await autoPromoteIfEligible(fastify, candidateId, jobId, request.log);
    }

    request.log.info(
      { jobId, gameId: job.gameId, status },
      'Build status callback received'
    );

    return { ok: true, jobId, status };
  });

  /**
   * POST /internal/build/:jobId/log
   *
   * Called by vnm-builder to append a log line.
   * Currently stores lines in a per-job in-memory buffer that SSE
   * subscribers can read.  The canonical log is the file on disk at
   * /web-builds/logs/{jobId}.log.
   *
   * Body: { line: "build output line..." }
   */
  fastify.post('/internal/build/:jobId/log', async (request, reply) => {
    const { jobId } = request.params;
    const { line } = request.body || {};

    if (typeof line !== 'string') {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Body must include a "line" string.',
      });
    }

    // Append to in-memory log buffer (used by SSE subscribers)
    if (!fastify.buildLogBuffers) {
      fastify.buildLogBuffers = {};
    }

    if (!fastify.buildLogBuffers[jobId]) {
      fastify.buildLogBuffers[jobId] = [];
    }

    fastify.buildLogBuffers[jobId].push(line);
    if (fastify.buildLogBuffers[jobId].length > 2000) fastify.buildLogBuffers[jobId].shift();

    // Broadcast to SSE subscribers
    if (fastify.buildLogSubscribers && fastify.buildLogSubscribers[jobId]) {
      for (const subscriber of fastify.buildLogSubscribers[jobId]) {
        try {
          subscriber(line);
        } catch {
          // ignore dead subscribers
        }
      }
    }

    return { ok: true };
  });

  // Re-run Playwright completion callback from vnm-builder for a staged candidate.
  fastify.post('/internal/candidates/:candidateId/verification', async (request, reply) => {
    const { candidateId } = request.params;
    const body = request.body || {};
    try {
      return await applyCandidateVerificationResult(
        fastify, candidateId, typeof body.gameId === 'string' ? body.gameId : null,
        body.playwrightStatus, body.playwrightSummary ?? null, request.log,
      );
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ code: err.code || 'VERIFICATION_CALLBACK_FAILED', message: err.message || 'Verification callback failed' });
    }
  });
}
import { buildFailureStatus } from '../services/buildJobs.js';
