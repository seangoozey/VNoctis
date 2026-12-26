/**
 * Per-session native patch staging.
 *
 * Creates an isolated merged bundle at:
 *   <web-builds>/.vnm-native-stage/<32-hex-token>/
 *     .manifest.json          { version, count, files: [{ path, size, sha256, patch }] }
 *     game/...                merged enabled patch files (position order, later wins)
 *
 * The game container mounts ONLY this single bundle directory read-only at /patches
 * and builds an in-container symlink-forest overlay at startup. Base game files in
 * /games are never copied into or modified by patches, and .vnm-* directories are
 * blocked from public static serving by vnm-ui nginx.
 */
import { createReadStream } from 'node:fs';
import { mkdir, readdir, lstat, copyFile, writeFile, rm, chmod } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { patchStorage, validId } from './patches.js';

const RESERVED_PARTS = new Set(['saves', 'cache', 'tokens', 'renpy', 'lib', '__pycache__']);
const MAX_STAGE_BYTES = 512 * 1024 * 1024; // 512 MiB merged per session safety cap
const ORPHAN_MIN_AGE_MS = 15 * 60 * 1000;
const TOKEN_RE = /^[a-f0-9]{32}$/;

export const nativePatchStageRoot = () =>
  join(process.env.WEB_BUILDS_PATH || '/web-builds', '.vnm-native-stage');

function stageError(message, statusCode = 409, code = 'PATCH_STAGE_FAILED') {
  return Object.assign(new Error(message), { statusCode, code });
}

function cleanRel(value, label) {
  if (
    typeof value !== 'string' || !value || value.length > 500 ||
    /[\\:\x00-\x1f]/.test(value) || value.startsWith('/') ||
    value.split('/').some(p => !p || p === '.' || p === '..')
  ) {
    throw stageError(`Invalid ${label} path in enabled patch manifest.`);
  }
  return value;
}

function cleanTargetPath(value) {
  cleanRel(value, 'target');
  if (!value.startsWith('game/')) throw stageError(`Patch target outside game/: ${value}`);
  const parts = value.split('/');
  for (const part of parts) {
    if (part.startsWith('.') || part.toLowerCase().startsWith('_vnm') || RESERVED_PARTS.has(part.toLowerCase())) {
      throw stageError(`Reserved patch target path: ${value}`);
    }
  }
  return value;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function chmodBundle(rootDir) {
  const walk = async (dir) => {
    await chmod(dir, 0o755);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else await chmod(p, 0o644);
    }
  };
  await walk(rootDir);
}

