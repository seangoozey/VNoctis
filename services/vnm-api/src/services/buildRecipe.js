import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const VALID_IMAGE_LOOKUP_MODES = ['auto', 'on', 'off'];

export function normalizeImageLookupMode(value) {
  if (value === undefined || value === null || value === '') return 'auto';
  if (!VALID_IMAGE_LOOKUP_MODES.includes(value)) {
    throw Object.assign(new Error('legacyImageLookup must be one of: auto, on, off.'), { statusCode: 400 });
  }
  return value;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalRecipeJson(recipe) {
  return JSON.stringify(canonicalize(recipe));
}

export function hashBuildRecipe(recipe) {
  return createHash('sha256').update(canonicalRecipeJson(recipe)).digest('hex');
}

/**
 * Canonical build-affecting configuration (excludes pure cache-bypass flags such as
 * forceRecompress and queue-target identifiers such as candidateId).
 * patchIds stay in application order because later patches can overwrite earlier ones.
 */
export function buildBuildRecipe({
  lane = null,
  hostRelease = null,
  sdkTargetRelease = null,
  compressAssets = true,
  usePatches = true,
  patchIds = [],
  patchRevision = 0,
  legacyImageLookup = 'auto',
  pluginRegistry = false,
  pluginOverrides = null,
  compatProfileRevision = 1,
}) {
  const overrides = {};
  if (pluginOverrides && typeof pluginOverrides === 'object' && !Array.isArray(pluginOverrides)) {
    for (const key of Object.keys(pluginOverrides).sort()) {
      if (typeof pluginOverrides[key] === 'boolean') overrides[key] = pluginOverrides[key];
    }
  }
  const patchesOn = usePatches !== false;
  return {
    version: 1,
    pluginRegistry: Boolean(pluginRegistry),
    lane: lane || null,
    hostRelease: hostRelease || null,
    sdkTargetRelease: sdkTargetRelease || null,
    compressAssets: compressAssets !== false,
    usePatches: patchesOn,
    patchIds: patchesOn ? (Array.isArray(patchIds) ? patchIds.map(String) : []) : [],
    patchRevision: patchesOn ? Number(patchRevision || 0) : 0,
    legacyImageLookup: normalizeImageLookupMode(legacyImageLookup),
    pluginOverrides: overrides,
    compatProfileRevision: Number(compatProfileRevision) || 1,
  };
}

export function diffBuildRecipes(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return [];
  const labels = [];
  if ((a.lane || null) !== (b.lane || null)) labels.push('lane');
  if ((a.hostRelease || null) !== (b.hostRelease || null)) labels.push('host SDK');
  if ((a.sdkTargetRelease || null) !== (b.sdkTargetRelease || null)) labels.push('SDK target override');
  if (Boolean(a.compressAssets) !== Boolean(b.compressAssets)) labels.push('asset compression');
  if (
    Boolean(a.usePatches) !== Boolean(b.usePatches)
    || JSON.stringify(a.patchIds || []) !== JSON.stringify(b.patchIds || [])
    || (a.patchRevision || 0) !== (b.patchRevision || 0)
  ) labels.push('patches');
  if ((a.legacyImageLookup || 'auto') !== (b.legacyImageLookup || 'auto')) labels.push('image lookup mode');
  if (
    Boolean(a.pluginRegistry) !== Boolean(b.pluginRegistry)
    || canonicalRecipeJson(a.pluginOverrides || {}) !== canonicalRecipeJson(b.pluginOverrides || {})
  ) labels.push('plugins');
  if ((a.compatProfileRevision || 1) !== (b.compatProfileRevision || 1)) labels.push('compatibility profile');
  return labels;
}

/**
 * Read the active build's recorded recipe from its on-disk `.vnm-build.json` marker,
 * with a fallback to the active build job's WorkJob.input snapshot.
 */
export async function readActiveBuildRecipe(webBuildsPath, game) {
  if (!game) return { recipeHash: null, buildRecipe: null };
  const activePresent = game.webArtifactState ? game.webArtifactState === 'present' : game.buildStatus === 'built';
  if (!activePresent) return { recipeHash: null, buildRecipe: null };
  const dirName = game.webBuildDirName || game.directoryName;
  const safeDir = typeof dirName === 'string' && !/[\\:]/.test(dirName)
    && dirName.split('/').every(s => s && s !== '.' && s !== '..');
  if (safeDir) {
    try {
      const raw = await readFile(join(webBuildsPath, dirName, '.vnm-build.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const recipe = parsed.buildRecipe && typeof parsed.buildRecipe === 'object' ? parsed.buildRecipe : null;
        const hash = typeof parsed.recipeHash === 'string' && parsed.recipeHash ? parsed.recipeHash : (recipe ? hashBuildRecipe(recipe) : null);
        if (hash) return { recipeHash: hash, buildRecipe: recipe };
      }
    } catch { /* fall through to workJob snapshot */ }
  }
  return { recipeHash: null, buildRecipe: null };
}

export async function readActiveBuildRecipeWithFallback(prisma, webBuildsPath, game) {
  const fromMarker = await readActiveBuildRecipe(webBuildsPath, game);
  if (fromMarker.recipeHash) return fromMarker;
  if (game?.activeBuildJobId && prisma && typeof prisma.workJob?.findUnique === 'function') {
    try {
      const work = await prisma.workJob.findUnique({ where: { id: game.activeBuildJobId } });
      if (work?.input) {
        const input = JSON.parse(work.input);
        if (input && typeof input === 'object') {
          const hash = typeof input.recipeHash === 'string' && input.recipeHash ? input.recipeHash : null;
          if (hash) return { recipeHash: hash, buildRecipe: input.buildRecipe || null };
        }
      }
    } catch { /* fall through */ }
  }
  return fromMarker;
}
