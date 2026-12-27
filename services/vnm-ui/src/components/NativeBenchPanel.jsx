import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import api from '../hooks/useApi';
import ConfirmModal from './ConfirmModal';
import { runNativeBench, flushPendingBenchSync, readPendingBenchSync } from '../lib/nativeBenchRunner';

const supportsDirectCanvas = typeof window !== 'undefined' && typeof window.MediaStreamTrackProcessor !== 'undefined';

function fmt(v, suffix = '') {
  return v === null || v === undefined || Number.isNaN(v) ? '—' : `${v}${suffix}`;
}

async function downloadWithAuth(path, fallbackName) {
  const token = localStorage.getItem('vnm-token');
  const resp = await fetch(`/api/v1${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!resp.ok) throw new Error(`Download failed (HTTP ${resp.status})`);
  const blob = await resp.blob();
  const cd = resp.headers.get('Content-Disposition') || '';
  const m = cd.match(/filename="?([^";]+)"?/);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = m ? m[1] : fallbackName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
}

export default function NativeBenchPanel() {
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [games, setGames] = useState([]);
  const [gameId, setGameId] = useState('');
  const [preset, setPreset] = useState('quick');
  const [customRes, setCustomRes] = useState({ '1280x720': true, '1920x1080': false });
  const [customModes, setCustomModes] = useState({ canvas: supportsDirectCanvas, video: true });
  const [gameFps, setGameFps] = useState(30);
  const [bitrateMbps, setBitrateMbps] = useState(12);
  const [skipSplash, setSkipSplash] = useState(true);
  const [scenarioLabel, setScenarioLabel] = useState('main-menu');
  const [stopExisting, setStopExisting] = useState(true);
  const [keepSessions, setKeepSessions] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 1 });
  const [status, setStatus] = useState('');
  const [detail, setDetail] = useState('');
  const [liveCases, setLiveCases] = useState([]);
  const [error, setError] = useState('');

  const [history, setHistory] = useState([]);
  const [selectedRun, setSelectedRun] = useState(null);
  const [pendingCount, setPendingCount] = useState(() => readPendingBenchSync().length);
  const [busyRunId, setBusyRunId] = useState(null);

  const cancelRef = useRef(false);
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);

  const loadHistory = useCallback(async () => {
    try {
      const data = await api.get('/native/admin/bench/runs');
      setHistory(data.items || []);
    } catch (err) {
      setError(err.message || 'Failed to load bench history.');
    }
  }, []);

  useEffect(() => {
    api.get('/library').then((data) => {
      const list = (Array.isArray(data) ? data : (data.items || [])).filter((g) => g.nativeCapable !== false);
      setGames(list);
      if (list.length && !gameId) setGameId(list[0].id);
    }).catch((err) => setError(err.message || 'Failed to load library.'));
    loadHistory();
    flushPendingBenchSync().then((r) => {
      setPendingCount(r.remaining);
      if (r.flushed) loadHistory();
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadHistory]);

  useEffect(() => () => { cancelRef.current = true; }, []);

  const groups = useMemo(() => {
    if (preset === 'quick') return [
      { resolution: '1280x720', modes: ['canvas'] },
      { resolution: '1920x1080', modes: ['canvas'] },
    ];
    if (preset === 'standard') return [
      { resolution: '1280x720', modes: ['canvas', 'video'] },
      { resolution: '1920x1080', modes: ['canvas', 'video'] },
    ];
    return ['1280x720', '1920x1080']
      .filter((r) => customRes[r])
      .map((r) => ({ resolution: r, modes: ['canvas', 'video'].filter((m) => customModes[m]) }))
      .filter((g) => g.modes.length > 0);
  }, [preset, customRes, customModes]);

  const totalCases = groups.reduce((n, g) => n + g.modes.length, 0);
  const canStart = !running && gameId && totalCases > 0;

  const handleStart = async () => {
    if (!canStart) return;
    setError('');
    setLiveCases([]);
    setSelectedRun(null);
    setProgress({ done: 0, total: totalCases });
    setDetail('');
    cancelRef.current = false;
    setRunning(true);
    try {
      const result = await runNativeBench({
        gameId,
        groups,
        gameFps,
        bitrateMbps,
        skipSplash,
        scenarioLabel: scenarioLabel.trim() || 'scene',
        envPreset: preset,
        stopExisting,
        keepSessions,
        cancelRef,
        getSurfaces: () => ({ canvasEl: canvasRef.current, videoEl: videoRef.current }),
        onStatus: (text) => setStatus(text),
        onDetail: (text) => setDetail(text),
        onProgress: (done, total) => setProgress({ done, total }),
        onCase: (c) => setLiveCases((prev) => {
          const key = c.caseId || `${c.orderIndex}-${c.caseKey}`;
          const filtered = prev.filter((x) => (x.caseId || `${x.orderIndex}-${x.caseKey}`) !== key);
          return [...filtered, c].sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
        }),
        onRunCreated: () => loadHistory(),
      });
      setStatus(result.status === 'cancelled' ? 'Run cancelled.' : 'Battery complete. Results saved to server.');
    } catch (err) {
      setError(err.message || 'Benchmark run failed.');
      setStatus('Battery failed to complete.');
    } finally {
      setRunning(false);
      setPendingCount(readPendingBenchSync().length);
      loadHistory();
    }
  };

  const handleCancel = () => {
    cancelRef.current = true;
    setStatus('Cancelling after current probe…');
  };

  const handleRetrySync = async () => {
    const res = await flushPendingBenchSync();
    setPendingCount(res.remaining);
    if (res.flushed) loadHistory();
  };

  const handleViewRun = async (id) => {
    setBusyRunId(id);
    setError('');
    try {
      const run = await api.get(`/native/admin/bench/runs/${id}`);
      setSelectedRun(run);
      setStatus('');
    } catch (err) {
      setError(err.message || 'Failed to load run.');
    } finally {
      setBusyRunId(null);
    }
  };

  const handlePinRun = async (r) => {
    try {
      await api.put(`/native/admin/bench/runs/${r.id}`, { pinned: !r.pinned });
      await loadHistory();
      if (selectedRun?.id === r.id) setSelectedRun((prev) => ({ ...prev, pinned: !prev.pinned }));
    } catch (err) {
      setError(err.message || 'Failed to update run.');
    }
  };

  const handleDeleteRun = async (r) => {
    setDeleteTarget(null);
    try {
      await api.delete(`/native/admin/bench/runs/${r.id}`);
      if (selectedRun?.id === r.id) setSelectedRun(null);
      await loadHistory();
    } catch (err) {
      setError(err.message || 'Failed to delete run.');
    }
  };

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await api.post('/native/admin/bench/runs/import', parsed);
      setStatus(`Imported ${res.imported ?? 0} run(s), skipped ${res.skippedDuplicates ?? 0} duplicate(s).`);
      await loadHistory();
    } catch (err) {
      setError(err.message || 'Import failed — expected a VNoctis bench export JSON file.');
    }
  };

  const tableCases = selectedRun ? (selectedRun.cases || []) : liveCases;

  const renderCasesTable = (rows) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs border-collapse min-w-[1050px]">
        <thead>
          <tr className="text-gray-500 dark:text-gray-400 uppercase tracking-wider border-b border-gray-200 dark:border-gray-700">
            <th className="px-2.5 py-2 font-semibold">Case</th>
            <th className="px-2.5 py-2 font-semibold">Status</th>
            <th className="px-2.5 py-2 font-semibold">WS ping med / p90</th>
            <th className="px-2.5 py-2 font-semibold">X tail med / p95 (all cap)</th>
            <th className="px-2.5 py-2 font-semibold">X tail ok</th>
            <th className="px-2.5 py-2 font-semibold">Stream FPS / Mbps</th>
            <th className="px-2.5 py-2 font-semibold">ICE</th>
            <th className="px-2.5 py-2 font-semibold">Notes</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const cfg = c.config || {};
            const ws = c.metrics?.wsPing || {};
            const xt = c.metrics?.xTail || {};
            const sh = c.streamHealth || {};
            const net = c.network || {};
            const caseLabel = c.config
              ? `${fmt(cfg.resolution).replace('x', '×')} · ${cfg.renderMode || '?'}`
              : (c.caseKey || c.caseId);
            const statusColor = c.status === 'done'
              ? 'bg-green-500/15 text-green-700 dark:text-green-300'
              : c.status === 'skipped'
                ? 'bg-gray-500/15 text-gray-600 dark:text-gray-300'
                : 'bg-amber-500/20 text-amber-700 dark:text-amber-300';
            return (
              <tr key={c.caseId || `${c.orderIndex}-${c.caseKey}`} className="border-b border-gray-100 dark:border-gray-700/60 last:border-b-0" data-testid="bench-case-row">
                <td className="px-2.5 py-2 font-medium text-gray-900 dark:text-white whitespace-nowrap">{caseLabel}</td>
                <td className="px-2.5 py-2"><span className={`inline-block px-2 py-0.5 rounded-full font-semibold ${statusColor}`}>{c.status}</span></td>
                <td className="px-2.5 py-2 whitespace-nowrap">{fmt(ws.medianOkMs, ' ms')} / {fmt(ws.p90OkMs, ' ms')} <span className="text-gray-400">({ws.okCount ?? 0}/{ws.totalCount ?? 0})</span></td>
                <td className="px-2.5 py-2 whitespace-nowrap">{fmt(xt.medianOkMs, ' ms')} / {fmt(xt.p95AllCapMs, ' ms')}</td>
                <td className="px-2.5 py-2 whitespace-nowrap">
                  {xt.totalCount !== undefined ? `${xt.okCount}/${xt.totalCount}` : '—'}
                  {xt.timeoutCount > 0 && <span className="text-amber-600 dark:text-amber-400 ml-1">({xt.timeoutCount} to)</span>}
                </td>
                <td className="px-2.5 py-2 whitespace-nowrap">{fmt(sh.avgFps)} / {fmt(sh.avgMbps, ' Mbps')}</td>
                <td className="px-2.5 py-2 whitespace-nowrap">{net.iceLocalType ? `${net.iceLocalType}→${net.iceRemoteType || '?'}` : '—'} {net.iceRttMedianMs != null ? `${net.iceRttMedianMs}ms` : ''}</td>
                <td className="px-2.5 py-2 max-w-[280px] break-words text-gray-600 dark:text-gray-300">
                  {c.error || c.skipReason || (xt.metricKind ? <span className="text-gray-400">{xt.metricKind}{sh.staleDroppedDelta ? ` · ${sh.staleDroppedDelta} stale dropped` : ''}</span> : '')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-6">
      {pendingCount > 0 && (
        <div className="flex items-center justify-between gap-3 flex-wrap rounded-xl bg-amber-500/15 border border-amber-500/40 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          <span>{pendingCount} case result(s) saved locally only (network error during save).</span>
          <button type="button" onClick={handleRetrySync} className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold">Retry sync now</button>
        </div>
      )}

      <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Objective latency battery</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">Runs real game sessions through the production native stream path and stores raw samples + summaries on the server.</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <label className="block space-y-1.5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Game</span>
            <select
              value={gameId}
              onChange={(e) => setGameId(e.target.value)}
              disabled={running}
              aria-label="Benchmark game"
              data-testid="bench-game-select"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm"
            >
              {!games.length && <option value="">No native-capable games found</option>}
              {games.map((g) => <option key={g.id} value={g.id}>{g.vndbTitle || g.extractedTitle || g.id}</option>)}
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Matrix preset</span>
            <select
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              disabled={running}
              aria-label="Benchmark preset"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm"
            >
              <option value="quick">Quick — 720p canvas + 1080p canvas (2 cases)</option>
              <option value="standard">Standard — 720p/1080p × canvas/video (4 cases)</option>
              <option value="custom">Custom matrix</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Scene label</span>
            <input
              type="text"
              value={scenarioLabel}
              onChange={(e) => setScenarioLabel(e.target.value)}
              disabled={running}
              aria-label="Scene label"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Game FPS cap</span>
            <select value={gameFps} onChange={(e) => setGameFps(Number(e.target.value))} disabled={running} aria-label="Benchmark FPS" className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm">
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Bitrate</span>
            <select value={bitrateMbps} onChange={(e) => setBitrateMbps(Number(e.target.value))} disabled={running} aria-label="Benchmark bitrate" className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm">
              <option value={6}>6 Mbps</option>
              <option value={12}>12 Mbps</option>
              <option value={20}>20 Mbps</option>
            </select>
          </label>
        </div>

        {preset === 'custom' && (
          <div className="flex flex-wrap items-center gap-6 rounded-lg bg-gray-50 dark:bg-gray-900/60 p-3 text-sm">
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold text-gray-500">Resolution:</span>
              {['1280x720', '1920x1080'].map((r) => (
                <label key={r} className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={!!customRes[r]} disabled={running} onChange={(e) => setCustomRes((p) => ({ ...p, [r]: e.target.checked }))} className="accent-blue-500" />
                  {r.replace('x', '×')}
                </label>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold text-gray-500">Mode:</span>
              {['canvas', 'video'].map((m) => (
                <label key={m} className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={!!customModes[m]} disabled={running} onChange={(e) => setCustomModes((p) => ({ ...p, [m]: e.target.checked }))} className="accent-blue-500" />
                  {m}
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-5 text-xs text-gray-700 dark:text-gray-300">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={skipSplash} disabled={running} onChange={(e) => setSkipSplash(e.target.checked)} className="accent-blue-500" />
            Skip Ren&apos;Py splashscreen label
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={stopExisting} disabled={running} onChange={(e) => setStopExisting(e.target.checked)} className="accent-blue-500" />
            Stop my existing session on a benched game if it blocks launch
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={keepSessions} disabled={running} onChange={(e) => setKeepSessions(e.target.checked)} className="accent-blue-500" />
            Keep last test container running after battery (default off)
          </label>
        </div>

        <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200 space-y-1">
          <p className="font-semibold">Keep this browser tab visible and focused for the whole run.</p>
          <p>Chrome throttles timers in hidden tabs and breaks X-probe sampling. Timing includes the game&apos;s own FPS cap and render loop. Default target scene: make sure the game reaches the intended menu — boot luma readiness is automatic, scene navigation is not.</p>
        </div>

        <div className="rounded-lg bg-gray-100 dark:bg-gray-900/70 px-3.5 py-2.5 text-xs font-mono text-gray-700 dark:text-gray-300">
          Plan: {totalCases} case(s) · {groups.map((g) => `${g.resolution.replace('x', '×')} [${g.modes.join('+')}]`).join(', ')} · {gameFps} fps · {bitrateMbps} Mbps · X-tail 24 samples (2.5s timeout cap)
        </div>

        {error && <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3.5 py-2.5 text-sm text-red-700 dark:text-red-400" data-testid="bench-error">{error}</div>}

        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            disabled={!canStart}
            onClick={handleStart}
            data-testid="bench-start-btn"
            className="px-5 py-2 bg-blue-600 hover:bg-blue-500 disabled:bg-blue-900/50 disabled:opacity-50 text-white rounded-lg text-sm font-semibold"
          >
            {running ? 'Running…' : '▶ Start Benchmark Battery'}
          </button>
          {running && (
            <button type="button" onClick={handleCancel} data-testid="bench-cancel-btn" className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded-lg text-sm font-semibold">Cancel</button>
          )}
        </div>

        {(running || status) && (
          <div className="space-y-2" data-testid="bench-live-status">
            <div className="w-full h-2 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
              <div className="h-full bg-blue-500 transition-all" style={{ width: `${Math.min(100, (progress.done / Math.max(1, progress.total)) * 100)}%` }} />
            </div>
            <p className="text-sm font-medium text-gray-900 dark:text-white">{status} <span className="text-xs text-gray-500">({progress.done}/{progress.total} cases)</span></p>
            {detail && <p className="text-xs text-gray-600 dark:text-gray-300">{detail}</p>}
          </div>
        )}

        <div className="relative w-full aspect-video max-h-[420px] bg-black rounded-lg overflow-hidden border border-gray-700" data-testid="bench-preview-stage">
          <video ref={videoRef} muted autoPlay playsInline className="absolute inset-0 w-full h-full object-contain bg-black" />
          <canvas ref={canvasRef} className="absolute inset-0 w-full h-full object-contain bg-black" />
        </div>
      </section>

      <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-6 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {selectedRun ? `Run: ${selectedRun.label || selectedRun.id.slice(0, 8)} (${selectedRun.status})` : 'Current battery results'}
          </h2>
          {selectedRun && (
            <button type="button" onClick={() => { setSelectedRun(null); setStatus(''); }} className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-xs font-medium">Back to live</button>
          )}
        </div>
        {tableCases.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No cases yet. Start a battery or select a historical run below.</p>
        ) : renderCasesTable(tableCases)}
        {selectedRun?.notesInterrupted && <p className="text-xs text-amber-600">This run was marked interrupted after a server restart.</p>}
      </section>

      <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Stored benchmark runs ({history.length})</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">Persisted on the native service volume. Unpinned runs are pruned past the store limit (300 default).</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" onClick={loadHistory} className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 text-xs font-medium">Refresh</button>
            <button type="button" onClick={() => downloadWithAuth('/native/admin/bench/export/all', 'vnm-bench-export.json').catch((e) => setError(e.message))} className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium">Export all JSON</button>
            <button type="button" onClick={() => downloadWithAuth('/native/admin/bench/export.csv', 'vnm-bench-samples.csv').catch((e) => setError(e.message))} className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium">Export CSV</button>
            <button type="button" onClick={() => fileInputRef.current?.click()} className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Import JSON</button>
            <input ref={fileInputRef} type="file" accept="application/json,.json" onChange={handleImportFile} className="hidden" data-testid="bench-import-input" />
          </div>
        </div>

        {history.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No stored runs yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse min-w-[860px]">
              <thead>
                <tr className="text-gray-500 dark:text-gray-400 uppercase tracking-wider border-b border-gray-200 dark:border-gray-700">
                  <th className="px-2.5 py-2 font-semibold">When</th>
                  <th className="px-2.5 py-2 font-semibold">Label</th>
                  <th className="px-2.5 py-2 font-semibold">Status</th>
                  <th className="px-2.5 py-2 font-semibold">Cases</th>
                  <th className="px-2.5 py-2 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {history.map((r) => (
                  <tr key={r.id} className="border-b border-gray-100 dark:border-gray-700/60 last:border-b-0" data-testid="bench-history-row">
                    <td className="px-2.5 py-2 whitespace-nowrap">{r.createdAt ? new Date(r.createdAt).toLocaleString() : '—'}</td>
                    <td className="px-2.5 py-2">
                      <span className="font-medium text-gray-900 dark:text-white">{r.label || '—'}</span>
                      {r.pinned && <span className="ml-1.5 px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 text-[10px]">pinned</span>}
                      <div className="text-[11px] text-gray-400">{r.envPreset} · {r.id.slice(0, 8)}</div>
                    </td>
                    <td className="px-2.5 py-2">{r.status}</td>
                    <td className="px-2.5 py-2">{r.caseSummaries?.length ?? 0}</td>
                    <td className="px-2.5 py-2 whitespace-nowrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button type="button" disabled={busyRunId === r.id} onClick={() => handleViewRun(r.id)} className="px-2 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs">View</button>
                        <button type="button" onClick={() => handlePinRun(r)} className="px-2 py-1 rounded bg-gray-600 hover:bg-gray-500 text-white text-xs">{r.pinned ? 'Unpin' : 'Pin'}</button>
                        <button type="button" onClick={() => downloadWithAuth(`/native/admin/bench/runs/${r.id}/export`, `vnm-bench-${r.id.slice(0, 8)}.json`).catch((e) => setError(e.message))} className="px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-xs">JSON</button>
                        <button type="button" onClick={() => downloadWithAuth(`/native/admin/bench/runs/${r.id}/export.csv`, `vnm-bench-${r.id.slice(0, 8)}.csv`).catch((e) => setError(e.message))} className="px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-xs">CSV</button>
                        <button type="button" onClick={() => setDeleteTarget(r)} className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-white text-xs">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {deleteTarget && (
        <ConfirmModal
          title="Delete benchmark run?"
          message={`Delete bench run "${deleteTarget.label || deleteTarget.id}" permanently?`}
          confirmLabel="Delete"
          onConfirm={() => handleDeleteRun(deleteTarget)}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
