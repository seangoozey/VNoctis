import { rm, readdir, access, readFile, stat, lstat, mkdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join, sep as sepPath } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { scanGamesDirectory } from '../services/scanner.js';
import { runBatchEnrichment } from '../services/enrichment.js';
import { importPrebuiltWebZip } from '../services/webZipImport.js';
import { downloadCover } from '../services/coverDownloader.js';
import { removeScreenshots } from '../services/screenshotDownloader.js';
import { LAUNCH_MODES, effectiveLaunchMode, galleryPlayMode } from '../services/launchMode.js';
import { patchStorage } from '../services/patches.js';
import { activeWebDirName, hasPresentWebArtifact } from '../services/launchMode.js';
import {
  activeBuildRoot, activeDirNameForArtifacts, directorySizeBytes, removeWebArtifacts, promoteCandidateBuild,
  serializeCandidate, serializeArtifactEvent, safeWebBuildPath, recordArtifactEvent,
  writeBuildMarker, webBuildsRoot, candidateSandboxDomain, patchSummaryFromWorkInput,
} from '../services/buildArtifacts.js';
import { requestCandidateVerification } from '../services/candidateVerification.js';
import { summarizeMonkeypatchScreenFromJson } from '../services/preflight.js';

/**
 * Parse JSON string fields (tags, screenshots) on a game object.
 * Returns the game with tags/screenshots as parsed arrays.
 *
 * @param {object} game - A Game record from Prisma.
 * @returns {object} The game with parsed JSON fields.
 */
function parseGameJsonFields(game) {
  if (!game) return game;
  const report = game.webPreflightJson ? safeJsonParse(game.webPreflightJson, null) : null;
  const nativeStream = report && typeof report === 'object' ? report.nativeStream : null;
  const hasFlag = nativeStream && typeof nativeStream.suitableForNativeStream === 'boolean';
  return {
    ...game,
    tags: safeJsonParse(game.tags, []),
    screenshots: safeJsonParse(game.screenshots, []),
    nativeCapable: hasFlag ? nativeStream.suitableForNativeStream : null,
    nativeStreamWarning: hasFlag ? Number(nativeStream.windowsOnlyNativePlugins || 0) > 0 : false,
    launchMode: game.launchMode || 'auto',
    effectiveLaunchMode: effectiveLaunchMode(game),
    webArtifactState: game.webArtifactState || (game.buildStatus === 'built' ? 'present' : 'none'),
    webArtifactFreedBytes: game.webArtifactFreedBytes != null ? Number(game.webArtifactFreedBytes) : null,
    webBuildDirName: activeWebDirName(game),
    monkeypatchScreen: summarizeMonkeypatchScreenFromJson(game.webPreflightJson),
  };
}

/**
 * Safely parse a JSON string, returning a fallback on failure.
 */
function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/** Valid sort columns */
const VALID_SORT_FIELDS = ['extractedTitle', 'vndbRating', 'releaseDate', 'createdAt', 'builtAt'];

/** Alias map for query-friendly sort names */
const SORT_ALIAS = {
  title: 'extractedTitle',
  rating: 'vndbRating',
  releaseDate: 'releaseDate',
  createdAt: 'createdAt',
  builtAt: 'builtAt',
};

/** Valid build status values */
const VALID_BUILD_STATUSES = ['not_built', 'queued', 'building', 'built', 'failed', 'stale'];

/** Valid metadata source values */
const VALID_METADATA_SOURCES = ['auto', 'manual', 'unmatched'];

/**
 * Library CRUD route plugin.
 *
 * @param {import('fastify').FastifyInstance} fastify
 */
async function findGameCandidate(fastify, gameId, candidateId) {
  if (typeof candidateId !== 'string' || !/^[a-f0-9-]{36}$/.test(candidateId)) return null;
  if (typeof fastify.prisma.webBuildCandidate?.findUnique !== 'function') return null;
  const row = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } }).catch(() => null);
  return row && row.gameId === gameId ? row : null;
}

/**
 * Evidence bundles are immutable per producing candidate ID (.vnm-evidence/<candidateId>).
 * Older promotions deleted the WebBuildCandidate row on first promote, and active
 * markers store the producing candidateId — so authorize evidence for a game when
 * ANY of these tie that candidateId to this game: a live/retired/promoted candidate
 * row, the active build marker on disk, or a producing WorkJob input snapshot.
 */
async function authorizeEvidenceForGame(fastify, gameId, candidateId) {
  if (typeof candidateId !== 'string' || !/^[a-f0-9-]{36}$/.test(candidateId)) return false;
  const row = await findGameCandidate(fastify, gameId, candidateId);
  if (row) return true;
  // A candidate row owned by another game must never fall through to job/marker matching.
  if (typeof fastify.prisma.webBuildCandidate?.findUnique === 'function') {
    const other = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } }).catch(() => null);
    if (other) return false;
  }
  try {
    const game = await fastify.prisma.game.findUnique({ where: { id: gameId } }).catch(() => null);
    const dirName = game ? activeDirNameForArtifacts(game) : null;
    if (dirName) {
      const marker = JSON.parse(await readFile(safeWebBuildPath(`${dirName}/.vnm-build.json`), 'utf8'));
      if (marker?.candidateId === candidateId) return true;
    }
  } catch { /* missing or invalid active marker — try workJob lookup */ }
  if (typeof fastify.prisma.workJob?.findMany === 'function') {
    const jobs = await fastify.prisma.workJob.findMany({
      where: { gameId, input: { contains: candidateId } },
      select: { input: true },
    }).catch(() => []);
    for (const j of (jobs || [])) {
      try {
        const parsed = JSON.parse(j.input || '{}');
        if (parsed && parsed.candidateId === candidateId) return true;
      } catch { /* malformed job input JSON */ }
    }
  }
  return false;
}

