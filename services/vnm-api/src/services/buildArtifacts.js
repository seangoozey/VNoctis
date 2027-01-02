import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { renameWithRetry } from './fsMove.js';

const execFileAsync = promisify(execFile);

async function bestEffortChmod(targetPath, recursive = true) {
  try { await execFileAsync('chmod', recursive ? ['-R', 'a+rwX', targetPath] : ['a+rwX', targetPath]); }
  catch { /* non-owner on cross-user files; builder chmod handles new builds */ }
}

function toSwapError(err) {
  if (err?.code === 'EPERM' || err?.code === 'EACCES') {
    const wrapped = new Error(
      'Could not swap build folders because of file permissions on the candidate or active build directory. ' +
      'Restart vnm-api (its startup chown normalizes existing build folders) and rebuild or retry promotion.'
    );
    wrapped.statusCode = 409;
    wrapped.code = 'BUILD_SWAP_PERMISSION_DENIED';
    wrapped.cause = err;
    return wrapped;
  }
  return err;
}

export function webBuildsRoot() {
  return process.env.WEB_BUILDS_PATH || '/web-builds';
}

export function safeWebBuildPath(relPath) {
  const root = resolve(webBuildsRoot());
  const target = resolve(root, relPath);
  if (target === root || !target.startsWith(root + sep)) throw Object.assign(new Error('Invalid build path.'), { statusCode: 400 });
  return target;
}

/**
 * Resolve the flat active build directory name under /web-builds. Falls back to
 * the basename of `webBuildPath` for legacy rows that never recorded
 * `webBuildDirName` (promotion must locate the real active folder to swap it
 * rather than treating it as missing and dropping the previous build).
 */
export function activeDirNameForArtifacts(game) {
  if (game?.webBuildDirName) return game.webBuildDirName;
  if (typeof game?.webBuildPath === 'string' && game.webBuildPath.trim()) {
    const parts = game.webBuildPath.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last !== '.' && last !== '..' && parts[parts.length - 2] !== '.vnm-candidates') return last;
  }
  return game?.directoryName;
}

export function activeBuildRoot(game) {
  const dirName = activeDirNameForArtifacts(game);
  if (!dirName || dirName === 'logs' || dirName.startsWith('.')) throw Object.assign(new Error('Invalid active web build folder name.'), { statusCode: 400 });
  return safeWebBuildPath(dirName);
}

export async function directorySizeBytes(dir) {
  let total = 0;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += await directorySizeBytes(full);
      else if (entry.isFile()) total += (await lstat(full)).size;
    } catch { /* best-effort size */ }
  }
  return total;
}

export async function readBuildMarker(dir) {
  try {
    const meta = JSON.parse(await readFile(join(dir, '.vnm-build.json'), 'utf8'));
    return meta?.version === 1 ? meta : null;
  } catch { return null; }
}

export async function writeBuildMarker(dir, meta) {
  await writeFile(join(dir, '.vnm-build.json'), JSON.stringify({ version: 1, ...meta }), 'utf8');
}

export async function recordArtifactEvent(prisma, data) {
  if (typeof prisma.gameArtifactEvent?.create !== 'function') return null;
  return prisma.gameArtifactEvent.create({ data }).catch(() => null);
}

export const SAVE_DOMAIN_PATTERN = /^(?:default|py2|cand-[0-9a-f]{12})$/;

export function candidateSandboxDomain(c) {
  if (c?.saveDomain && SAVE_DOMAIN_PATTERN.test(c.saveDomain) && c.saveDomain !== 'default') return c.saveDomain;
  const hex = String(c?.id || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
  return `cand-${hex.slice(0, 12).padEnd(12, '0')}`;
}

function safeJson(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return null; }
}

/**
 * Summarize game (patch-store) patches applied to a build from its workJob.input
 * snapshot. Returns null when the input snapshot is unavailable.
 */
export function patchSummaryFromWorkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.patches === undefined && input.usePatches === undefined) return null;
  const usePatches = input.usePatches !== false;
  const list = Array.isArray(input.patches) ? input.patches : [];
  const names = list.map(p => (typeof p?.name === 'string' && p.name) ? p.name : '').filter(Boolean);
  const patched = Boolean(usePatches && list.length > 0);
  return {
    patched,
    count: patched ? list.length : 0,
    names: patched ? names.slice(0, 20) : [],
    revision: typeof input.patchRevision === 'number' ? input.patchRevision : null,
  };
}