export async function removeNativePatchStage(token) {
  if (!token || typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
  const stageRoot = resolve(nativePatchStageRoot());
  const target = resolve(stageRoot, token);
  if (target !== join(stageRoot, token) && !target.startsWith(stageRoot + sep)) return false;
  await rm(target, { recursive: true, force: true });
  return true;
}

/**
 * Merge enabled GamePatch rows for a game into a fresh per-launch bundle.
 * Returns { token, patchCount, patchFileCount, patchRevision, patchNames }.
 */
export async function stageNativePatches(prisma, game) {
  const rows = await prisma.gamePatch.findMany({
    where: { gameId: game.id, enabled: true },
    orderBy: { position: 'asc' },
  });
  const fresh = await prisma.game.findUnique({ where: { id: game.id }, select: { patchRevision: true } });
  const patchRevision = fresh?.patchRevision ?? game.patchRevision ?? 0;
  if (!rows.length) {
    return { token: null, patchCount: 0, patchFileCount: 0, patchRevision, patchNames: [] };
  }

  // Merge in position order: later patches overwrite earlier ones for the same target path.
  const merged = new Map();
  for (const patch of rows) {
    if (!validId(patch.id)) throw stageError(`Patch "${patch.name}" has an invalid ID. Remove and re-upload it.`);
    let manifest;
    try { manifest = JSON.parse(patch.manifest); } catch { throw stageError(`Patch "${patch.name}" manifest is unreadable. Remove and re-upload it.`); }
    const files = Array.isArray(manifest?.files) ? manifest.files : null;
    if (!files) throw stageError(`Patch "${patch.name}" manifest has no files list.`);
    const pkgRoot = resolve(patchStorage(), game.id, patch.id, 'files');
    for (const file of files) {
      const source = cleanRel(file.source, 'source');
      const targetPath = cleanTargetPath(file.path);
      if (typeof file.size !== 'number' || file.size < 0 || typeof file.hash !== 'string') {
        throw stageError(`Patch "${patch.name}" manifest entry is missing size or hash. Remove and re-upload it.`);
      }
      const absSource = resolve(pkgRoot, ...source.split('/'));
      if (!absSource.startsWith(pkgRoot + sep)) throw stageError(`Patch source escapes package root in "${patch.name}".`);
      merged.set(targetPath, { absSource, size: file.size, sha256: file.hash, patchName: patch.name });
    }
  }

  const totalBytes = [...merged.values()].reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > MAX_STAGE_BYTES) {
    throw stageError(`Enabled patches total ${(totalBytes / (1024 * 1024)).toFixed(0)} MiB, exceeding the 512 MiB per-session native staging cap.`, 400, 'PATCH_STAGE_TOO_LARGE');
  }

  const token = randomBytes(16).toString('hex');
  const bundleDir = join(nativePatchStageRoot(), token);
  try {
    await mkdir(bundleDir, { recursive: true, mode: 0o755 });
    const manifestFiles = [];
    for (const [targetPath, info] of merged.entries()) {
      const srcInfo = await lstat(info.absSource).catch(() => null);
      if (!srcInfo || !srcInfo.isFile() || srcInfo.isSymbolicLink() || srcInfo.size !== info.size) {
        throw stageError(`Patch file "${targetPath}" is missing or changed on disk. Remove/re-upload or disable the patch.`, 409, 'PATCH_FILE_CHANGED');
      }
      const digest = await sha256File(info.absSource);
      if (digest !== info.sha256) {
        throw stageError(`Patch file checksum changed for "${targetPath}". Remove/re-upload or disable the patch.`, 409, 'PATCH_FILE_CHANGED');
      }
      const dest = join(bundleDir, ...targetPath.split('/'));
      if (!resolve(dest).startsWith(resolve(bundleDir) + sep)) throw stageError('Patch destination escapes staging bundle.');
      await mkdir(resolve(dest, '..'), { recursive: true, mode: 0o755 });
      await copyFile(info.absSource, dest);
      manifestFiles.push({ path: targetPath, size: info.size, sha256: info.sha256, patch: info.patchName });
    }
    await writeFile(
      join(bundleDir, '.manifest.json'),
      JSON.stringify({ version: 1, count: manifestFiles.length, patchRevision, patches: rows.map(r => r.name), files: manifestFiles }, null, 2),
      { encoding: 'utf8', mode: 0o644 },
    );
    await chmodBundle(bundleDir);
    return { token, patchCount: rows.length, patchFileCount: manifestFiles.length, patchRevision, patchNames: rows.map(r => r.name) };
  } catch (err) {
    await removeNativePatchStage(token).catch(() => {});
    throw err;
  }
}

/**
 * Remove staging dirs not referenced by any active NativeSession row, older than 15 min
 * (age guard prevents racing an in-flight launch between staging and DB row insert).
 */
export async function cleanOrphanedNativeStages(prisma, extraKeepTokens = []) {
  const stageRoot = nativePatchStageRoot();
  const active = await prisma.nativeSession.findMany({
    where: { status: { in: ['starting', 'running'] } },
    select: { patchStageToken: true },
  }).catch(() => []);
  const keep = new Set(active.map(r => r.patchStageToken).filter(Boolean));
  // Also keep bundles currently mounted/used by live supervisor sessions, even if
  // their DB row was never recorded (e.g. earlier client timeout before insert).
  for (const t of extraKeepTokens || []) {
    if (t) keep.add(t);
  }
  const entries = await readdir(stageRoot, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !TOKEN_RE.test(entry.name) || keep.has(entry.name)) continue;
    const p = join(stageRoot, entry.name);
    const st = await lstat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > ORPHAN_MIN_AGE_MS) {
      await rm(p, { recursive: true, force: true }).catch(() => {});
      removed++;
    }
  }
  return removed;
}
