import { gameSdkStatus } from './sdkJobs.js';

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

export async function preflightPayload(app, game) {
  const report = parseJson(game.webPreflightJson);
  const lint = parseJson(game.webLintJson);
  let currentTargetRelease = null;
  try {
    const status = await gameSdkStatus(app, game);
    currentTargetRelease = status.targetRelease || status.release || null;
  } catch { /* Builder unreachable: report unknown rather than falsely marking stale. */ }

  const staleTarget = Boolean(
    report && currentTargetRelease && report.targetRelease && report.targetRelease !== currentTargetRelease,
  );
  const lintTargetStale = Boolean(
    lint && currentTargetRelease && lint.targetRelease && lint.targetRelease !== currentTargetRelease,
  );
  return {
    report,
    lint,
    preflightAt: game.webPreflightAt || null,
    lintAt: game.webLintAt || null,
    currentTargetRelease,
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
