import { gameSdkStatus } from './sdkJobs.js';
import { getWebBuilderFlags } from './featureFlags.js';
import {
  buildBuildRecipe,
  diffBuildRecipes,
  hashBuildRecipe,
  normalizeImageLookupMode,
  readActiveBuildRecipeWithFallback,
} from './buildRecipe.js';

export const VALID_PREFLIGHT_LANES = ['py3-modern', 'py2-pyapp'];
export const SUPPORTED_PY3_HOSTS = ['8.5.2', '8.6.2'];

export function isSupportedPy3Host(value) {
  return SUPPORTED_PY3_HOSTS.includes(value);
}

function preflightAutoHostFromReport(flags, lane, preflightReport) {
  if (lane !== 'py3-modern' || !preflightReport) return null;
  const lr = preflightReport.laneResolution;
  if (!lr || lr.lane !== 'py3-modern') return null;
  const currentDefault = flags?.py3ModernHostSdk || '8.6.2';
  // Only trust stored Auto selection if PY3_MODERN_HOST_SDK default is unchanged.
  if (lr.defaultPy3HostRelease !== currentDefault) return null;
  return isSupportedPy3Host(lr.autoHostRelease) ? lr.autoHostRelease : null;
}

/**
 * Mirror lanes.py resolve_lane_and_host for py3-modern host decisions.
 * Precedence: explicit hostOverride > preflight Auto host > PY3_MODERN_HOST_SDK default.
 */
export function resolvePy3HostDecision({ lane, hostOverride = null, flags, preflightReport = null }) {
  const defaultHostRelease = flags?.py3ModernHostSdk || '8.6.2';
  if (lane === 'py2-pyapp') {
    if (hostOverride !== null && hostOverride !== '' && hostOverride !== '7.6.3') {
      throw new Error('hostRelease override is only supported on py3-modern.');
    }
    return { hostRelease: '7.6.3', source: 'lane-pin', reason: null, defaultHostRelease };
  }
  if (hostOverride !== null && hostOverride !== '') {
    if (!isSupportedPy3Host(hostOverride)) {
      throw new Error(`hostRelease must be one of: ${SUPPORTED_PY3_HOSTS.join(', ')}`);
    }
    return { hostRelease: hostOverride, source: 'override', reason: null, defaultHostRelease };
  }
  const autoHost = preflightAutoHostFromReport(flags, 'py3-modern', preflightReport);
  if (autoHost && autoHost !== defaultHostRelease) {
    return {
      hostRelease: autoHost,
      source: 'preflight-auto',
      reason: preflightReport.laneResolution?.autoReason || null,
      defaultHostRelease,
    };
  }
  return { hostRelease: defaultHostRelease, source: 'lane-default', reason: null, defaultHostRelease };
}

/**
 * Mirror lanes.py lane_scan_target_override on the API side so preflight/lint
 * staleness compares against the host SDK the scan actually used (lane host in
 * plugin lane mode, legacy game target otherwise). Return shape intentionally
 * stays { laneMode, lane, hostRelease } (asserted with deepEqual in tests).
 */
