import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import api from './useApi';
import useAuth from './useAuth';
import {
  galleryPlayMode,
  getNativePreset,
  readStoredNativePresetId,
  writeStoredNativePresetId,
} from '../lib/launchMode';

/**
 * Shared Gallery native-session and preset state so Play/Resume on cards, hero,
 * rows, and detail modal all behave identically and stay in sync.
 */
export default function useGalleryNative() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const userId = user?.userId || user?.id || null;

  const [presetId, setPresetIdState] = useState(() => readStoredNativePresetId(userId));
  const [nativeAllowed, setNativeAllowed] = useState(false);
  const [nativeReady, setNativeReady] = useState(false);
  const [activeByGame, setActiveByGame] = useState({});
  const [launchingGameId, setLaunchingGameId] = useState(null);
  const [launchError, setLaunchError] = useState(null);

  const setPresetId = useCallback((nextId) => {
    setPresetIdState(nextId);
    writeStoredNativePresetId(userId, nextId);
  }, [userId]);

  useEffect(() => {
    setPresetIdState(readStoredNativePresetId(userId));
  }, [userId]);

  useEffect(() => {
    let active = true;
    api.get('/native/status')
      .then((d) => {
        if (active) setNativeAllowed(Boolean(d?.enabled && d?.nativeAllowed !== false));
      })
      .catch(() => { if (active) setNativeAllowed(false); })
      .finally(() => { if (active) setNativeReady(true); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!nativeAllowed) { setActiveByGame({}); return undefined; }
    let active = true;
    const refresh = async () => {
      try {
        const d = await api.get('/native/sessions');
        if (!active) return;
        const map = {};
        for (const s of d.items || []) {
          if (s.status === 'running' || s.status === 'starting') map[s.gameId] = s;
        }
        setActiveByGame(map);
      } catch { /* transient failure keeps last known */ }
    };
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => { active = false; clearInterval(timer); };
  }, [nativeAllowed]);

  const goToNativeSession = useCallback((gameId, sessionId) => {
    navigate(`/play-native/${gameId}?session=${encodeURIComponent(sessionId)}`);
  }, [navigate]);

  /**
   * Single Gallery action:
   *  - running native session for this user+game → Resume immediately (ignores presets)
   *  - production native → start session with chosen preset and open player
   *  - production web → open browser player
   */
  const playGame = useCallback(async (game, { galleryPlayPath } = {}) => {
    if (!game?.id) return false;
    const active = activeByGame[game.id];
    if (active) {
      goToNativeSession(game.id, active.id);
      return true;
    }

    const mode = galleryPlayMode(game, { nativeAllowed });
    if (mode === 'web') {
      navigate(galleryPlayPath || `/gallery/play/${game.id}`);
      return true;
    }
    if (mode !== 'native') {
      setLaunchError({ gameId: game.id, message: 'This game is not available to launch with your current permissions.' });
      return false;
    }

    if (launchingGameId) return false;
    const preset = getNativePreset(presetId);
    setLaunchingGameId(game.id);
    setLaunchError(null);
    try {
      const created = await api.post('/native/sessions', {
        gameId: game.id,
        resolution: preset.resolution,
        gameFps: preset.gameFps,
        bitrateMbps: preset.bitrateMbps,
      });
      writeStoredNativePresetId(userId, preset.id);
      goToNativeSession(game.id, created.id);
      return true;
    } catch (err) {
      if (err.status === 409 && err.existingSessionId) {
        goToNativeSession(game.id, err.existingSessionId);
        return true;
      }
      setLaunchError({
        gameId: game.id,
        message: err.code === 'USER_SESSION_LIMIT'
          ? 'You have reached your concurrent native session limit. Stop another session and try again.'
          : (err.message || 'Could not start native session.'),
      });
      return false;
    } finally {
      setLaunchingGameId(null);
    }
  }, [activeByGame, nativeAllowed, navigate, launchingGameId, presetId, userId, goToNativeSession]);

  return {
    nativeAllowed,
    nativeReady,
    presetId,
    setPresetId,
    activeByGame,
    playGame,
    launchingGameId,
    launchError,
    clearLaunchError: () => setLaunchError(null),
  };
}
