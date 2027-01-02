import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { useState, useRef, useEffect, useCallback } from 'react';
import api from '../hooks/useApi';
import useBuildStatus from '../hooks/useBuildStatus';
import PlayerChrome from '../components/PlayerChrome';
import BuildProgress from '../components/BuildProgress';
import useAuth from '../hooks/useAuth';
import SaveSyncToast from '../components/SaveSyncToast';
import { prepareGameCache } from '../utils/gameCache';
import { retainGameAccess } from '../utils/offlineGames';
import { offlineGame } from '../utils/offlineStore';

/**
 * Full in-browser game player page at `/play/:gameId`.
 *
 * On mount fetches the game detail and checks its buildStatus:
 *  - ready/stale → show game iframe (stale also shows a rebuild banner)
 *  - not_built   → show "Build Required" card
 *  - queued      → show queued spinner
 *  - building    → show live build log
 *  - failed      → show error with retry
 *
 * The iframe loads the game's `webBuildPath/index.html` served by nginx.
 * Fullscreen API is used for immersive play; the chrome bar hides and
 * reappears on hover/touch near the top edge.
 */
export default function Player() {
  const { gameId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const candidateId = searchParams.get('candidate');
  const { user, isOffline } = useAuth();
  const [candidate, setCandidate] = useState(null);
  const [candidateError, setCandidateError] = useState('');

  // Admin candidate test-play (?candidate=<uuid>): serves from candidate slot
  // without touching offline cache or active web build paths.
  useEffect(() => {
    if (!candidateId) { setCandidate(null); setCandidateError(''); return; }
    let active = true;
    setCandidate(null);
    setCandidateError('');
    api.get(`/library/${gameId}/candidates/${candidateId}`)
      .then(c => { if (active) setCandidate(c); })
      .catch(err => { if (active) setCandidateError(err.message || 'Candidate build could not be loaded.'); });
    return () => { active = false; };
  }, [gameId, candidateId]);
  const [saveStatus, setSaveStatus] = useState('Starting save sync…');
  const [saveNoticeId, setSaveNoticeId] = useState(0);
  const [issueNoticeId, setIssueNoticeId] = useState(0);
  const [cacheLaunch, setCacheLaunch] = useState(null);
  const [cacheWarning, setCacheWarning] = useState('');
  useEffect(() => {
    if (!cacheWarning) return;
    const timeout = setTimeout(() => setCacheWarning(''), 8000);
    return () => clearTimeout(timeout);
  }, [cacheWarning]);
  useEffect(() => {
    const notice = event => {
      if (event.data?.type === 'vnm-game-cache-warning' && event.data.gameId === gameId) setCacheWarning(event.data.message);
    };
    navigator.serviceWorker?.addEventListener('message', notice);
    return () => navigator.serviceWorker?.removeEventListener('message', notice);
  }, [gameId]);
  const {
    game,
    loading,
    buildState,
    jobId,
    triggerBuild,
    cancelBuild,
    retryBuild,
    markPlayable,
  } = useBuildStatus(gameId);
  // ---- iOS detection ----
  // iOS Safari does NOT support the Fullscreen API on non-<video> elements.
  // We detect it once so we can hide the fullscreen button and adjust UX.
  const isIOS = useRef(
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  ).current;

  // ---- Fullscreen ----
  const containerRef = useRef(null);
  const iframeRef = useRef(null);
  useEffect(() => {
    setSaveStatus('Starting save sync…');
    setSaveNoticeId(0);
    setIssueNoticeId(0);
    const listener = event => {
      if (event.origin === window.location.origin && event.source === iframeRef.current?.contentWindow &&
          event.data?.type === 'vnm-save-status' && typeof event.data.message === 'string') {
        setSaveStatus(event.data.message);
        if (event.data.saveUploaded === true) setSaveNoticeId(value => value + 1);
        if (Number.isSafeInteger(event.data.noticeId)) setIssueNoticeId(value => value + 1);
      }
    };
    window.addEventListener('message', listener);
    const timeout = setTimeout(() => setSaveStatus(value => value === 'Starting save sync…' ? 'Save sync unavailable — browser saves only' : value), 30000);
    return () => { window.removeEventListener('message', listener); clearTimeout(timeout); };
  }, [gameId]);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // ---- Chrome bar visibility (ref-based dedup) ----
  // We keep both a ref and state: the ref prevents redundant setState
  // calls during rapid touch events (timer churn), and the state drives
  // the React render when the value actually transitions.
  const chromeVisibleRef = useRef(true);
  const [chromeVisible, setChromeVisibleRaw] = useState(true);
  const hideTimerRef = useRef(null);

  const setChromeVisible = useCallback((val) => {
    if (chromeVisibleRef.current === val) return;
    chromeVisibleRef.current = val;
    setChromeVisibleRaw(val);
  }, []);

  // ---- Volume & mute ----
  const [volume, setVolume] = useState(80);
  const [muted, setMuted] = useState(false);
  const toggleMute = useCallback(() => setMuted((m) => !m), []);

  // Mute / unmute the Ren'Py game audio inside the iframe.
  // Emscripten (used by Ren'Py web builds) exposes its AudioContext at
  // well-known global paths.  We suspend/resume the context and also
  // mute any <audio>/<video> elements as a belt-and-suspenders fallback.
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const iframeWin = iframe.contentWindow;
    if (!iframeWin) return;

    try {
      // Collect all AudioContexts from known Emscripten / SDL2 locations
      const contexts = new Set();
      if (iframeWin.SDL2?.audioContext) contexts.add(iframeWin.SDL2.audioContext);
      if (iframeWin.SDL?.audioContext) contexts.add(iframeWin.SDL.audioContext);
      if (iframeWin.Module?.SDL2?.audioContext) contexts.add(iframeWin.Module.SDL2.audioContext);

      for (const ctx of contexts) {
        if (muted) ctx.suspend();
        else ctx.resume();
      }

      // Fallback: mute HTML media elements
      const doc = iframeWin.document;
      if (doc) {
        doc.querySelectorAll('audio, video').forEach((el) => {
          el.muted = muted;
        });
      }
    } catch {
      // Cross-origin or access error — silently ignore
    }
  }, [muted]);

  // ---- Force-play for stale builds ----
  const [forcePlay, setForcePlay] = useState(false);

  // ---- Portrait overlay dismiss (persisted in sessionStorage) ----
  // When iOS Safari kills a tab from memory pressure it reloads the URL,
  // resetting all React state.  Persisting the dismissal per-game in
  // sessionStorage prevents the "Rotate your device" overlay from
  // reappearing every time the tab recovers.
  const overlayStorageKey = `vnm-overlay-dismissed-${gameId}`;
  const [overlayDismissed, setOverlayDismissedRaw] = useState(
    () => sessionStorage.getItem(overlayStorageKey) === 'true'
  );

  const dismissOverlay = useCallback(() => {
    setOverlayDismissedRaw(true);
    try {
      sessionStorage.setItem(overlayStorageKey, 'true');
    } catch {
      // sessionStorage may be unavailable in some contexts; degrade gracefully
    }
  }, [overlayStorageKey]);

  // ---- Track portrait / landscape orientation for deferred loading ----
  // On iOS especially, mounting the game iframe while the portrait overlay
  // blocks interaction causes WebGL + Emscripten to consume memory/GPU in
  // the background, exceeding Safari's ~1.4 GB limit and crashing the tab.
  // We defer the iframe until the user dismisses the overlay or rotates.
  const [isPortrait, setIsPortrait] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(orientation: portrait)').matches
      : false
  );

  useEffect(() => {
    const mql = window.matchMedia('(orientation: portrait)');
    const handler = (e) => setIsPortrait(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  const title = game?.vndbTitle || game?.extractedTitle || 'Loading…';
  const isCandidateMode = Boolean(candidateId);
  const showIframe = isCandidateMode
    ? Boolean(candidate)
    : (buildState === 'ready' || (buildState === 'stale' && forcePlay));

  // Only mount the heavy game iframe when the portrait overlay is not blocking.
  // In landscape (isPortrait=false) the overlay is hidden via CSS, so render.
  // In portrait, wait until the user explicitly taps "Continue in portrait".
  // Desktop users are virtually always landscape, so this is transparent to them.
  const wantsIframe = showIframe && (overlayDismissed || !isPortrait);
  const launchKey = game ? `${game.id}:${candidateId || game.builtAt}:${candidate ? candidate.webBuildPath : game.webBuildPath}:${user?.userId}` : '';
  useEffect(() => {
    if (!wantsIframe || !game) return;
    if (isCandidateMode) {
      if (!candidate) return;
      setCacheWarning('');
      setCacheLaunch({ src: candidate.webBuildPath + '/index.html', key: launchKey });
      return;
    }
    let cancelled = false; setCacheWarning('');
    (async () => {
      try {
        const old = await offlineGame(game.id).catch(() => null);
        const onlineOnlyLane = game.activeWebOfflineSupported === false;
        const result = onlineOnlyLane
          ? { src: game.webBuildPath + '/index.html' }
          : ((isOffline || navigator.onLine === false) && old?.prepared && old.game.builtAt === game.builtAt
            ? { src: old.scope + 'index.html' } : await prepareGameCache(game));
        await retainGameAccess(game, user?.userId, result).catch(() => {});
        if (!cancelled) { setCacheLaunch({ ...result, key: launchKey }); setCacheWarning(result.warning || ''); }
      } catch { if (!cancelled) setCacheLaunch({ src: game.webBuildPath + '/index.html', key: launchKey }); }
    })();
    return () => { cancelled = true; };
  }, [wantsIframe, launchKey, isOffline, isCandidateMode, candidate]);
  const iframeReady = wantsIframe && cacheLaunch?.key === launchKey;
  // Candidate test-play must carry the candidate's own build identity to save-sync.js,
  // never the active build's builtAt (which would adopt the active save catalog).
  const iframeBuildVersion = isCandidateMode && candidate
    ? (candidate.builtAt || candidate.id)
    : (game?.builtAt || '');
  const iframeSaveDomain = isCandidateMode && candidate
    ? (candidate.saveDomain || `cand-${String(candidate.id).replace(/[^a-f0-9]/gi, '').toLowerCase().slice(0, 12).padEnd(12, '0')}`)
    : ((game?.activeWebLane === 'py2-pyapp' || game?.webBuildLane === 'py2-pyapp') ? 'py2' : 'default');

  // ------------------------------------------------------------------
  // Fullscreen helpers (disabled on iOS where the API is unsupported)
  // ------------------------------------------------------------------
  const enterFullscreen = useCallback(() => {
    if (isIOS) return; // Fullscreen API unsupported on iOS Safari
    const el = containerRef.current;
    if (!el) return;
    if (el.requestFullscreen) el.requestFullscreen();
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  }, [isIOS]);

  const exitFullscreen = useCallback(() => {
    if (isIOS) return;
    if (document.exitFullscreen) document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  }, [isIOS]);

  const toggleFullscreen = useCallback(() => {
    if (isIOS) return;
    if (isFullscreen) exitFullscreen();
    else enterFullscreen();
  }, [isIOS, isFullscreen, enterFullscreen, exitFullscreen]);

  // Track fullscreen state changes (escape key, etc.)
  useEffect(() => {
    if (isIOS) return; // No fullscreen events on iOS
    function onChange() {
      const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFullscreen(fs);
      if (!fs) setChromeVisible(true);
    }
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, [isIOS, setChromeVisible]);

  // ------------------------------------------------------------------
  // Auto-hide chrome bar.
  //
  // Desktop: hides in fullscreen only; mousemove near top edge reveals.
  //
  // iOS: the PlayerChrome renders as a minimal floating pill instead
  // of a full bar.  We auto-fade it after 3 seconds to maximise the
  // gameplay viewport.  Because iframe touch events never bubble to
  // the parent window, an invisible touch-reveal zone (<div>) is
  // rendered above the iframe in the top-left corner (see JSX below)
  // so the user can tap to re-show the pill.
  //
  // Touch zone expanded to 44px (Apple HIG minimum) and includes
  // touchstart for tap detection (touchmove alone misses quick taps).
  //
  // All listeners use { passive: true } so iOS Safari's compositor
  // thread is never blocked waiting for a potential preventDefault().
  // ------------------------------------------------------------------
  const shouldAutoHideChrome = isFullscreen || isIOS;

  useEffect(() => {
    if (!shouldAutoHideChrome) {
      setChromeVisible(true);
      return;
    }
    setChromeVisible(false);

    const TOUCH_ZONE = 44; // px — Apple HIG minimum tap target

    function onInteraction(e) {
      const y = e.touches ? e.touches[0]?.clientY ?? 999 : e.clientY;
      if (y <= TOUCH_ZONE) {
        setChromeVisible(true);
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = setTimeout(() => setChromeVisible(false), 3000);
      }
    }

    window.addEventListener('mousemove', onInteraction, { passive: true });
    window.addEventListener('touchmove', onInteraction, { passive: true });
    window.addEventListener('touchstart', onInteraction, { passive: true });
    return () => {
      window.removeEventListener('mousemove', onInteraction);
      window.removeEventListener('touchmove', onInteraction);
      window.removeEventListener('touchstart', onInteraction);
      clearTimeout(hideTimerRef.current);
    };
  }, [shouldAutoHideChrome, setChromeVisible]);

  // ------------------------------------------------------------------
  // Loading / error states
  // ------------------------------------------------------------------
  if (loading) {
    return (
      <div className="fixed inset-0 bg-gray-900 flex items-center justify-center z-50">
        <div className="w-10 h-10 border-4 border-gray-600 border-t-blue-400 rounded-full animate-spin" />
      </div>
    );
  }

  if (!game) {
    return (
      <div className="fixed inset-0 bg-gray-900 flex items-center justify-center z-50 text-center px-6">
        <div className="bg-gray-800 rounded-xl p-8 max-w-sm w-full">
          <h2 className="text-xl font-bold text-red-400 mb-2">Game Not Found</h2>
          <p className="text-gray-400 mb-4">
            Could not load game details for this ID.
          </p>
          <a
            href="/"
            className="inline-block px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white font-medium rounded-lg transition-colors"
          >
            ← Back to Library
          </a>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------
  return (
    <div
      ref={containerRef}
      className="fixed inset-0 bg-black flex flex-col z-50 pb-[env(safe-area-inset-bottom)]"
    >
      {/* Chrome bar — full bar on desktop, floating pill on iOS */}
      <PlayerChrome
        title={title}
        isIOS={isIOS}
        isFullscreen={isFullscreen}
        visible={chromeVisible}
        volume={volume}
        muted={muted}
        onVolumeChange={setVolume}
        onToggleMute={toggleMute}
        onToggleFullscreen={toggleFullscreen}
        showFullscreenButton={!isIOS}
      />

      {/* iOS touch-reveal zone — an invisible tap target in the top-left
          corner that sits above the game iframe.  Tapping here re-shows
          the floating "← Library" pill for 3 seconds.  Sized to 64×64px
          (well above the 44px Apple HIG minimum) and offset by safe-area
          insets so it aligns with the pill's position. */}
      {isIOS && !chromeVisible && (
        <div
          className="fixed top-0 left-0 z-[55] w-16 h-16"
          style={{
            paddingTop: 'env(safe-area-inset-top)',
            paddingLeft: 'env(safe-area-inset-left)',
          }}
          onTouchStart={() => {
            setChromeVisible(true);
            clearTimeout(hideTimerRef.current);
            hideTimerRef.current = setTimeout(() => setChromeVisible(false), 3000);
          }}
          aria-hidden="true"
        />
      )}

      {/* Dismissible landscape orientation hint for portrait mobile.
          Shown only until the user taps "Continue anyway".
          Uses Tailwind portrait:/landscape: variants.
          The wiggle keyframe is defined in index.css.
          Dismissal is persisted in sessionStorage so it never returns
          after an iOS memory-pressure page reload. */}
      {!overlayDismissed && (
        <div className="hidden portrait:flex landscape:!hidden fixed inset-0 z-[60] bg-gray-900/95 items-center justify-center text-center px-6">
          <div className="space-y-4">
            <svg
              className="w-12 h-12 text-gray-400 mx-auto animate-[wiggle_1.5s_ease-in-out_infinite]"
              fill="none"
              viewBox="0 0 24 24"
              strokeWidth={1.5}
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M10.5 1.5H8.25A2.25 2.25 0 0 0 6 3.75v16.5a2.25 2.25 0 0 0 2.25 2.25h7.5A2.25 2.25 0 0 0 18 20.25V3.75a2.25 2.25 0 0 0-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3"
              />
            </svg>
            <p className="text-gray-300 font-medium">
              Rotate your device for the best experience
            </p>
            <button
              onClick={dismissOverlay}
              className="mt-2 px-5 py-2.5 bg-gray-700 hover:bg-gray-600 active:bg-gray-500 text-gray-200 text-sm font-medium rounded-lg transition-colors min-h-[44px]"
            >
              Continue in portrait
            </button>
          </div>
        </div>
      )}

      {/* Main content area */}
      <div className="flex-1 relative overflow-hidden">
        {iframeReady ? (
          <>
            <iframe
              ref={iframeRef}
              src={`${cacheLaunch.src}${cacheLaunch.src.includes('?') ? '&' : '?'}vnmGame=${encodeURIComponent(gameId)}&vnmUser=${encodeURIComponent(user?.userId || '')}&vnmBuild=${encodeURIComponent(iframeBuildVersion)}&vnmSaveDomain=${encodeURIComponent(iframeSaveDomain)}&vnmBridge=${__SAVE_SYNC_VERSION__}`}
              title={title}
              sandbox="allow-scripts allow-same-origin allow-popups allow-forms allow-downloads"
              allow="autoplay; fullscreen"
              className="absolute inset-0 w-full h-full border-0"
            />
            <SaveSyncToast key={gameId} message={saveStatus} saveNoticeId={saveNoticeId} noticeId={issueNoticeId} />
            {isCandidateMode && candidate && (
              <div
                data-testid="candidate-test-banner"
                className="absolute z-40 top-2 left-1/2 -translate-x-1/2 flex flex-col items-center gap-1 rounded-lg bg-blue-950/95 border border-blue-400/40 text-blue-100 px-3 py-2 text-xs shadow-lg max-w-[95vw]"
              >
                <div className="flex items-center gap-3">
                  <span>Testing candidate build · SDK {candidate.hostSdkVersion || candidate.sdkTarget || 'unknown'}</span>
                  <button
                    type="button"
                    onClick={() => navigate(`/play/${gameId}`)}
                    className="font-semibold underline hover:text-white"
                  >
                    Exit to active build
                  </button>
                </div>
                <p data-testid="candidate-save-notice" className="m-0 text-[11px] text-amber-200/90 text-center">Game saves from Test Play will not carry over on promotion (isolated Test Play save sandbox).</p>
              </div>
            )}
            {cacheWarning && <div role="status" aria-label="Game download notice" className="absolute z-40 top-16 left-4 right-4 sm:left-auto sm:max-w-md rounded-lg bg-amber-950/95 text-amber-100 p-3 text-sm flex items-start gap-3 shadow-lg">
              <span>{cacheWarning}</span><button aria-label="Dismiss storage notice" className="shrink-0 min-w-[44px] min-h-[44px] rounded-lg hover:bg-amber-900 focus-visible:ring-2 focus-visible:ring-amber-300" onClick={() => setCacheWarning('')}>×</button>
            </div>}
          </>
        ) : showIframe || (isCandidateMode && !candidateError) ? (
          /* Game is built & ready but the portrait overlay is still blocking
             (or candidate metadata is still loading). */
          <div className="absolute inset-0 flex items-center justify-center bg-black">
            <div className="w-10 h-10 border-4 border-gray-600 border-t-blue-400 rounded-full animate-spin" />
          </div>
        ) : isCandidateMode && candidateError ? (
          <div className="absolute inset-0 flex items-center justify-center bg-gray-900 text-center px-6">
            <div className="bg-gray-800 rounded-xl p-6 max-w-md">
              <h2 className="text-lg font-bold text-amber-400 mb-2">Candidate Build Unavailable</h2>
              <p className="text-gray-300 text-sm mb-5" data-testid="candidate-error">{candidateError}</p>
              <button
                type="button"
                onClick={() => setSearchParams({})}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg"
              >
                Play active web build instead
              </button>
            </div>
          </div>
        ) : (
          <BuildProgress
            gameId={gameId}
            buildState={buildState}
            gameTitle={title}
            jobId={jobId}
            onBuild={triggerBuild}
            onCancel={cancelBuild}
            onRetry={retryBuild}
            onPlayAnyway={() => setForcePlay(true)}
            onMarkPlayable={markPlayable}
          />
        )}
      </div>
    </div>
  );
}
