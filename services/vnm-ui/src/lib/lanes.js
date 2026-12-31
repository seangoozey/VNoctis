/**
 * Pure lane metadata and Build Options default helpers for the lane-based
 * web builder. Kept framework-free so node --test covers them directly.
 */

export const LANE_IDS = ['py3-modern', 'py2-pyapp'];

export function laneDefaultForEngineVersion(gameVersion, laneRoutingEnabled = true) {
  if (!laneRoutingEnabled || !gameVersion) return 'py3-modern';
  const major = parseInt(String(gameVersion).split('.')[0], 10);
  return Number.isFinite(major) && major < 8 ? 'py2-pyapp' : 'py3-modern';
}

export function laneHostRelease(lane, py3HostOverride = null) {
  if (lane === 'py2-pyapp') return '7.6.3';
  return py3HostOverride || '8.6.2';
}

function releaseTriple(value) {
  const match = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(String(value || ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * True when a py3-modern game engine release is newer than the selected build
 * host release (for example 8.7.0 game vs 8.6.2 host). Unknown versions return
 * false; server preflight/.rpyc guards still apply.
 */
export function isGameNewerThanHost(gameVersion, hostRelease) {
  const game = releaseTriple(gameVersion);
  const host = releaseTriple(hostRelease);
  if (!game || !host) return false;
  for (let i = 0; i < 3; i += 1) {
    if (game[i] !== host[i]) return game[i] > host[i];
  }
  return false;
}

export function laneBadgeInfo(lane) {
  if (lane === 'py2-pyapp') {
    return {
      label: 'Py2 Native Runtime',
      laneName: 'py2-pyapp',
      className: 'bg-purple-600/15 text-purple-700 dark:text-purple-300 border border-purple-500/30',
    };
  }
  if (lane === 'py3-modern') {
    return {
      label: 'Modern Py3',
      laneName: 'py3-modern',
      className: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30',
    };
  }
  return {
    label: 'Lane auto / unrecorded',
    laneName: 'auto',
    className: 'bg-gray-500/15 text-gray-600 dark:text-gray-300 border border-gray-400/30',
  };
}

/**
 * Default auto-promotion choice: normal Build clicks default to true ONLY when
 * no active web build exists yet (Playwright gate on, slot auto/active, no explicit
 * lane override, no monkeypatch block). When an active build is already present,
 * default is manual promotion so a working build is never replaced without explicit
 * opt-in. Admin checkbox override remains available.
 */
export function defaultPromoteOnPass(slot = 'auto', laneOverride = '', playwrightGateEnabled = true, monkeypatchBlocked = false, activePresent = false) {
  if (!playwrightGateEnabled || monkeypatchBlocked || activePresent) return false;
  return slot !== 'candidate' && !laneOverride;
}

export function shouldShowLegacySdkSection(flags) {
  return !flags?.pluginRegistry;
}

export function monkeypatchBlocksAuto(ms) {
  if (!ms || typeof ms !== 'object') return false;
  const lvl = ms.level || '';
  return Boolean(ms.highRisk || ms.nativeOnly || lvl === 'high-risk' || lvl === 'native-only');
}

/**
 * Deterministic one-line route label for a failed build attempt so admins can
 * compare lane / host SDK / patch choice without relying on "SDK unknown".
 */
export function failedBuildRouteLabel(f = {}) {
  const parts = [];
  if (f.lane) {
    const host = f.hostSdkVersion || f.sdkTarget;
    parts.push(`Lane ${f.lane}${host ? ` (host SDK ${host})` : ''}`);
  } else {
    parts.push(f.sdkTarget ? `SDK ${f.sdkTarget}` : 'SDK target not recorded');
  }
  if (f.usePatches === false) parts.push('patches off');
  const day = typeof f.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(f.createdAt) ? f.createdAt.slice(0, 10) : null;
  if (day) parts.push(day);
  return parts.join(' · ');
}
