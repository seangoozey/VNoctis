import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isRenpyProject, generateFingerprint } from './scanner.js';
import { extractRpaArchives } from './rpaExtractor.js';
import { extractTitleFromOptions, cleanDirectoryName } from './titleExtractor.js';
import { renameWithRetry } from './fsMove.js';

const execFileAsync = promisify(execFile);

export const cleanImportFolderName = name =>
  String(name || '').replace(/\.\./g, '').replace(/[/\\:*?"<>|\x00-\x1f]/g, '').trim().replace(/^\.+/, '');

/**
 * Shared import finalization for BOTH archive imports and folder uploads:
 *   1. Permissions (`chmod -R a+rwX`, best-effort on non-POSIX hosts)
 *   2. RPA archive extraction policy (game/*.rpa via unrpa, non-fatal per archive)
 *   3. Ren'Py project validation
 *   4. Exclusive directory reservation + atomic rename into `/games` (never overwrites)
 *      (skipped when `alreadyPublished` is set for post-publish job retries)
 *   5. Direct DB registration/upsert by deterministic folder fingerprint
 *      (never depends on a global library scan side effect)
 */
export async function finalizeGameImport({
  sourceDir,
  folder,
  gamesPath,
  prisma,
  logger,
  signal,
  context = null,
  alreadyPublished = false,
}) {
  const log = logger || console;
  const cleanFolder = cleanImportFolderName(folder);
  if (!cleanFolder || cleanFolder !== folder || cleanFolder.startsWith('.vnm-')) {
    throw Object.assign(new Error('Game folder name is invalid.'), { statusCode: 400, code: 'INVALID_FOLDER_NAME' });
  }

  const logLine = async (text) => {
    if (context?.log) await context.log(text);
    else log.info?.(text);
  };

  if (context?.progress) await context.progress({ stage: 'unpacking-rpa' });
  await execFileAsync('chmod', ['-R', 'a+rwX', sourceDir], signal ? { signal } : {}).catch(() => {});

  const rpaLogger = {
    info: (data, message) => { if (context?.log) context.log(`${message} ${data?.file || ''}`).catch(() => {}); else log.info?.(data, message); },
    warn: (data, message) => { if (context?.log) context.log(`${message}: ${data?.err || ''}`).catch(() => {}); else log.warn?.(data, message); },
  };
  await extractRpaArchives(sourceDir, rpaLogger, signal ? { signal } : {});

  if (!(await isRenpyProject(sourceDir))) {
    throw new Error('The source does not contain a recognizable Ren’Py game folder.');
  }

  const target = join(gamesPath, cleanFolder);
  if (!alreadyPublished) {
    if (context?.progress) await context.progress({ stage: 'publishing' });
    await logLine(`Publishing into library as ${cleanFolder}`);
    await execFileAsync('chmod', ['-R', 'a+rwX', sourceDir], signal ? { signal } : {}).catch(() => {});
    signal?.throwIfAborted();
    try {
      await mkdir(target); // exclusive — never overwrite an existing game folder
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw Object.assign(new Error(`A folder named "${cleanFolder}" already exists in the games library. Choose another folder or remove the existing one first.`), { statusCode: 409, code: 'FOLDER_EXISTS' });
      }
      throw error;
    }
    // Windows MoveFileEx cannot rename onto an existing directory (even empty),
    // unlike POSIX rename; drop the reservation placeholder there just before move.
    if (process.platform === 'win32') await rmdir(target).catch(() => {});
    try {
      await renameWithRetry(sourceDir, target);
    } catch (error) {
      await rmdir(target).catch(() => {});
      throw error;
    }
  }

  const id = generateFingerprint(cleanFolder);
  const optionsTitle = await extractTitleFromOptions(target);
  const extractedTitle = optionsTitle || cleanDirectoryName(cleanFolder);
  const existing = await prisma.game.findUnique({ where: { id } });
  const now = new Date();
  await prisma.game.upsert({
    where: { id },
    create: {
      id,
      directoryPath: target,
      directoryName: cleanFolder,
      extractedTitle,
      sourceMissing: false,
      sourceLastSeenAt: now,
    },
    update: {
      directoryPath: target,
      directoryName: cleanFolder,
      ...(existing?.metadataSource !== 'manual' ? { extractedTitle } : {}),
      sourceMissing: false,
      sourceLastSeenAt: now,
    },
  });

  return { id, folderName: cleanFolder, path: target };
}
