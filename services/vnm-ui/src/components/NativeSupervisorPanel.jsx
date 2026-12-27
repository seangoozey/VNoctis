import { useState, useEffect, useCallback } from 'react';
import api from '../hooks/useApi';

function fmtTimeout(seconds) {
  const s = Number(seconds || 0);
  if (!s) return '—';
  return s % 60 === 0 ? `${Math.round(s / 60)} min` : `${s}s`;
}

export default function NativeSupervisorPanel() {
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [rebuilding, setRebuilding] = useState(false);
  const [notice, setNotice] = useState('');

  const fetchStatus = useCallback(async () => {
    try {
      const d = await api.get('/native/admin/supervisor');
      setInfo(d);
      setLoadError('');
      return d;
    } catch (err) {
      setLoadError(err.message || 'Could not load supervisor status.');
      return null;
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 5000);
    return () => clearInterval(interval);
  }, [fetchStatus]);

  // Faster 2s polling while runtime build/pull is active.
  const riStatus = info?.runtimeImageState?.status;
  useEffect(() => {
    if (riStatus !== 'building' && riStatus !== 'pulling') return undefined;
    const t = setInterval(fetchStatus, 2000);
    return () => clearInterval(t);
  }, [riStatus, fetchStatus]);

  const handleRebuild = async () => {
    if (rebuilding || info?.supervisor === 'unreachable') return;
    setRebuilding(true);
    setNotice('Starting runtime image rebuild…');
    try {
      const r = await api.post('/native/admin/runtime/rebuild', {});
      setNotice(r.result === 'already-building' ? 'A runtime build is already running on the server.' : `Runtime rebuild finished (${r.result}).`);
    } catch (err) {
      setNotice(err.message || 'Runtime rebuild failed.');
    } finally {
      setRebuilding(false);
      await fetchStatus();
    }
  };

  if (info && info.enabled === false) return null;

  const sup = info?.supervisor || (loadError ? 'unreachable' : 'loading');
  const ri = info?.runtimeImageState || {};
  const riBusy = ri.status === 'building' || ri.status === 'pulling';

  const supBadge = sup === 'ok'
    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
    : sup === 'loading'
      ? 'bg-gray-500/15 text-gray-600 dark:text-gray-300 border-gray-500/30'
      : 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30';
  const supLabel = sup === 'ok' ? 'Online' : sup === 'loading' ? 'Checking…' : sup === 'degraded' ? 'Degraded' : 'Unreachable';

  const riBadge = riBusy
    ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30'
    : ri.status === 'ready'
      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
      : ri.status === 'error'
        ? 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30'
        : 'bg-gray-500/15 text-gray-600 dark:text-gray-300 border-gray-500/30';
  const riLabel = riBusy ? (ri.status === 'building' ? 'Building…' : 'Pulling…') : ri.status === 'ready' ? 'Ready' : ri.status === 'error' ? 'Error' : (ri.status || 'Unknown');

  return (
    <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 space-y-4" data-testid="native-supervisor-panel">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Native supervisor &amp; runtime</h2>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium border ${supBadge}`} data-testid="supervisor-state-badge">
            {sup === 'ok' ? '● ' : '○ '}{supLabel}
          </span>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium border ${riBadge}`} data-testid="runtime-image-state-badge">
            {riBusy ? '◌ ' : ''}Runtime: {riLabel}{ri.result && !riBusy ? ` (${ri.result})` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={fetchStatus} className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-xs font-medium text-gray-800 dark:text-gray-100">
            Refresh
          </button>
          <button
            type="button"
            onClick={handleRebuild}
            disabled={rebuilding || sup !== 'ok' || riBusy}
            title="Rebuild the per-session WebRTC runtime image from the server's source checkout. Affects newly launched games only."
            className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold"
            data-testid="runtime-rebuild-btn"
          >
            {rebuilding || riBusy ? (ri.status === 'building' ? 'Building runtime…' : 'Working…') : 'Rebuild runtime image'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-lg bg-indigo-500/10 border border-indigo-500/30 px-3 py-2 text-xs text-indigo-700 dark:text-indigo-300" data-testid="runtime-rebuild-notice">
          {notice}
        </div>
      )}

      {ri.error && (
        <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-400 break-words">
          Runtime build error: {ri.error}
        </div>
      )}

      {loadError && <div className="text-xs text-red-600 dark:text-red-400">{loadError}</div>}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">Runtime image</div>
          <div className="font-mono text-gray-900 dark:text-gray-100 mt-0.5 break-all">{info?.runtimeImage || '—'}</div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">Source sync</div>
          <div className="text-gray-900 dark:text-gray-100 mt-0.5 font-medium">{info?.runtimeAutoRebuild ? 'Auto (on source change)' : 'Off (manual / pull)'}</div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">Active sessions</div>
          <div className="text-gray-900 dark:text-gray-100 mt-0.5 font-medium">
            {info?.activeSessions ?? '—'} / {info?.maxSessions ?? '—'} <span className="text-gray-500 font-normal">(user cap {info?.userMaxSessions ?? '—'})</span>
          </div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">Rendering</div>
          <div className="text-gray-900 dark:text-gray-100 mt-0.5 font-medium">{info?.gpuEnabled ? `GPU (${info?.glMode || 'vgl'})` : `CPU (${info?.glMode || 'cpu'})`}</div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">Idle timeout</div>
          <div className="text-gray-900 dark:text-gray-100 mt-0.5 font-medium">{fmtTimeout(info?.idleTimeoutSeconds)}</div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/60 border border-gray-200/70 dark:border-gray-700 p-2.5">
          <div className="text-gray-500 dark:text-gray-400">UDP port range</div>
          <div className="text-gray-900 dark:text-gray-100 mt-0.5 font-mono">{info?.udpPortRange || 'auto'}</div>
        </div>
      </div>
      <p className="text-[11px] text-gray-500 dark:text-gray-400">Rebuilding runtime image only affects newly launched game sessions; containers already running keep their current image.</p>
    </section>
  );
}