export function resolveLaneScanTarget(flags, gameVersion, expectedLane = null, hostOverride = null, preflightReport = null) {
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
  let hostRelease;
  if (lane === 'py2-pyapp') {
    hostRelease = '7.6.3';
  } else {
    hostRelease = resolvePy3HostDecision({ lane, hostOverride, flags, preflightReport }).hostRelease;
  }
  return { laneMode: true, lane, hostRelease };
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

export async function preflightPayload(app, game, expectedLane = null, hostOverride = null, opts = {}) {
  let report = parseJson(game.webPreflightJson);
  const lint = parseJson(game.webLintJson);
  const flags = getWebBuilderFlags();
  const usePatches = opts.usePatches !== false;
  const compressAssets = opts.compressAssets !== false;
  let lookupMode = 'auto';
  try { lookupMode = normalizeImageLookupMode(opts.legacyImageLookup ?? game.legacyImageLookup); } catch { lookupMode = 'auto'; }

  let currentTargetRelease = null;
  let gameVersion = null;
  try {
    const status = await gameSdkStatus(app, game);
    currentTargetRelease = status.targetRelease || status.release || null;
    gameVersion = status.gameVersion || null;
  } catch { /* Builder unreachable: report unknown rather than falsely marking stale. */ }

  const scan = resolveLaneScanTarget(flags, gameVersion, expectedLane, hostOverride, report);
  const currentScanTargetRelease = scan.laneMode ? scan.hostRelease : currentTargetRelease;
  const isStaleAgainstScanHost = item => Boolean(
    item && (
      (currentScanTargetRelease && item.targetRelease !== currentScanTargetRelease)
      || (scan.laneMode ? item.buildLane !== scan.lane : Boolean(item.buildLane))
      || (scan.laneMode ? (item.hostOverride || null) !== (hostOverride || null) : false)
    ),
  );

  let patchIds = [];
  if (usePatches) {
    const enabledPatches = Array.isArray(opts.enabledPatches)
      ? opts.enabledPatches
      : (typeof app.prisma?.gamePatch?.findMany === 'function'
        ? await loadEnabledPatches(app.prisma, game.id).catch(() => [])
        : []);
    patchIds = enabledPatches.map(p => String(p.id));
  }
  const currentRecipe = buildBuildRecipe({
    lane: scan.laneMode ? scan.lane : (expectedLane || null),
    hostRelease: scan.laneMode ? scan.hostRelease : null,
    sdkTargetRelease: game.sdkTargetRelease || null,
    compressAssets,
    usePatches,
    patchIds,
    patchRevision: Number(game.patchRevision || 0),
    legacyImageLookup: lookupMode,
    pluginRegistry: Boolean(flags.pluginRegistry),
  });
  const currentRecipeHash = hashBuildRecipe(currentRecipe);

  // POST /preflight stamps the freshly computed scan report with the exact recipe
  // hash it scanned under so immediate and subsequent GET comparisons match 1:1.
  if (report && opts.stampReportRecipe) {
    report = { ...report, recipeHash: currentRecipeHash, buildRecipe: currentRecipe };
  }

  const hostTargetStale = isStaleAgainstScanHost(report);
  const recipeTracked = Boolean(report && typeof report.recipeHash === 'string' && report.recipeHash);
  const recipeMismatch = Boolean(recipeTracked && report.recipeHash !== currentRecipeHash);
  const staleTarget = hostTargetStale || recipeMismatch;
  let recipeDiffFields = recipeMismatch ? diffBuildRecipes(report.buildRecipe, currentRecipe) : [];
  if (recipeMismatch && recipeDiffFields.length === 0) recipeDiffFields = ['build settings'];

  const staleReasons = [];
  if (hostTargetStale) {
    staleReasons.push(scan.laneMode
      ? `scan lane/host changed to ${scan.lane} host SDK ${currentScanTargetRelease || '—'}`
      : `SDK target changed to ${currentTargetRelease || '—'}`);
  }
  for (const label of recipeDiffFields) if (!staleReasons.includes(label)) staleReasons.push(label);

  const lintTargetStale = isStaleAgainstScanHost(lint);

  const activeRecipe = await readActiveBuildRecipeWithFallback(
    app.prisma, process.env.WEB_BUILDS_PATH || '/web-builds', game,
  );
  const activePresent = game.webArtifactState ? game.webArtifactState === 'present' : game.buildStatus === 'built';
  const activeRecipeDiffers = Boolean(activePresent && activeRecipe.recipeHash && activeRecipe.recipeHash !== currentRecipeHash);
  let activeRecipeDiffFields = activeRecipeDiffers ? diffBuildRecipes(activeRecipe.buildRecipe, currentRecipe) : [];
  if (activeRecipeDiffers && activeRecipeDiffFields.length === 0) activeRecipeDiffFields = ['build settings'];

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
    scanTargetStale: hostTargetStale,
    lintTargetStale,
    recipeTracked,
    currentRecipeHash,
    currentBuildRecipe: currentRecipe,
    recipeDiffFields,
    staleReasons,
    usePatches,
    compressAssets,
    legacyImageLookup: lookupMode,
    activeRecipeHash: activeRecipe.recipeHash,
    activeRecipeKnown: Boolean(activeRecipe.recipeHash),
    activeRecipeDiffers,
    activeRecipeDiffFields,
    activeRecipeUnknown: Boolean(activePresent && !activeRecipe.recipeHash),
  };
}

export function builderPreflightUrl(pathname) {
  return `${builderUrl()}${pathname}`;
}

function releaseTriple(value) {
  const match = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(String(value || ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * True when a py3-modern game engine release is newer than the pinned build host
 * (e.g. engine 8.7.1 vs host 8.6.2). Unknown versions return false; the .rpyc
 * fingerprint guard still protects unknown-version games.
 */
export function py3HostBlocksGame(gameVersion, hostRelease) {
  const game = releaseTriple(gameVersion);
  const host = releaseTriple(hostRelease);
  if (!game || !host) return false;
  for (let i = 0; i < 3; i += 1) {
    if (game[i] !== host[i]) return game[i] > host[i];
  }
  return false;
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
