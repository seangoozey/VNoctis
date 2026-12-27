/**
 * Per-game production launch mode policy.
 *
 * `launchMode` (DB) is the admin's decision:
 *   auto       — Web when the game meets minimum build spec and has a completed build; otherwise Untested
 *   web        — explicit Web-only production verdict (tested by admin)
 *   native     — explicit Native-only production verdict (tested by admin)
 *   unplayable — explicit non-viable verdict; off Gallery, kept in Manager for retesting
 *   untested   — not yet judged ready / below minimum build spec; off Gallery
 */

export const LAUNCH_MODES = ['auto', 'web', 'native', 'unplayable', 'untested'];

/**
 * Minimum target build SDK release for `auto` to treat a completed build as Web-qualified.
 * Ren'Py >= 7.6 registers the native `web_build` CLI command (compatibility.py);
 * older 7.4/7.5 targets use legacy packaging and start as Untested under `auto`.
 */
export const MIN_AUTO_WEB_SDK = '7.6.0';

/**
 * Parse a leading major.minor[.patch] version string (Ren'Py releases may have a 4th build component).
 * @returns {[number, number, number]|null}
 */
export function parseSdkVersion(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

export function compareSdkVersions(a, b) {
  const pa = parseSdkVersion(a);
  const pb = parseSdkVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function preflightTargetRelease(game) {
  if (!game?.webPreflightJson) return null;
  try {
    const report = typeof game.webPreflightJson === 'string' ? JSON.parse(game.webPreflightJson) : game.webPreflightJson;
    return typeof report?.targetRelease === 'string' && report.targetRelease ? report.targetRelease : null;
  } catch {
    return null;
  }
}

export function hasPresentWebArtifact(game) {
  if (typeof game?.webArtifactState === 'string' && game.webArtifactState) return game.webArtifactState === 'present';
  return game?.buildStatus === 'built';
}

export function activeWebDirName(game) {
  return game?.webBuildDirName || game?.directoryName;
}

/**
 * Whether an `auto` game currently qualifies for Web play by minimum build spec.
 */
export function autoMeetsWebMinSpec(game) {
  if (!hasPresentWebArtifact(game)) return false;
  // Prebuilt ZIPs were not produced by our builder SDK pipeline; they start as
  // Untested under `auto` until an admin explicitly chooses Web.
  if (game?.buildSource === 'prebuilt-zip') return false;
  const target = (typeof game.builtSdkTarget === 'string' && game.builtSdkTarget) || preflightTargetRelease(game);
  // Builds completed before builtSdkTarget was recorded (and without a preflight target)
  // stay Web-qualified rather than silently disappearing from Gallery after upgrade.
  if (!target) return true;
  const cmp = compareSdkVersions(target, MIN_AUTO_WEB_SDK);
  return cmp !== null && cmp >= 0;
}

/**
 * Resolve a stored launchMode into its current production mode
 * (`web` | `native` | `unplayable` | `untested`), resolving `auto`.
 */
export function effectiveLaunchMode(game) {
  const mode = LAUNCH_MODES.includes(game?.launchMode) ? game.launchMode : 'auto';
  if (mode === 'auto') return autoMeetsWebMinSpec(game) ? 'web' : 'untested';
  return mode;
}

function nativeCapableFlag(game) {
  if (typeof game?.nativeCapable === 'boolean') return game.nativeCapable;
  if (!game?.webPreflightJson) return null;
  try {
    const report = typeof game.webPreflightJson === 'string' ? JSON.parse(game.webPreflightJson) : game.webPreflightJson;
    const flag = report?.nativeStream?.suitableForNativeStream;
    return typeof flag === 'boolean' ? flag : null;
  } catch {
    return null;
  }
}

/**
 * Decide which single Play target a user gets on Gallery for this game, or null if hidden.
 * Accepts raw Prisma rows or serialized game payloads.
 * @returns {'web'|'native'|null}
 */
export function galleryPlayMode(game, { nativeAllowed = true } = {}) {
  const eff = effectiveLaunchMode(game);
  if (eff === 'web') {
    return hasPresentWebArtifact(game) ? 'web' : null;
  }
  if (eff === 'native') {
    return nativeAllowed && nativeCapableFlag(game) !== false ? 'native' : null;
  }
  return null;
}
