import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';
import NativePlayer from '../components/NativePlayer';
import ConfirmModal from '../components/ConfirmModal';

const supportsDirectCanvas = typeof window !== 'undefined' && typeof window.MediaStreamTrackProcessor !== 'undefined';

function initialMode(searchParams) {
  const rm = searchParams.get('rm');
  if (rm === 'video' || (rm === 'canvas' && supportsDirectCanvas)) return rm;
  try {
    const saved = localStorage.getItem('vnm-native-render-mode');
    if (saved === 'video') return 'video';
  } catch { /* ignore */ }
  return supportsDirectCanvas ? 'canvas' : 'video';
}

export default function NativePlayerPage() {
  const { gameId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { isOffline } = useAuth();

  const [session, setSession] = useState(null);
  const [loadingSession, setLoadingSession] = useState(true);
  const [renderMode, setRenderMode] = useState(() => initialMode(searchParams));
  const [gameFps, setGameFps] = useState(30);
  const [muted, setMuted] = useState(false);
  const [cursorOverlay, setCursorOverlay] = useState(true);
  const [statsVisible, setStatsVisible] = useState(false);
  const [stats, setStats] = useState(null);
  const [connState, setConnState] = useState('booting');
  const [runtimeImageStatus, setRuntimeImageStatus] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [stopped, setStopped] = useState(false);
  const [endReason, setEndReason] = useState(null);
  const [nativeAllowed, setNativeAllowed] = useState(true);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [gameTitle, setGameTitle] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [barVisible, setBarVisible] = useState(true);
  const [launchingDefault, setLaunchingDefault] = useState(false);

  const containerRef = useRef(null);
  const playerRef = useRef(null);
  const idleBarTimer = useRef(null);
  const sidParam = searchParams.get('session');

  useEffect(() => {
    try { localStorage.setItem('vnm-native-render-mode', renderMode); } catch { /* ignore */ }
  }, [renderMode]);

  // Fetch game title for header (best effort).
  useEffect(() => {
    let active = true;
    api.get(`/library/${gameId}`).then((g) => {
      if (active) setGameTitle(g.vndbTitle || g.extractedTitle || '');
    }).catch(() => {});
    return () => { active = false; };
  }, [gameId]);

  // Check whether this account may use native streaming (disallow direct-URL bypass).
  useEffect(() => {
    if (isOffline) return undefined;
    let active = true;
    api.get('/native/status').then((d) => {
      if (active && d?.nativeAllowed === false) setNativeAllowed(false);
    }).catch(() => {});
    return () => { active = false; };
  }, [isOffline]);

  // Resolve session: query param -> own active session for game.
  useEffect(() => {
    if (isOffline) { setLoadingSession(false); return; }
    let active = true;
    setLoadingSession(true);
    (async () => {
      // Retry transient gateway/network failures so an API container restart
      // doesn't dump a running session into the "No running native session" card.
      const getWithRetry = async (path) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await api.get(path);
          } catch (err) {
            const transient = !err.status || err.status === 502 || err.status === 503 || err.status === 504;
            if (!transient || attempt >= 8 || !active) throw err;
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
        }
      };
      try {
        if (sidParam) {
          const s = await getWithRetry(`/native/sessions/${sidParam}`);
          if (!active) return;
          setSession(s);
          setGameFps(s.gameFps || 30);
          if (s.status === 'stopped') {
            if (s.stopReason === 'admin') setEndReason('admin');
            else if (s.stopReason === 'idle') setEndReason('idle');
            else setStopped(true);
          } else if (s.status === 'exited') setStopped(true);
        } else {
          const { items } = await getWithRetry('/native/sessions');
          if (!active) return;
          const match = (items || []).find((s) => s.gameId === gameId && s.status !== 'stopped' && s.status !== 'exited');
          if (match) {
            setSession(match);
            setGameFps(match.gameFps || 30);
            setSearchParams({ session: match.id }, { replace: true });
          }
        }
      } catch (err) {
        if (!active) return;
        if (err.code === 'NATIVE_STREAMING_DISABLED' || err.status === 403) setNativeAllowed(false);
        else setErrorMsg(err.message || 'Could not load native session.');
      } finally {
        if (active) setLoadingSession(false);
      }
    })();
    return () => { active = false; };
  }, [gameId, sidParam, isOffline, setSearchParams]);

  // Fullscreen tracking & auto-hiding top bar.
  useEffect(() => {
    const onFs = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (!fs) setBarVisible(true);
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Surface live runtime image build/pull status during boot so slow first builds
  // show a clear reason instead of an opaque Starting spinner.
  useEffect(() => {
    if (connState !== 'booting') { setRuntimeImageStatus(null); return undefined; }
    let cancelled = false;
    const check = async () => {
      try {
        const st = await api.get('/native/status');
        if (!cancelled) setRuntimeImageStatus(st.runtimeImage?.status || null);
      } catch { /* best-effort */ }
    };
    check();
    const timer = setInterval(check, 4000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [connState]);

  const pokeBar = useCallback(() => {
    setBarVisible(true);
    clearTimeout(idleBarTimer.current);
    idleBarTimer.current = setTimeout(() => {
      if (document.fullscreenElement) setBarVisible(false);
    }, 3000);
  }, []);

  useEffect(() => () => clearTimeout(idleBarTimer.current), []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (containerRef.current?.requestFullscreen) await containerRef.current.requestFullscreen();
      else setErrorMsg('Fullscreen API is not supported by this browser (iOS Safari hides it).');
    } catch (err) {
      setErrorMsg(`Fullscreen failed: ${err.message || err}`);
    }
  };

  // Reconcile session lifecycle with the UI. Normal game quit and self-stops return
  // straight to Library; admin kicks, idle reaps, and device takeovers show explicit
  // reason screens so the user never gets a mysterious disconnect.
  useEffect(() => {
    if (!session || !nativeAllowed) return;
    if (stopped || session.status === 'exited') {
      navigate('/', { replace: true });
      return;
    }
    if (isOffline) return undefined;
    let cancelled = false;
    const checkStatus = async () => {
      try {
        const s = await api.get(`/native/sessions/${session.id}`);
        if (cancelled) return;
        if (s.status === 'stopped') {
          if (s.stopReason === 'admin') setEndReason('admin');
          else if (s.stopReason === 'idle') setEndReason('idle');
          else navigate('/', { replace: true });
        } else if (s.status === 'exited') {
          navigate('/', { replace: true });
        }
      } catch (err) {
        if (!cancelled && err.status === 404) navigate('/', { replace: true });
        if (!cancelled && err.code === 'NATIVE_STREAMING_DISABLED') setNativeAllowed(false);
      }
    };
    const timer = setInterval(checkStatus, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [session?.id, session?.status, stopped, nativeAllowed, isOffline, navigate]);

  const handleSessionEnded = useCallback((reason) => {
    if (!reason || reason === 'user') {
      navigate('/', { replace: true });
      return;
    }
    setEndReason(reason);
  }, [navigate]);

  const handleEndSession = () => {
    if (!session) return;
    setShowEndConfirm(true);
  };

  // Fire-and-forget stop in the background and go straight back to Library.
  const confirmEndSession = () => {
    const sid = session?.id;
    setShowEndConfirm(false);
    if (sid) {
      (async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try { await api.post(`/native/sessions/${sid}/stop`); return; } catch { /* retry */ }
          await new Promise((r) => setTimeout(r, 2000));
        }
      })();
    }
    navigate('/', { replace: true });
  };

  const handleStartDefault = async () => {
    if (launchingDefault) return;
    setLaunchingDefault(true);
    setErrorMsg(null);
    try {
      const created = await api.post('/native/sessions', { gameId });
      setStopped(false);
      setEndReason(null);
      setSession(created);
      setGameFps(created.gameFps || 30);
      setSearchParams({ session: created.id }, { replace: true });
    } catch (err) {
      if (err.code === 'NATIVE_STREAMING_DISABLED' || err.status === 403) {
        setNativeAllowed(false);
      } else if (err.status === 409 && err.existingSessionId) {
        setStopped(false);
        setSearchParams({ session: err.existingSessionId }, { replace: true });
      } else {
        setErrorMsg(err.message || 'Failed to start native session.');
      }
    } finally {
      setLaunchingDefault(false);
    }
  };

  // Native streaming cannot run from the offline web shell. If useAuth fell back
  // to cached offline credentials because the API was unreachable during mount,
  // keep probing server health and reload once it responds (re-authenticating).
  useEffect(() => {
    if (!isOffline) return undefined;
    let cancelled = false;
    const probe = async () => {
      try {
        const res = await fetch('/api/v1/health', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (res.ok && !cancelled) window.location.reload();
      } catch { /* server still unreachable */ }
    };
    probe();
    const t = setInterval(probe, 3000);
    return () => { cancelled = true; clearInterval(t); };
  }, [isOffline]);

  if (isOffline) {
    return (
      <div className="fixed inset-0 z-40 bg-gray-950 text-white flex items-center justify-center p-6">
        <div className="max-w-md text-center space-y-4">
          <h2 className="text-xl font-bold">Native streaming requires a server connection</h2>
          <p className="text-sm text-gray-400">Server is currently unreachable (it may be restarting). Reconnecting automatically…</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => window.location.reload()} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-semibold">Retry now</button>
            <button onClick={() => navigate('/')} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm font-semibold">Back to Library</button>
          </div>
        </div>
      </div>
    );
  }

  if (loadingSession) {
    return (
      <div className="fixed inset-0 z-40 bg-black text-white flex items-center justify-center">
        <div className="flex items-center gap-3 text-sm text-gray-300">
          <span className="w-5 h-5 rounded-full border-2 border-blue-500 border-t-transparent animate-spin" />
          Loading native session…
        </div>
      </div>
    );
  }

  const showPlayer = session && !stopped && nativeAllowed && !endReason && session.status !== 'stopped' && session.status !== 'exited';

  const endCopy = {
    takeover: {
      testId: 'native-takeover-card',
      title: 'Session opened on another device',
      body: 'This game is now streaming to another browser or device on your account. This screen has been disconnected; the game itself is still running on the server.',
    },
    admin: {
      testId: 'native-admin-ended-card',
      title: 'Ended by administrator',
      body: 'An administrator ended your native session on the server. Any unsaved progress since your last in-game save was not kept.',
    },
    idle: {
      testId: 'native-idle-ended-card',
      title: 'Ended after inactivity',
      body: 'This native session was idle longer than the server timeout and was stopped to free resources.',
    },
  }[endReason] || null;

  return (
    <div ref={containerRef} className="fixed inset-0 z-40 bg-black flex flex-col overflow-hidden" onMouseMove={pokeBar}>
      {/* Top bar */}
      <div
        className={`bg-black/85 backdrop-blur text-white px-3 py-2 flex items-center gap-2 flex-wrap border-b border-white/10 z-30 transition-transform duration-200 ${
          isFullscreen && !barVisible ? '-translate-y-full absolute top-0 inset-x-0' : 'relative'
        }`}
        onMouseMove={pokeBar}
      >
        <button
          onClick={() => navigate('/')}
          title="Return to library (session keeps running on the server)"
          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-medium"
        >
          ← Library
        </button>
        <span className="text-sm font-semibold truncate max-w-[200px] sm:max-w-xs" title={gameTitle}>
          Native: {gameTitle || gameId.slice(0, 8)}
        </span>

        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
          endReason || !nativeAllowed ? 'bg-gray-500/20 text-gray-300'
            : connState === 'connected' ? 'bg-emerald-500/20 text-emerald-300'
              : connState === 'disconnected' || connState === 'error' ? 'bg-red-500/20 text-red-300'
                : 'bg-amber-500/20 text-amber-300'
        }`} data-testid="native-conn-state">
          {!nativeAllowed ? '● Disabled' : endReason ? '● Ended'
            : connState === 'connected' ? '● Connected' : connState === 'disconnected' ? '● Disconnected' : connState === 'error' ? '● Error' : '◌ Starting…'}
        </span>

        <div className="flex-1" />

        <select
          value={renderMode}
          onChange={(e) => setRenderMode(e.target.value)}
          aria-label="Player render mode"
          className="px-2 py-1.5 rounded-lg bg-white/10 text-xs text-white border border-white/15 cursor-pointer [&>option]:bg-gray-900"
        >
          <option value="canvas" disabled={!supportsDirectCanvas}>Canvas</option>
          <option value="video">Video (fallback)</option>
        </select>

        <button
          onClick={() => setGameFps((f) => (f === 60 ? 30 : 60))}
          title="Toggle live game FPS cap (takes effect immediately)"
          className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs"
        >
          {gameFps} fps
        </button>

        <button
          onClick={() => setMuted((m) => !m)}
          className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs"
          title={muted ? 'Unmute audio' : 'Mute audio'}
        >
          {muted ? '🔇 Muted' : '🔊 Sound'}
        </button>

        <button
          onClick={() => setCursorOverlay((c) => !c)}
          className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs hidden sm:block"
          title="Toggle game cursor art overlay"
        >
          Cursor
        </button>

        <button
          onClick={() => setStatsVisible((s) => !s)}
          className={`px-2 py-1.5 rounded-lg text-xs ${statsVisible ? 'bg-blue-600 text-white' : 'bg-white/10 hover:bg-white/20'}`}
        >
          Stats
        </button>

        <button
          onClick={() => { setErrorMsg(null); playerRef.current?.reconnect(); }}
          className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs"
          title="Reconnect stream (keeps game container running)"
        >
          Reconnect
        </button>

        {document.fullscreenEnabled !== false && (
          <button onClick={toggleFullscreen} className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs">
            {isFullscreen ? 'Exit FS' : 'Fullscreen'}
          </button>
        )}

        <button
          onClick={handleEndSession}
          className="px-2.5 py-1.5 rounded-lg bg-red-600/80 hover:bg-red-500 text-xs font-semibold"
          title="Stop the native container and end this session"
          data-testid="native-end-session"
        >
          End session
        </button>
      </div>

      {/* Stage area */}
      <div className="relative flex-1 min-h-0 bg-black">
        {!nativeAllowed ? (
          <div className="w-full h-full flex items-center justify-center text-white p-6" data-testid="native-disabled-card">
            <div className="max-w-md text-center space-y-4 bg-gray-900/80 border border-white/10 rounded-2xl p-6">
              <h2 className="text-lg font-bold">Native streaming is disabled for your account</h2>
              <p className="text-sm text-gray-400">Your account does not have permission to stream native Linux games from the server.</p>
              <button onClick={() => navigate('/', { replace: true })} className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-sm font-semibold">Back to Library</button>
            </div>
          </div>
        ) : endCopy ? (
          <div className="w-full h-full flex items-center justify-center text-white p-6" data-testid={endCopy.testId}>
            <div className="max-w-md text-center space-y-4 bg-gray-900/90 border border-white/15 rounded-2xl p-6 shadow-xl">
              <h2 className="text-lg font-bold">{endCopy.title}</h2>
              <p className="text-sm text-gray-300 leading-relaxed">{endCopy.body}</p>
              <div className="flex justify-center gap-3 flex-wrap pt-1">
                <button
                  onClick={() => navigate('/', { replace: true })}
                  className={`px-4 py-2 rounded-lg text-sm font-semibold ${endReason === 'takeover' ? 'bg-white/10 hover:bg-white/20 text-white' : 'bg-blue-600 hover:bg-blue-500 text-white'}`}
                  data-testid="native-end-back-library"
                >
                  Back to Library
                </button>
                {endReason === 'takeover' && session && (
                  <button
                    onClick={() => { setErrorMsg(null); setStopped(false); setEndReason(null); }}
                    className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold"
                    data-testid="native-takeover-reconnect"
                  >
                    Resume on this device
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : showPlayer ? (
          <NativePlayer
            ref={playerRef}
            sessionId={session.id}
            renderMode={renderMode}
            gameFps={gameFps}
            muted={muted}
            cursorOverlay={cursorOverlay}
            onStatsChange={setStats}
            onStateChange={setConnState}
            onError={(msg) => setErrorMsg(msg)}
            onGameExit={() => navigate('/', { replace: true })}
            onSessionEnded={handleSessionEnded}
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-white p-6">
            <div className="max-w-md text-center space-y-4 bg-gray-900/80 border border-white/10 rounded-2xl p-6">
              <h2 className="text-lg font-bold">
                {stopped ? 'Native session stopped' : 'No running native session'}
              </h2>
              <p className="text-sm text-gray-400">Start the native Linux runtime on the server to stream this game.</p>
              {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}
              <div className="flex justify-center gap-3 flex-wrap">
                <button
                  onClick={handleStartDefault}
                  disabled={launchingDefault}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-semibold disabled:opacity-50"
                >
                  {launchingDefault ? 'Starting…' : 'Start with defaults (1080p · 30 fps · 12 Mbps)'}
                </button>
                <button onClick={() => navigate('/')} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm">Library</button>
              </div>
            </div>
          </div>
        )}

        {/* Status / error overlays */}
        {showPlayer && (connState === 'booting' || connState === 'connecting') && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/60">
            <div className="text-center text-white space-y-3">
              <div className="mx-auto w-8 h-8 rounded-full border-2 border-emerald-500 border-t-transparent animate-spin" />
              <p className="text-sm text-gray-200">
                {connState !== 'booting' ? 'Negotiating WebRTC stream…'
                  : runtimeImageStatus === 'building' ? 'Building native game runtime image on server (first build after setup/updates — can take several minutes)…'
                    : runtimeImageStatus === 'pulling' ? 'Downloading native game runtime image on server…'
                      : 'Starting native container on server…'}
              </p>
            </div>
          </div>
        )}

        {showPlayer && connState === 'disconnected' && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 bg-gray-900/95 border border-red-500/40 rounded-xl px-4 py-2.5 text-xs text-red-200 flex items-center gap-3">
            <span>Stream disconnected (session stays running on server).</span>
            <button onClick={() => { setErrorMsg(null); playerRef.current?.reconnect(); }} className="px-2.5 py-1 rounded-md bg-blue-600 hover:bg-blue-500 text-white font-semibold">Reconnect</button>
          </div>
        )}

        {showPlayer && errorMsg && (
          <div className="absolute bottom-3 left-3 right-3 sm:right-auto sm:max-w-lg z-20 bg-red-950/90 border border-red-500/40 rounded-xl px-4 py-3 text-xs text-red-200 flex items-start gap-3">
            <span className="flex-1">{errorMsg}</span>
            <button onClick={() => setErrorMsg(null)} className="text-red-300 hover:text-white" aria-label="Dismiss error">✕</button>
          </div>
        )}

        {statsVisible && stats && (
          <div className="pointer-events-none absolute bottom-3 left-3 bg-black/75 rounded-lg px-3 py-2 text-[11px] font-mono text-gray-200 space-y-0.5 border border-white/10" data-testid="native-stats">
            <div>video: {stats.fps ?? '—'} fps · {stats.mbps ?? '—'} Mbps · RTT {stats.rttMs ?? '—'} ms</div>
            <div>mode: {stats.mode} · ICE: {stats.iceLocalType || '?'}→{stats.iceRemoteType || '?'}</div>
            <div>server: {stats.hello ? `${stats.hello.encoder} · ${stats.hello.width}×${stats.hello.height} · GL ${stats.hello.glRenderer || '—'}` : '—'}</div>
          </div>
        )}
      </div>

      {showEndConfirm && (
        <ConfirmModal
          title="End native session?"
          message="Unsaved progress since your last in-game save will be lost. The game will close on the server and you will return to the library immediately."
          confirmLabel="End session"
          danger
          onConfirm={confirmEndSession}
          onCancel={() => setShowEndConfirm(false)}
        />
      )}

      {!isFullscreen && (
        <div className="bg-gray-950 text-gray-500 text-[11px] px-3 py-1.5 text-center border-t border-white/5">
          Native saves are stored per-user on this server and are separate from browser web saves. ← Library keeps the session running.
        </div>
      )}
    </div>
  );
}
