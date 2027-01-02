export function normalizeReferences(refs) {
  const value = refs && typeof refs === 'object' ? refs : {};
  return {
    lanePins: Array.isArray(value.lanePins) ? value.lanePins : [],
    targetGames: Array.isArray(value.targetGames) ? value.targetGames : [],
    provenanceGames: Array.isArray(value.provenanceGames) ? value.provenanceGames : [],
    targetCount: Number.isFinite(value.targetCount) ? value.targetCount : 0,
    provenanceCount: Number.isFinite(value.provenanceCount) ? value.provenanceCount : 0,
    gameCount: Number.isFinite(value.gameCount) ? value.gameCount : 0,
    truncated: Boolean(value.truncated),
  };
}

// Merge target + provenance lists into one row per game with role badges.
export function mergeReferenceGames(refs) {
  const { targetGames, provenanceGames } = normalizeReferences(refs);
  const map = new Map();
  for (const game of targetGames) {
    map.set(game.id, { id: game.id, title: game.title || game.id, badges: ['Target override'] });
  }
  for (const game of provenanceGames) {
    const existing = map.get(game.id);
    if (existing) {
      if (!existing.badges.includes('Built with')) existing.badges.push('Built with');
    } else {
      map.set(game.id, { id: game.id, title: game.title || game.id, badges: ['Built with'] });
    }
  }
  return [...map.values()];
}

export function sdkPruneWarnings(refs) {
  const { lanePins, targetCount } = normalizeReferences(refs);
  const warnings = [];
  if (lanePins.length > 0) {
    const lanes = lanePins.map(pin => pin.lane).join(', ');
    warnings.push(`Lane host pin warning: this SDK is pinned as the host for the ${lanes} lane(s). Removing it will re-download before the next build on that lane.`);
  }
  if (targetCount > 0) {
    warnings.push(targetCount === 1
      ? '1 game targets this SDK; removing it will re-download on its next build.'
      : `${targetCount} games target this SDK; removing it will re-download on their next build.`);
  }
  return warnings;
}
