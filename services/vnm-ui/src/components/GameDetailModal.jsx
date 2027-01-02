import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import CompressionOptions from './CompressionOptions';
import GameSdkStatus from './GameSdkStatus';
import { laneDefaultForEngineVersion, laneBadgeInfo, defaultPromoteOnPass, monkeypatchBlocksAuto, failedBuildRouteLabel, isGameNewerThanHost, py3HostPreview } from '../lib/lanes';
import WebPreflight from './WebPreflight';
import ScreenshotLightbox from './ScreenshotLightbox';
import MetadataEditModal from './MetadataEditModal';
import SaveHistoryModal from './SaveHistoryModal';
import PatchManagerModal from './PatchManagerModal';
import NativeLaunchModal from './NativeLaunchModal';
import LaunchModeSelect from './LaunchModeSelect';
import BuildStatusSection from './BuildStatusSection';
import { effectiveLaunchMode, hasPresentWebArtifact, isNativeOnlyGame, MODE_BADGES } from '../lib/launchMode';
import {
  formatRating,
  formatDate,
  formatLength,
  getRatingColor,
  getBuildStatusBadge,
  getMetadataSourceBadge,
  generateGradient,
} from '../lib/utils';

/**
 * Full-screen modal overlay showing complete game details.
 * Fetches fresh game data on open and provides action buttons.
 *
 * @param {{ gameId: string, onClose: () => void, onDeleted?: () => void, onHide?: (game: object) => void, onFavorite?: (game: object) => void, onTagClick?: (tagName: string) => void }} props
 */
