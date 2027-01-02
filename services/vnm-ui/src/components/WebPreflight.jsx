import { useEffect, useRef, useState } from 'react';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';
import {
  findingColorClass,
  formatBytes,
  lintStatusLabel,
  preflightSummaryLine,
  riskBadge,
} from '../utils/preflight';

export default function WebPreflight({ gameId, pluginMode = false, laneOverride = '', hostRelease = null, onReportChange = null, usePatches = true, compressAssets = true, legacyImageLookup = null, onLegacyImageLookupChange = null, lookupScanTick = 0 }) {
  const { isAdmin } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [lintError, setLintError] = useState('');
  const [scanBusy, setScanBusy] = useState(false);
  const [lintBusy, setLintBusy] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [findingsOpen, setFindingsOpen] = useState(null);
  const autoScanForGame = useRef(null);
  const prevGameIdRef = useRef(gameId);
  const lastLookupScanTick = useRef(lookupScanTick);
  const queryParams = new URLSearchParams();
  if (laneOverride) queryParams.set('lane', laneOverride);
  if (hostRelease) queryParams.set('hostRelease', hostRelease);
  queryParams.set('usePatches', String(usePatches !== false));
  queryParams.set('compressAssets', String(compressAssets !== false));
  if (legacyImageLookup) queryParams.set('legacyImageLookup', legacyImageLookup);
  const laneQuery = queryParams.toString() ? `?${queryParams.toString()}` : '';

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    // Keep the previous report on screen while revalidating the same game's draft
    // options so badges and host-block guards never flicker to an unguarded state.
    if (prevGameIdRef.current !== gameId) {
      prevGameIdRef.current = gameId;
      setData(null);
      setFindingsOpen(null);
      autoScanForGame.current = null;
    }
    setError('');
    setLintError('');
    setShowIssues(false);
    setShowLog(false);

    api.get(`/games/${gameId}/preflight${laneQuery}`, { signal: controller.signal })
      .then(result => {
        if (!active) return;
        setData(result);
        if (!result.report && isAdmin && autoScanForGame.current !== gameId) {
          autoScanForGame.current = gameId;
          runScan();
        }
      })
      .catch(reason => {
        if (active && reason.name !== 'AbortError') setError(reason.message || 'Preflight status could not be loaded.');
      });
    return () => { active = false; controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, isAdmin, laneOverride, hostRelease, usePatches, compressAssets, legacyImageLookup]);

  // Triggered by parent after confirming "Rescan & apply" in the lookup modal.
  useEffect(() => {
    if (lookupScanTick === lastLookupScanTick.current) return;
    lastLookupScanTick.current = lookupScanTick;
    runScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupScanTick]);

  async function runScan() {
    setScanBusy(true);
    setError('');
    try {
      const body = {
        ...(laneOverride ? { lane: laneOverride } : {}),
        ...(hostRelease ? { hostRelease } : {}),
        usePatches: usePatches !== false,
        compressAssets: compressAssets !== false,
        ...(legacyImageLookup ? { legacyImageLookup } : {}),
      };
      const result = await api.post(`/games/${gameId}/preflight`, body);
      setData(result);
      setFindingsOpen(null);
    } catch (reason) {
      setError(reason.message || 'Preflight scan failed.');
    } finally {
      setScanBusy(false);
    }
  }

  async function runLint() {
    setLintBusy(true);
    setLintError('');
    setShowIssues(false);
    setShowLog(false);
    try {
      const result = await api.post(`/games/${gameId}/preflight/lint`, { timeoutSeconds: 240, ...(laneOverride ? { lane: laneOverride } : {}) });
      setData(result);
    } catch (reason) {
      setLintError(reason.message || 'Target-SDK lint could not be completed.');
    } finally {
      setLintBusy(false);
    }
  }

  useEffect(() => {
    if (onReportChange) onReportChange(data);
  }, [data, onReportChange]);

  const report = data?.report;
  const lint = data?.lint;
  const badge = riskBadge(report?.riskLevel);
  const lintStatus = lintStatusLabel(lint);
  const defaultFindingsOpen = Boolean(report?.buildBlocked || report?.riskLevel === 'high' || report?.riskLevel === 'incompatible');
  const effectiveFindingsOpen = findingsOpen !== null ? findingsOpen : defaultFindingsOpen;
  const findingsCount = Array.isArray(report?.findings) ? report.findings.length : 0;

  return (
    <section className="mb-0 rounded-lg border border-white/10 bg-gray-900/40 p-3 text-left" aria-label="Web preflight">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <h3 className="text-sm font-medium text-white">Web preflight</h3>
          <span className={`rounded px-2 py-0.5 text-[11px] font-medium ${badge.classes}`}>
            {scanBusy && !report ? 'Scanning…' : badge.label}
          </span>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={runScan}
            disabled={scanBusy}
            className="px-2.5 py-1 rounded-md bg-blue-600/20 hover:bg-blue-600/30 text-xs font-medium text-blue-300 focus-visible:underline disabled:opacity-50"
          >
            {scanBusy ? 'Scanning…' : report ? 'Rescan files' : 'Run preflight scan'}
          </button>
        )}
      </div>

      {legacyImageLookup !== null && (
        <div className="mt-2.5 flex flex-col sm:flex-row sm:items-center gap-2 rounded-md bg-white/5 px-2.5 py-2" data-testid="legacy-image-lookup-section">
          <label className="shrink-0 text-xs font-medium text-gray-200" htmlFor="legacy-image-lookup-select">Image lookup compatibility</label>
          <select
            id="legacy-image-lookup-select"
            data-testid="legacy-image-lookup-select"
            value={legacyImageLookup}
            disabled={!onLegacyImageLookupChange || scanBusy}
            onChange={(e) => { if (e.target.value !== legacyImageLookup) onLegacyImageLookupChange?.(e.target.value); }}
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-gray-900 border border-white/15 text-xs text-gray-100"
          >
            <option value="auto">Auto — native lookup when safe</option>
            <option value="on">On — force native lookup</option>
            <option value="off">Off — host defaults only</option>
          </select>
          <p className="m-0 text-[11px] text-gray-400 sm:max-w-[230px]">Applies to preflight and the build overlay; Auto skips asset collisions.</p>
        </div>
      )}

      {!report && !scanBusy && (
        <p className="mt-2 text-xs text-gray-400">No static preflight report saved yet.</p>
      )}
      {scanBusy && report && <p className="mt-2 text-xs text-blue-300">Scanning game files and patches…</p>}

      {report && (
        <div className="mt-2 space-y-2">
          <p className="text-[11px] text-gray-400">
            {pluginMode || report.buildLane
              ? <>Checked against {report.buildLane || data?.currentScanLane || 'lane'} host SDK <span className="font-mono text-gray-200">{report.targetRelease || '—'}</span></>
              : <>Checked for target SDK <span className="font-mono text-gray-200">{report.targetRelease || data?.currentTargetRelease || '—'}</span></>}
            {` · ${report.durationMs < 1000 ? `${report.durationMs} ms` : `${(report.durationMs / 1000).toFixed(1)} s`}`}
          </p>
          {report.laneResolution?.source === 'preflight-auto' && (
            <p className="text-[11px] text-sky-300" data-testid="preflight-auto-host-line">
              Auto host resolution chose SDK {report.laneResolution.hostRelease} (preflight source syntax match; {report.laneResolution.keywordSpeakerCount || 0} keyword speaker line(s)).
            </p>
          )}
          {data?.staleTarget && (
            <p className="text-xs text-amber-300" data-testid="preflight-stale-banner">
              {Array.isArray(data.staleReasons) && data.staleReasons.length > 0
                ? `Preflight no longer matches current build settings (changed: ${data.staleReasons.join(', ')}); rescan for current results.`
                : (pluginMode || data?.lanePluginMode
                  ? `Preflight scan lane/host is now ${data.currentScanLane || 'py3-modern'} host SDK ${data.currentScanTargetRelease || '—'}; rescan for current results.`
                  : `SDK target is now ${data.currentTargetRelease}; rescan for current results.`)}
            </p>
          )}
          {report.buildBlocked && !data?.staleTarget && Array.isArray(report.buildBlockReasons) && report.buildBlockReasons.length > 0 && (
            <div className="rounded px-2.5 py-1.5 bg-red-500/15 text-xs text-red-200" data-testid="preflight-build-blocked-summary">
              {report.buildBlockReasons.join(' ')}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="m-0 text-[11px] text-gray-400">{preflightSummaryLine(report)}</p>
            {findingsCount > 0 && (
              <button
                type="button"
                data-testid="preflight-toggle-findings"
                onClick={() => setFindingsOpen(!effectiveFindingsOpen)}
                className="text-[11px] font-medium text-blue-400 hover:text-blue-300 focus-visible:underline"
              >
                {effectiveFindingsOpen ? `Hide findings (${findingsCount})` : `Show findings (${findingsCount})`}
              </button>
            )}
          </div>
          {effectiveFindingsOpen && (
            <ul className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {report.findings?.map((item, index) => (
                <li key={`${item.code}-${index}`} className="text-xs">
                  <p className={`font-medium ${findingColorClass(item.level)}`}>{item.title}</p>
                  <p className="mt-0.5 text-[11px] leading-snug text-gray-400">{item.detail}</p>
                </li>
              ))}
            </ul>
          )}
          {report.checks?.rpycAst?.rpycCount > 0 && (
            <p className="text-[11px] text-gray-500" data-testid="preflight-rpyc-ast-line">
              .rpyc files: {report.checks.rpycAst.rpycCount.toLocaleString()} ({Number(report.checks.rpycAst.compiledOnlyCount || 0).toLocaleString()} without .rpy source)
              {' · '}PyExpr py values: {Object.keys(report.checks.rpycAst.pyValues || {}).join(', ') || '—'}
              {' · '}pickle protocol {report.checks.rpycAst.maxProtocol || 0}
            </p>
          )}
          {report.checks?.video?.count > 0 && (
            <p className="text-[11px] text-gray-500">
              Videos total {formatBytes(report.checks.video.videoBytes)}
            </p>
          )}
          {report.nativeStream?.suitableForNativeStream && (
            <p className="text-[11px] text-sky-300/80">
              Ships a Linux runtime{report.nativeStream.launchScript ? ` (${report.nativeStream.launchScript})` : ''} — a candidate for future native container streaming (vnm-native).
            </p>
          )}
          {report.monkeypatchScreen && report.monkeypatchScreen.level !== 'none' && (
            <div className={`rounded px-2.5 py-2 text-xs space-y-1 ${report.monkeypatchScreen.level === 'review' ? 'bg-indigo-500/10 text-indigo-200' : 'bg-amber-500/10 text-amber-200'}`} data-testid="preflight-monkeypatch-summary">
              <p className="m-0 font-medium">
                Monkeypatch / OS screening: {report.monkeypatchScreen.level === 'native-only' ? 'Native-only indicators detected' : report.monkeypatchScreen.level === 'high-risk' ? 'Engine monkeypatch detected (blocks auto-promotion)' : 'Review-level hooks found'}
              </p>
              {(report.monkeypatchScreen.findings || []).slice(0, 5).map((f, i) => (
                <p key={i} className="m-0 font-mono text-[11px] opacity-90">{f.symbol} ({f.file}:{f.line})</p>
              ))}
              {report.monkeypatchScreen.statementNames?.length > 0 && (
                <p className="m-0 text-[11px]">Statements: {report.monkeypatchScreen.statementNames.join(', ')}</p>
              )}
            </div>
          )}
          <p className="text-[10px] italic text-gray-500">
            {pluginMode
              ? 'Static heuristics cannot prove a game works in a browser; the lane build and verifier determine playability.'
              : 'Static heuristics and lint cannot prove a game works in a browser.'}
          </p>
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-xs text-red-400 break-words">{error}</p>}

      {!pluginMode && (
      <div className="mt-3 border-t border-white/10 pt-3" data-testid="target-sdk-lint-section">
        <div className="flex items-center justify-between gap-3">
          <h4 className="text-xs font-medium text-gray-200">Target-SDK lint</h4>
          <span className={`text-[11px] font-medium ${lintStatus.colorClass}`}>{lintStatus.label}</span>
        </div>
        {!lint && (
          <p className="mt-1 text-[11px] text-gray-400">
            Runs the target Ren’Py SDK’s own lint engine in an isolated overlay. Large games can take 2–3 minutes.
          </p>
        )}
        {lint && (
          <div className="mt-1 space-y-1 text-[11px] text-gray-400">
            <p>
              SDK <span className="font-mono text-gray-300">{lint.sdkVersion || lint.targetRelease}</span>
              {Number.isFinite(lint.durationMs) && ` · ${Math.round(lint.durationMs / 1000)}s`}
            </p>
            {data?.lintTargetStale && (
              <p className="text-amber-300">Lint ran against an older SDK target ({lint.targetRelease}); current target is {data.currentTargetRelease}.</p>
            )}
            {lint.message && <p className="text-red-300 break-words">{lint.message}</p>}
            {lint.statistics && (
              <p className="whitespace-pre-line text-gray-400">{lint.statistics}</p>
            )}
            {lint.issues?.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowIssues(value => !value)}
                  className="text-blue-400 hover:text-blue-300 focus-visible:underline"
                >
                  {showIssues ? 'Hide lint notes' : `Show lint notes (${lint.issues.length}${lint.issuesTruncated ? ' of many' : ''})`}
                </button>
                {showIssues && (
                  <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto rounded bg-black/30 p-2 font-mono text-[10px] text-gray-300">
                    {lint.issues.map((issue, idx) => <li key={idx} className="break-words">{issue}</li>)}
                  </ul>
                )}
              </div>
            )}
            {lint.logTail && lint.status !== 'completed' && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowLog(value => !value)}
                  className="text-blue-400 hover:text-blue-300 focus-visible:underline"
                >
                  {showLog ? 'Hide engine log' : 'Show engine log'}
                </button>
                {showLog && (
                  <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 text-[10px] text-gray-300">{lint.logTail}</pre>
                )}
              </div>
            )}
          </div>
        )}
        {lintError && <p role="alert" className="mt-2 text-xs text-red-400 break-words">{lintError}</p>}
        {isAdmin && (
          <button
            type="button"
            onClick={runLint}
            disabled={lintBusy}
            className="mt-2 text-xs font-medium text-blue-400 hover:text-blue-300 focus-visible:underline disabled:opacity-50"
          >
            {lintBusy ? 'Running Ren’Py lint (this can take minutes)…' : lint ? 'Run Ren’Py lint again' : 'Run Ren’Py lint'}
          </button>
        )}
      </div>
      )}
    </section>
  );
}
