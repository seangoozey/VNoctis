import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';
import { getNativePreset, matchNativePreset, readStoredNativePresetId, writeStoredNativePresetId } from '../lib/launchMode';

const supportsDirectCanvas = typeof window !== 'undefined' && typeof window.MediaStreamTrackProcessor !== 'undefined';

function initialRenderMode() {
  try {
    const saved = localStorage.getItem('vnm-native-render-mode');
    if (saved === 'video' || saved === 'canvas') {
      return saved === 'canvas' && !supportsDirectCanvas ? 'video' : saved;
    }
  } catch { /* storage unavailable */ }
  return supportsDirectCanvas ? 'canvas' : 'video';
}

/**
 * Pre-launch options modal for a native GPU container stream.
 * Defaults: 1080p (1920x1080) · 30 fps · 12 Mbps · canvas render mode.
 */
export default function NativeLaunchModal({ game, onClose }) {
  const navigate = useNavigate();
  const { isAdmin, user } = useAuth();
  const initialPreset = getNativePreset(readStoredNativePresetId(user?.userId || user?.id));
  const [resolution, setResolution] = useState(initialPreset.resolution);
  const [gameFps, setGameFps] = useState(initialPreset.gameFps);
  const [bitrateMbps, setBitrateMbps] = useState(initialPreset.bitrateMbps);
  const [renderMode, setRenderMode] = useState(initialRenderMode);
  const [skipSplash, setSkipSplash] = useState(true);
  const [starting, setStarting] = useState(false);
  const [startProgressNote, setStartProgressNote] = useState('');

  useEffect(() => {
    if (!starting) { setStartProgressNote(''); return undefined; }
    let active = true;
    const startedAt = Date.now();
    const check = async () => {
      try {
        const st = await api.get('/native/status');
        if (!active) return;
        const ri = st?.runtimeImage?.status;
        if (ri === 'building' || ri === 'pulling') {
          setStartProgressNote(
            ri === 'pulling'
              ? 'Downloading native game runtime image on server… This one-time step can take a few minutes; keep this window open.'
              : 'Building native game runtime image on server… First build after setup or updates can take several minutes. Keep this window open — this is normal.'
          );
          return;
        }
      } catch { /* status poll best-effort */ }
      if (active) {
        setStartProgressNote(Date.now() - startedAt > 8000
          ? 'Starting native game container (large runtime build may be finishing)… keep this window open.'
          : '');
      }
    };
    check();
    const timer = setInterval(check, 4000);
    return () => { active = false; clearInterval(timer); };
  }, [starting]);
  const [error, setError] = useState(null);
  const [conflictId, setConflictId] = useState(null);
  const [capPanel, setCapPanel] = useState(null);
  const [stoppingCapId, setStoppingCapId] = useState(null);

  useEffect(() => {
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [onClose]);

  const applyMobilePreset = () => {
    setResolution('1280x720');
    setGameFps(30);
    setBitrateMbps(6);
    if (supportsDirectCanvas) setRenderMode('canvas');
  };

  const goToSession = (sessionId, mode = renderMode) => {
    const matched = matchNativePreset({ resolution, gameFps, bitrateMbps });
    if (matched) writeStoredNativePresetId(user?.userId || user?.id, matched.id);
    try { localStorage.setItem('vnm-native-render-mode', mode); } catch { /* ignore */ }
    onClose();
    navigate(`/play-native/${game.id}?session=${encodeURIComponent(sessionId)}&rm=${encodeURIComponent(mode)}`);
  };

  const loadOwnActiveSessions = async () => {
    const data = await api.get('/native/sessions');
    return (data.items || []).filter((s) => s.status !== 'stopped' && s.status !== 'exited' && s.status !== 'error');
  };

  const refreshUserCap = async () => {
    try {
      const sessions = await loadOwnActiveSessions();
      setCapPanel({ kind: 'user', sessions });
    } catch { /* keep previous list */ }
  };

  const handleStopCapSession = async (sessionId) => {
    if (stoppingCapId) return;
    setStoppingCapId(sessionId);
    try {
      await api.post(`/native/sessions/${sessionId}/stop`);
      await refreshUserCap();
    } catch (err) {
      setError(err.message || 'Failed to stop session.');
    } finally {
      setStoppingCapId(null);
    }
  };

  const handleStart = async () => {
    if (starting) return;
    setStarting(true);
    setError(null);
    setConflictId(null);
    setCapPanel(null);
    try {
      const created = await api.post('/native/sessions', {
        gameId: game.id,
        resolution,
        gameFps,
        bitrateMbps,
        skipSplash,
      });
      goToSession(created.id, renderMode);
    } catch (err) {
      if (err.status === 409 && (err.existingSessionId || err.code === 'SESSION_ALREADY_RUNNING')) {
        setConflictId(err.existingSessionId || null);
      } else if (err.code === 'USER_SESSION_LIMIT') {
        try {
          const sessions = await loadOwnActiveSessions();
          setCapPanel({ kind: 'user', sessions });
        } catch {
          setCapPanel({ kind: 'user', sessions: [] });
        }
      } else if (err.code === 'GLOBAL_SESSION_LIMIT') {
        setCapPanel({ kind: 'global', sessions: [] });
      } else {
        setError(err.message || 'Failed to start native session.');
      }
      setStarting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Native stream options"
      data-testid="native-launch-modal"
    >
      <div
        className="w-full max-w-lg bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 p-6 space-y-5 max-h-[92dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-xl font-bold text-gray-900 dark:text-white">Native Stream</h3>
            <p className="text-sm text-gray-600 dark:text-gray-300 mt-0.5">Runs the Linux build on the server GPU and streams it to your browser.</p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close native stream options"
            className="w-8 h-8 flex items-center justify-center rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            ✕
          </button>
        </div>

        {game.nativeStreamWarning && (
          <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300">
            Preflight detected Windows-only native plugins or unverified native compatibility. The game may not behave identically to its Windows build.
          </div>
        )}

        {game.enabledPatchCount > 0 && (
          <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300" data-testid="native-patch-info">
            Applies {game.enabledPatchCount} enabled patch{game.enabledPatchCount === 1 ? '' : 'es'} in an isolated per-session overlay — original game files are never modified.
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={applyMobilePreset}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/25 border border-indigo-500/30 transition-colors"
          >
            📱 Mobile preset (720p · 30 fps · 6 Mbps)
          </button>
          <span className="text-xs text-gray-500 dark:text-gray-400">Online connection required</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="space-y-1.5 block">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Resolution</span>
            <select
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              aria-label="Native resolution"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 cursor-pointer"
            >
              <option value="1920x1080">1080p (1920×1080)</option>
              <option value="1280x720">720p (1280×720)</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Game FPS cap</span>
            <select
              value={gameFps}
              onChange={(e) => setGameFps(Number(e.target.value))}
              aria-label="Native game FPS"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 cursor-pointer"
            >
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Bitrate</span>
            <select
              value={bitrateMbps}
              onChange={(e) => setBitrateMbps(Number(e.target.value))}
              aria-label="Native bitrate"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 cursor-pointer"
            >
              <option value={4}>4 Mbps</option>
              <option value={6}>6 Mbps</option>
              <option value={12}>12 Mbps</option>
              <option value={20}>20 Mbps</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Render mode</span>
            <select
              value={renderMode}
              onChange={(e) => setRenderMode(e.target.value)}
              aria-label="Native render mode"
              className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 cursor-pointer"
            >
              <option value="canvas" disabled={!supportsDirectCanvas}>Canvas — low latency (default)</option>
              <option value="video">Video — compatibility fallback</option>
            </select>
          </label>
        </div>

        {renderMode === 'canvas' && !supportsDirectCanvas && (
          <p className="text-xs text-amber-600 dark:text-amber-400">Canvas direct rendering requires HTTPS or localhost; this session will use Video mode.</p>
        )}

        <label className="flex items-center gap-2.5 text-sm text-gray-700 dark:text-gray-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={skipSplash}
            onChange={(e) => setSkipSplash(e.target.checked)}
            className="w-4 h-4 accent-blue-500 cursor-pointer"
          />
          Skip splash screen (Ren'Py splashscreen label only)
        </label>

        <div className="rounded-lg bg-gray-100 dark:bg-gray-800/70 px-3.5 py-2.5 text-xs font-mono text-gray-700 dark:text-gray-300" data-testid="native-plan-summary">
          Plan: {resolution.replace('x', '×')} · {gameFps} fps · {bitrateMbps} Mbps · {renderMode === 'canvas' && supportsDirectCanvas ? 'canvas' : 'video'}
        </div>

        <p className="text-xs text-gray-500 dark:text-gray-400">
          Native saves live on the server per user and are separate from browser web-build saves. Leaving this page keeps the session running until you end it or it idles out.
        </p>

        {conflictId !== null && (
          <div className="rounded-lg bg-blue-500/10 border border-blue-500/30 p-3.5 space-y-2.5" data-testid="native-conflict-panel">
            <p className="text-sm font-medium text-blue-700 dark:text-blue-300">This game already has a running native session for your account.</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => goToSession(conflictId, renderMode)}
                className="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold transition-colors"
              >
                Resume running session
              </button>
              <button
                type="button"
                onClick={() => setConflictId(null)}
                className="px-3 py-2 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-xs font-medium"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {capPanel?.kind === 'user' && (
          <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-3.5 space-y-3" data-testid="native-cap-user-panel">
            <div className="space-y-1">
              <p className="text-sm font-medium text-amber-700 dark:text-amber-300">Your account has reached its concurrent native session limit.</p>
              <p className="text-xs text-amber-700/80 dark:text-amber-300/80">Stop one of your running native sessions below, then press Start again.</p>
            </div>
            {capPanel.sessions.length === 0 ? (
              <p className="text-xs text-gray-600 dark:text-gray-300">No active sessions found — they may have just exited. Try Start again.</p>
            ) : (
              <ul className="space-y-2">
                {capPanel.sessions.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-2 rounded-lg bg-white/70 dark:bg-gray-900/60 px-3 py-2 text-xs">
                    <span className="text-gray-800 dark:text-gray-200 truncate">
                      {s.gameId === game.id ? (game.title || 'This game') : `Game ${String(s.gameId).slice(0, 8)}…`} · {s.status}
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => goToSession(s.id, renderMode)}
                        className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium"
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        disabled={stoppingCapId === s.id}
                        onClick={() => handleStopCapSession(s.id)}
                        className="px-2.5 py-1 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded text-xs font-medium"
                      >
                        {stoppingCapId === s.id ? 'Stopping…' : 'Stop'}
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {capPanel?.kind === 'global' && (
          <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-3.5 space-y-3" data-testid="native-cap-global-panel">
            <p className="text-sm font-medium text-amber-700 dark:text-amber-300">Server native streaming capacity is full right now.</p>
            <p className="text-xs text-amber-700/80 dark:text-amber-300/80">Try again later, or ask an administrator to free a running native session.</p>
            {isAdmin && (
              <button
                type="button"
                onClick={() => { onClose(); navigate('/admin/native'); }}
                className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold"
              >
                Manage native sessions
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/25 px-3.5 py-2.5 text-sm text-red-700 dark:text-red-400">
            {error}
          </div>
        )}

        {starting && startProgressNote && (
          <p className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-500/30 rounded-lg px-3 py-2" data-testid="native-start-progress">
            {startProgressNote}
          </p>
        )}

        <div className="flex justify-end gap-3 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white rounded-lg text-sm font-medium transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleStart}
            disabled={starting}
            className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800 text-white rounded-lg text-sm font-semibold transition-colors"
            data-testid="native-start-btn"
          >
            {starting ? 'Starting…' : '▶ Start Native Stream'}
          </button>
        </div>
      </div>
    </div>
  );
}
