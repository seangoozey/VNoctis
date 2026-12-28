import { readdir, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { extractTitleFromOptions, cleanDirectoryName } from './titleExtractor.js';
import { activeWebDirName } from './launchMode.js';
import { readBuildMarker } from './buildArtifacts.js';

/**
 * Generate a stable fingerprint ID from a directory name.
 * Uses the first 32 hex characters of a SHA-256 hash.
 *
 * @param {string} dirName - The directory name to fingerprint.
 * @returns {string} A 32-character hex string.
 */
export function generateFingerprint(dirName) {
  return createHash('sha256').update(dirName).digest('hex').slice(0, 32);
}

/**
 * Check whether a directory is a valid Ren'Py project.
 *
 * A directory is considered a Ren'Py project if:
 *   - It has a `renpy/` subdirectory (SDK/runtime indicator), OR
 *   - It has a `game/` subdirectory containing `.rpy`, `.rpyc`, or `.rpa` files
 *     (`.rpa` covers games whose scripts are shipped only as archives).
 *
 * @param {string} dirPath - Absolute path to the candidate directory.
 * @returns {Promise<boolean>}
 */
export async function isRenpyProject(dirPath) {
  try {
    const renpyDir = join(dirPath, 'renpy');
    const renpyStat = await stat(renpyDir);
    if (renpyStat.isDirectory()) return true;
  } catch {
    // renpy/ doesn't exist, continue checking
  }

  try {
    const gameDir = join(dirPath, 'game');
    const gameStat = await stat(gameDir);
    if (!gameStat.isDirectory()) return false;

    const entries = await readdir(gameDir);
    return entries.some(
      (f) => f.endsWith('.rpy') || f.endsWith('.rpyc') || f.endsWith('.rpa')
    );
  } catch {
    return false;
  }
}

/**
 * Scan a games directory for Ren'Py visual novel projects.
 *
 * Safety contract:
 * - Never deletes Game/GamePatch/BuildJob DB rows or logs for missing folders;
 *   missing sources are marked `sourceMissing: true` and `sourceLastSeenAt` is
 *   recorded for sources that are present.
 * - If the games mount is unreadable or yields zero projects while the DB knows
 *   present games, skips missing-source and orphan cleanup passes (`skipped`).
 * - Never imports `.zip` files found in game folders; prebuilt web builds are
 *   imported only through the explicit admin web-ZIP endpoint.
 * - Only removes orphaned `/web-builds/<dir>` folders that carry a valid
 *   `.vnm-build.json` ownership marker. Unmarked folders/files are reported in
 *   `unmanaged` and preserved for explicit admin cleanup.
 *
 * @param {string} gamesPath - The root directory to scan (e.g. "/games").
 * @param {import('@prisma/client').PrismaClient} prisma - Prisma client instance.
 * @param {import('pino').Logger} [logger] - Optional logger.
 */
export function isAutoDiscoverEnabled() {
  const raw = String(process.env.VNM_AUTO_DISCOVER_SOURCE_FOLDERS ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(raw);
}

export async function scanGamesDirectory(gamesPath, prisma, logger) {
  const log = logger || console;
  const webBuildsPath = process.env.WEB_BUILDS_PATH || '/web-builds';

  let entries;
  try {
    entries = await readdir(gamesPath, { withFileTypes: true });
  } catch (err) {
    log.warn?.({ gamesPath, err: err?.message }, 'Games directory unreadable — skipping scan without touching DB or disk');
    return { found: 0, new: 0, removed: 0, imported: 0, orphansRemoved: 0, unmanaged: [], skipped: true };
  }

  const subdirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.vnm-'));
  const discoveredIds = [];
  let newCount = 0;

  for (const entry of subdirs) {
    const dirPath = join(gamesPath, entry.name);
    const isRenpy = await isRenpyProject(dirPath);
    if (!isRenpy) {
      log.info?.({ dir: entry.name }, 'Skipping non-Ren\'Py directory');
      continue;
    }

    const id = generateFingerprint(entry.name);
    discoveredIds.push(id);

    const optionsTitle = await extractTitleFromOptions(dirPath);
    const extractedTitle = optionsTitle || cleanDirectoryName(entry.name);
    const now = new Date();
    const existing = await prisma.game.findUnique({ where: { id } });

    if (existing) {
      await prisma.game.update({
        where: { id },
        data: {
          directoryPath: dirPath,
          ...(existing.metadataSource !== 'manual' ? { extractedTitle } : {}),
          sourceMissing: false,
          sourceLastSeenAt: now,
        },
      });
      log.info?.({ id, title: extractedTitle }, 'Updated existing game');
    } else {
      if (!isAutoDiscoverEnabled()) {
        log.info?.({ dir: entry.name }, 'Skipping unregistered folder in /games (VNM_AUTO_DISCOVER_SOURCE_FOLDERS=false) — import via Import Game to register');
        continue;
      }
      await prisma.game.create({
        data: {
          id,
          directoryPath: dirPath,
          directoryName: entry.name,
          extractedTitle,
          sourceMissing: false,
          sourceLastSeenAt: now,
        },
      });
      newCount++;
      log.info?.({ id, title: extractedTitle }, 'Discovered new game');
    }
  }

  // Mount-empty guard: never infer mass disappearance from an empty or bad mount.
  const presentBefore = typeof prisma.game.count === 'function'
    ? await prisma.game.count({ where: { sourceMissing: false } })
    : (await prisma.game.findMany({ select: { id: true, sourceMissing: true } })).filter((g) => !g.sourceMissing).length;

  const mountSuspect = discoveredIds.length === 0 && presentBefore > 0;
  if (mountSuspect) {
    log.warn?.({ presentBefore }, 'Scan found 0 game projects while DB has present games — skipping missing-source and orphan cleanup passes');
  }

  const allGames = await prisma.game.findMany({
    select: { id: true, directoryName: true, webBuildDirName: true, sourceMissing: true },
  });
  let removedCount = 0;

  if (!mountSuspect) {
    const discoveredSet = new Set(discoveredIds);
    const missingIds = allGames.filter((g) => !g.sourceMissing && !discoveredSet.has(g.id)).map((g) => g.id);
    removedCount = missingIds.length;
    if (missingIds.length > 0) {
      await prisma.game.updateMany({
        where: { id: { in: missingIds } },
        data: { sourceMissing: true },
      });
      log.warn?.({ count: missingIds.length }, 'Marked source-missing games (DB records, patches and builds preserved)');
    }
  }

  const activeGameIds = new Set(allGames.map((g) => g.id));
  const validDirNames = new Set(['logs']);
  for (const g of allGames) {
    if (g.directoryName) validDirNames.add(g.directoryName);
    const activeDir = activeWebDirName(g);
    if (activeDir) validDirNames.add(activeDir);
  }

  // Clean up orphaned web-build directories owned by VNoctis (marker-verified).
  let orphansRemoved = 0;
  const unmanaged = [];
  if (!mountSuspect) {
    try {
      const webBuildEntries = await readdir(webBuildsPath, { withFileTypes: true });
      for (const wbEntry of webBuildEntries) {
        if (wbEntry.name === 'logs' || wbEntry.name.startsWith('.') || validDirNames.has(wbEntry.name)) continue;
        const orphanPath = join(webBuildsPath, wbEntry.name);
        const marker = wbEntry.isDirectory() ? await readBuildMarker(orphanPath) : null;
        if (marker && typeof marker.gameId === 'string') {
          try {
            await rm(orphanPath, { recursive: true, force: true });
            orphansRemoved++;
            log.info?.({ path: wbEntry.name }, 'Removed marker-owned orphaned web-build directory');
          } catch (rmErr) {
            log.warn?.({ path: wbEntry.name, err: rmErr?.message }, 'Failed to remove orphaned web-build entry');
          }
        } else {
          unmanaged.push(wbEntry.name);
          log.warn?.({ path: wbEntry.name }, 'Preserving unmarked unmanaged web-build entry (use admin cleanup to remove)');
        }
      }
    } catch (cleanupErr) {
      log.warn?.({ err: cleanupErr?.message }, 'Failed to scan web-builds for orphans');
    }
  }

  // Clean up orphaned cover images and screenshots only when mount looks healthy.
  if (!mountSuspect) {
    const coversPath = process.env.COVERS_PATH || '/covers';
    try {
      const coverEntries = await readdir(coversPath);
      for (const file of coverEntries) {
        const coverId = file.replace(/\.[^.]+$/, '');
        if (coverId.length === 32 && !activeGameIds.has(coverId)) {
          try {
            await rm(join(coversPath, file), { force: true });
            log.info?.({ file }, 'Removed orphaned cover image');
          } catch (rmErr) {
            log.warn?.({ file, err: rmErr?.message }, 'Failed to remove orphaned cover');
          }
        }
      }
    } catch (cleanupErr) {
      log.warn?.({ err: cleanupErr?.message }, 'Failed to scan covers for orphans');
    }

    const screenshotsPath = process.env.SCREENSHOTS_PATH || '/screenshots';
    try {
      const screenshotEntries = await readdir(screenshotsPath, { withFileTypes: true });
      for (const entry of screenshotEntries) {
        if (entry.isDirectory() && entry.name.length === 32 && !activeGameIds.has(entry.name)) {
          try {
            await rm(join(screenshotsPath, entry.name), { recursive: true, force: true });
            log.info?.({ gameId: entry.name }, 'Removed orphaned screenshot directory');
          } catch (rmErr) {
            log.warn?.({ gameId: entry.name, err: rmErr?.message }, 'Failed to remove orphaned screenshots');
          }
        }
      }
    } catch (cleanupErr) {
      log.warn?.({ err: cleanupErr?.message }, 'Failed to scan screenshots for orphans');
    }
  }

  return {
    found: discoveredIds.length,
    new: newCount,
    removed: removedCount,
    imported: 0,
    orphansRemoved,
    unmanaged,
    skipped: mountSuspect,
  };
}
