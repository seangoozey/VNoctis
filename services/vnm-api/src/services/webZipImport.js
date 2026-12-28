import { mkdir, rm, access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { renameWithRetry } from './fsMove.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  webBuildsRoot, activeBuildRoot, directorySizeBytes,
  writeBuildMarker, recordArtifactEvent,
} from './buildArtifacts.js';
import { activeWebDirName } from './launchMode.js';

const execFileAsync = promisify(execFile);

const badRequest = (message, code = 'INVALID_WEB_ZIP', statusCode = 400) =>
  Object.assign(new Error(message), { statusCode, code });

async function pathExists(p) {
  try { await access(p); return true; } catch { return false; }
}

async function findWebRoot(extractDir) {
  if (await pathExists(join(extractDir, 'index.html'))) return extractDir;

  // Exactly one wrapper directory level deep (common when zipping a build folder).
  const entries = (await readdir(extractDir, { withFileTypes: true })).filter(e => !e.name.startsWith('.'));
  const dirs = entries.filter(e => e.isDirectory());
  if (dirs.length === 1) {
    const nested = join(extractDir, dirs[0].name);
    if (await pathExists(join(nested, 'index.html'))) return nested;
  }
  return null;
}

async function validateWebRuntime(webRoot) {
  const markers = ['renpy.js', 'renpy.wasm', 'index.js', 'game.zip', 'game'];
  for (const m of markers) {
    if (await pathExists(join(webRoot, m))) return true;
  }
  return false;
}

/**
 * Explicit, admin-triggered prebuilt web ZIP import.
 *
 * Extracts and validates into `/web-builds/.vnm-staging/zip-<uuid>` FIRST.
 * The existing active web build is NEVER touched until extraction, path-safety
 * checks (archive_inspect.py: no traversal/symlinks/encrypted entries), root
 * index.html lookup, and Ren'Py web runtime detection all succeed.
 * Then a reversible same-filesystem rename swap installs the new build and
 * updates Game metadata (`buildSource: 'prebuilt-zip'`).
 */
export async function importPrebuiltWebZip(fastify, game, zipPath, { actorUserId = null, logger = null } = {}) {
  const log = logger || fastify.log || console;
  // Validate active folder name BEFORE doing any work.
  const activeDir = activeWebDirName(game);
  const dest = activeBuildRoot(game);
  const stagingRoot = join(webBuildsRoot(), '.vnm-staging', `zip-${randomUUID()}`);
  const extractDir = join(stagingRoot, 'extract');
  const previousDir = join(stagingRoot, 'previous');

  try {
    await mkdir(extractDir, { recursive: true });

    // 1. Path/symlink/encryption/size validation via existing inspector.
    try {
      await execFileAsync('python3', [
        fileURLToPath(new URL('./archive_inspect.py', import.meta.url)),
        zipPath, 'zip',
      ], { maxBuffer: 1024 * 1024 });
    } catch (err) {
      throw badRequest(`Web ZIP failed safety inspection: ${String(err.stderr || err.message || 'invalid archive').slice(0, 400)}`);
    }

    // 2. Extract into staging only.
    try {
      await execFileAsync('unzip', ['-o', zipPath, '-d', extractDir], { maxBuffer: 50 * 1024 * 1024 });
    } catch (err) {
      throw badRequest(`Could not extract ZIP: ${String(err.stderr || err.message || 'unzip failed').slice(0, 300)}`);
    }

    // 3. Must have index.html at root or one wrapper level deep + web runtime files.
    const webRoot = await findWebRoot(extractDir);
    if (!webRoot) {
      throw badRequest('ZIP must contain index.html at the root or inside a single top-level folder.');
    }
    if (!(await validateWebRuntime(webRoot))) {
      throw badRequest('ZIP does not look like a Ren’Py web build (missing renpy.js, renpy.wasm, game.zip or game/ runtime files).');
    }

    await execFileAsync('chmod', ['-R', 'a+rX', webRoot]).catch(() => {});

    const now = new Date();
    await writeBuildMarker(webRoot, {
      gameId: game.id,
      jobId: null,
      builtAt: now.toISOString(),
      sdkTarget: null,
      source: 'zip',
    });
    const sizeBytes = await directorySizeBytes(webRoot);

    // 4. Reversible swap into active web build folder.
    const previousExisted = await pathExists(dest);
    if (previousExisted) {
      await renameWithRetry(dest, previousDir);
    }
    try {
      await renameWithRetry(webRoot, dest);
    } catch (err) {
      if (previousExisted) await renameWithRetry(previousDir, dest).catch(() => {});
      throw err;
    }
    if (previousExisted) {
      await rm(previousDir, { recursive: true, force: true }).catch(() => {});
    }

    const updated = await fastify.prisma.game.update({
      where: { id: game.id },
      data: {
        buildStatus: 'built',
        webBuildPath: `/web-builds/${activeDir}`,
        webBuildDirName: activeDir,
        builtAt: now,
        builtSdkTarget: null,
        webArtifactState: 'present',
        webArtifactUpdatedAt: now,
        webArtifactReason: null,
        buildSource: 'prebuilt-zip',
        activeBuildJobId: null,
        webBuildLabel: null,
        webBuildNotes: null,
      },
    });
    await recordArtifactEvent(fastify.prisma, {
      gameId: game.id,
      action: 'zip-imported',
      actorUserId,
      previousBuiltAt: game.builtAt || null,
      previousSdkTarget: game.builtSdkTarget || null,
      reason: `Imported prebuilt web ZIP (${sizeBytes} bytes); starts Untested under auto launch mode until explicitly set to Web`,
    });
    log.info?.({ gameId: game.id, sizeBytes }, 'Imported prebuilt web ZIP');
    return { game: updated, sizeBytes };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
}