export function serializeCandidate(c) {
  if (!c) return null;
  const buildStatus = c.buildStatus || 'succeeded';
  return {
    id: c.id,
    gameId: c.gameId,
    dirName: c.dirName,
    jobId: c.jobId || null,
    sdkTarget: c.sdkTarget || null,
    hostSdkVersion: c.hostSdkVersion || c.sdkTarget || null,
    builtAt: c.builtAt || null,
    completedAt: c.completedAt || null,
    sizeBytes: c.sizeBytes != null ? Number(c.sizeBytes) : null,
    verdict: c.verdict || 'untested',
    label: c.label || null,
    notes: c.notes || null,
    removedAt: c.removedAt || null,
    removedReason: c.removedReason || null,
    createdAt: c.createdAt,
    buildStatus,
    artifactsAvailable: !c.removedAt && buildStatus === 'succeeded',
    failureSummary: safeJson(c.failureSummary),
    lane: c.lane || null,
    sourceProfile: c.sourceProfile || null,
    saveDomain: candidateSandboxDomain(c),
    promoteOnPass: c.promoteOnPass == null ? false : Boolean(c.promoteOnPass),
    offlineSupported: c.offlineSupported == null ? null : Boolean(c.offlineSupported),
    videoExternalizedCount: c.videoExternalizedCount != null ? Number(c.videoExternalizedCount) : null,
    normalizerSummary: safeJson(c.normalizerSummary),
    pluginSummary: safeJson(c.pluginSummary),
    patches: c.patches || null,
    playwrightStatus: c.playwrightStatus || 'not-run',
    playwrightSummary: safeJson(c.playwrightSummary),
    verifiedAt: c.verifiedAt || null,
    promotedAt: c.promotedAt || null,
    webBuildPath: `/web-builds/${c.dirName}`,
  };
}

export function serializeArtifactEvent(e) {
  if (!e) return null;
  return { ...e, bytesFreed: e.bytesFreed != null ? Number(e.bytesFreed) : null };
}

/**
 * Remove active web build files from disk while preserving build history, logs,
 * last-successful build metadata, and (by choice) launchMode.
 */
export async function removeWebArtifacts(fastify, game, { state, reason = null, actorUserId = null }) {
  if (!['deleted', 'abandoned'].includes(state)) throw Object.assign(new Error("state must be 'deleted' or 'abandoned'."), { statusCode: 400 });
  const root = activeBuildRoot(game);
  const bytes = await directorySizeBytes(root);
  await rm(root, { recursive: true, force: true });
  const now = new Date();
  const updated = await fastify.prisma.game.update({
    where: { id: game.id },
    data: {
      webArtifactState: state,
      webArtifactUpdatedAt: now,
      webArtifactReason: reason ? String(reason).slice(0, 500) : null,
      webArtifactFreedBytes: BigInt(bytes),
    },
  });
  await recordArtifactEvent(fastify.prisma, {
    gameId: game.id,
    action: state === 'abandoned' ? 'abandoned' : 'removed',
    actorUserId,
    bytesFreed: BigInt(bytes),
    previousBuiltAt: game.builtAt || null,
    previousSdkTarget: game.builtSdkTarget || null,
    previousPatchRevision: game.builtPatchRevision ?? null,
    reason: reason ? String(reason).slice(0, 500) : null,
  });
  return updated;
}

/**
 * Reversible swap between a candidate build folder and the active build folder.
 * Old active build moves into the candidate's slot (metadata updated to match),
 * so promoting again or picking the old candidate swaps back.
 */
