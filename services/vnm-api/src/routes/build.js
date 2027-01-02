import { gameSdkStatus, prepareGameSdk } from '../services/sdkJobs.js';
import { validatePatchSnapshot } from '../services/patches.js';
import { getWebBuilderFlags } from '../services/featureFlags.js';
import { candidateSandboxDomain } from '../services/buildArtifacts.js';
import {
  SUPPORTED_PY3_HOSTS,
  isSupportedPy3Host,
  monkeypatchBlocksAutoPromote,
  py3HostBlocksGame,
  resolvePy3HostDecision,
} from '../services/preflight.js';
import { randomUUID } from 'node:crypto';
import {
  buildBuildRecipe,
  diffBuildRecipes,
  hashBuildRecipe,
  normalizeImageLookupMode,
  readActiveBuildRecipeWithFallback,
} from '../services/buildRecipe.js';

/**
 * Build management route plugin.
 *
 * Delegates actual build work to the vnm-builder service and provides
 * SSE log streaming with a fallback to reading log files directly.
 *
 * @param {import('fastify').FastifyInstance} fastify
 */
export default async function buildRoutes(fastify) {
  const BUILDER_URL =
    process.env.BUILDER_URL || 'http://vnm-builder:3002';
  const WEB_BUILDS_PATH = process.env.WEB_BUILDS_PATH || '/web-builds';

  /**
   * POST /build/:gameId
   *
   * Queue a web build for a game:
   *  1. Find game (404 if not found)
   *  2. Check if already building (409 if so)
   *  3. Create or reuse any required SDK preparation job
   *  4. Create BuildJob and WorkJob records with status 'queued'
   *  5. Update game buildStatus to 'queued'
   *  6. Wake the durable FIFO, which delegates after SDK preparation
   *  7. Return 202 { jobId, sdkJobId, status: 'queued' }
   */
  fastify.post('/build/:gameId', async (request, reply) => {
    const { gameId } = request.params;
    if (!/^[a-f0-9]{32}$/.test(gameId)) return reply.code(400).send({ message: 'Invalid game ID.' });
    let game = await fastify.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    const compressAssets = request.body?.compressAssets !== false;
    const forceRecompress = request.body?.forceRecompress === true;
    const usePatches = request.body?.usePatches !== false;
    const rawLookup = request.body?.legacyImageLookup;
    let lookupMode;
    try { lookupMode = normalizeImageLookupMode(rawLookup !== undefined && rawLookup !== null ? rawLookup : game.legacyImageLookup); }
    catch (err) { return reply.code(err.statusCode || 400).send({ message: err.message }); }
    const rawLabel = typeof request.body?.buildLabel === 'string' ? request.body.buildLabel.trim() : '';
    if (rawLabel.length > 120) return reply.code(400).send({ message: 'buildLabel must be 120 characters or fewer.' });
    const buildLabel = rawLabel || null;
    const slotRequest = request.body?.slot || 'auto';
    const requestedLane = request.body?.lane ?? null;
    if (requestedLane !== null && !['py3-modern', 'py2-pyapp'].includes(requestedLane)) {
      return reply.code(400).send({ code: 'INVALID_LANE', message: "lane must be py3-modern or py2-pyapp when provided." });
    }
    const flags = getWebBuilderFlags();
    if (flags.flagMismatch) {
      return reply.code(409).send({
        code: 'FLAG_MISMATCH',
        message: 'WEB_PLUGIN_REGISTRY and WEB_TEMPLATE_SHELL_HOOKS must be enabled or disabled together on the server.',
      });
    }
    if (requestedLane === 'py2-pyapp' && !flags.pluginRegistry) {
      return reply.code(400).send({
        code: 'LANE_REQUIRES_PLUGIN_REGISTRY',
        message: 'py2-pyapp lane requires WEB_PLUGIN_REGISTRY=true and WEB_TEMPLATE_SHELL_HOOKS=true on the server.',
      });
    }
    const rawHostRelease = request.body?.hostRelease ?? null;
    if (rawHostRelease !== null && rawHostRelease !== '') {
      if (!flags.pluginRegistry) {
        return reply.code(400).send({ code: 'HOST_RELEASE_REQUIRES_LANE_MODE', message: 'hostRelease override requires plugin lane mode.' });
      }
      if (!isSupportedPy3Host(rawHostRelease)) {
        return reply.code(400).send({ code: 'INVALID_HOST_RELEASE', message: `hostRelease must be one of: ${SUPPORTED_PY3_HOSTS.join(', ')}` });
      }
    }
    const hostOverride = rawHostRelease || null;
    const activeBuildAlreadyPresent = game.webArtifactState ? game.webArtifactState === 'present' : game.buildStatus === 'built';
    const promoteOnPass = typeof request.body?.promoteOnPass === 'boolean'
      ? request.body.promoteOnPass
      : ((flags.playwrightGate
        ? (slotRequest !== 'candidate' && !requestedLane && !activeBuildAlreadyPresent)
        : slotRequest === 'auto') && !monkeypatchBlocksAutoPromote(game.webPreflightJson));
    if (forceRecompress && !compressAssets) return reply.code(400).send({ message: "Force recompress requires asset compression." });
    if (!['auto', 'active', 'candidate'].includes(slotRequest)) return reply.code(400).send({ message: "slot must be auto, active, or candidate." });
    if (game.sourceMissing) return reply.code(409).send({ code: 'SOURCE_MISSING', message: 'Game source folder is missing on disk. Restore or rescan the source folder before building.' });
    if (['queued', 'building'].includes(game.buildStatus)) {
      const activeWorkCount = await fastify.prisma.workJob.count({ where: { gameId, kind: 'build', status: { in: ['queued', 'running'] } } });
      const activeJobCount = await fastify.prisma.buildJob.count({ where: { gameId, status: { in: ['queued', 'building'] } } });
      if (activeWorkCount > 0 || activeJobCount > 0) {
        return reply.code(409).send({ code: 'BUILD_IN_PROGRESS', message: 'A web build for this game is already queued or running. Cancel it from Jobs or wait for it to finish.' });
      }
      // Stale denormalized flag from an interrupted job that never wrote back a final
      // status — repair it instead of permanently rejecting builds with 409.
      const repaired = await buildFailureStatus(game);
      game = await fastify.prisma.game.update({ where: { id: gameId }, data: { buildStatus: repaired } });
    }
    const installedPatches = usePatches ? await fastify.prisma.gamePatch.findMany({ where: { gameId, enabled: true }, orderBy: { position: 'asc' } }) : [];
    const patches = installedPatches.map(patch => ({ id: patch.id, name: patch.name, files: JSON.parse(patch.manifest).files }));
    await validatePatchSnapshot(gameId, patches);
    // Resolve effective lane and host SDK together so API SDK preparation, Build
    // Options display, and builder host selection all use the same host release.
    let effectiveLane = requestedLane || (flags.pluginRegistry ? 'py3-modern' : null);
    let preview = null;
    let cachedPreflight = null;
    try { cachedPreflight = game.webPreflightJson ? JSON.parse(game.webPreflightJson) : null; } catch { cachedPreflight = null; }
    if (flags.pluginRegistry) {
      try {
        preview = await gameSdkStatus(fastify, game);
      } catch { /* prepareGameSdk below surfaces status errors to caller; cached .rpyc check below is local. */ }
      if (flags.laneRouting && !requestedLane) {
        const major = preview?.gameVersion ? parseInt(String(preview.gameVersion).split('.')[0], 10) : null;
        if (Number.isFinite(major) && major < 8) {
          effectiveLane = 'py2-pyapp';
        }
      }
      if (hostOverride && effectiveLane === 'py2-pyapp') {
        return reply.code(400).send({ code: 'INVALID_HOST_RELEASE', message: 'hostRelease override is only supported on py3-modern.' });
      }
    }
    let laneHostTarget = null;
    let hostDecision = null;
    if (flags.pluginRegistry) {
      hostDecision = resolvePy3HostDecision({ lane: effectiveLane, hostOverride, flags, preflightReport: cachedPreflight });
      laneHostTarget = hostDecision.hostRelease;
    }
    // Refuse deterministic host-incompatible builds before queuing SDK download Jobs.
    if (effectiveLane === 'py3-modern' && laneHostTarget && py3HostBlocksGame(preview?.gameVersion, laneHostTarget)) {
      return reply.code(409).send({
        code: 'PY3_HOST_BELOW_GAME_ENGINE',
        message: `Game engine Ren'Py ${preview.gameVersion} is newer than the pinned py3-modern build host SDK ${laneHostTarget}. Set PY3_MODERN_HOST_SDK to a compatible newer release (and cache that SDK) before building.`,
      });
    }
    const rpycAst = cachedPreflight?.checks?.rpycAst;
    if (laneHostTarget && cachedPreflight?.buildBlocked && rpycAst?.hostCompatible === false
        && cachedPreflight.targetRelease === laneHostTarget
        && (!cachedPreflight.buildLane || cachedPreflight.buildLane === effectiveLane)) {
      const reasons = Array.isArray(cachedPreflight.buildBlockReasons)
        ? cachedPreflight.buildBlockReasons.filter(r => typeof r === 'string' && r.includes('.rpyc'))
        : [];
      return reply.code(409).send({
        code: 'RPYC_HOST_INCOMPATIBLE',
        message: `Preflight found existing .rpyc scripts incompatible with build host SDK ${laneHostTarget}. ${reasons.join(' ') || 'Rescan preflight or use a compatible build host SDK.'}`,
      });
    }
    // Canonical build recipe + hash (matches preflight recipe hashing). Compare against
    // the active build's recorded recipe so recipe changes never silently overwrite
    // a differently-configured active build unless the admin confirms or chooses candidate.
    const buildRecipe = buildBuildRecipe({
      lane: effectiveLane,
      hostRelease: laneHostTarget,
      sdkTargetRelease: game.sdkTargetRelease || null,
      compressAssets,
      usePatches,
      patchIds: patches.map(p => p.id),
      patchRevision: game.patchRevision,
      legacyImageLookup: lookupMode,
      pluginRegistry: flags.pluginRegistry,
    });
    const recipeHash = hashBuildRecipe(buildRecipe);
    const activePresent = game.webArtifactState ? game.webArtifactState === 'present' : game.buildStatus === 'built';
    const activeRecipe = await readActiveBuildRecipeWithFallback(fastify.prisma, WEB_BUILDS_PATH, game);
    const activeRecipeDiffers = Boolean(activePresent && activeRecipe.recipeHash && activeRecipe.recipeHash !== recipeHash);
    if (!flags.playwrightGate && slotRequest === 'active' && activeRecipeDiffers && request.body?.confirmActiveRecipeChange !== true) {
      let diffFields = diffBuildRecipes(activeRecipe.buildRecipe, buildRecipe);
      if (diffFields.length === 0) diffFields = ['build settings'];
      return reply.code(409).send({
        code: 'ACTIVE_RECIPE_DIFFERS',
        message: `This build's recipe differs from the active web build (${diffFields.join(', ')}). Build to candidate staging instead, or confirm overwriting active explicitly.`,
        diffFields,
        activeRecipeHash: activeRecipe.recipeHash,
        recipeHash,
      });
    }
    if (rawLookup !== undefined && rawLookup !== null && game.legacyImageLookup !== lookupMode) {
      game = await fastify.prisma.game.update({ where: { id: gameId }, data: { legacyImageLookup: lookupMode } });
    }
    const sdkPreparation = await prepareGameSdk(fastify, game, request.user?.userId, laneHostTarget);
    const sdkJobId = sdkPreparation.job?.id || null;
    const sdkTarget = sdkPreparation.status.targetRelease || sdkPreparation.status.release || null;
    const activeDirName = game.webBuildDirName || game.directoryName;
    const sdkDiffers = Boolean(activePresent && sdkTarget && game.builtSdkTarget && sdkTarget !== game.builtSdkTarget);
    // When the Playwright gate is enabled, every build lands in candidate staging
    // first so unverified output never overwrites the active web build. Recipe
    // changes also route auto builds to candidate when Playwright gate is off.
    const slot = flags.playwrightGate
      ? 'candidate'
      : (slotRequest === 'auto' ? ((activePresent && (sdkDiffers || !usePatches || activeRecipeDiffers)) ? 'candidate' : 'active') : slotRequest);
    const candidateId = slot === 'candidate' ? randomUUID() : null;
    const targetSubdir = candidateId ? `.vnm-candidates/${gameId}/${candidateId}` : activeDirName;

    const buildJob = await fastify.prisma.$transaction(async tx => {
      const job = await tx.buildJob.create({ data: { gameId } });
      if (slot === 'active') {
        const claimed = await tx.game.updateMany({ where: { id: gameId, buildStatus: { notIn: ['queued', 'building'] } },
          data: { buildStatus: 'queued', buildJobId: job.id } });
        if (!claimed.count) throw Object.assign(new Error('A web build for this game is already queued or running.'), { statusCode: 409, code: 'BUILD_IN_PROGRESS' });
      }
      const jobInput = {
        compressAssets, forceRecompress, patches, patchRevision: game.patchRevision, sdkTarget,
        legacyImageLookup: lookupMode, buildRecipe, recipeHash,
      };
      if (buildLabel) jobInput.buildLabel = buildLabel;
      if (!usePatches) jobInput.usePatches = false;
      if (targetSubdir !== game.directoryName) jobInput.targetSubdir = targetSubdir;
      if (slot !== 'active') jobInput.slot = slot;
      if (effectiveLane) jobInput.lane = effectiveLane;
      if (laneHostTarget) jobInput.hostSdkVersion = laneHostTarget;
      if (flags.pluginRegistry && effectiveLane === 'py3-modern') {
        jobInput.allowHostFallback = !hostOverride;
        jobInput.hostResolutionSource = hostDecision?.source || 'lane-default';
      }
      if (candidateId) {
        jobInput.candidateId = candidateId;
        jobInput.promoteOnPass = promoteOnPass;
      }
      if (sdkJobId) jobInput.sdkJobId = sdkJobId;
      await tx.workJob.create({ data: { id: job.id, kind: 'build', ownerId: request.user?.userId, gameId,
        title: game.vndbTitle || game.extractedTitle, input: JSON.stringify(jobInput) } });
      if (candidateId && tx.webBuildCandidate?.create) {
        await tx.webBuildCandidate.create({
          data: {
            id: candidateId,
            gameId,
            dirName: targetSubdir,
            jobId: job.id,
            sdkTarget: sdkTarget || null,
            hostSdkVersion: laneHostTarget || sdkTarget || null,
            lane: effectiveLane || requestedLane || null,
            buildStatus: 'queued',
            verdict: 'untested',
            label: buildLabel,
            promoteOnPass,
            playwrightStatus: 'not-run',
            saveDomain: candidateSandboxDomain({ id: candidateId }),
          },
        });
      }
      return job;
    });
    await fastify.jobRunner.log(buildJob.id, slot === 'candidate'
      ? `[queued] Candidate build accepted (SDK target ${sdkTarget || 'policy'}) — active web build will not be replaced.${flags.playwrightGate ? (promoteOnPass ? ' Playwright verification runs before auto-promotion.' : ' Candidate stays staged for manual review.') : ''}`
      : '[queued] Build accepted. Preparation continues in the background.');
    fastify.jobRunner.wake();
    return reply.code(202).send({ jobId: buildJob.id, status: 'queued', slot, ...(candidateId ? { candidateId, promoteOnPass } : {}), sdkJobId });
  });

  /**
   * GET /build/:jobId
   *
   * Returns full BuildJob record with current status.
   */
  fastify.get('/build/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    const job = await fastify.prisma.buildJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return reply.code(404).send({
        code: 'JOB_NOT_FOUND',
        message: `Build job with id "${jobId}" not found.`,
      });
    }

    return job;
  });

  /**
   * GET /build/:jobId/log
   *
   * SSE endpoint that streams build log lines.
   *
   * Strategy:
   *  1. Try to proxy the SSE stream from vnm-builder's GET /build/{jobId}/log
   *  2. If the builder is unreachable, fall back to reading the log file
   *     from the shared /web-builds/logs/ volume.
   */
  fastify.get('/build/:jobId/log', async (request, reply) => {
    const { jobId } = request.params;

    const job = await fastify.prisma.buildJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return reply.code(404).send({
        code: 'JOB_NOT_FOUND',
        message: `Build job with id "${jobId}" not found.`,
      });
    }

    // Set SSE headers
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Try to proxy from vnm-builder first
    const controller = new AbortController();
    const connTimeout = setTimeout(() => controller.abort(), 10000);
    try {
      const builderRes = await fetch(`${BUILDER_URL}/build/${jobId}/log`, {
        signal: controller.signal,
      });
      clearTimeout(connTimeout); // Connection established, no longer need timeout

      if (builderRes.ok && builderRes.body) {
        request.log.info({ jobId }, 'Proxying SSE from vnm-builder');

        const reader = builderRes.body.getReader();
        const decoder = new TextDecoder();

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value, { stream: true });
            reply.raw.write(chunk);

            // Check if the client disconnected
            if (request.raw.destroyed) {
              reader.cancel();
              break;
            }
          }
        } catch (streamErr) {
          request.log.warn(
            { err: streamErr.message, jobId },
            'SSE proxy stream error — falling back to log file'
          );
          // Fall through to log file fallback
          await streamFromLogFile(jobId, job.status, reply, request);
        }

        reply.raw.end();
        return reply;
      }

      // Builder responded but not with a successful SSE stream
      request.log.warn(
        { status: builderRes.status, jobId },
        'Builder SSE endpoint returned non-OK — falling back to log file'
      );
      await streamFromLogFile(jobId, job.status, reply, request);
      reply.raw.end();
      return reply;
    } catch (err) {
      clearTimeout(connTimeout);
      // Builder unreachable — fall back to log file
      request.log.info(
        { jobId },
        'Builder unreachable — streaming from log file'
      );
      await streamFromLogFile(jobId, job.status, reply, request);
      reply.raw.end();
      return reply;
    }
  });

  /**
   * Stream log lines from the log file on disk.
   * Used as a fallback when vnm-builder's SSE endpoint is unavailable.
   */
  async function streamFromLogFile(jobId, jobStatus, reply, request) {
    const { createReadStream, existsSync } = await import('node:fs');
    const { createInterface } = await import('node:readline');
    const logPath = `${WEB_BUILDS_PATH}/logs/${jobId}.log`;

    if (!existsSync(logPath)) {
      reply.raw.write(`data: [No build log available for job ${jobId}]\n\n`);
      reply.raw.write(`event: done\ndata: ${jobStatus}\n\n`);
      return;
    }

    try {
      const fileStream = createReadStream(logPath, { encoding: 'utf-8' });
      const rl = createInterface({ input: fileStream, crlfDelay: Infinity });

      for await (const line of rl) {
        if (request.raw.destroyed) break;
        reply.raw.write(`data: ${line}\n\n`);
      }
    } catch (err) {
      request.log.warn(
        { err: err.message, jobId },
        'Error reading log file'
      );
      reply.raw.write(`data: [Error reading log file: ${err.message}]\n\n`);
    }

    // Send final status event
    // Re-fetch the job to get the latest status
    try {
      const latestJob = await fastify.prisma.buildJob.findUnique({
        where: { id: jobId },
      });
      const finalStatus = latestJob?.status || jobStatus;
      reply.raw.write(`event: done\ndata: ${finalStatus}\n\n`);
    } catch {
      reply.raw.write(`event: done\ndata: ${jobStatus}\n\n`);
    }
  }

  /**
   * DELETE /build/:jobId
   *
   * Cancel a queued or running build:
   *  1. Find BuildJob (404 if not found)
   *  2. If status is 'queued' or 'building':
   *     - Forward DELETE to vnm-builder
   *     - Update BuildJob.status to 'cancelled'
   *     - Update game.buildStatus to 'not_built'
   *  3. If status is 'done' or 'failed': return 400
   */
  fastify.delete('/build/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    const job = await fastify.prisma.buildJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return reply.code(404).send({
        code: 'JOB_NOT_FOUND',
        message: `Build job with id "${jobId}" not found.`,
      });
    }

    if (job.status !== 'queued' && job.status !== 'building') {
      return reply.code(400).send({
        code: 'CANNOT_CANCEL',
        message: `Cannot cancel a build with status "${job.status}".`,
      });
    }

    const work = await fastify.prisma.workJob.findUnique({ where: { id: jobId } });
    if (work?.stage === 'publishing') return reply.code(409).send({ message: 'Build publication is finishing. Wait for its result.' });
    // During API preparation, abort the extraction process before touching the builder.
    const preparing = work && !['builder-queued', 'selecting-sdk', 'unpacking-rpa', 'optimizing', 'packaging', 'publishing', 'building'].includes(work.stage);
    try {
      if (!preparing) {
      const response = await fetch(`${BUILDER_URL}/build/${jobId}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return reply.code(409).send({ message: 'Build already finished or could not be cancelled. Refresh its status.' });
      }
    } catch (err) {
      return reply.code(503).send({ message: 'Build worker is unreachable. Cancellation was not confirmed.' });
    }
    if (!await fastify.jobRunner.cancel(jobId)) return reply.code(409).send({ message: 'Build finished while cancellation was requested.' });

    // Update the job status
    await fastify.prisma.buildJob.updateMany({
      where: { id: jobId, status: { in: ['queued', 'building'] } },
      data: {
        status: 'cancelled',
        completedAt: new Date(),
      },
    });
    try {
      const cancelledInput = work?.input ? JSON.parse(work.input) : {};
      if (cancelledInput.candidateId && fastify.prisma.webBuildCandidate?.updateMany) {
        await fastify.prisma.webBuildCandidate.updateMany({
          where: { id: cancelledInput.candidateId, buildStatus: { in: ['queued', 'building'] } },
          data: { buildStatus: 'cancelled', completedAt: new Date() },
        });
      }
    } catch { /* candidate cancellation metadata is best-effort */ }

    // Reset the game's build status
    await fastify.prisma.game.updateMany({
      where: { buildJobId: jobId, buildStatus: { in: ['queued', 'building'] } },
      data: {
        buildStatus: await buildFailureStatus(await fastify.prisma.game.findUnique({ where: { id: job.gameId } })),
      },
    });

    return fastify.prisma.buildJob.findUnique({ where: { id: jobId } });
  });
}
import { buildFailureStatus } from '../services/buildJobs.js';
