import { getWebBuilderFlags } from './featureFlags.js';

export function sdkReleaseOf(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(value);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

const MAX_REFERENCE_ROWS = 200;

/**
 * Attach per-release reference metadata to cached SDK items from the builder.
 *
 * Roles are kept distinct:
 * - lanePins: lane host pins (PY3_MODERN_HOST_SDK for py3-modern, fixed 7.6.3 for py2-pyapp).
 *   A lane pin references the SDK release once, never every game built on that lane.
 * - targetGames: Game.sdkTargetRelease overrides — required for the next build unless changed.
 * - provenanceGames: historical "Built with" evidence (active builtSdkTarget or retained
 *   candidate hostSdkVersion / sdkTarget) — never blocks pruning on its own.
 */
export function annotateSdkReferences(items, games = [], candidates = [], env = process.env) {
  const flags = getWebBuilderFlags(env);
  const laneHostPins = [
    { lane: 'py3-modern', label: 'Pinned host for py3-modern lane', release: flags.py3ModernHostSdk || '8.6.2' },
    { lane: 'py2-pyapp', label: 'Pinned py2-pyapp host', release: '7.6.3' },
  ];
  const gameById = new Map(games.map(game => [game.id, game]));
  const titleOf = (game, fallbackId) => game?.vndbTitle || game?.extractedTitle || fallbackId;

  return (Array.isArray(items) ? items : []).map(item => {
    const release = item?.release || null;
    const isBaseRoot = Boolean(item?.isDefault);
    const lanePins = release
      ? laneHostPins.filter(pin => pin.release === release).map(({ lane, label }) => ({ lane, label }))
      : [];

    const targetGames = [];
    for (const game of games) {
      if (game.sdkTargetRelease && sdkReleaseOf(game.sdkTargetRelease) === release) {
        targetGames.push({ id: game.id, title: titleOf(game, game.id) });
      }
    }
    const targetIds = new Set(targetGames.map(entry => entry.id));

    const provenanceVia = new Map();
    const addProvenance = (gameId, via) => {
      if (!provenanceVia.has(gameId)) provenanceVia.set(gameId, new Set());
      provenanceVia.get(gameId).add(via);
    };
    for (const game of games) {
      if (game.builtSdkTarget && sdkReleaseOf(game.builtSdkTarget) === release) {
        addProvenance(game.id, 'activeTarget');
      }
    }
    for (const candidate of candidates) {
      if (!gameById.has(candidate.gameId)) continue;
      const hostMatch = sdkReleaseOf(candidate.hostSdkVersion) === release;
      const targetMatch = sdkReleaseOf(candidate.sdkTarget) === release;
      if (hostMatch) addProvenance(candidate.gameId, 'hostSdkVersion');
      if (targetMatch) addProvenance(candidate.gameId, 'sdkTarget');
    }

    const provenanceGames = [...provenanceVia.entries()].map(([id, viaSet]) => {
      const game = gameById.get(id);
      return { id, title: titleOf(game, id), via: [...viaSet] };
    });
    const allGameIds = new Set([...targetIds, ...provenanceVia.keys()]);

    return {
      ...item,
      isBaseRoot,
      cacheRole: isBaseRoot ? 'base-root' : 'cache-release',
      references: {
        lanePins,
        targetGames: targetGames.slice(0, MAX_REFERENCE_ROWS),
        provenanceGames: provenanceGames.slice(0, MAX_REFERENCE_ROWS),
        targetCount: targetGames.length,
        provenanceCount: provenanceGames.length,
        gameCount: allGameIds.size,
        truncated: targetGames.length > MAX_REFERENCE_ROWS || provenanceGames.length > MAX_REFERENCE_ROWS,
      },
    };
  });
}
