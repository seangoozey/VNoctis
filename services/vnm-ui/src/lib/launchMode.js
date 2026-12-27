/**
 * Per-game production launch-mode helpers and native stream presets.
 * Mirrors services/vnm-api/src/services/launchMode.js — keep rules in sync.
 */

export const LAUNCH_MODES = ['auto', 'web', 'native', 'unplayable', 'untested'];

export const LAUNCH_MODE_OPTIONS = [
  { value: 'auto', label: 'Auto', hint: 'Plays Web automatically once it meets minimum build spec and builds successfully; otherwise treated as Untested.' },
  { value: 'web', label: 'Web only', hint: 'Production verdict: Gallery plays this game in the browser only.' },
  { value: 'native', label: 'Native only', hint: 'Production verdict: Gallery streams this game from the server (Native) only.' },
  { value: 'unplayable', label: 'Unplayable', hint: 'Tested and not viable. Removed from Gallery immediately, without deleting it. Admins can still test below.' },
  { value: 'untested', label: 'Untested', hint: 'Not yet judged ready. Hidden from Gallery until set to Web only or Native only.' },
];

export const MIN_AUTO_WEB_SDK = '7.6.0';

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
  const report = game?.webPreflightJson;
  if (!report) return null;
  const parsed = typeof report === 'string' ? (() => { try { return JSON.parse(report); } catch { return null; } })() : report;
  return typeof parsed?.targetRelease === 'string' && parsed.targetRelease ? parsed.targetRelease : null;
}

export function hasPresentWebArtifact(game) {
  if (typeof game?.webArtifactState === 'string' && game.webArtifactState) return game.webArtifactState === 'present';
  return game?.buildStatus === 'built';
}

export function autoMeetsWebMinSpec(game) {
  if (!hasPresentWebArtifact(game)) return false;
  // Prebuilt ZIPs were not produced by our builder SDK pipeline; they start as
  // Untested under `auto` until an admin explicitly chooses Web.
  if (game?.buildSource === 'prebuilt-zip') return false;
  const target = (typeof game.builtSdkTarget === 'string' && game.builtSdkTarget) || preflightTargetRelease(game);
  if (!target) return true;
  const cmp = compareSdkVersions(target, MIN_AUTO_WEB_SDK);
  return cmp !== null && cmp >= 0;
}

/** Resolve `auto` into current production mode: web | native | unplayable | untested. */
export function effectiveLaunchMode(game) {
  const mode = LAUNCH_MODES.includes(game?.launchMode) ? game.launchMode : 'auto';
  if (mode === 'auto') return autoMeetsWebMinSpec(game) ? 'web' : 'untested';
  return mode;
}

/**
 * Gallery production target for this user: 'web' | 'native' | null (not on Gallery).
 */
function nativeCapableFlag(game) {
  if (typeof game?.nativeCapable === 'boolean') return game.nativeCapable;
  const report = game?.webPreflightJson;
  if (!report) return null;
  const parsed = typeof report === 'string' ? (() => { try { return JSON.parse(report); } catch { return null; } })() : report;
  const flag = parsed?.nativeStream?.suitableForNativeStream;
  return typeof flag === 'boolean' ? flag : null;
}

export function galleryPlayMode(game, { nativeAllowed = true } = {}) {
  const eff = effectiveLaunchMode(game);
  if (eff === 'web') return hasPresentWebArtifact(game) ? 'web' : null;
  if (eff === 'native') return nativeAllowed && nativeCapableFlag(game) !== false ? 'native' : null;
  return null;
}

export function isNativeOnlyGame(game) {
  return effectiveLaunchMode(game) === 'native';
}

/**
 * Committed color system:
 *   Web = blue · Native = green · Untested = yellow · Unplayable = red
 */
export const MODE_BADGES = {
  web: { label: 'Web', colorClass: 'bg-blue-600 text-white', title: 'Production mode: Web (browser)' },
  native: { label: 'Native', colorClass: 'bg-green-600 text-white', title: 'Production mode: Native stream' },
  untested: { label: 'Untested', colorClass: 'bg-yellow-500 text-gray-950', title: 'Untested — hidden from Gallery' },
  unplayable: { label: 'Unplayable', colorClass: 'bg-red-600 text-white', title: 'Unplayable — hidden from Gallery' },
};

/** Top-left Manager card status mark descriptor for a game. */
export function cardStatusMark(game) {
  const eff = effectiveLaunchMode(game);
  const mark = MODE_BADGES[eff];
  const label =
    eff === 'web' ? 'Web playable' :
    eff === 'native' ? 'Native playable' :
    eff === 'unplayable' ? 'Unplayable' : 'Untested';
  return {
    mode: eff,
    glyph: (eff === 'web' || eff === 'native') ? 'check' : (eff === 'unplayable' ? 'x' : 'question'),
    circleClass: `${mark.colorClass} ring-1 ring-black/20`,
    label,
    title: `${label} — ${mark.title}`,
  };
}

export const NATIVE_PRESETS = [
  { id: 'desktop-1080-30', label: '1080p · 30 fps · 12 Mbps', shortLabel: '1080p 30fps', resolution: '1920x1080', gameFps: 30, bitrateMbps: 12 },
  { id: 'desktop-1080-60', label: '1080p · 60 fps · 20 Mbps', shortLabel: '1080p 60fps', resolution: '1920x1080', gameFps: 60, bitrateMbps: 20 },
  { id: 'mobile-720-30', label: '720p · 30 fps · 6 Mbps', shortLabel: '720p 30fps', resolution: '1280x720', gameFps: 30, bitrateMbps: 6 },
  { id: 'mobile-720-60', label: '720p · 60 fps · 12 Mbps', shortLabel: '720p 60fps', resolution: '1280x720', gameFps: 60, bitrateMbps: 12 },
];

export const DEFAULT_NATIVE_PRESET_ID = 'desktop-1080-30';

export function getNativePreset(id) {
  return NATIVE_PRESETS.find((p) => p.id === id) || NATIVE_PRESETS[0];
}

export function matchNativePreset({ resolution, gameFps, bitrateMbps } = {}) {
  return NATIVE_PRESETS.find(
    (p) => p.resolution === resolution && Number(p.gameFps) === Number(gameFps) && Number(p.bitrateMbps) === Number(bitrateMbps)
  ) || null;
}

export function nativePresetStorageKey(userId) {
  return `vnm-native-preset:${userId || 'anon'}`;
}

export function readStoredNativePresetId(userId) {
  try {
    const saved = localStorage.getItem(nativePresetStorageKey(userId));
    if (saved && NATIVE_PRESETS.some((p) => p.id === saved)) return saved;
  } catch { /* storage unavailable */ }
  return DEFAULT_NATIVE_PRESET_ID;
}

export function writeStoredNativePresetId(userId, presetId) {
  if (!NATIVE_PRESETS.some((p) => p.id === presetId)) return;
  try { localStorage.setItem(nativePresetStorageKey(userId), presetId); } catch { /* ignore */ }
}