export default async function libraryRoutes(fastify) {
  const gamesPath = process.env.GAMES_PATH || '/games';

  fastify.get('/library/:gameId/compression', async (request, reply) => {
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ message: 'Game not found.' });
    reply.header('Cache-Control', 'no-store');
    try {
      const root = join(process.env.WEB_BUILDS_PATH || '/web-builds', activeWebDirName(game));
      const info = JSON.parse(await readFile(join(root, '.vnm-compression.json'), 'utf8'));
      if (info.version !== 1 || typeof info.compressed !== 'boolean' || !Number.isSafeInteger(info.reusableImages) || info.reusableImages < 0) throw new Error('Invalid compression metadata.');
      await access(join(root, '.vnm-assets.json'));
      return { compressed: info.compressed, reusableImages: info.reusableImages };
    } catch {
      return { compressed: null, reusableImages: 0 };
    }
  });

  /**
   * GET /library
   * Returns all games with optional filtering and sorting.
   *
   * Query params:
   *   search       - Filter by title (case-insensitive contains)
   *   sort         - title | rating | releaseDate | createdAt (default: title)
   *   order        - asc | desc (default: asc)
   *   buildStatus  - Filter by build status
   *   metadataSource - Filter by metadata source
   */
  fastify.get('/library', async (request) => {
    const {
      search,
      sort = 'title',
      order = 'asc',
      buildStatus,
      metadataSource,
      includeHidden,
      forGallery,
    } = request.query;
    const galleryRequest = forGallery === 'true';

    // Build the where clause
    const where = {};

    if (search) {
      where.extractedTitle = { contains: search };
    }

    if (buildStatus) {
      if (!VALID_BUILD_STATUSES.includes(buildStatus)) {
        return { error: { code: 'INVALID_BUILD_STATUS', message: `Invalid buildStatus. Must be one of: ${VALID_BUILD_STATUSES.join(', ')}` } };
      }
      where.buildStatus = buildStatus;
    }

    if (metadataSource) {
      if (!VALID_METADATA_SOURCES.includes(metadataSource)) {
        return { error: { code: 'INVALID_METADATA_SOURCE', message: `Invalid metadataSource. Must be one of: ${VALID_METADATA_SOURCES.join(', ')}` } };
      }
      where.metadataSource = metadataSource;
    }

    // Exclude hidden games by default (Gallery never includes hidden games)
    if (includeHidden !== 'true' || galleryRequest) {
      where.hidden = false;
    }

    // Resolve sort field
    const sortField = SORT_ALIAS[sort] || sort;
    if (!VALID_SORT_FIELDS.includes(sortField)) {
      return { error: { code: 'INVALID_SORT', message: `Invalid sort field. Must be one of: title, rating, releaseDate, createdAt` } };
    }

    const orderDir = order === 'desc' ? 'desc' : 'asc';

    const games = await fastify.prisma.game.findMany({
      where,
      orderBy: { [sortField]: orderDir },
    });

    // Attach per-user favorite status
    const userId = request.user?.userId;
    let favoriteSet = new Set();
    if (userId) {
      const userFavorites = await fastify.prisma.userFavorite.findMany({
        where: { userId },
        select: { gameId: true },
      });
      favoriteSet = new Set(userFavorites.map(f => f.gameId));
    }

    const nativeAllowed = request.user?.nativeStreamAllowed !== false;
    return games
      .map(g => ({
        ...parseGameJsonFields(g),
        favorite: favoriteSet.has(g.id),
        galleryPlayMode: galleryPlayMode(g, { nativeAllowed }),
      }))
      .filter(g => !galleryRequest || (g.galleryPlayMode !== null && !(buildStatus && g.buildStatus !== buildStatus)));
  });

  /**
   * POST /library/unhide-all
   * Bulk unhide all hidden games.
   */
  fastify.post('/library/unhide-all', async (request, reply) => {
    const result = await fastify.prisma.game.updateMany({
      where: { hidden: true },
      data: { hidden: false },
    });
    return { unhiddenCount: result.count };
  });

  /**
   * GET /library/:gameId
   * Returns full detail for one game.
   */
  fastify.get('/library/:gameId', async (request, reply) => {
    const { gameId } = request.params;

    if (!gameId || gameId.length !== 32) {
      return reply.code(400).send({
        code: 'INVALID_GAME_ID',
        message: 'gameId must be a 32-character hex string.',
      });
    }

    const game = await fastify.prisma.game.findUnique({
      where: { id: gameId },
    });

    if (!game) {
      return reply.code(404).send({
        code: 'GAME_NOT_FOUND',
        message: `Game with id "${gameId}" not found.`,
      });
    }

    // Attach per-user favorite status
    const userId = request.user?.userId;
    let isFavorite = false;
    if (userId) {
      const fav = await fastify.prisma.userFavorite.findUnique({
        where: { userId_gameId: { userId, gameId } },
      });
      isFavorite = !!fav;
    }

    let enabledPatchCount = 0;
    if (typeof fastify.prisma.gamePatch?.count === 'function') {
      enabledPatchCount = await fastify.prisma.gamePatch.count({ where: { gameId, enabled: true } }).catch(() => 0);
    }

    let buildDetails = null;
    if (game.buildJobId && typeof fastify.prisma.buildJob?.findUnique === 'function') {
      const job = await fastify.prisma.buildJob.findUnique({ where: { id: game.buildJobId } }).catch(() => null);
      let input = {};
      if (typeof fastify.prisma.workJob?.findUnique === 'function') {
        const work = await fastify.prisma.workJob.findUnique({ where: { id: game.buildJobId } }).catch(() => null);
        try { input = work?.input ? JSON.parse(work.input) : {}; } catch { input = {}; }
      }
      const patches = Array.isArray(input.patches) ? input.patches : null;
      buildDetails = {
        jobStatus: job?.status || null,
        jobCreatedAt: job?.createdAt || null,
        jobStartedAt: job?.startedAt || null,
        jobCompletedAt: job?.completedAt || null,
        error: job?.error || null,
        compressAssets: typeof input.compressAssets === 'boolean' ? input.compressAssets : null,
        forceRecompress: typeof input.forceRecompress === 'boolean' ? input.forceRecompress : null,
        sdkTarget: input.sdkTarget || game.builtSdkTarget || null,
        patchRevision: typeof input.patchRevision === 'number' ? input.patchRevision : null,
        patchNames: patches ? patches.map(p => (typeof p?.name === 'string' ? p.name : '')).filter(Boolean).slice(0, 30) : null,
        patchCount: patches ? patches.length : null,
        usePatches: input.usePatches !== false,
      };
    }

    let activeBuildJob = null;
    if (game.activeBuildJobId && typeof fastify.prisma.buildJob?.findUnique === 'function') {
      const aj = await fastify.prisma.buildJob.findUnique({ where: { id: game.activeBuildJobId } }).catch(() => null);
      if (aj) {
        activeBuildJob = {
          id: aj.id, status: aj.status, createdAt: aj.createdAt, startedAt: aj.startedAt,
          completedAt: aj.completedAt, error: aj.status === 'failed' ? (aj.error || null) : null,
        };
      }
    }

    let candidates = undefined;
    let retiredBuilds = undefined;
    let promotedBuilds = undefined;
    let failedBuilds = undefined;
    let artifactEvents = undefined;
    if (request.user?.role === 'admin') {
      if (typeof fastify.prisma.buildJob?.findMany === 'function') {
        const fjobs = await fastify.prisma.buildJob.findMany({ where: { gameId, status: 'failed' }, orderBy: { createdAt: 'desc' }, take: 30 }).catch(() => []);
        const ids = fjobs.map(j => j.id);
        const wjobs = ids.length && typeof fastify.prisma.workJob?.findMany === 'function'
          ? await fastify.prisma.workJob.findMany({ where: { id: { in: ids } } }).catch(() => [])
          : [];
        const inputById = new Map();
        for (const w of wjobs) {
          try { inputById.set(w.id, w.input ? JSON.parse(w.input) : {}); } catch { inputById.set(w.id, {}); }
        }
        failedBuilds = fjobs.map(j => {
          const input = inputById.get(j.id) || {};
          return {
            id: j.id, jobId: j.id, status: j.status, sdkTarget: input.sdkTarget || null,
            lane: input.lane || null,
            hostSdkVersion: input.hostSdkVersion || null,
            label: typeof input.buildLabel === 'string' && input.buildLabel ? input.buildLabel : null,
            slot: input.candidateId ? 'candidate' : 'active',
            usePatches: input.usePatches !== false,
            error: j.error || null, createdAt: j.createdAt, startedAt: j.startedAt, completedAt: j.completedAt,
          };
        });
      }
      if (typeof fastify.prisma.webBuildCandidate?.findMany === 'function') {
        const rows = await fastify.prisma.webBuildCandidate.findMany({ where: { gameId, removedAt: null, promotedAt: null }, orderBy: { createdAt: 'desc' } }).catch(() => []);
        candidates = rows.map(serializeCandidate);
        const retired = await fastify.prisma.webBuildCandidate.findMany({ where: { gameId, removedAt: { not: null } }, orderBy: { removedAt: 'desc' }, take: 50 }).catch(() => []);
        retiredBuilds = retired.map(serializeCandidate);
        const promoted = await fastify.prisma.webBuildCandidate.findMany({ where: { gameId, removedAt: null, promotedAt: { not: null } }, orderBy: { promotedAt: 'desc' }, take: 50 }).catch(() => []);
        promotedBuilds = promoted.map(serializeCandidate);
      }
      if (typeof fastify.prisma.gameArtifactEvent?.findMany === 'function') {
        const rows = await fastify.prisma.gameArtifactEvent.findMany({ where: { gameId }, orderBy: { createdAt: 'desc' }, take: 30 }).catch(() => []);
        artifactEvents = rows.map(serializeArtifactEvent);
      }
    }

    // Read active build marker for verification / plugin facts on promoted builds
    // (avoids a DB migration and stays in sync with what is physically on disk).
    let activeMarker = null;
    try {
      const dirName = activeWebDirName(game);
      if (dirName) {
        const rawMarker = await readFile(safeWebBuildPath(`${dirName}/.vnm-build.json`), 'utf8');
        const parsed = JSON.parse(rawMarker);
        if (parsed && typeof parsed === 'object' && parsed.version === 1) activeMarker = parsed;
      }
    } catch { activeMarker = null; }

    // Resolve per-build patch summaries from each build's own workJob.input snapshot.
    const jobIdsForPatches = new Set();
    if (game.activeBuildJobId) jobIdsForPatches.add(game.activeBuildJobId);
    for (const list of [candidates, retiredBuilds, promotedBuilds]) {
      if (Array.isArray(list)) for (const c of list) if (c?.jobId) jobIdsForPatches.add(c.jobId);
    }
    const patchByJobId = new Map();
    const recipeHashByJobId = new Map();
    if (jobIdsForPatches.size && typeof fastify.prisma.workJob?.findMany === 'function') {
      const wjobs = await fastify.prisma.workJob.findMany({ where: { id: { in: [...jobIdsForPatches] } } }).catch(() => []);
      for (const w of (wjobs || [])) {
        try {
          const parsedInput = w.input ? JSON.parse(w.input) : null;
          const summary = patchSummaryFromWorkInput(parsedInput);
          if (summary) patchByJobId.set(w.id, summary);
          if (parsedInput?.recipeHash) recipeHashByJobId.set(w.id, parsedInput.recipeHash);
        } catch { /* malformed JSON -> leave unresolved */ }
      }
    }
    if (Array.isArray(candidates)) {
      candidates = candidates.map(c => ({ ...c, patches: patchByJobId.get(c.jobId) || c.patches || null, recipeHash: recipeHashByJobId.get(c.jobId) || null }));
    }
    if (Array.isArray(retiredBuilds)) {
      retiredBuilds = retiredBuilds.map(c => ({ ...c, patches: patchByJobId.get(c.jobId) || c.patches || null, recipeHash: recipeHashByJobId.get(c.jobId) || null }));
    }
    if (Array.isArray(promotedBuilds)) {
      promotedBuilds = promotedBuilds.map(c => ({ ...c, patches: patchByJobId.get(c.jobId) || c.patches || null, recipeHash: recipeHashByJobId.get(c.jobId) || null }));
    }
    const activeWebPatches = (game.activeBuildJobId && patchByJobId.get(game.activeBuildJobId))
      || activeMarker?.patches || (game.builtPatchRevision === -1 ? { patched: false, count: 0, names: [], revision: null } : null);

    return {
      ...parseGameJsonFields(game),
      activeWebHostSdkVersion: activeMarker?.hostSdkVersion || null,
      activeWebPlaywrightStatus: activeMarker?.playwrightStatus || null,
      activeWebPlaywrightSummary: activeMarker?.playwrightSummary || null,
      activeWebPluginSummary: activeMarker?.pluginSummary || null,
      activeWebPatches,
      activeWebRecipeHash: activeMarker?.recipeHash || null,
      activeWebBuildRecipe: activeMarker?.buildRecipe || null,
      activeWebNormalizerSummary: activeMarker?.normalizerSummary || null,
      activeWebVideoExternalizedCount: activeMarker?.videoExternalizedCount != null ? Number(activeMarker.videoExternalizedCount) : null,
      activeWebEvidenceCandidateId: activeMarker?.candidateId || null,
      favorite: isFavorite,
      enabledPatchCount,
      buildDetails,
      activeBuildJob,
      ...(candidates !== undefined ? { candidates } : {}),
      ...(retiredBuilds !== undefined ? { retiredBuilds } : {}),
      ...(promotedBuilds !== undefined ? { promotedBuilds } : {}),
      ...(failedBuilds !== undefined ? { failedBuilds } : {}),
      ...(artifactEvents !== undefined ? { artifactEvents } : {}),
    };
  });

  /**
   * POST /library/scan
   * Triggers a full directory rescan. Returns immediately with a job ID.
   */
  fastify.post('/library/scan', async (request, reply) => {
    // Create a scan job record
    const scanJob = await fastify.prisma.scanJob.create({
      data: {
        status: 'running',
      },
    });

    // Run the scan asynchronously (don't await)
    runScanAsync(scanJob.id, gamesPath, fastify.prisma, fastify.vndbClient, fastify.coversPath, fastify.screenshotsPath, fastify.log);

    reply.code(202);
    return { jobId: scanJob.id };
  });

  /**
   * GET /library/scan/:jobId
   * Returns scan job status.
   */
  fastify.get('/library/scan/:jobId', async (request, reply) => {
    const { jobId } = request.params;

    const job = await fastify.prisma.scanJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return reply.code(404).send({
        code: 'JOB_NOT_FOUND',
        message: `Scan job with id "${jobId}" not found.`,
      });
    }

    return job;
  });

  /**
   * PATCH /library/:gameId
   * Updates manual overrides for metadata fields.
   */
  fastify.patch('/library/:gameId', async (request, reply) => {
    const { gameId } = request.params;

    if (!gameId || gameId.length !== 32) {
      return reply.code(400).send({
        code: 'INVALID_GAME_ID',
        message: 'gameId must be a 32-character hex string.',
      });
    }

    const game = await fastify.prisma.game.findUnique({
      where: { id: gameId },
    });

    if (!game) {
      return reply.code(404).send({
        code: 'GAME_NOT_FOUND',
        message: `Game with id "${gameId}" not found.`,
      });
    }

    const body = request.body;
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
      return reply.code(400).send({
        code: 'EMPTY_BODY',
        message: 'Request body must include at least one field to update.',
      });
    }

    // Whitelist of editable fields
    const editableFields = [
      'extractedTitle',
      'vndbId',
      'steamAppId',
      'vndbTitle',
      'vndbTitleOriginal',
      'synopsis',
      'developer',
      'releaseDate',
      'lengthMinutes',
      'vndbRating',
      'coverPath',
      'tags',
      'screenshots',
      'hidden',
      'launchMode',
    ];

    if ('launchMode' in body && !LAUNCH_MODES.includes(body.launchMode)) {
      return reply.code(400).send({
        code: 'INVALID_LAUNCH_MODE',
        message: `launchMode must be one of: ${LAUNCH_MODES.join(', ')}.`,
      });
    }

    const updateData = {};
    for (const field of editableFields) {
      if (field in body) {
        let value = body[field];

        // Serialize arrays/objects to JSON strings for tags/screenshots
        if ((field === 'tags' || field === 'screenshots') && Array.isArray(value)) {
          value = JSON.stringify(value);
        }

        // Parse releaseDate string to Date
        if (field === 'releaseDate' && value !== null) {
          value = new Date(value);
        }

        updateData[field] = value;
      }
    }

    if (Object.keys(updateData).length === 0) {
      return reply.code(400).send({
        code: 'NO_VALID_FIELDS',
        message: `No valid editable fields provided. Allowed: ${editableFields.join(', ')}`,
      });
    }

    // If coverPath looks like a URL, download it locally
    if (updateData.coverPath && /^https?:\/\//.test(updateData.coverPath)) {
      const coversPath = fastify.coversPath || '/covers';

      // Remove existing cover so downloadCover doesn't skip
      try {
        const existingCovers = await readdir(coversPath);
        for (const f of existingCovers) {
          if (f.startsWith(gameId)) {
            await rm(join(coversPath, f), { force: true });
          }
        }
      } catch {
        // covers dir may not exist yet — downloadCover will create it
      }

      const localPath = await downloadCover(updateData.coverPath, gameId, coversPath);
      if (localPath) {
        updateData.coverPath = localPath;
      } else {
        return reply.code(400).send({
          code: 'COVER_DOWNLOAD_FAILED',
          message: 'Failed to download the cover image from the provided URL.',
        });
      }
    }

    // Mark as manually edited (but not for hide-only or launch-mode-only changes)
    const nonHiddenFields = Object.keys(updateData).filter(k => k !== 'hidden' && k !== 'launchMode');
    if (nonHiddenFields.length > 0) {
      updateData.metadataSource = 'manual';
    }

    const updated = await fastify.prisma.game.update({
      where: { id: gameId },
      data: updateData,
    });

    return parseGameJsonFields(updated);
  });

  /**
   * POST /library/:gameId/mark-playable
   *
   * Manually marks a game as playable by verifying that a valid web build
   * already exists on disk at /web-builds/<directoryName>/index.html.
   *
   * This is useful when:
   *  - A pre-built web build was manually extracted into /web-builds/
   *  - An explicit ZIP import was not used or did not cover this layout
   *  - The user wants to bypass the normal build process
   *
   * Returns 200 with the updated game on success, or 422 if no valid
   * web build is found on disk.
   */
  fastify.post('/library/:gameId/mark-playable', async (request, reply) => {
    const { gameId } = request.params;

    if (!gameId || gameId.length !== 32) {
      return reply.code(400).send({
        code: 'INVALID_GAME_ID',
        message: 'gameId must be a 32-character hex string.',
      });
    }

    const game = await fastify.prisma.game.findUnique({
      where: { id: gameId },
    });

    if (!game) {
      return reply.code(404).send({
        code: 'GAME_NOT_FOUND',
        message: `Game with id "${gameId}" not found.`,
      });
    }

    const webBuildDirName = activeWebDirName(game);
    const webBuildDir = safeWebBuildPath(webBuildDirName);
    const indexPath = join(webBuildDir, 'index.html');

    // Verify a valid web build exists on disk
    try {
      await access(indexPath);
    } catch {
      return reply.code(422).send({
        code: 'NO_WEB_BUILD',
        message: `No valid web build found. Expected index.html at: /web-builds/${webBuildDirName}/index.html`,
      });
    }

    const now = new Date();
    await writeBuildMarker(webBuildDir, { gameId: game.id, jobId: game.buildJobId || null, builtAt: now.toISOString(), source: 'manual' }).catch(() => {});
    const updated = await fastify.prisma.game.update({
      where: { id: gameId },
      data: {
        buildStatus: 'built',
        webBuildPath: `/web-builds/${webBuildDirName}`,
        webBuildDirName,
        builtAt: game.builtAt || now,
        activeBuildJobId: game.activeBuildJobId || game.buildJobId || null,
        webArtifactState: 'present',
        webArtifactUpdatedAt: now,
        webArtifactReason: null,
      },
    });

    request.log.info(
      { gameId, webBuildPath: `/web-builds/${webBuildDirName}` },
      'Game manually marked as playable'
    );

    return parseGameJsonFields(updated);
  });

  /**
   * DELETE /library/:gameId
   * Fully removes a game: source directory, web-build assets, covers,
   * legacy build logs/records and the Game database record. Jobs-page history is retained.
   */
  const requireAdmin = (request, reply) => {
    if (request.user?.role !== 'admin') {
      reply.code(403).send({ code: 'FORBIDDEN', message: 'Admin access required' });
      return false;
    }
    return true;
  };

  fastify.get('/library/:gameId/build-artifact-size', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const root = activeBuildRoot(game);
    const exists = await stat(root).then((s) => s.isDirectory()).catch(() => false);
    const bytes = exists ? await directorySizeBytes(root) : 0;
    return { exists, bytes, webBuildDirName: activeDirNameForArtifacts(game) };
  });

  fastify.delete('/library/:gameId/build-artifacts', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const { state = 'deleted', reason = null } = request.body || {};
    if (!['deleted', 'abandoned'].includes(state)) {
      return reply.code(400).send({ code: 'INVALID_ARTIFACT_STATE', message: "state must be 'deleted' or 'abandoned'." });
    }
    if (reason !== null && (typeof reason !== 'string' || reason.length > 500)) {
      return reply.code(400).send({ code: 'INVALID_REASON', message: 'reason must be a string up to 500 characters.' });
    }
    const updated = await removeWebArtifacts(fastify, game, { state, reason, actorUserId: request.user?.userId || null });
    return parseGameJsonFields(updated);
  });

  fastify.get('/library/:gameId/candidates', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const rows = typeof fastify.prisma.webBuildCandidate?.findMany === 'function'
      ? await fastify.prisma.webBuildCandidate.findMany({ where: { gameId: request.params.gameId, removedAt: null, promotedAt: null }, orderBy: { createdAt: 'desc' } }).catch(() => [])
      : [];
    return rows.map(serializeCandidate);
  });

  fastify.get('/library/:gameId/candidates/:candidateId', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const row = await findGameCandidate(fastify, request.params.gameId, request.params.candidateId);
    if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    return serializeCandidate(row);
  });

  fastify.post('/library/:gameId/candidates/:candidateId/verdict', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { verdict } = request.body || {};
    if (!['untested', 'working', 'broken'].includes(verdict)) {
      return reply.code(400).send({ code: 'INVALID_VERDICT', message: "verdict must be untested, working, or broken." });
    }
    const row = await findGameCandidate(fastify, request.params.gameId, request.params.candidateId);
    if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    const updated = await fastify.prisma.webBuildCandidate.update({ where: { id: row.id }, data: { verdict } });
    return serializeCandidate(updated);
  });

  // Label/notes on active web build or any candidate (live or retired). Notes survive file deletion.
  fastify.patch('/library/:gameId/build-meta', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const gameId = request.params.gameId;
    if (!/^[a-f0-9]{32}$/.test(gameId)) return reply.code(400).send({ code: 'INVALID_GAME_ID', message: 'Invalid game ID.' });
    const body = request.body || {};
    const candidateId = typeof body.candidateId === 'string' && body.candidateId ? body.candidateId : null;
    const data = {};
    if (body.label !== undefined) {
      const label = body.label == null ? null : String(body.label).trim();
      if (label && label.length > 120) return reply.code(400).send({ code: 'LABEL_TOO_LONG', message: 'Build label must be 120 characters or fewer.' });
      data.label = label || null;
    }
    if (body.notes !== undefined) {
      const notes = body.notes == null ? null : String(body.notes).trim();
      if (notes && notes.length > 4000) return reply.code(400).send({ code: 'NOTES_TOO_LONG', message: 'Build notes must be 4,000 characters or fewer.' });
      data.notes = notes || null;
    }
    if (candidateId) {
      const row = await findGameCandidate(fastify, gameId, candidateId);
      if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
      const mapped = {};
      if (data.label !== undefined) mapped.label = data.label;
      if (data.notes !== undefined) mapped.notes = data.notes;
      const updated = await fastify.prisma.webBuildCandidate.update({ where: { id: row.id }, data: mapped });
      return { candidate: serializeCandidate(updated) };
    }
    const game = await fastify.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const mapped = {};
    if (data.label !== undefined) mapped.webBuildLabel = data.label;
    if (data.notes !== undefined) mapped.webBuildNotes = data.notes;
    const updated = await fastify.prisma.game.update({ where: { id: gameId }, data: mapped });
    return { game: parseGameJsonFields(updated) };
  });

  fastify.post('/library/:gameId/candidates/:candidateId/promote', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const row = await findGameCandidate(fastify, request.params.gameId, request.params.candidateId);
    if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    if (row.promotedAt) return reply.code(409).send({ code: 'CANDIDATE_ALREADY_PROMOTED', message: 'This build was promoted to active; manage it from the active build card.' });
    if (row.removedAt) return reply.code(409).send({ code: 'CANDIDATE_FILES_REMOVED', message: 'Files for this build were removed; only its history record and build log remain.' });
    if ((row.buildStatus || 'succeeded') !== 'succeeded') return reply.code(409).send({ code: 'CANDIDATE_BUILD_FAILED', message: 'A failed or unfinished candidate build cannot be promoted.' });
    if (row.playwrightStatus === 'running' || row.playwrightStatus === 'queued') {
      return reply.code(409).send({ code: 'CANDIDATE_VERIFICATION_RUNNING', message: 'Browser verification is still running — wait for it to finish or inspect before promoting.' });
    }
    const updated = await promoteCandidateBuild(fastify, game, row, request.user?.userId || null);
    return { game: parseGameJsonFields(updated) };
  });

  fastify.post('/library/:gameId/candidates/:candidateId/verify', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const row = await findGameCandidate(fastify, request.params.gameId, request.params.candidateId);
    if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    if (row.promotedAt) return reply.code(409).send({ code: 'CANDIDATE_ALREADY_PROMOTED', message: 'This build was promoted to active; manage it from the active build card.' });
    try {
      const result = await requestCandidateVerification(fastify, game, row, request.user?.userId || null);
      return reply.code(202).send(result);
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ code: err.code || 'VERIFY_REQUEST_FAILED', message: err.message || 'Could not start verification' });
    }
  });

  // Retire (not delete) a candidate: deletes build files from disk, keeps row, verdict,
  // label, notes, jobId/log link, and records the removal reason.
  fastify.delete('/library/:gameId/candidates/:candidateId', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const row = await findGameCandidate(fastify, request.params.gameId, request.params.candidateId);
    if (!row) return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    if (row.removedAt) return { ok: true, bytesFreed: 0, alreadyRemoved: true };
    if (row.promotedAt) return reply.code(409).send({ code: 'CANDIDATE_ALREADY_PROMOTED', message: 'This build is the active build; remove its files from the active build card instead.' });
    if (row.buildStatus === 'queued' || row.buildStatus === 'building') {
      return reply.code(409).send({ code: 'CANDIDATE_BUILD_IN_PROGRESS', message: 'Cancel the running build job before removing this candidate.' });
    }
    const candRoot = safeWebBuildPath(row.dirName);
    const expectedPrefix = safeWebBuildPath(`.vnm-candidates/${request.params.gameId}/`) + sepPath;
    if (!candRoot.startsWith(expectedPrefix)) return reply.code(400).send({ code: 'INVALID_CANDIDATE_PATH', message: 'Candidate path is invalid.' });
    const bytes = await directorySizeBytes(candRoot);
    await rm(candRoot, { recursive: true, force: true });
    // Delete the candidate's isolated cand-* sandbox saves, never production saves.
    const sandboxDomain = candidateSandboxDomain(row);
    let sandboxSavesDeleted = 0;
    if (sandboxDomain.startsWith('cand-') && typeof fastify.prisma.saveDomainSnapshot?.deleteMany === 'function') {
      const deleted = await fastify.prisma.saveDomainSnapshot.deleteMany({
        where: { gameId: request.params.gameId, saveDomain: sandboxDomain },
      }).catch(() => ({ count: 0 }));
      sandboxSavesDeleted = deleted?.count || 0;
    }
    const rawReason = typeof request.body?.reason === 'string' ? request.body.reason.trim().slice(0, 500) : '';
    const removedReason = rawReason || null;
    const now = new Date();
    await fastify.prisma.webBuildCandidate.update({
      where: { id: row.id },
      data: { removedAt: now, removedReason, sizeBytes: null },
    });
    await recordArtifactEvent(fastify.prisma, {
      gameId: request.params.gameId, action: 'candidate-removed', actorUserId: request.user?.userId || null,
      bytesFreed: BigInt(bytes), previousBuiltAt: row.builtAt || null, previousSdkTarget: row.sdkTarget || null,
      reason: removedReason || `Candidate build removed (SDK ${row.sdkTarget || 'unknown'})`,
    });
    return { ok: true, bytesFreed: bytes, removedAt: now.toISOString(), sandboxSavesDeleted };
  });

  // Authenticated evidence bundle access (kept outside nginx-served build dirs).
  const evidenceRootFor = (candidateId) => safeWebBuildPath(`.vnm-evidence/${candidateId}`);

  fastify.get('/library/:gameId/candidates/:candidateId/evidence', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const evidenceId = String(request.params.candidateId || '');
    if (!(await authorizeEvidenceForGame(fastify, request.params.gameId, evidenceId))) {
      return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    }
    try {
      const raw = await readFile(join(evidenceRootFor(evidenceId), 'report.json'), 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return reply.code(404).send({ code: 'EVIDENCE_NOT_FOUND', message: `Verification report not found on disk at expected path (.vnm-evidence/${evidenceId}/report.json).` });
      }
      request.log?.warn?.({ err: err?.message || String(err), code: err?.code, candidateId: evidenceId }, 'Evidence report read failed');
      return reply.code(500).send({
        code: 'EVIDENCE_READ_FAILED',
        message: `Verification report exists on server path but could not be read (${err?.code || 'read error'} — check container permissions).`,
      });
    }
  });

  fastify.get('/library/:gameId/candidates/:candidateId/evidence/:fileName', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { fileName } = request.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(?:png|jpe?g)$/i.test(fileName) || fileName.includes('..')) {
      return reply.code(400).send({ code: 'INVALID_EVIDENCE_FILE', message: 'Invalid evidence filename.' });
    }
    const evidenceId = String(request.params.candidateId || '');
    if (!(await authorizeEvidenceForGame(fastify, request.params.gameId, evidenceId))) {
      return reply.code(404).send({ code: 'CANDIDATE_NOT_FOUND', message: 'Candidate build not found.' });
    }
    try {
      const buf = await readFile(join(evidenceRootFor(evidenceId), fileName));
      return reply.type(fileName.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg')
        .header('Cache-Control', 'private, max-age=60')
        .send(buf);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return reply.code(404).send({ code: 'EVIDENCE_NOT_FOUND', message: 'Evidence screenshot not found.' });
      }
      request.log?.warn?.({ err: err?.message || String(err), code: err?.code }, 'Evidence screenshot read failed');
      return reply.code(500).send({ code: 'EVIDENCE_READ_FAILED', message: `Evidence screenshot could not be read (${err?.code || 'read error'}).` });
    }
  });

  /**
   * Unmanaged entries directly under /web-builds (no VNoctis build marker, not
   * referenced by any Game). Preserved by the scanner; listed and removed here
   * only by explicit admin action.
   */
  async function listUnmanagedBuildEntries(prisma) {
    const games = await prisma.game.findMany({ select: { directoryName: true, webBuildDirName: true } });
    const protectedNames = new Set(['logs']);
    for (const g of games) {
      if (g.directoryName) protectedNames.add(g.directoryName);
      if (activeWebDirName(g)) protectedNames.add(activeWebDirName(g));
    }
    const root = webBuildsRoot();
    let entries = [];
    try { entries = await readdir(root, { withFileTypes: true }); } catch { return []; }
    const result = [];
    for (const e of entries) {
      if (!e.name || e.name === 'logs' || e.name.startsWith('.') || protectedNames.has(e.name) || e.name.includes('/') || e.name.includes('\\')) continue;
      const full = safeWebBuildPath(e.name);
      let bytes = 0, isDirectory = e.isDirectory();
      try {
        const st = await lstat(full);
        isDirectory = st.isDirectory();
        bytes = st.isFile() ? st.size : await directorySizeBytes(full);
      } catch { continue; }
      result.push({ name: e.name, sizeBytes: bytes, isDirectory });
    }
    return result;
  }

  /**
   * POST /library/:gameId/web-build-zip (admin, multipart)
   * Explicit atomic prebuilt web ZIP import. Extracts and validates in staging
   * before swapping with the active web build. Non-web ZIPs fail without
   * modifying the current active build.
   */
  fastify.post('/library/:gameId/web-build-zip', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const game = await fastify.prisma.game.findUnique({ where: { id: request.params.gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    if (typeof request.isMultipart !== 'function' || !request.isMultipart()) {
      return reply.code(406).send({ code: 'MULTIPART_REQUIRED', message: 'Upload a .zip file as multipart/form-data.' });
    }
    const maxZipBytes = (Number(process.env.MAX_IMPORT_SIZE_MB) || 24576) * 1024 * 1024;
    const data = await request.file({ limits: { fileSize: maxZipBytes } });
    if (!data) return reply.code(400).send({ code: 'ZIP_REQUIRED', message: 'Select a web build .zip file.' });
    if (!String(data.filename || '').toLowerCase().endsWith('.zip')) {
      data.file.resume();
      return reply.code(400).send({ code: 'ZIP_REQUIRED', message: 'Only .zip files are accepted for web build import.' });
    }
    const uploadDir = join(webBuildsRoot(), '.vnm-staging', `zip-upload-${randomUUID()}`);
    const zipPath = join(uploadDir, 'upload.zip');
    try {
      await mkdir(uploadDir, { recursive: true });
      await pipeline(data.file, createWriteStream(zipPath));
      if (data.file.truncated) {
        return reply.code(413).send({ code: 'ZIP_TOO_LARGE', message: 'ZIP exceeds the upload size limit.' });
      }
      const result = await importPrebuiltWebZip(fastify, game, zipPath, { actorUserId: request.user?.userId || null, logger: request.log });
      return { ok: true, game: parseGameJsonFields(result.game), sizeBytes: result.sizeBytes };
    } finally {
      await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  fastify.get('/library/unmanaged-build-entries', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    return { entries: await listUnmanagedBuildEntries(fastify.prisma) };
  });

  fastify.post('/library/unmanaged-build-entries/cleanup', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const names = request.body?.names;
    if (!Array.isArray(names) || !names.length || names.length > 500) {
      return reply.code(400).send({ code: 'INVALID_NAMES', message: 'names must be a non-empty array (max 500).' });
    }
    const listed = new Set((await listUnmanagedBuildEntries(fastify.prisma)).map((e) => e.name));
    const removed = [], skipped = [];
    let bytesFreed = 0;
    for (const name of names) {
      if (typeof name !== 'string' || !listed.has(name)) { skipped.push(String(name)); continue; }
      const full = safeWebBuildPath(name);
      const st = await lstat(full).catch(() => null);
      if (!st) { skipped.push(name); continue; }
      bytesFreed += st.isFile() ? st.size : await directorySizeBytes(full);
      await rm(full, { recursive: true, force: true });
      removed.push(name);
    }
    return { ok: true, removed, skipped, bytesFreed };
  });

  fastify.delete('/library/:gameId', async (request, reply) => {
    const { gameId } = request.params;

    if (!gameId || gameId.length !== 32) {
      return reply.code(400).send({
        code: 'INVALID_GAME_ID',
        message: 'gameId must be a 32-character hex string.',
      });
    }

    const game = await fastify.prisma.game.findUnique({
      where: { id: gameId },
    });

    if (!game) {
      return reply.code(404).send({
        code: 'GAME_NOT_FOUND',
        message: `Game with id "${gameId}" not found.`,
      });
    }

    const webBuildsPath = process.env.WEB_BUILDS_PATH || '/web-builds';
    const coversPath = fastify.coversPath || '/covers';
    const screenshotsPath = fastify.screenshotsPath || '/screenshots';

    // 1. Delete the game source folder (/games/<folder>)
    //    ZIP archives (especially from Windows) can contain directories with
    //    no write permission, causing recursive rm to fail with EACCES.
    //    Ensure all entries are writable before attempting removal.
    try {
      try {
        await access(game.directoryPath);
        await execFileAsync('chmod', ['-R', 'u+rwX', game.directoryPath]);
      } catch {
        // Directory may not exist — rm with force will handle that
      }
      await rm(game.directoryPath, { recursive: true, force: true });
      request.log.info({ path: game.directoryPath }, 'Deleted game source directory');
    } catch (err) {
      request.log.error({ err: err.message, path: game.directoryPath }, 'Failed to delete game source directory');
      return reply.code(500).send({
        code: 'DELETE_FAILED',
        message: `Could not delete game source folder: ${err.message}`,
      });
    }

    // 2. Delete active web-build directory and candidate slots
    try {
      await rm(safeWebBuildPath(activeWebDirName(game)), { recursive: true, force: true });
      request.log.info({ path: activeWebDirName(game) }, 'Deleted web-build directory');
    } catch (err) {
      request.log.warn({ err: err.message }, 'Failed to delete web-build directory');
    }
    try { await rm(safeWebBuildPath(`.vnm-candidates/${gameId}`), { recursive: true, force: true }); } catch { /* best-effort */ }
    if (typeof fastify.prisma.webBuildCandidate?.deleteMany === 'function') {
      await fastify.prisma.webBuildCandidate.deleteMany({ where: { gameId } }).catch(() => {});
    }

    // 3. Delete web-build zip: /web-builds/<directoryName>.zip
    try {
      await rm(join(webBuildsPath, `${game.directoryName}.zip`), { force: true });
    } catch (err) {
      request.log.warn({ err: err.message }, 'Failed to delete web-build zip');
    }

    // 4. Delete cover images: /covers/<gameId>.*
    try {
      const coverFiles = await readdir(coversPath);
      for (const file of coverFiles) {
        if (file.startsWith(gameId)) {
          await rm(join(coversPath, file), { force: true });
        }
      }
    } catch (err) {
      request.log.warn({ err: err.message }, 'Failed to clean up cover files');
    }

    // 5. Delete cached screenshots: /screenshots/<gameId>/
    try {
      await removeScreenshots(gameId, screenshotsPath);
      request.log.info({ gameId }, 'Deleted cached screenshots');
    } catch (err) {
      request.log.warn({ err: err.message }, 'Failed to clean up screenshot files');
    }

    // 6. Delete build logs for related BuildJobs
    const buildJobs = await fastify.prisma.buildJob.findMany({
      where: { gameId },
      select: { id: true },
    });
    const retainedJobs = await fastify.prisma.workJob.findMany({ where: { gameId }, select: { id: true } });
    const retainedIds = retainedJobs.map(job => job.id);
    for (const job of buildJobs) {
      if (retainedIds.includes(job.id)) continue;
      try {
        await rm(join(webBuildsPath, 'logs', `${job.id}.log`), { force: true });
      } catch {
        // Best-effort log cleanup
      }
    }

    // 7. Delete BuildJob DB records
    await fastify.prisma.buildJob.deleteMany({ where: { gameId, id: { notIn: retainedIds } } });

    // 8. Delete the Game DB record
    await fastify.prisma.game.delete({ where: { id: gameId } });
    // Explicit library deletion also removes private patch packages and drafts.
    try { await rm(join(patchStorage(), gameId), { recursive: true, force: true }); }
    catch (error) { request.log.warn({ gameId, err: error.message }, 'Could not clean up patch packages'); }

    request.log.info({ gameId, title: game.extractedTitle }, 'Game fully deleted');
    reply.code(204);
    return;
  });
}

/**
 * Run a scan in the background, then trigger batch enrichment for newly
 * discovered games. Updates the ScanJob record when done.
 */
async function runScanAsync(jobId, gamesPath, prisma, vndbClient, coversPath, screenshotsPath, logger) {
  try {
    const result = await scanGamesDirectory(gamesPath, prisma, logger);

    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'completed',
        gamesFound: result.found,
        gamesNew: result.new,
        gamesRemoved: result.removed,
        completedAt: new Date(),
      },
    });

    logger.info({ jobId, ...result }, 'Library scan completed');

    // Trigger batch enrichment for any games needing metadata
    if (vndbClient && coversPath) {
      logger.info('Starting post-scan batch VNDB enrichment');
      try {
        const enrichResult = await runBatchEnrichment(prisma, vndbClient, coversPath, screenshotsPath, logger);
        logger.info(
          {
            enriched: enrichResult.enriched,
            failed: enrichResult.failed,
            skipped: enrichResult.skipped,
          },
          'Post-scan batch enrichment completed'
        );
      } catch (enrichErr) {
        logger.warn({ err: enrichErr.message }, 'Post-scan batch enrichment failed');
      }
    }
  } catch (err) {
    logger.error({ jobId, err: err.message }, 'Library scan failed');

    await prisma.scanJob.update({
      where: { id: jobId },
      data: {
        status: 'failed',
        error: err.message,
        completedAt: new Date(),
      },
    });
  }
}
