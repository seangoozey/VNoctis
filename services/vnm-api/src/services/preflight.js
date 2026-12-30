import { gameSdkStatus } from './sdkJobs.js';
import { getWebBuilderFlags } from './featureFlags.js';

export const VALID_PREFLIGHT_LANES = ['py3-modern', 'py2-pyapp'];

/**
 * Mirror lanes.py lane_scan_target_override on the API side so preflight/lint
 * staleness compares against the host SDK the scan actually used (lane host in
 * plugin lane mode, legacy game target otherwise).
 */
export function resolveLaneScanTarget(flags, gameVersion, expectedLane = null) {
  if (!flags?.pluginRegistry || flags.flagMismatch) {
    return { laneMode: false, lane: null, hostRelease: null };
  }
  let lane;
  if (expectedLane === 'py3-modern' || expectedLane === 'py2-pyapp') {
    lane = expectedLane;
  } else if (flags.laneRouting && gameVersion) {
    const major = parseInt(String(gameVersion).split('.')[0], 10);
    lane = Number.isFinite(major) && major < 8 ? 'py2-pyapp' : 'py3-modern';
  } else {
    lane = 'py3-modern';
  }
  return {
    laneMode: true,
    lane,
    hostRelease: lane === 'py2-pyapp' ? '7.6.3' : (flags.py3ModernHostSdk || '8.5.2'),
  };
}

const builderUrl = () => process.env.BUILDER_URL || 'http://vnm-builder:3002';

export async function responseError(response) {
  let detail = `Builder request failed (${response.status})`;
  try {
    const body = await response.json();
    if (body.detail || body.message) detail = body.detail || body.message;
  } catch { /* Keep HTTP fallback detail. */ }
  return new Error(detail);
}

export async function loadEnabledPatches(prisma, gameId) {
  const rows = await prisma.gamePatch.findMany({
    where: { gameId, enabled: true },
    orderBy: { position: 'asc' },
  });
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    files: JSON.parse(row.manifest).files,
  }));
}

function parseJson(value) {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export async function preflightPayload(app, game, expectedLane = null) {
  const report = parseJson(game.webPreflightJson);
  const lint = parseJson(game.webLintJson);
  let currentTargetRelease = null;
  let gameVersion = null;
  try {
    const status = await gameSdkStatus(app, game);
    currentTargetRelease = status.targetRelease || status.release || null;
    gameVersion = status.gameVersion || null;
  } catch { /* Builder unreachable: report unknown rather than falsely marking stale. */ }

  const scan = resolveLaneScanTarget(getWebBuilderFlags(), gameVersion, expectedLane);
  const currentScanTargetRelease = scan.laneMode ? scan.hostRelease : currentTargetRelease;
  const isStaleAgainstScanHost = item => Boolean(
    item && (
      (currentScanTargetRelease && item.targetRelease !== currentScanTargetRelease)
      || (scan.laneMode ? item.buildLane !== scan.lane : Boolean(item.buildLane))
    ),
  );
  const staleTarget = isStaleAgainstScanHost(report);
  const lintTargetStale = isStaleAgainstScanHost(lint);
  return {
    report,
    lint,
    preflightAt: game.webPreflightAt || null,
    lintAt: game.webLintAt || null,
    currentTargetRelease,
    currentScanTargetRelease,
    currentScanLane: scan.lane,
    lanePluginMode: scan.laneMode,
    staleTarget,
    lintTargetStale,
  };
}

export function builderPreflightUrl(pathname) {
  return `${builderUrl()}${pathname}`;
}

export function summarizeMonkeypatchScreenFromJson(webPreflightJson) {
  const report = parseJson(webPreflightJson);
  const screen = report && typeof report === 'object' ? report.monkeypatchScreen : null;
  if (!screen || typeof screen !== 'object') return null;
  return {
    level: String(screen.level || 'none'),
    highRisk: Boolean(screen.highRisk),
    nativeOnly: Boolean(screen.nativeOnly),
    totalFindings: Number(screen.totalFindings || 0),
    summary: screen.summary || null,
    statementNames: Array.isArray(screen.statementNames) ? screen.statementNames.slice(0, 12) : [],
    topFindings: (Array.isArray(screen.findings) ? screen.findings : []).slice(0, 8).map(f => ({
      ruleId: f.ruleId, symbol: f.symbol, file: f.file, line: f.line, category: f.category, level: f.level,
    })),
  };
}

/**
 * Static monkeypatch/native-only screening never auto-promotes to production Web.
 * Admins can still build test candidates and manually Promote after inspecting
 * verification evidence (pipeline Stage 1 routing contract).
 */
export function monkeypatchBlocksAutoPromote(webPreflightJson) {
  const s = summarizeMonkeypatchScreenFromJson(webPreflightJson);
  if (!s) return false;
  return Boolean(s.highRisk || s.nativeOnly || s.level === 'high-risk' || s.level === 'native-only');
}
