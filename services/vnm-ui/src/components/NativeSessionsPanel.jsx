import { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';
import ConfirmModal from './ConfirmModal';

function isLive(s) {
  return s && s.status !== 'stopped' && s.status !== 'exited' && s.status !== 'error';
}

function fmtRes(r) {
  return String(r || '').replace('x', '×');
}

export default function NativeSessionsPanel({ compact = false }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [enabled, setEnabled] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [titles, setTitles] = useState({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [stopTarget, setStopTarget] = useState(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const st = await api.get('/native/status');
        if (!active) return;
        setEnabled(!!st.enabled);
        if (!st.enabled) setLoading(false);
      } catch {
        if (active) { setEnabled(false); setLoading(false); }
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    api.get('/library').then((data) => {
      if (!active) return;
      const list = Array.isArray(data) ? data : (data.items || []);
      const map = {};
      for (const g of list) map[g.id] = g.vndbTitle || g.extractedTitle || String(g.id).slice(0, 8);
      setTitles(map);
    }).catch(() => {});
    return () => { active = false; };
  }, [enabled]);

  const refresh = useCallback(async () => {
    try {
      const data = await api.get('/native/admin/sessions');
      setSessions(data.items || []);
      setError('');
    } catch (err) {
      setError(err.message || 'Failed to load native sessions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    refresh();
    const timer = setInterval(refresh, 8000);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  const confirmStop = async () => {
    const s = stopTarget;
    if (!s) return;
    setStopTarget(null);
    setBusyId(s.id);
    setError('');
    try {
      await api.post(`/native/admin/sessions/${s.id}/stop`);
      await refresh();
    } catch (err) {
      setError(err.message || 'Failed to stop session.');
    } finally {
      setBusyId(null);
    }
  };

  if (enabled === null) {
    return compact ? null : (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-6 text-sm text-gray-500">Checking native streaming status…</div>
    );
  }
  if (!enabled) {
    if (compact) return null;
    return (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-6 space-y-2">
        <h2 className="text-lg font-semibold">Native sessions</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400">Native streaming is not enabled on this server (set VNM_NATIVE_ENABLED=true and the compose native profile).</p>
      </div>
    );
  }

  const live = sessions.filter(isLive);
  const stopped = sessions.filter((s) => !isLive(s));

  const renderRow = (s) => {
    const mine = s.userId === user?.userId;
    return (
      <tr key={s.id} className="border-b border-gray-100 dark:border-gray-700/70 last:border-b-0" data-testid={`native-admin-session-${s.id}`}>
        <td className="px-3 py-2.5 font-medium text-gray-900 dark:text-white">{s.username || s.userId?.slice(0, 8)}</td>
        <td className="px-3 py-2.5 text-gray-800 dark:text-gray-200">
          <div className="truncate max-w-[220px]" title={titles[s.gameId] || s.gameId}>{titles[s.gameId] || `Game ${String(s.gameId).slice(0, 8)}…`}</div>
          {s.error && <div className="text-xs text-red-500 dark:text-red-400 mt-0.5 max-w-[260px] break-words">{s.error}</div>}
        </td>
        <td className="px-3 py-2.5 text-xs text-gray-600 dark:text-gray-300 whitespace-nowrap">{fmtRes(s.resolution)} · {s.gameFps} fps · {s.bitrateMbps} Mbps</td>
        <td className="px-3 py-2.5 text-xs">
          {s.patchCount > 0 ? (
            <span className="inline-block px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold" title="Enabled patches applied in isolated overlay">{s.patchCount}</span>
          ) : (
            <span className="text-gray-400">0</span>
          )}
        </td>
        <td className="px-3 py-2.5 text-xs whitespace-nowrap">
          <span className={`inline-block px-2 py-0.5 rounded-full font-medium ${
            s.status === 'running'
              ? 'bg-green-500/15 text-green-700 dark:text-green-300'
              : s.status === 'starting'
                ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                : 'bg-gray-500/15 text-gray-600 dark:text-gray-300'
          }`}>{s.status}</span>
          {s.activeStreams != null && <span className="ml-1.5 text-gray-500 dark:text-gray-400" title="Active stream viewers">{s.activeStreams}▶</span>}
        </td>
        <td className="px-3 py-2.5 whitespace-nowrap">
          <div className="flex items-center gap-2">
            {mine && isLive(s) && (
              <button
                type="button"
                onClick={() => navigate(`/play-native/${s.gameId}?session=${encodeURIComponent(s.id)}`)}
                className="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium"
              >
                Open
              </button>
            )}
            {isLive(s) && (
              <button
                type="button"
                disabled={busyId === s.id}
                onClick={() => setStopTarget(s)}
                className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-medium"
              >
                {busyId === s.id ? 'Stopping…' : 'Stop'}
              </button>
            )}
          </div>
        </td>
      </tr>
    );
  };

  const table = (rows) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm border-collapse min-w-[720px]">
        <thead>
          <tr className="text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
            <th className="px-3 py-2 font-semibold">User</th>
            <th className="px-3 py-2 font-semibold">Game</th>
            <th className="px-3 py-2 font-semibold">Specs</th>
            <th className="px-3 py-2 font-semibold">Patches</th>
            <th className="px-3 py-2 font-semibold">Status</th>
            <th className="px-3 py-2 font-semibold">Actions</th>
          </tr>
        </thead>
        <tbody>{rows.map(renderRow)}</tbody>
      </table>
    </div>
  );

  const inner = (
    <>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Native sessions <span className="text-sm font-normal text-gray-500">({live.length} active)</span>
          </h2>
          {!compact && <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">Active native game containers across all users. Streams are owner-only; you can open only your own and stop any of them.</p>}
        </div>
        <div className="flex items-center gap-3">
          {compact && (
            <Link to="/admin/native" className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline">Manage all →</Link>
          )}
          <button type="button" onClick={refresh} className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-xs font-medium">Refresh</button>
        </div>
      </div>

      {error && <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-400">{error}</div>}

      {loading ? (
        <p className="text-sm text-gray-500 py-3">Loading native sessions…</p>
      ) : live.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400 py-3" data-testid="native-sessions-empty">No active native sessions.</p>
      ) : (
        table(live)
      )}

      {!compact && stopped.length > 0 && (
        <details className="pt-2 border-t border-gray-200 dark:border-gray-700">
          <summary className="cursor-pointer text-xs font-semibold text-gray-500 dark:text-gray-400 py-1">Recent stopped / exited sessions ({stopped.length})</summary>
          <div className="mt-2 opacity-80">{table(stopped.slice(0, 25))}</div>
        </details>
      )}

      {stopTarget && (
        <ConfirmModal
          title="Stop native session?"
          message={`Stop native session for ${titles[stopTarget.gameId] || stopTarget.gameId} (${stopTarget.username || 'user'})? Unsaved progress in the running game may be lost.`}
          confirmLabel="Stop session"
          onConfirm={confirmStop}
          onCancel={() => setStopTarget(null)}
        />
      )}
    </>
  );

  if (compact) {
    return (
      <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-6 space-y-3" data-testid="dashboard-native-sessions-card">
        {inner}
      </section>
    );
  }
  return <div className="space-y-4" data-testid="admin-native-sessions">{inner}</div>;
}
