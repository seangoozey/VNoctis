import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, statfs, readdir } from 'node:fs/promises';
import { join, basename, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform, addAbortSignal } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isRenpyProject } from './scanner.js';
import { finalizeGameImport, cleanImportFolderName } from './importFinalizer.js';
import { runBatchEnrichment } from './enrichment.js';

const execute = promisify(execFile);
export const archiveType = name => ['.tar.bz2', '.zip', '.rar'].find(ext => name.toLowerCase().endsWith(ext));
export const folderName = cleanImportFolderName;

export function registerImportJobs(app, gamesPath, maxBytes) {
  async function afterRegistered(result, context) {
    await context.progress({ stage: 'scanning', result: JSON.stringify(result) });
    await context.log('[scanning] Game registered in the library.');
    if (app.vndbClient) {
      await context.log('[scanning] Game registered; metadata refresh scheduled.');
      runBatchEnrichment(app.prisma, app.vndbClient, process.env.COVERS_PATH || '/covers', process.env.SCREENSHOTS_PATH || '/screenshots', app.log)
        .catch(error => app.log.warn({ err: error.message }, 'Post-import metadata refresh failed'));
    }
    await rm(context.directory, { recursive: true, force: true });
    await context.log(`[done] Imported ${result.folderName}. Staged upload removed.`);
    await context.progress({ status: 'done', stage: 'done', completedAt: new Date(), result: JSON.stringify(result) });
  }

  app.jobRunner.register('import', async (job, input, context) => {
    // Retry of a job that already moved the folder into /games before failing.
    if (input.publishedResult) {
      const result = input.publishedResult;
      if (!result.folderName || result.folderName !== folderName(result.folderName) || result.path !== join(gamesPath, result.folderName)) throw new Error('Invalid published game path.');
      if (!(await stat(result.path)).isDirectory()) throw new Error('The published game folder is missing.');
      const finalResult = await finalizeGameImport({
        sourceDir: result.path, folder: result.folderName, gamesPath, prisma: app.prisma,
        logger: app.log, signal: context.signal, context, alreadyPublished: true,
      });
      await afterRegistered({ folderName: finalResult.folderName, path: finalResult.path }, context);
      return;
    }

    // Folder upload staged under /games/.vnm-staging/folder-<uploadId>.
    if (input.folderStaging) {
      const stagingRoot = resolve(gamesPath, '.vnm-staging');
      const stagingDir = resolve(String(input.folderStaging));
      if (!stagingDir.startsWith(stagingRoot + sep) || !basename(stagingDir).startsWith('folder-')) {
        throw new Error('Invalid folder staging path.');
      }
      const folder = folderName(input.folderTargetName || '');
      if (!folder) throw new Error('Folder name is invalid.');
      try {
        await context.progress({ stage: 'inspecting' });
        if (!(await stat(stagingDir).then(s => s.isDirectory()).catch(() => false))) {
          throw new Error('Staged folder upload is no longer on disk. Upload the folder again.');
        }
        let sourceDir = stagingDir;
        if (!(await isRenpyProject(stagingDir))) {
          const entries = (await readdir(stagingDir, { withFileTypes: true })).filter(e => e.isDirectory() && !e.name.startsWith('.'));
          const candidates = [];
          for (const e of entries) {
            if (await isRenpyProject(join(stagingDir, e.name))) candidates.push(join(stagingDir, e.name));
          }
          if (candidates.length === 1) sourceDir = candidates[0];
        }
        const finalResult = await finalizeGameImport({
          sourceDir, folder, gamesPath, prisma: app.prisma,
          logger: app.log, signal: context.signal, context,
        });
        const result = { folderName: finalResult.folderName, path: finalResult.path };
        await afterRegistered(result, context);
      } finally {
        await rm(stagingDir, { recursive: true, force: true });
      }
      return;
    }

    await mkdir(context.directory, { recursive: true });
    let archive = input.archive;
    const suffix = archiveType(input.name);
    if (!suffix) throw new Error('Unsupported archive format.');
    if (input.url) {
      await context.progress({ stage: 'downloading' });
      await context.log(`[downloading] ${input.name}`);
      const response = await fetch(input.url, { signal: context.signal, redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}).`);
      const bytesTotal = Number(response.headers.get('content-length')) || 0;
      if (bytesTotal > maxBytes) { await response.body.cancel(); throw new Error('Download exceeds the import size limit.'); }
      archive = join(context.directory, `archive${suffix}`);
      let bytesDone = 0, lastUpdate = 0;
      const progress = new Transform({ transform(chunk, encoding, callback) {
        bytesDone += chunk.length;
        if (bytesDone > maxBytes) return callback(new Error('Download exceeds the import size limit.'));
        const update = Date.now() - lastUpdate >= 1000;
        if (update) lastUpdate = Date.now();
        if (update) context.progress({ bytesDone: BigInt(bytesDone), bytesTotal: BigInt(bytesTotal) }).then(() => callback(null, chunk), callback);
        else callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body), progress, createWriteStream(archive), { signal: context.signal });
      await context.progress({ bytesDone: BigInt(bytesDone), bytesTotal: BigInt(bytesTotal || bytesDone) });
    }
    if (!archive || !(await stat(archive)).size) throw new Error('Archive is empty.');
    if (input.expectedHash) {
      await context.progress({ stage: 'verifying', bytesDone: 0n, bytesTotal: BigInt((await stat(archive)).size) });
      await context.log('[verifying] Checking the assembled archive against the browser SHA-256 checksum.');
      const hash = createHash('sha256');
      let received = 0, lastReport = 0;
      for await (const chunk of addAbortSignal(context.signal, createReadStream(archive))) {
        hash.update(chunk); received += chunk.length;
        if (Date.now() - lastReport >= 1000) { lastReport = Date.now(); await context.progress({ bytesDone: BigInt(received) }); }
      }
      if (hash.digest('hex') !== input.expectedHash) throw new Error('Archive checksum mismatch. Nothing was extracted. Upload the original archive again.');
      await context.progress({ bytesDone: BigInt(received) });
      await context.log('[verifying] Archive checksum matches.');
    }
    // Extraction and publication must share a filesystem for an atomic rename.
    const unpack = join(gamesPath, '.vnm-staging', job.id);
    await rm(unpack, { recursive: true, force: true });
    await mkdir(unpack, { recursive: true });
    try {
      await context.progress({ stage: 'inspecting' });
      await context.log('[inspecting] Checking archive paths and file sizes.');
      const inspection = await execute('python3', [fileURLToPath(new URL('./archive_inspect.py', import.meta.url)), archive, suffix.slice(1)], { signal: context.signal, maxBuffer: 1024 * 1024 });
      const info = JSON.parse(inspection.stdout);
      const space = await statfs(gamesPath);
      if (info.bytes > space.bavail * space.bsize) throw new Error('Not enough free space to extract this archive.');
      const folder = folderName(info.singleFolder || basename(input.name).slice(0, -suffix.length));
      if (!folder) throw new Error('Archive has no valid game folder name.');
      await context.progress({ stage: 'extracting' });
      await context.log(`[extracting] ${info.files} entries, ${info.bytes} bytes`);
      const commands = { '.zip': ['unzip', ['-o', archive, '-d', unpack]], '.tar.bz2': ['tar', ['xjf', archive, '-C', unpack]], '.rar': ['7z', ['x', archive, `-o${unpack}`, '-y', '-p-']] };
      const [command, args] = commands[suffix];
      await execute(command, args, { signal: context.signal, maxBuffer: 50 * 1024 * 1024 });
      const extracted = info.singleFolder ? join(unpack, info.singleFolder) : unpack;
      const finalResult = await finalizeGameImport({
        sourceDir: extracted, folder, gamesPath, prisma: app.prisma,
        logger: app.log, signal: context.signal, context,
      });
      const result = { folderName: finalResult.folderName, path: finalResult.path };
      await afterRegistered(result, context);
    } finally {
      await rm(unpack, { recursive: true, force: true });
    }
  });
}