export default function GameDetailModal({ gameId, onClose, onDeleted, onHide, onFavorite, onPublish, onUnpublish, onTagClick, isAdmin = true, r2Mode = false }) {
  const navigate = useNavigate();
  const [game, setGame] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showSpoilerTags, setShowSpoilerTags] = useState(false);
  const [showTagInput, setShowTagInput] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState(null);
  const [buildTriggered, setBuildTriggered] = useState(false);
  const [buildSubmitting, setBuildSubmitting] = useState(false);
  const buildSubmittingRef = useRef(false); // synchronous re-entrancy lock (state updates lag a same-tick double-click)
  const [buildError, setBuildError] = useState(null); // { message, code } — inline in Build Options, never modal load error
  const [buildLabel, setBuildLabel] = useState(''); // optional short label snapshotted onto the resulting build record
  useEffect(() => {
    if (!['queued', 'building'].includes(game?.buildStatus)) return;
    let active = true, timer;
    const controller = new AbortController();
    async function poll() {
      try {
        const data = await api.get(`/library/${gameId}`, { signal: controller.signal });
        if (!active) return;
        setGame(data);
        if (!['queued', 'building'].includes(data.buildStatus)) { setBuildTriggered(false); return; }
      } catch { /* Keep the last known state while reconnecting. */ }
      if (active) timer = setTimeout(poll, 2000);
    }
    timer = setTimeout(() => { poll().catch(() => {}); }, 2000);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [gameId, game?.buildStatus]);
  const [refreshTriggered, setRefreshTriggered] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showSaveHistory, setShowSaveHistory] = useState(false);
  const [showPatches, setShowPatches] = useState(false);
  const [showNativeLaunch, setShowNativeLaunch] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [modeError, setModeError] = useState(null);
  const [compression, setCompression] = useState(null);
  const [nativeStatus, setNativeStatus] = useState(null);
  const [activeNativeSession, setActiveNativeSession] = useState(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showBuildOptions, setShowBuildOptions] = useState(false);
  const [buildOptions, setBuildOptions] = useState({ compressAssets: true, forceRecompress: false, slot: 'auto', usePatches: true, ready: false });
  const [legacyImageLookupMode, setLegacyImageLookupMode] = useState('auto');
  const [lookupModalTarget, setLookupModalTarget] = useState(null);
  const [lookupScanTick, setLookupScanTick] = useState(0);
  const confirmActiveRecipeRef = useRef(false);
  const [lanePreviewSdk, setLanePreviewSdk] = useState(null);
  const [buildPreflightData, setBuildPreflightData] = useState(null);
  const [laneOverride, setLaneOverride] = useState('');
  const [py3HostOverride, setPy3HostOverride] = useState('');
  const [promoteOnPassDraft, setPromoteOnPassDraft] = useState(true);
  const [promoteOnPassTouched, setPromoteOnPassTouched] = useState(false);
  const [laneHostCache, setLaneHostCache] = useState([]);
  const [buildNotice, setBuildNotice] = useState('');
  const [modeArtifactPrompt, setModeArtifactPrompt] = useState(null);
  const [artifactActionBusy, setArtifactActionBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const modalRef = useRef(null);
  const previousFocusRef = useRef(null);
  const tagInputRef = useRef(null);

  // Fetch fresh game detail
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    api.get(`/library/${gameId}`)
      .then((data) => {
        if (!cancelled) setGame(data);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Failed to load game details');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [gameId]);

  // Prevent body scroll while modal is open.
  // iOS Safari ignores overflow:hidden on body — we must also set
  // position:fixed and restore scroll position on cleanup.
  useEffect(() => {
    const scrollY = window.scrollY;
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.position = '';
      document.body.style.top = '';
      document.body.style.left = '';
      document.body.style.right = '';
      document.body.style.overflow = '';
      window.scrollTo(0, scrollY);
    };
  }, []);

  // Fetch on-disk asset compression metadata for the Build Status section.
  useEffect(() => {
    if (!gameId) { setCompression(null); return; }
    let cancelled = false;
    api.get(`/library/${gameId}/compression`)
      .then((d) => { if (!cancelled) setCompression(d); })
      .catch(() => { if (!cancelled) setCompression(null); });
    return () => { cancelled = true; };
  }, [gameId, game?.buildStatus]);

  // Check whether native container streaming is enabled and permitted for this user.
  useEffect(() => {
    if (!gameId) { setNativeStatus(null); return; }
    let active = true;
    api.get('/native/status')
      .then((d) => { if (active) setNativeStatus(d); })
      .catch(() => { if (active) setNativeStatus({ enabled: false }); });
    return () => { active = false; };
  }, [gameId]);

  // Look up the user's live native session for this game so launcher can offer direct Resume.
  useEffect(() => {
    if (!gameId || !nativeStatus?.enabled || nativeStatus?.nativeAllowed === false) {
      setActiveNativeSession(null);
      return undefined;
    }
    let active = true;
    const check = async () => {
      try {
        const d = await api.get('/native/sessions');
        if (!active) return;
        const match = (d.items || []).find((s) => s.gameId === gameId && (s.status === 'running' || s.status === 'starting'));
        setActiveNativeSession(prev => (prev?.id === match?.id && prev?.status === match?.status ? prev : (match || null)));
      } catch {
        if (active) setActiveNativeSession(null);
      }
    };
    check().catch(() => {});
    const timer = setInterval(() => { check().catch(() => {}); }, 10000);
    return () => { active = false; clearInterval(timer); };
  }, [gameId, nativeStatus?.enabled, nativeStatus?.nativeAllowed, showNativeLaunch]);

  // Keep latest onClose in a ref so parent re-renders (e.g. Library's 15s native
  // session poll creating a new handler) never re-run the focus effect and
  // steal focus from open selects or text inputs.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Focus trap & Escape key — only (re)initializes on mount or submodal changes.
  useEffect(() => {
    if (showSaveHistory || showPatches || showNativeLaunch || showBuildOptions) return;
    previousFocusRef.current = document.activeElement;
    if (modalRef.current && !modalRef.current.contains(document.activeElement)) {
      modalRef.current.focus();
    }

    const handleKey = (e) => {
      if (e.key === 'Escape') {
        onCloseRef.current?.();
        return;
      }
      // Focus trap
      if (e.key === 'Tab' && modalRef.current) {
        const focusable = modalRef.current.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) prev.focus();
    };
  }, [showSaveHistory, showPatches, showNativeLaunch, showBuildOptions]);

  useEffect(() => {
    if (!showBuildOptions) return undefined;
    const handleKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (lookupModalTarget !== null) setLookupModalTarget(null);
      else { setBuildError(null); setShowBuildOptions(false); }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [showBuildOptions, lookupModalTarget]);

  // Action handlers
  const handlePlay = useCallback(() => {
    navigate(`/play/${gameId}`);
  }, [navigate, gameId]);

  const handleResumeNative = useCallback(() => {
    if (!activeNativeSession) return;
    onClose();
    navigate(`/play-native/${gameId}?session=${activeNativeSession.id}`);
  }, [activeNativeSession, onClose, navigate, gameId]);

  // Refetch enriched game detail (includes candidates, buildDetails, activeBuildJob)
  const refetchGame = useCallback(async () => {
    try {
      const data = await api.get(`/library/${gameId}`);
      setGame(data);
      return data;
    } catch {
      return null;
    }
  }, [gameId]);

  const handleLaunchModeChange = useCallback(async (nextMode) => {
    if (!game || modeSaving) return;
    const previousMode = game.launchMode;
    setModeError(null);
    setModeSaving(true);
    setGame((prev) => (prev ? { ...prev, launchMode: nextMode } : prev));
    try {
      await api.patch(`/library/${gameId}`, { launchMode: nextMode });
      window.dispatchEvent(new Event('vnm:library-refresh'));
      // PATCH returns a bare Game row without candidates/activeBuildJob; refetch enriched detail.
      const refreshed = await refetchGame();
      const nextGame = refreshed || { ...game, launchMode: nextMode };
      // Offer explicit, non-blocking choice for web files when switching to a
      // non-Web production mode — never delete automatically.
      if (['native', 'unplayable'].includes(nextMode) && hasPresentWebArtifact(nextGame)) {
        setModeArtifactPrompt(nextMode);
      } else {
        setModeArtifactPrompt(null);
      }
    } catch (err) {
      setGame((prev) => (prev ? { ...prev, launchMode: previousMode } : prev));
      setModeError(err?.message || 'Failed to save launch mode.');
    } finally {
      setModeSaving(false);
    }
  }, [game, gameId, modeSaving, refetchGame]);

  const handleBuild = useCallback(() => {
    if (buildTriggered) return;
    setBuildError(null);
    setBuildLabel('');
    setLegacyImageLookupMode(game?.legacyImageLookup || 'auto');
    setLookupModalTarget(null);
    setShowBuildOptions(true);
    setLaneOverride('');
    setPy3HostOverride('');
    setPromoteOnPassTouched(false);
  }, [buildTriggered, game?.legacyImageLookup]);

  useEffect(() => {
    if (!showBuildOptions) return undefined;
    let active = true;
    api.get('/sdk').then(res => { if (active) setLaneHostCache(Array.isArray(res?.items) ? res.items : []); })
      .catch(() => { if (active) setLaneHostCache([]); });
    api.get(`/games/${gameId}/sdk`)
      .then(res => { if (active) setLanePreviewSdk({ gameVersion: res?.gameVersion || null, lanePreview: res?.lanePreview || null }); })
      .catch(() => { if (active) setLanePreviewSdk(null); });
    return () => { active = false; };
  }, [showBuildOptions, gameId]);

  const handleCompressionChange = useCallback((opts) => {
    setBuildOptions(previous => ({ ...previous, ...opts }));
  }, []);

  const buildLaneFlags = lanePreviewSdk?.lanePreview?.flags || null;
  const buildLaneRoutingOn = Boolean(buildLaneFlags?.laneRouting && buildLaneFlags?.pluginRegistry);
  const buildDefaultLane = laneDefaultForEngineVersion(lanePreviewSdk?.gameVersion, buildLaneRoutingOn);
  const buildEffectiveLane = laneOverride || buildDefaultLane;
  const buildPy3LaneInfo = lanePreviewSdk?.lanePreview?.lanes?.['py3-modern'] || {};
  const buildPy3HostConfigured = buildPy3LaneInfo.hostRelease || buildLaneFlags?.py3ModernHostSdk || '8.6.2';
  const buildEffectiveHost = py3HostPreview(
    buildEffectiveLane, py3HostOverride, buildPy3HostConfigured, buildPy3LaneInfo.autoHostRelease,
  ).hostRelease;
  const hostTooOldForBuild = buildEffectiveLane === 'py3-modern'
    && isGameNewerThanHost(lanePreviewSdk?.gameVersion, buildEffectiveHost);
  const buildPfReport = buildPreflightData?.report || null;
  const buildPfMatchesHost = !buildPfReport?.targetRelease || buildPfReport.targetRelease === buildEffectiveHost;
  const preflightBlocksForBuild = Boolean(
    buildPfReport?.buildBlocked && buildPfMatchesHost
    && !(buildPreflightData?.scanTargetStale ?? buildPreflightData?.staleTarget)
  );
  const startBuildBlockedByHost = hostTooOldForBuild || preflightBlocksForBuild;
  const hostBlockMessages = [...new Set([
    ...(hostTooOldForBuild
      ? [`Game engine Ren'Py ${lanePreviewSdk?.gameVersion} is newer than the py3-modern build host SDK ${buildEffectiveHost}. Select a compatible host SDK (such as Auto or a newer release) in Build Options, or configure a newer PY3_MODERN_HOST_SDK on the server.`]
      : []),
    ...(preflightBlocksForBuild && Array.isArray(buildPfReport?.buildBlockReasons)
      ? buildPfReport.buildBlockReasons.filter(r => typeof r === 'string')
      : []),
  ])];

  const lookupPrefixes = buildPfReport?.checks?.searchPrefixes || null;
  const lookupDecisionText = (() => {
    if (!lookupPrefixes) return null;
    if (lookupPrefixes.mode !== legacyImageLookupMode) return 'Updating preview for the selected mode…';
    switch (lookupPrefixes.reason) {
      case 'disabled-by-mode':
        return `Uses host default folders ${JSON.stringify(lookupPrefixes.hostPrefixes)} only.`;
      case 'collision-skipped':
        return `Skipped: applying ${JSON.stringify(lookupPrefixes.candidatePrefixes)} would shadow or hide ${lookupPrefixes.collisionCount} existing asset path(s). Choose On to force anyway.`;
      case 'applied':
      case 'mode-on-applied':
        return `Will set folders to ${JSON.stringify(lookupPrefixes.valueToApply)} early in startup (unless the game sets its own later).`;
      case 'not-needed':
        return lookupPrefixes.bundledPrefixes
          ? `No change needed — bundled folders ${JSON.stringify(lookupPrefixes.bundledPrefixes)} already match host defaults.`
          : `No change — host default folders ${JSON.stringify(lookupPrefixes.hostPrefixes)} are used.`;
      case 'bundled-not-literal':
        return `Game's bundled search_prefixes isn't a fixed list we can read — leaving host defaults ${JSON.stringify(lookupPrefixes.hostPrefixes)}.`;
      default:
        return null;
    }
  })();

  const handleConfirmBuild = useCallback(async () => {
    if (buildTriggered || buildSubmittingRef.current) return;
    buildSubmittingRef.current = true;
    setBuildError(null);
    setBuildNotice('');
    setBuildSubmitting(true);
    const slot = buildOptions.slot || 'auto';
    const pwGateEnabled = lanePreviewSdk?.lanePreview?.flags?.playwrightGate === true;
    const mpBlocked = monkeypatchBlocksAuto(game?.monkeypatchScreen);
    const effectivePromote = !mpBlocked && (promoteOnPassTouched
      ? promoteOnPassDraft
      : defaultPromoteOnPass(slot, laneOverride, pwGateEnabled, mpBlocked, hasPresentWebArtifact(game)));
    try {
        const confirmRecipeChange = confirmActiveRecipeRef.current === true;
        confirmActiveRecipeRef.current = false;
        const result = await api.post(`/build/${gameId}`, {
          compressAssets: buildOptions.compressAssets,
          forceRecompress: buildOptions.forceRecompress,
          slot,
          usePatches: buildOptions.usePatches !== false,
          legacyImageLookup: legacyImageLookupMode,
          ...(confirmRecipeChange ? { confirmActiveRecipeChange: true } : {}),
          ...(buildLabel.trim() ? { buildLabel: buildLabel.trim() } : {}),
          ...(laneOverride ? { lane: laneOverride } : {}),
          ...(py3HostOverride ? { hostRelease: py3HostOverride } : {}),
          ...(pwGateEnabled ? { promoteOnPass: effectivePromote } : {}),
        });
        // Close Build Options only after the server accepted the job (202).
        setBuildLabel('');
        setShowBuildOptions(false);
        if (result.slot === 'candidate') {
          // Candidate builds never touch active buildStatus directly.
          const autoNote = pwGateEnabled
            ? (result.promoteOnPass ? ' Will auto-promote if build and browser verification pass.' : ' Stays in candidate slot for manual review.')
            : '';
          setBuildNotice(`Candidate build queued (SDK target ${result.sdkTarget || 'policy'}). Active web build is unchanged.${autoNote}`);
          await refetchGame();
        } else {
          setGame(previous => ({ ...previous, buildStatus: 'queued', buildJobId: result.jobId }));
        }
        window.dispatchEvent(new Event('vnm:library-refresh'));
      } catch (error) {
        setBuildError({ message: error.message || 'Could not queue the build', code: error.code || null });
      } finally {
        buildSubmittingRef.current = false;
        setBuildSubmitting(false);
    }
  }, [gameId, buildTriggered, buildOptions, buildLabel, laneOverride, py3HostOverride, legacyImageLookupMode, lanePreviewSdk, promoteOnPassDraft, promoteOnPassTouched, game?.monkeypatchScreen, refetchGame]);

  const closeBuildOptionsModal = useCallback(() => {
    if (buildSubmitting) return;
    setBuildError(null);
    setLookupModalTarget(null);
    setShowBuildOptions(false);
  }, [buildSubmitting]);

  const confirmLookupDraftOnly = () => {
    if (lookupModalTarget === null) return;
    setLegacyImageLookupMode(lookupModalTarget);
    setLookupModalTarget(null);
    setBuildError(null);
  };

  const confirmLookupAndRescan = () => {
    if (lookupModalTarget === null) return;
    setLegacyImageLookupMode(lookupModalTarget);
    setLookupModalTarget(null);
    setBuildError(null);
    setLookupScanTick(t => t + 1);
  };

  const handleModeArtifactChoice = useCallback(async (choice) => {
    if (artifactActionBusy) return;
    if (choice === 'keep') { setModeArtifactPrompt(null); return; }
    setArtifactActionBusy(true);
    setModeError(null);
    try {
      await api.delete(`/library/${gameId}/build-artifacts`, {
        state: choice === 'abandon' ? 'abandoned' : 'deleted',
        reason: `Switched production mode to ${modeArtifactPrompt || game?.launchMode}`,
      });
      await refetchGame();
      setModeArtifactPrompt(null);
      window.dispatchEvent(new Event('vnm:library-refresh'));
    } catch (err) {
      setModeError(err?.message || 'Could not update web build files.');
    } finally {
      setArtifactActionBusy(false);
    }
  }, [artifactActionBusy, gameId, modeArtifactPrompt, game?.launchMode, refetchGame]);

  const handleRefreshMetadata = useCallback(async () => {
    if (refreshTriggered) return;
    setRefreshTriggered(true);
    try {
      await api.post(`/metadata/${gameId}/refresh`);
      // Re-fetch game detail after refresh
      const data = await api.get(`/library/${gameId}`);
      setGame(data);
    } catch {
      // Best-effort
    } finally {
      setRefreshTriggered(false);
    }
  }, [gameId, refreshTriggered]);

  // Delete handler
  const handleDelete = useCallback(async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await api.delete(`/library/${gameId}`);
      onClose();
      onDeleted?.();
    } catch (err) {
      alert(`Delete failed: ${err?.message || 'An unknown error occurred.'}`);
    } finally {
      setDeleting(false);
      setShowDeleteConfirm(false);
    }
  }, [gameId, deleting, onClose, onDeleted]);

  // Remove a tag from the game
  const handleRemoveTag = useCallback(async (tagToRemove) => {
    if (!game) return;
    const allTags = game.tags || [];
    const updatedTags = allTags.filter(
      (t) => !(t.name === tagToRemove.name && t.id === tagToRemove.id)
    );
    // Optimistic update
    setGame((prev) => prev ? { ...prev, tags: updatedTags } : prev);
    try {
      await api.patch(`/library/${gameId}`, { tags: updatedTags });
    } catch {
      // Revert on failure
      setGame((prev) => prev ? { ...prev, tags: allTags } : prev);
    }
  }, [game, gameId]);

  // Add a new user-defined tag
  const handleAddTag = useCallback(async (name) => {
    const trimmed = name.trim();
    if (!trimmed || !game) return;
    const allTags = game.tags || [];
    // Prevent duplicates (case-insensitive)
    if (allTags.some((t) => t.name.toLowerCase() === trimmed.toLowerCase())) return;
    const newTag = { name: trimmed, spoiler: 0 };
    const updatedTags = [...allTags, newTag];
    // Optimistic update
    setGame((prev) => prev ? { ...prev, tags: updatedTags } : prev);
    setNewTagName('');
    try {
      await api.patch(`/library/${gameId}`, { tags: updatedTags });
    } catch {
      // Revert on failure
      setGame((prev) => prev ? { ...prev, tags: allTags } : prev);
    }
  }, [game, gameId]);

  // Derived values
  const title = game?.vndbTitle || game?.extractedTitle || 'Unknown';
  const coverUrl = game?.coverPath
    ? `/api/v1/covers/${game.id}?t=${encodeURIComponent(game.updatedAt || '')}`
    : null;
  const gradient = generateGradient(title);
  const metaBadge = game ? getMetadataSourceBadge(game.metadataSource) : null;
  const isBuilt = hasPresentWebArtifact(game);
  const effMode = effectiveLaunchMode(game);
  const nativeOnly = isNativeOnlyGame(game);
  const modeBadge = MODE_BADGES[effMode];
  const nativePermitted = Boolean(nativeStatus?.enabled && nativeStatus?.nativeAllowed !== false);
  const nativeKnownUnsupported = game?.nativeCapable === false && !activeNativeSession;
  const screenshots = (game?.screenshots || []).slice(0, 8);
  const nonSpoilerTags = (game?.tags || []).filter((t) => !t.spoiler || t.spoiler === 0);
  const spoilerTags = (game?.tags || []).filter((t) => t.spoiler && t.spoiler > 0);

  return (
    <>
      {/* Backdrop — z-[55] to layer above the Navbar (z-50) on all platforms,
          especially iOS where same-z fixed elements can stack unpredictably. */}
      <div
        className="fixed inset-0 z-[55] flex items-start sm:items-center justify-center bg-black/60 dark:bg-black/70 backdrop-blur-sm modal-safe-pad motion-safe:animate-fade-in"
        onClick={onClose}
        role="dialog"
        aria-modal="true"
        aria-label={loading ? 'Loading game details' : `Details for ${title}`}
      >
        {/* Modal card — always scrolls internally with a max-h constraint.
            Uses 90vh as a baseline (widely supported) then overrides with
            90dvh where available to account for iOS Safari's dynamic toolbar.
            On phones items-start keeps the top visible; on wider viewports
            items-center vertically centres the card. */}
        <div
          ref={modalRef}
          tabIndex={-1}
          className="relative w-full max-w-4xl modal-max-h overflow-y-auto bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700/50 motion-safe:animate-scale-in outline-none"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Close button — sticky so it stays visible while scrolling long
              content; -mb-9 pulls the hero section up beneath it so there's
              no visual gap above the hero image. */}
          <button
            className="sticky top-2 right-2 z-10 w-9 h-9 -mb-9 flex items-center justify-center rounded-full bg-gray-200/80 dark:bg-gray-800/80 hover:bg-gray-300 dark:hover:bg-gray-700 text-gray-700 dark:text-white text-lg transition-colors ml-auto"
            onClick={onClose}
            aria-label="Close modal"
          >
            ✕
          </button>

          {/* Loading state */}
          {loading && (
            <div className="flex items-center justify-center h-64">
              <div className="w-8 h-8 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          )}

          {/* Error state */}
          {error && !loading && (
            <div className="flex flex-col items-center justify-center h-64 text-center px-6">
              <p className="text-red-400 font-semibold mb-2">Failed to load</p>
              <p className="text-gray-400 text-sm">{error}</p>
            </div>
          )}

          {/* Content */}
          {game && !loading && !error && (
            <>
              {/* 1. Hero section */}
              <div className="relative w-full h-48 sm:h-56 overflow-hidden rounded-t-xl">
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt=""
                    className="w-full h-full object-cover object-top"
                    aria-hidden="true"
                  />
                ) : (
                  <div className="w-full h-full" style={{ background: gradient }} />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-white dark:from-gray-900 via-white/40 dark:via-gray-900/40 to-transparent" />
              </div>

              <div className="px-6 pb-6 -mt-12 relative">
                {/* 2. Title row */}
                <div className="flex items-start gap-3 mb-4">
                  <div className="flex-1 min-w-0">
                    <h2 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white leading-tight">
                      {title}
                    </h2>
                    {game.vndbTitleOriginal && (
                      <p className="text-sm text-gray-500 dark:text-gray-400 italic mt-1">
                        {game.vndbTitleOriginal}
                      </p>
                    )}
                  </div>
                  {game.vndbRating != null && (
                    <div
                      className={`flex-shrink-0 px-3 py-1.5 rounded-lg text-lg font-bold text-white ${getRatingColor(game.vndbRating)}`}
                    >
                      {formatRating(game.vndbRating)}
                    </div>
                  )}
                </div>

                {/* 3. Info row */}
                <div className="flex flex-wrap gap-2 mb-5">
                  {game.developer && (
                    <span className="px-3 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
                      🏢 {game.developer}
                    </span>
                  )}
                  {game.releaseDate && (
                    <span className="px-3 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
                      📅 {formatDate(game.releaseDate)}
                    </span>
                  )}
                  {game.lengthMinutes != null && game.lengthMinutes > 0 && (
                    <span className="px-3 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
                      ⏱ {formatLength(game.lengthMinutes)}
                    </span>
                  )}
                  {metaBadge && (
                    <span className={`px-3 py-1 rounded-full text-xs font-medium ${metaBadge.colorClass}`}>
                      {metaBadge.label}
                    </span>
                  )}
                  <span
                    className={`px-3 py-1 rounded-full text-xs font-medium ${modeBadge.colorClass}`}
                    title={modeBadge.title}
                    data-testid="modal-production-mode-badge"
                  >
                    {effMode === 'web' ? 'Web' : modeBadge.label}
                  </span>
                  {nativePermitted && game?.nativeCapable === true && !nativeOnly && (
                    <span
                      className="px-3 py-1 rounded-full text-xs font-medium bg-green-900/80 text-green-100 ring-1 ring-green-400/30"
                      title={game.nativeStreamWarning
                        ? 'Native-capable for admin testing. Contains Windows-only native plugins; behavior may differ.'
                        : 'Native-capable for admin testing. Set Gallery launch mode to Native only to publish it that way.'}
                      data-testid="modal-native-capable-tag"
                    >
                      Native capable{game.nativeStreamWarning ? ' ⚠' : ''}
                    </span>
                  )}
                  {nativePermitted && activeNativeSession && (
                    <span
                      className="px-3 py-1 rounded-full text-xs font-medium bg-green-600 text-white"
                      data-testid="modal-native-running-badge"
                    >
                      ● Native session running
                    </span>
                  )}
                </div>

                {game.patchRevision !== game.builtPatchRevision && <p className="mb-3 text-sm text-amber-700 dark:text-amber-300">Patch configuration changed. Rebuild to apply it.</p>}
                {/* 4. Action buttons */}
                <div className="flex flex-wrap gap-3 mb-6">
                  {/* Admin gets both Play and Native for testing; non-admin gets only production Play */}
                  {(isAdmin || effMode === 'web') && (
                    <button
                      onClick={!isBuilt && isAdmin ? handleBuild : handlePlay}
                      disabled={!isAdmin && !isBuilt}
                      title={!isAdmin && !isBuilt
                        ? 'Web build is not available yet'
                        : !isBuilt
                          ? 'Choose build options to create a web build'
                          : activeNativeSession
                            ? 'Web play runs in this browser with separate saves; your native session keeps running on the server'
                            : (isAdmin ? 'Test Web play in browser' : 'Play in browser')}
                      className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:bg-blue-900/60 disabled:text-blue-200/70 disabled:cursor-not-allowed text-white font-semibold rounded-lg transition-colors duration-200 text-sm"
                    >
                      {isBuilt ? '▶ Play' : (isAdmin ? '🔨 Build…' : '▶ Play')}
                    </button>
                  )}
                  {(isAdmin || nativeOnly) && nativePermitted && (game?.nativeCapable !== false || activeNativeSession || isAdmin) && (
                    <button
                      onClick={activeNativeSession ? handleResumeNative : () => setShowNativeLaunch(true)}
                      disabled={nativeKnownUnsupported}
                      className="px-5 py-2.5 bg-green-600 hover:bg-green-500 disabled:bg-green-900/60 disabled:text-green-200/70 disabled:cursor-not-allowed text-white font-semibold rounded-lg transition-colors duration-200 text-sm"
                      title={nativeKnownUnsupported
                        ? 'Native stream unavailable: preflight found no Linux runtime for this game'
                        : activeNativeSession
                          ? 'Resume your running native session'
                          : `Stream native Linux game from server GPU (online only, uses server resources)${game.nativeStreamWarning ? ' — Windows-only plugin warning' : ''}`}
                      data-testid={activeNativeSession ? 'native-resume-btn' : 'native-launch-open'}
                    >
                      {activeNativeSession ? '▶ Resume' : '▶ Native'}
                    </button>
                  )}
                  {!isAdmin && effMode !== 'web' && !(nativeOnly && nativePermitted && (game?.nativeCapable !== false || activeNativeSession)) && (
                    <button
                      disabled
                      title={nativeOnly ? 'Native streaming is disabled for your account or unavailable on server' : 'This game is not currently available to play'}
                      className="px-5 py-2.5 bg-gray-300 dark:bg-gray-700 text-gray-500 dark:text-gray-400 font-semibold rounded-lg text-sm cursor-not-allowed"
                    >
                      Unavailable
                    </button>
                  )}
                  {!nativeOnly && (
                    <button onClick={() => setShowSaveHistory(true)} className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm"><span aria-hidden="true">💾 </span>Save history</button>
                  )}
                  {isAdmin && (
                    (buildTriggered || ['queued', 'building'].includes(game?.buildStatus)) && game?.buildJobId ? (
                      <Link
                        to={`/build-log/${game?.buildJobId}`}
                        className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm inline-flex items-center gap-1.5"
                      >
                        🔨 View Build Log
                      </Link>
                    ) : (
                      <button
                        onClick={handleBuild}
                        className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm"
                      >
                        {isBuilt ? '🔨 Rebuild' : '🔨 Build'}
                      </button>
                    )
                  )}
                  {isAdmin && <button onClick={() => setShowPatches(true)} className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm inline-flex items-center gap-1.5"><svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="m8 3 13 13-5 5L3 8zM7 12l2-2m3 7 2-2M9 6l9 9M6 9l9 9" /></svg>Patches</button>}
                  {/* Publish / Republish button — admin + R2 mode + game is built */}
                  {isAdmin && r2Mode && isBuilt && onPublish && (
                    <button
                      onClick={() => { onClose(); onPublish(game); }}
                      disabled={game.publishStatus === 'publishing'}
                      className="px-4 py-2.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors duration-200 text-sm flex items-center gap-1.5"
                      title={game.publishStatus === 'published' ? 'Republish to R2' : 'Publish to R2'}
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 16.5V9.75m0 0 3 3m-3-3-3 3M6.75 19.5a4.5 4.5 0 0 1-1.41-8.775 5.25 5.25 0 0 1 10.233-2.33 3 3 0 0 1 3.758 3.848A3.752 3.752 0 0 1 18 19.5H6.75Z" />
                      </svg>
                      {game.publishStatus === 'published' ? 'Republish' : 'Publish to R2'}
                    </button>
                  )}
                  {/* Unpublish button — only shown when currently published */}
                  {isAdmin && r2Mode && game.publishStatus === 'published' && onUnpublish && (
                    <button
                      onClick={() => { onClose(); onUnpublish(game); }}
                      className="px-4 py-2.5 bg-red-600 hover:bg-red-500 text-white font-medium rounded-lg transition-colors duration-200 text-sm flex items-center gap-1.5"
                      title="Remove from R2 and gallery"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9.75 14.25 12m0 0 2.25 2.25M14.25 12l2.25-2.25M14.25 12 12 14.25m-2.58 4.92-6.374-6.375a1.125 1.125 0 0 1 0-1.59L9.42 4.83c.21-.211.497-.33.795-.33H19.5a2.25 2.25 0 0 1 2.25 2.25v10.5a2.25 2.25 0 0 1-2.25 2.25h-9.284c-.298 0-.585-.119-.795-.33Z" />
                      </svg>
                      Unpublish
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      onClick={handleRefreshMetadata}
                      disabled={refreshTriggered}
                      className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 disabled:bg-gray-100 dark:disabled:bg-gray-800 disabled:text-gray-400 dark:disabled:text-gray-500 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm"
                    >
                      {refreshTriggered ? '🔄 Refreshing…' : '🔄 Refresh Metadata'}
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      onClick={() => setShowEditModal(true)}
                      className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm"
                    >
                      ✏️ Edit
                    </button>
                  )}
                  {/* Favorite toggle */}
                  {onFavorite && (
                    <button
                      onClick={() => {
                        setGame((prev) => prev ? { ...prev, favorite: !prev.favorite } : prev);
                        onFavorite(game);
                      }}
                      className={`px-4 py-2.5 font-medium rounded-lg transition-colors duration-200 text-sm ${
                        game.favorite
                          ? 'bg-red-500/20 text-red-400 hover:bg-red-500/30 ring-1 ring-red-500/30'
                          : 'bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white'
                      }`}
                    >
                      {game.favorite ? '❤️ Favorited' : '🤍 Favorite'}
                    </button>
                  )}
                  {/* Hide/Unhide toggle (admin only) */}
                  {isAdmin && onHide && (
                    <button
                      onClick={() => {
                        setGame((prev) => prev ? { ...prev, hidden: !prev.hidden } : prev);
                        onHide(game);
                      }}
                      className={`px-4 py-2.5 font-medium rounded-lg transition-colors duration-200 text-sm ${
                        game.hidden
                          ? 'bg-orange-500/20 text-orange-400 hover:bg-orange-500/30 ring-1 ring-orange-500/30'
                          : 'bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white'
                      }`}
                    >
                      {game.hidden ? '👁 Unhide' : '👁‍🗨 Hide'}
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      onClick={() => setShowDeleteConfirm(true)}
                      className="px-4 py-2.5 bg-red-600/80 hover:bg-red-500 text-white font-medium rounded-lg transition-colors duration-200 text-sm"
                    >
                      🗑️ Delete
                    </button>
                  )}
                  {game.vndbId && (
                    <a
                      href={`https://vndb.org/${game.vndbId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-4 py-2.5 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white font-medium rounded-lg transition-colors duration-200 text-sm inline-flex items-center gap-1.5"
                    >
                      VNDB
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                      </svg>
                    </a>
                  )}
                </div>

                {isAdmin && (
                  <>
                    <BuildStatusSection game={game} compression={compression} onClose={onClose} onRefresh={refetchGame} onRebuild={handleBuild} />
                    <LaunchModeSelect game={game} saving={modeSaving} onChange={handleLaunchModeChange} />
                    {buildNotice && (
                      <div className="mb-3 rounded-md bg-blue-500/10 border border-blue-500/30 px-3 py-2 text-xs text-blue-700 dark:text-blue-300" data-testid="candidate-queued-notice">
                        {buildNotice}
                      </div>
                    )}
                    {modeArtifactPrompt && hasPresentWebArtifact(game) && (
                      <div
                        className="mb-5 -mt-3 rounded-lg border border-blue-500/30 bg-blue-500/5 px-4 py-3 flex flex-wrap items-center gap-2"
                        data-testid="mode-switch-artifact-prompt"
                      >
                        <p className="w-full m-0 text-xs text-gray-700 dark:text-gray-200">
                          Active web build files are still on disk. Gallery now uses <strong>{modeArtifactPrompt === 'native' ? 'Native' : 'Unplayable'}</strong> — what should happen to the active files? Any other builds in Build Status stay on disk either way.
                        </p>
                        <button
                          type="button"
                          onClick={() => handleModeArtifactChoice('keep')}
                          disabled={artifactActionBusy}
                          data-testid="mode-prompt-keep"
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-100 hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50"
                        >
                          Keep web files
                        </button>
                        <button
                          type="button"
                          onClick={() => handleModeArtifactChoice('remove')}
                          disabled={artifactActionBusy}
                          data-testid="mode-prompt-remove"
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
                        >
                          Remove web files
                        </button>
                        <button
                          type="button"
                          onClick={() => handleModeArtifactChoice('abandon')}
                          disabled={artifactActionBusy}
                          data-testid="mode-prompt-abandon"
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50"
                        >
                          Mark abandoned
                        </button>
                      </div>
                    )}
                    {modeError && (
                      <p className="mb-4 text-xs text-red-600 dark:text-red-400" data-testid="launch-mode-error">{modeError}</p>
                    )}
                  </>
                )}


                {/* 5. Synopsis */}
                <div className="mb-6">
                  <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                    Synopsis
                  </h3>
                  {game.synopsis ? (
                    <div className="text-gray-700 dark:text-gray-300 text-sm leading-relaxed whitespace-pre-line">
                      {game.synopsis}
                    </div>
                  ) : (
                    <p className="text-gray-400 dark:text-gray-500 text-sm italic">No synopsis available.</p>
                  )}
                </div>

                {/* 6. Tags */}
                <div className="mb-6">
                  <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                    Tags
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {nonSpoilerTags.map((tag) => (
                      <span
                        key={tag.id || tag.name}
                        className="group/tag inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 transition-colors hover:bg-gray-200 dark:hover:bg-gray-700"
                      >
                        <button
                          onClick={() => onTagClick?.(tag.name)}
                          className="hover:text-blue-600 dark:hover:text-blue-400 hover:underline transition-colors cursor-pointer"
                          title={`Filter library by "${tag.name}"`}
                        >
                          {tag.name}
                        </button>
                        <button
                          onClick={() => handleRemoveTag(tag)}
                          className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-gray-400 hover:text-red-500 dark:text-gray-500 dark:hover:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/30 opacity-0 group-hover/tag:opacity-100 transition-all"
                          aria-label={`Remove tag ${tag.name}`}
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                    {spoilerTags.length > 0 && !showSpoilerTags && (
                      <button
                        onClick={() => setShowSpoilerTags(true)}
                        className="px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-yellow-600 dark:text-yellow-400 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
                      >
                        +{spoilerTags.length} spoiler tag{spoilerTags.length > 1 ? 's' : ''}
                      </button>
                    )}
                    {showSpoilerTags &&
                      spoilerTags.map((tag) => (
                        <span
                          key={tag.id || tag.name}
                          className="group/tag inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-yellow-900/40 text-yellow-300 border border-yellow-700/30 transition-colors hover:bg-yellow-900/60"
                        >
                          <button
                            onClick={() => onTagClick?.(tag.name)}
                            className="hover:text-yellow-100 hover:underline transition-colors cursor-pointer"
                            title={`Filter library by "${tag.name}"`}
                          >
                            {tag.name}
                          </button>
                          <button
                            onClick={() => handleRemoveTag(tag)}
                            className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-yellow-400/60 hover:text-red-400 hover:bg-red-900/30 opacity-0 group-hover/tag:opacity-100 transition-all"
                            aria-label={`Remove tag ${tag.name}`}
                          >
                            ✕
                          </button>
                        </span>
                      ))}

                    {/* Add tag input or button */}
                    {showTagInput ? (
                      <form
                        className="inline-flex items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleAddTag(newTagName);
                        }}
                      >
                        <input
                          ref={tagInputRef}
                          type="text"
                          value={newTagName}
                          onChange={(e) => setNewTagName(e.target.value)}
                          onBlur={() => {
                            if (!newTagName.trim()) {
                              setShowTagInput(false);
                              setNewTagName('');
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              setShowTagInput(false);
                              setNewTagName('');
                            }
                          }}
                          placeholder="Tag name…"
                          className="w-28 px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 focus:border-blue-500 dark:focus:border-blue-400 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:focus:ring-blue-400 placeholder-gray-400 dark:placeholder-gray-500"
                          autoFocus
                        />
                        <button
                          type="submit"
                          disabled={!newTagName.trim()}
                          className="inline-flex items-center justify-center w-6 h-6 rounded-full text-xs text-white bg-blue-600 hover:bg-blue-500 disabled:bg-gray-300 dark:disabled:bg-gray-700 disabled:text-gray-500 transition-colors"
                          aria-label="Confirm add tag"
                        >
                          ✓
                        </button>
                      </form>
                    ) : (
                      <button
                        onClick={() => setShowTagInput(true)}
                        className="px-2.5 py-1 rounded-full text-xs font-medium bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/50 border border-dashed border-blue-300 dark:border-blue-700 transition-colors"
                        aria-label="Add a new tag"
                      >
                        + Add Tag
                      </button>
                    )}
                  </div>
                </div>

                {/* 7. Screenshots */}
                {screenshots.length > 0 && (
                  <div className="mb-6">
                    <h3 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                      Screenshots
                    </h3>
                    <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-thin">
                      {screenshots.map((url, i) => (
                        <button
                          key={i}
                          onClick={() => setLightboxIndex(i)}
                          className="flex-shrink-0 rounded-lg overflow-hidden border-2 border-transparent hover:border-blue-500 transition-colors focus:outline-none focus:border-blue-500"
                        >
                          <img
                            src={url}
                            alt={`Screenshot ${i + 1}`}
                            className="h-24 sm:h-32 w-auto object-cover"
                            loading="lazy"
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* 8. Game info footer */}
                <div className="border-t border-gray-200 dark:border-gray-800 pt-4 space-y-1">
                  {game.directoryPath && (
                    <p className="text-xs text-gray-400 dark:text-gray-500 truncate">
                      <span className="text-gray-500 dark:text-gray-600">Directory:</span> {game.directoryPath}
                    </p>
                  )}
                  <p className="text-xs text-gray-400 dark:text-gray-500">
                    <span className="text-gray-500 dark:text-gray-600">Game ID:</span> {game.id}
                  </p>
                  {game.createdAt && (
                    <p className="text-xs text-gray-400 dark:text-gray-500">
                      <span className="text-gray-500 dark:text-gray-600">Added:</span> {formatDate(game.createdAt)}
                    </p>
                  )}
                  {game.builtAt && (
                    <p className="text-xs text-gray-400 dark:text-gray-500">
                      <span className="text-gray-500 dark:text-gray-600">Last build:</span> {formatDate(game.builtAt)}
                    </p>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Screenshot lightbox */}
      {lightboxIndex != null && screenshots.length > 0 && (
        <ScreenshotLightbox
          screenshots={screenshots}
          currentIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onNavigate={setLightboxIndex}
        />
      )}

      {/* Delete confirmation dialog */}
      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm"
          onClick={() => setShowDeleteConfirm(false)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-xl p-6 max-w-md mx-4 shadow-2xl border border-gray-200 dark:border-gray-700"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold text-gray-900 dark:text-white mb-2">
              Delete Game
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-300 mb-1">
              Are you sure you want to permanently delete <strong>{title}</strong>?
            </p>
            <p className="text-xs text-red-500 dark:text-red-400 mb-5">
              This will remove the game folder, all web-build files, and cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setShowDeleteConfirm(false)}
                className="px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white rounded-lg text-sm font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={deleting}
                className="px-4 py-2 bg-red-600 hover:bg-red-500 disabled:bg-red-800 disabled:text-red-300 text-white rounded-lg text-sm font-semibold transition-colors"
              >
                {deleting ? 'Deleting…' : 'Yes, Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Build options dialog */}
      {showBuildOptions && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm"
          onClick={closeBuildOptionsModal}
          role="dialog"
          aria-modal="true"
          aria-label="Build Options"
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-xl p-0 w-full max-w-4xl max-h-[90vh] overflow-y-auto mx-4 shadow-2xl border border-gray-200 dark:border-gray-700 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 z-10 bg-white dark:bg-gray-800 px-6 pt-5 pb-3 border-b border-gray-200 dark:border-gray-700 text-left">
              <h3 className="text-lg font-bold text-gray-900 dark:text-white">Build Options</h3>
              <p className="m-0 text-xs text-gray-600 dark:text-gray-300">Choose how to build <strong>{title}</strong> for the web.</p>
            </div>

            <div className="px-6 py-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600 dark:text-gray-300 text-left">
                <span>
                  Active web build: <strong>{hasPresentWebArtifact(game) ? `present (${game.builtSdkTarget || (game.activeWebHostSdkVersion ? `${game.activeWebHostSdkVersion} host` : 'SDK unknown')})` : `not present (${game?.webArtifactState || 'none'})`}</strong>
                </span>
                {Array.isArray(game?.failedBuilds) && game.failedBuilds.length > 0 && (
                  <details data-testid="build-options-failed-history">
                    <summary className="cursor-pointer text-amber-700 dark:text-amber-300 font-medium">
                      {game.failedBuilds.length} failed attempt{game.failedBuilds.length === 1 ? '' : 's'} — view recent routes
                    </summary>
                    <ul className="mt-1 p-2 rounded bg-amber-500/10 list-none space-y-1">
                      {game.failedBuilds.slice(0, 3).map(f => (
                        <li key={f.id} className="flex flex-wrap items-center gap-2">
                          <span>{failedBuildRouteLabel(f)}{f.label ? ` (${f.label})` : ''}</span>
                          <Link to={`/build-log/${f.jobId}`} className="underline">Log</Link>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-left">
                {/* Primary build inputs */}
                <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 p-3.5 space-y-3" data-testid="build-slot-options">
                  <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300">Build settings</h4>
                  <div>
                    <label className="block mb-1 text-xs font-medium text-gray-700 dark:text-gray-200" htmlFor="build-slot-select">Build destination</label>
                    <select
                      id="build-slot-select"
                      data-testid="build-slot-select"
                      value={buildOptions.slot || 'auto'}
                      onChange={(e) => setBuildOptions(prev => ({ ...prev, slot: e.target.value }))}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                    >
                      <option value="auto">Auto — pick safe destination</option>
                      <option value="active">Active web build</option>
                      <option value="candidate">Candidate slot</option>
                    </select>
                    <p className="m-0 mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                      {lanePreviewSdk?.lanePreview?.flags?.playwrightGate
                        ? 'Browser verification gate is on: every build stages as candidate first.'
                        : 'Browser verification gate is off: Auto picks candidate when SDK or patches differ from active.'}
                    </p>
                  </div>
                  <div>
                    <label className="block mb-1 text-xs font-medium text-gray-700 dark:text-gray-200" htmlFor="build-label-input">Build label <span className="font-normal text-gray-500">(optional)</span></label>
                    <input
                      id="build-label-input"
                      type="text"
                      maxLength={120}
                      value={buildLabel}
                      onChange={(e) => setBuildLabel(e.target.value)}
                      placeholder="e.g. 8.5.2 baseline, no patches"
                      data-testid="build-label-input"
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white placeholder-gray-400"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={buildOptions.usePatches !== false}
                      onChange={(e) => setBuildOptions(prev => ({ ...prev, usePatches: e.target.checked }))}
                      className="w-3.5 h-3.5 rounded border-gray-400 text-blue-600"
                    />
                    Apply enabled patches
                  </label>
                  <div className="pt-2 border-t border-gray-200 dark:border-gray-700 space-y-1.5" data-testid="legacy-image-lookup-section">
                    <label className="block text-xs font-medium text-gray-700 dark:text-gray-200" htmlFor="legacy-image-lookup-select">
                      Image lookup folders <span className="font-mono font-normal text-gray-500 dark:text-gray-400">(config.search_prefixes)</span>
                    </label>
                    <p className="m-0 text-[11px] leading-relaxed text-gray-600 dark:text-gray-300">
                      Controls where Ren'Py looks when a script asks for a file by short name (like <code className="font-mono">"bg room.png"</code> instead of <code className="font-mono">"images/bg room.png"</code>). Games built on older Ren'Py often expect <code className="font-mono">["", "images/"]</code> (check <code className="font-mono">game/</code>, then <code className="font-mono">game/images/</code>), while the build host SDK may only search <code className="font-mono">[""]</code>. Without that fallback, images inside <code className="font-mono">game/images/</code> referenced by bare filename won't be found.
                    </p>
                    <select
                      id="legacy-image-lookup-select"
                      data-testid="legacy-image-lookup-select"
                      value={legacyImageLookupMode}
                      disabled={buildSubmitting}
                      onChange={(e) => { if (e.target.value !== legacyImageLookupMode) setLookupModalTarget(e.target.value); }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                    >
                      <option value="auto">Auto — use bundled folders unless assets collide</option>
                      <option value="on">On — force bundled folders (or ["", "images/"])</option>
                      <option value="off">Off — use host SDK default folders only</option>
                    </select>
                    {lookupPrefixes && (
                      <div className="rounded-md bg-gray-100 dark:bg-gray-900/60 px-2 py-1.5 text-[11px] text-gray-600 dark:text-gray-300 space-y-0.5" data-testid="lookup-prefixes-facts">
                        <p className="m-0 font-mono text-[10px] break-all">
                          Bundled: {JSON.stringify(lookupPrefixes.bundledPrefixes)} · Host: {JSON.stringify(lookupPrefixes.hostPrefixes)}
                        </p>
                        {lookupDecisionText && <p className="m-0">{lookupDecisionText}</p>}
                        {Array.isArray(lookupPrefixes.scriptOverrides?.prefixes) && (
                          <p className="m-0 text-gray-500 dark:text-gray-400">Note: game scripts also set search_prefixes themselves; normal script assignments run after the early fallback.</p>
                        )}
                      </div>
                    )}
                    <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                      Adds an early-init fallback script only — never edits the game on disk. Preflight checks image/video paths under the same folders, so changing it offers a rescan.
                    </p>
                  </div>
                  <div className="pt-1 border-t border-gray-200 dark:border-gray-700">
                    <CompressionOptions gameId={gameId} onChange={handleCompressionChange} />
                    {lanePreviewSdk && !lanePreviewSdk.lanePreview?.flags?.pluginRegistry && (
                      <GameSdkStatus gameId={gameId} />
                    )}
                  </div>
                </div>

                {/* Build route: lane and host SDK sit above preflight because preflight scans with them */}
                {(() => {
                  const laneFlags = lanePreviewSdk?.lanePreview?.flags || null;
                  const laneRoutingOn = Boolean(laneFlags?.laneRouting && laneFlags?.pluginRegistry);
                  const pwGateOn = laneFlags?.playwrightGate === true;
                  const defaultLane = laneDefaultForEngineVersion(lanePreviewSdk?.gameVersion, laneRoutingOn);
                  const effectiveLane = laneOverride || defaultLane;
                  const py3LaneInfo = lanePreviewSdk?.lanePreview?.lanes?.['py3-modern'] || {};
                  const py3HostConfigured = py3LaneInfo.hostRelease || lanePreviewSdk?.lanePreview?.flags?.py3ModernHostSdk || '8.6.2';
                  const py3AutoHost = py3LaneInfo.autoHostRelease || py3HostConfigured;
                  const hostPreview = py3HostPreview(effectiveLane, py3HostOverride, py3HostConfigured, py3AutoHost);
                  const effectiveHostRelease = hostPreview.hostRelease;
                  const supportedPy3Hosts = Array.isArray(py3LaneInfo.supportedHosts) && py3LaneInfo.supportedHosts.length
                    ? py3LaneInfo.supportedHosts : ['8.5.2', '8.6.2'];
                  const mpBlocked = monkeypatchBlocksAuto(game?.monkeypatchScreen);
                  const effectivePromote = !mpBlocked && (promoteOnPassTouched ? promoteOnPassDraft : defaultPromoteOnPass(buildOptions.slot || 'auto', laneOverride, pwGateOn, mpBlocked, hasPresentWebArtifact(game)));
                  const hostCached = laneHostCache.some(item => item.release === effectiveHostRelease);
                  const laneBadge = laneBadgeInfo(effectiveLane);
                  return (
                    <div className="rounded-lg border border-indigo-500/25 bg-indigo-500/5 p-3.5 space-y-2.5 text-left text-xs" data-testid="build-lane-preview">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-gray-700 dark:text-gray-200">Build route (lane &amp; host)</h4>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${laneBadge.className}`} data-testid="build-lane-badge">{laneBadge.label}</span>
                      </div>
                      <p className="m-0 text-gray-700 dark:text-gray-200">
                        Ren'Py <strong>{lanePreviewSdk?.gameVersion || 'unknown'}</strong> → host SDK <strong data-testid="build-py3-host-release">{effectiveHostRelease}</strong>
                        {effectiveLane === 'py3-modern' ? ` (${hostPreview.sourceLabel})` : ' (lane pin)'}
                        <span className="text-gray-500 dark:text-gray-400">{laneOverride ? ' · lane override' : ''}</span>
                      </p>
                      <p className={`m-0 text-[11px] font-medium ${hostCached ? 'text-green-700 dark:text-green-300' : 'text-amber-700 dark:text-amber-300'}`} data-testid="build-lane-host-cache">
                        {hostCached ? `✓ Host SDK ${effectiveHostRelease} cached on server` : `Host SDK ${effectiveHostRelease} not cached — download Job queued first`}
                      </p>
                      {effectiveLane === 'py3-modern' && laneFlags?.pluginRegistry && (
                        <div className="space-y-1" data-testid="build-py3-host-section">
                          <label className="block text-xs font-medium text-gray-800 dark:text-gray-100" htmlFor="build-py3-host-select">Host SDK override</label>
                          <select
                            id="build-py3-host-select"
                            data-testid="build-py3-host-select"
                            value={py3HostOverride}
                            onChange={(e) => setPy3HostOverride(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                          >
                            <option value="">Auto (currently {py3AutoHost})</option>
                            {supportedPy3Hosts.map(rel => {
                              const cached = laneHostCache.some(item => item.release === rel);
                              return <option key={rel} value={rel}>{rel} {cached ? '(cached)' : '(downloads first)'}</option>;
                            })}
                          </select>
                          {hostPreview.sourceLabel === 'auto from preflight' && (
                            <p className="m-0 text-[11px] text-indigo-700 dark:text-indigo-300" data-testid="build-py3-host-auto-reason">
                              {py3LaneInfo.autoHostReason || `Preflight source check selected host SDK ${py3AutoHost} for legacy .rpy syntax compatibility.`}
                            </p>
                          )}
                          {py3HostOverride && py3HostOverride !== py3AutoHost && (
                            <p className="m-0 text-[11px] text-amber-700 dark:text-amber-300">Manual host override: automatic host fallback disabled for this build.</p>
                          )}
                        </div>
                      )}
                      {effectiveLane === 'py2-pyapp' && (
                        <p className="m-0 text-[11px] text-purple-700 dark:text-purple-300">Py2 lane: host fixed at 7.6.3 · online play only (no offline cache) · isolated py2 saves.</p>
                      )}
                      <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                        {pwGateOn
                          ? (effectivePromote ? 'Stages candidate and auto-promotes on pass.' : 'Stages candidate for manual Test Play & Promote.')
                          : 'Selected destination applies directly (gate off).'}
                      </p>
                      <details className="pt-1 border-t border-indigo-500/15" data-testid="build-lane-advanced">
                        <summary className="cursor-pointer text-gray-600 dark:text-gray-300 select-none font-medium text-xs">Advanced lane override &amp; auto-promotion</summary>
                        <div className="mt-2 space-y-2">
                          <label className="block text-xs font-medium text-gray-700 dark:text-gray-200" htmlFor="build-lane-select">Lane override</label>
                          <select
                            id="build-lane-select"
                            data-testid="build-lane-select"
                            value={laneOverride}
                            onChange={(e) => setLaneOverride(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                          >
                            <option value="">{laneRoutingOn ? 'Auto (lane default)' : 'Auto (py3-modern)'}</option>
                            <option value="py3-modern">Modern Py3 (host {py3HostConfigured})</option>
                            <option value="py2-pyapp">Py2 Native Runtime (host 7.6.3)</option>
                          </select>
                          {pwGateOn && (
                            <label className={`flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200 ${mpBlocked ? 'opacity-60' : 'cursor-pointer'}`}>
                              <input
                                type="checkbox"
                                checked={effectivePromote}
                                disabled={mpBlocked}
                                onChange={(e) => { setPromoteOnPassTouched(true); setPromoteOnPassDraft(e.target.checked); }}
                                data-testid="build-promote-on-pass"
                                className="w-3.5 h-3.5 rounded border-gray-400 text-blue-600"
                              />
                              Auto-promote if build and browser verification pass
                            </label>
                          )}
                          {pwGateOn && hasPresentWebArtifact(game) && !mpBlocked && !promoteOnPassTouched && (
                            <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">Active build present — auto-promote off by default.</p>
                          )}
                          {mpBlocked && (
                            <p className="m-0 text-[11px] text-amber-700 dark:text-amber-300" data-testid="build-monkeypatch-warning">
                              Auto-promotion disabled by monkeypatch screening; manual Promote still available after review.
                            </p>
                          )}
                        </div>
                      </details>
                    </div>
                  );
                })()}
              </div>

              <WebPreflight
                gameId={gameId}
                pluginMode={Boolean(lanePreviewSdk?.lanePreview?.flags?.pluginRegistry)}
                laneOverride={laneOverride}
                hostRelease={py3HostOverride || null}
                usePatches={buildOptions.usePatches !== false}
                compressAssets={buildOptions.compressAssets !== false}
                legacyImageLookup={legacyImageLookupMode}
                lookupScanTick={lookupScanTick}
                onReportChange={setBuildPreflightData}
              />
            </div>

            <div className="sticky bottom-0 z-10 bg-white dark:bg-gray-800 px-6 py-3.5 border-t border-gray-200 dark:border-gray-700 space-y-2.5 text-left">
              {hostBlockMessages.length > 0 && (
                <div role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-2 text-xs text-red-700 dark:text-red-300 space-y-1" data-testid="build-host-block-banner">
                  <p className="m-0 font-semibold">Build refused for this host SDK — Start Build disabled</p>
                  {hostBlockMessages.map((msg, idx) => <p key={idx} className="m-0">{msg}</p>)}
                </div>
              )}
              {buildPreflightData?.activeRecipeDiffers && hasPresentWebArtifact(game) && (
                <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2" data-testid="build-recipe-diff-summary">
                  <span>
                    Differs from active build: <strong>{(buildPreflightData.activeRecipeDiffFields || []).join(', ') || 'build settings'}</strong>
                  </span>
                  {(buildOptions.slot || 'auto') !== 'candidate' && (
                    <button
                      type="button"
                      onClick={() => setBuildOptions(prev => ({ ...prev, slot: 'candidate' }))}
                      className="px-2 py-1 rounded bg-amber-600/20 hover:bg-amber-600/30 font-medium"
                    >
                      Use Candidate slot
                    </button>
                  )}
                </div>
              )}
              {buildError && (
                <div role="alert" data-testid="build-options-error" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300 space-y-1.5">
                  <p className="m-0 font-semibold">Could not start build</p>
                  <p className="m-0 whitespace-pre-wrap break-words">{buildError.message}</p>
                  <div className="flex flex-wrap gap-2">
                    {buildError.code === 'ACTIVE_RECIPE_DIFFERS' && (
                      <button
                        type="button"
                        data-testid="build-confirm-active-recipe"
                        onClick={() => { confirmActiveRecipeRef.current = true; handleConfirmBuild(); }}
                        disabled={buildSubmitting || buildTriggered}
                        className="px-2.5 py-1 rounded bg-amber-600/30 hover:bg-amber-600/40 font-medium text-amber-900 dark:text-amber-100 disabled:opacity-50"
                      >
                        Confirm overwrite of active build with this recipe
                      </button>
                    )}
                    {buildError.code?.startsWith('PATCH_') && buildOptions.usePatches !== false && (
                      <button
                        type="button"
                        data-testid="build-error-disable-patches"
                        onClick={() => {
                          setBuildOptions(prev => ({ ...prev, usePatches: false }));
                          setBuildError(null);
                        }}
                        className="px-2.5 py-1 rounded bg-red-600/20 hover:bg-red-600/30 font-medium text-red-800 dark:text-red-200"
                      >
                        Build without patches (uncheck Apply enabled patches)
                      </button>
                    )}
                  </div>
                </div>
              )}
              <div className="flex justify-end gap-3">
                <button
                  onClick={closeBuildOptionsModal}
                  disabled={buildSubmitting}
                  className="px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmBuild}
                  disabled={!buildOptions.ready || buildSubmitting || buildTriggered || startBuildBlockedByHost}
                  data-testid="start-build-button"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-sm font-semibold transition-colors disabled:opacity-50"
                >
                  {buildSubmitting ? 'Queueing…' : '🔨 Start Build'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Image lookup mode change confirmation (draft until confirmed — never auto-saves on select) */}
      {showBuildOptions && lookupModalTarget !== null && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
          onClick={() => setLookupModalTarget(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Image lookup mode changed"
          data-testid="lookup-confirm-modal"
        >
          <div
            className="w-full max-w-md rounded-xl bg-white dark:bg-gray-800 p-5 shadow-2xl border border-gray-200 dark:border-gray-700 text-left space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h4 className="m-0 text-base font-bold text-gray-900 dark:text-white">Change image lookup folders?</h4>
            <p className="m-0 text-xs text-gray-700 dark:text-gray-200">
              Switch from <strong>{legacyImageLookupMode}</strong> to <strong>{lookupModalTarget}</strong>. This changes the <code className="font-mono">search_prefixes</code> folders used by the build and the folder prefixes preflight uses to resolve image and video paths (current preflight used <strong>{legacyImageLookupMode}</strong>).
            </p>
            <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
              <strong>Rescan &amp; apply</strong> saves this mode for the game and refreshes preflight immediately. <strong>Apply without rescanning</strong> uses it as a draft here (Start Build also saves it) without rescanning. <strong>Cancel</strong> keeps the current mode.
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="lookup-modal-cancel"
                onClick={() => setLookupModalTarget(null)}
                className="px-3 py-1.5 rounded-lg bg-gray-200 dark:bg-gray-700 text-xs font-medium text-gray-800 dark:text-gray-100"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="lookup-modal-apply-draft"
                onClick={confirmLookupDraftOnly}
                className="px-3 py-1.5 rounded-lg bg-gray-600/20 hover:bg-gray-600/30 text-xs font-medium text-gray-800 dark:text-gray-100"
              >
                Apply without rescanning
              </button>
              <button
                type="button"
                data-testid="lookup-modal-rescan"
                onClick={confirmLookupAndRescan}
                className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white"
              >
                Rescan &amp; apply
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Metadata edit modal */}
      {showPatches && isAdmin && game && <PatchManagerModal gameId={gameId} title={game.vndbTitle || game.extractedTitle} onClose={() => setShowPatches(false)} onChanged={async () => { setGame(await api.get(`/library/${gameId}`)); window.dispatchEvent(new Event('vnm:library-refresh')); }} />}
      {showSaveHistory && game && !nativeOnly && <SaveHistoryModal gameId={gameId} title={game.vndbTitle || game.extractedTitle} onClose={() => setShowSaveHistory(false)} onPlay={handlePlay} />}
      {showNativeLaunch && game && (
        <NativeLaunchModal
          game={{ id: gameId, title, nativeStreamWarning: game.nativeStreamWarning, enabledPatchCount: game.enabledPatchCount }}
          onClose={() => setShowNativeLaunch(false)}
        />
      )}
      {showEditModal && game && (
        <MetadataEditModal
          game={game}
          onClose={() => setShowEditModal(false)}
          onSaved={() => {
            setShowEditModal(false);
            refetchGame();
          }}
        />
      )}
    </>
  );
}
