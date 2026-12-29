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
  return py3HostOverride || '8.5.2';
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
 * Default auto-promotion choice: normal Build clicks (slot auto/active without
 * explicit lane override) default to true; explicit candidate slot or lane
 * override defaults to false. When the Playwright gate is disabled on the server,
 * auto-promotion is not offered.
 */
export function defaultPromoteOnPass(slot = 'auto', laneOverride = '', playwrightGateEnabled = true, monkeypatchBlocked = false) {
  if (!playwrightGateEnabled || monkeypatchBlocked) return false;
  return slot !== 'candidate' && !laneOverride;
}

export function monkeypatchBlocksAuto(ms) {
  if (!ms || typeof ms !== 'object') return false;
  const lvl = ms.level || '';
  return Boolean(ms.highRisk || ms.nativeOnly || lvl === 'high-risk' || lvl === 'native-only');
}