export async function promoteCandidateBuild(fastify, game, candidate, actorUserId = null, options = {}) {
  if (candidate?.promotedAt) {
    throw Object.assign(new Error('This build was already promoted to active; manage it from the active build card.'), { statusCode: 409, code: 'CANDIDATE_ALREADY_PROMOTED' });
  }
  const skipFileSwap = options?.skipFileSwap === true;
  const activeDir = activeDirNameForArtifacts(game);
  const activeRoot = activeBuildRoot(game);
  const candRoot = safeWebBuildPath(candidate.dirName);
  const expectedPrefix = safeWebBuildPath(`.vnm-candidates/${game.id}/`) + sep;
  if (!candRoot.startsWith(expectedPrefix) || candRoot === activeRoot) throw Object.assign(new Error('Candidate path is invalid.'), { statusCode: 400 });
  const promotedSnapshot = {
    id: candidate.id,
    jobId: candidate.jobId || null,
    builtAt: candidate.builtAt || null,
    sdkTarget: candidate.sdkTarget || null,
    label: candidate.label || null,
    notes: candidate.notes || null,
    lane: candidate.lane || null,
    offlineSupported: candidate.offlineSupported == null ? null : Boolean(candidate.offlineSupported),
  };
  const candExists = skipFileSwap || await stat(candRoot).then((s) => s.isDirectory()).catch(() => false);
  if (!candExists || !(await stat(join(candRoot, 'index.html')).then((s) => s.isFile()).catch(() => false))) {
    throw Object.assign(new Error('Candidate build files are not present on disk.'), { statusCode: 404 });
  }

  const oldActiveExisted = await stat(activeRoot).then((s) => s.isDirectory()).catch(() => false);
  const oldActiveSize = oldActiveExisted ? await directorySizeBytes(activeRoot) : null;
  // Read previous active marker BEFORE the swap: it describes the build that will
  // be moved into the candidate slot (files on disk are ground truth for lane/SDK).
  const prevActiveMarker = oldActiveExisted && !skipFileSwap ? ((await readBuildMarker(activeRoot)) || {}) : {};

  // 3-step swap on the same /web-builds filesystem through staging dir.
  if (!skipFileSwap) {
    const stagingSwap = safeWebBuildPath(join('.vnm-staging', `promote-${candidate.id}`));
    await rm(stagingSwap, { recursive: true, force: true });
    await mkdir(dirname(stagingSwap), { recursive: true });
    // Ensure parent dirs and trees allow cross-user rename (best-effort when non-owner).
    await bestEffortChmod(dirname(candRoot), false);
    await bestEffortChmod(candRoot, true);
    if (oldActiveExisted) {
      await bestEffortChmod(activeRoot, true);
    }
    try {
      if (oldActiveExisted) {
        await renameWithRetry(activeRoot, stagingSwap);
      }
      try {
        await renameWithRetry(candRoot, activeRoot);
        if (oldActiveExisted) {
          await renameWithRetry(stagingSwap, candRoot);
        }
      } catch (err) {
        // Restore prior layout best-effort so a failed swap never strands or loses builds.
        if (oldActiveExisted) {
          const candMoved = await stat(activeRoot).then((s) => s.isDirectory()).catch(() => false);
          const candBack = await stat(candRoot).then(() => true).catch(() => false);
          if (candMoved && !candBack) {
            await renameWithRetry(activeRoot, candRoot).catch(() => {});
          }
          const prevAtStaging = await stat(stagingSwap).then((s) => s.isDirectory()).catch(() => false);
          if (prevAtStaging) {
            await renameWithRetry(stagingSwap, activeRoot).catch(() => {});
          }
        }
        throw err;
      }
    } catch (err) {
      throw toSwapError(err);
    }
  }

  const now = new Date();
  if (oldActiveExisted && !skipFileSwap) {
    // Slot-handle model: candidate row stays attached to the candidate directory,
    // which after the swap holds the displaced previous active build. Every field
    // must describe THAT build — never keep the promoted build's Playwright/host
    // metadata on files that belong to a different build.
    const displacedLane = game.activeWebLane || prevActiveMarker.lane || null;
    const displacedHostSdk = prevActiveMarker.hostSdkVersion || game.builtSdkTarget || null;
    await fastify.prisma.webBuildCandidate.update({
      where: { id: candidate.id },
      data: {
        jobId: game.activeBuildJobId || null,
        sdkTarget: game.builtSdkTarget || null,
        hostSdkVersion: displacedHostSdk,
        builtAt: game.builtAt || null,
        sizeBytes: oldActiveSize != null ? BigInt(oldActiveSize) : null,
        label: game.webBuildLabel || null,
        notes: game.webBuildNotes || null,
        lane: displacedLane,
        offlineSupported: game.activeWebOfflineSupported == null ? null : Boolean(game.activeWebOfflineSupported),
        playwrightStatus: 'not-run',
        playwrightSummary: null,
        verifiedAt: null,
        normalizerSummary: null,
        pluginSummary: null,
        sourceProfile: prevActiveMarker.sourceProfile || null,
        videoExternalizedCount: prevActiveMarker.videoExternalizedCount != null ? Number(prevActiveMarker.videoExternalizedCount) : null,
        promoteOnPass: false,
        promotedAt: null,
        removedAt: null,
        removedReason: null,
      },
    });
    await writeBuildMarker(candRoot, {
      gameId: game.id,
      jobId: game.activeBuildJobId || null,
      builtAt: game.builtAt ? new Date(game.builtAt).toISOString() : null,
      sdkTarget: game.builtSdkTarget || null,
      hostSdkVersion: displacedHostSdk,
      lane: displacedLane,
      source: game.buildSource || 'builder',
      recipeHash: prevActiveMarker.recipeHash || null,
      buildRecipe: prevActiveMarker.buildRecipe || null,
      legacyImageLookup: prevActiveMarker.legacyImageLookup || null,
    }).catch(() => {});
  } else if (!oldActiveExisted && !skipFileSwap) {
    // Keep the promoted build's record (notes, label, verdict, verification summary)
    // instead of deleting it: its .vnm-evidence/<id> bundle and history entry stay linked.
    // Files moved to the active directory, so it is marked promotedAt rather than listed as a live candidate.
    await fastify.prisma.webBuildCandidate.update({
      where: { id: candidate.id },
      data: { promotedAt: now, promoteOnPass: false },
    }).catch(() => {});
  }
  let workInput = null;
  const jobIdForPatches = candidate.jobId || promotedSnapshot.jobId || null;
  if (jobIdForPatches && typeof fastify.prisma.workJob?.findUnique === 'function') {
    const work = await fastify.prisma.workJob.findUnique({ where: { id: jobIdForPatches } }).catch(() => null);
    if (work?.input) {
      try { workInput = JSON.parse(work.input); } catch { workInput = null; }
    }
  }
  const existingMarker = (await readBuildMarker(activeRoot)) || {};
  const promotedPatches = patchSummaryFromWorkInput(workInput) || existingMarker.patches || null;

  if (!skipFileSwap) {
    await writeBuildMarker(activeRoot, {
      ...existingMarker,
      gameId: game.id,
      jobId: promotedSnapshot.jobId,
      builtAt: promotedSnapshot.builtAt ? new Date(promotedSnapshot.builtAt).toISOString() : null,
      sdkTarget: promotedSnapshot.sdkTarget,
      hostSdkVersion: candidate.hostSdkVersion || promotedSnapshot.sdkTarget || null,
      candidateId: promotedSnapshot.id,
      lane: promotedSnapshot.lane,
      offlineSupported: promotedSnapshot.offlineSupported,
      pluginSummary: safeJson(candidate.pluginSummary),
      normalizerSummary: safeJson(candidate.normalizerSummary),
      patches: promotedPatches,
      recipeHash: existingMarker.recipeHash || workInput?.recipeHash || null,
      buildRecipe: existingMarker.buildRecipe || workInput?.buildRecipe || null,
      legacyImageLookup: existingMarker.legacyImageLookup || workInput?.legacyImageLookup || 'auto',
      playwrightStatus: candidate.playwrightStatus || 'not-run',
      playwrightSummary: safeJson(candidate.playwrightSummary),
      videoExternalizedCount: candidate.videoExternalizedCount != null ? Number(candidate.videoExternalizedCount) : null,
    }).catch(() => {});
  }

  let builtPatchRevision = game.builtPatchRevision ?? 0;
  if (workInput && typeof workInput === 'object') {
    builtPatchRevision = workInput.usePatches === false ? -1 : (typeof workInput.patchRevision === 'number' ? workInput.patchRevision : builtPatchRevision);
  }

  const updated = await fastify.prisma.game.update({
    where: { id: game.id },
    data: {
      buildStatus: 'built',
      webBuildPath: `/web-builds/${activeDir}`,
      webBuildDirName: activeDir,
      webArtifactState: 'present',
      webArtifactUpdatedAt: now,
      webArtifactReason: null,
      builtAt: promotedSnapshot.builtAt ? new Date(promotedSnapshot.builtAt) : now,
      builtSdkTarget: promotedSnapshot.sdkTarget || game.builtSdkTarget || null,
      builtPatchRevision,
      activeBuildJobId: promotedSnapshot.jobId || null,
      webBuildLabel: promotedSnapshot.label || null,
      webBuildNotes: promotedSnapshot.notes || null,
      activeWebLane: promotedSnapshot.lane || null,
      activeWebOfflineSupported: promotedSnapshot.offlineSupported == null ? null : Boolean(promotedSnapshot.offlineSupported),
      buildSource: 'builder',
    },
  });
  await recordArtifactEvent(fastify.prisma, {
    gameId: game.id,
    action: 'candidate-promoted',
    actorUserId,
    previousBuiltAt: game.builtAt || null,
    previousSdkTarget: game.builtSdkTarget || null,
    previousPatchRevision: game.builtPatchRevision ?? null,
    reason: options?.reason || `Promoted candidate ${candidate.id}`,
  });
  return updated;
}
