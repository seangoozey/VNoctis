import { cp, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { patchStorage, legacyPatchStorage } from './patches.js';

async function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (c) => hash.update(c)).on('end', () => resolvePromise(hash.digest('hex'))).on('error', reject);
  });
}

async function verifySourcesAgainstFiles(root, fileEntries) {
  for (const file of fileEntries || []) {
    if (typeof file.source !== 'string' || !file.source) continue;
    const full = join(root, 'files', ...file.source.split('/'));
    try {
      const info = await stat(full);
      if (!info.isFile() || (file.size != null && info.size !== file.size)) return false;
      if (file.hash && (await sha256File(full)) !== file.hash) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Move installed patch packages from legacy <web-builds>/.vnm-patches into
 * PATCH_STORAGE_PATH. Verifies every DB-manifest file's size and SHA-256 at the
 * destination before removing any source directory. Idempotent and re-runnable.
 */
export async function migratePatchStorage(prisma, logger = console) {
  const dst = resolve(patchStorage());
  const src = resolve(legacyPatchStorage());
  if (src === dst) return { migrated: false, reason: 'same-path' };

  const srcExists = await stat(src).then((s) => s.isDirectory()).catch(() => false);
  if (!srcExists) return { migrated: false, reason: 'no-source' };

  await mkdir(dst, { recursive: true });

  const gameEntries = (await readdir(src, { withFileTypes: true })).filter((e) => e.isDirectory());
  for (const gameEntry of gameEntries) {
    const srcGameDir = join(src, gameEntry.name);
    const dstGameDir = join(dst, gameEntry.name);
    await mkdir(dstGameDir, { recursive: true });
    const pkgEntries = (await readdir(srcGameDir, { withFileTypes: true })).filter((e) => e.isDirectory());
    for (const pkg of pkgEntries) {
      const dstPkg = join(dstGameDir, pkg.name);
      const srcMeta = JSON.parse(await readFile(join(srcGameDir, pkg.name, 'package.json'), 'utf8').catch(() => '{}'));
      const dstMeta = JSON.parse(await readFile(join(dstPkg, 'package.json'), 'utf8').catch(() => '{}'));
      const dstMatches = dstMeta && Array.isArray(srcMeta.files) && dstMeta.files?.length === srcMeta.files.length &&
        (await verifySourcesAgainstFiles(dstPkg, srcMeta.files));
      if (dstMatches) continue;

      const tmpDst = join(dstGameDir, `.migrating-${pkg.name}-${process.pid}`);
      await rm(tmpDst, { recursive: true, force: true });
      await cp(join(srcGameDir, pkg.name), tmpDst, { recursive: true });
      if (!(await verifySourcesAgainstFiles(tmpDst, srcMeta.files))) {
        await rm(tmpDst, { recursive: true, force: true });
        throw new Error(`Patch storage migration verification failed for ${gameEntry.name}/${pkg.name}; leaving legacy storage intact.`);
      }
      await rm(dstPkg, { recursive: true, force: true });
      await rename(tmpDst, dstPkg);
    }
  }

  const patches = await prisma.gamePatch.findMany({ select: { id: true, gameId: true, manifest: true } });
  for (const p of patches) {
    const manifest = JSON.parse(p.manifest || '{}');
    const ok = await verifySourcesAgainstFiles(join(dst, p.gameId, p.id), manifest.files || []);
    if (!ok) {
      throw new Error(`Patch storage migration verification failed for installed patch ${p.id}; leaving legacy storage intact.`);
    }
  }

  await rm(src, { recursive: true, force: true });
  logger.info?.({ from: src, to: dst, verifiedPatches: patches.length }, 'Migrated patch storage to new root');
  return { migrated: true, verifiedPatches: patches.length, from: src, to: dst };
}
