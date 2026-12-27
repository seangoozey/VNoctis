import { useState, useEffect, useCallback, useMemo } from 'react';
import api from './useApi';
import { galleryPlayMode } from '../lib/launchMode';

/**
 * Minimum number of games required for a tag-based row to appear.
 */
const MIN_TAG_ROW_SIZE = 3;

/**
 * Maximum number of tag-based rows to display.
 */
const MAX_TAG_ROWS = 8;

/**
 * Read-only hook for the gallery view.
 * Fetches Gallery-eligible production games (Web and Native modes) and computes
 * Netflix-style category rows. Native-only entries are filtered to users allowed
 * to stream native games.
 *
 * @param {{ nativeAllowed?: boolean, nativeReady?: boolean }} options
 */
export default function useGallery({ nativeAllowed = true, nativeReady = true } = {}) {
  const [games, setGames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');

  const fetchGames = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get('/library?forGallery=true');
      setGames(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err.message || 'Failed to fetch games');
    } finally {
      setLoading(false);
    }
  }, []);

  // Toggle favorite on a game — optimistic update + API call
  const toggleFavorite = useCallback(async (gameId) => {
    const game = games.find((g) => g.id === gameId);
    if (!game) return;
    const newFav = !game.favorite;
    // Optimistic update
    setGames((prev) =>
      prev.map((g) => (g.id === gameId ? { ...g, favorite: newFav } : g))
    );
    try {
      if (newFav) {
        await api.post(`/favorites/${gameId}`);
      } else {
        await api.delete(`/favorites/${gameId}`);
      }
    } catch {
      // Revert on failure
      setGames((prev) =>
        prev.map((g) => (g.id === gameId ? { ...g, favorite: !newFav } : g))
      );
    }
  }, [games]);

  useEffect(() => {
    fetchGames();
  }, [fetchGames]);

  // Production Gallery eligibility for this user (also enforced server-side by forGallery=true)
  const visibleGames = useMemo(() => {
    if (!nativeReady) return games;
    return games.filter((g) => galleryPlayMode(g, { nativeAllowed }) !== null);
  }, [games, nativeAllowed, nativeReady]);

  // Pick featured games for hero rotation: random selection (prefer rated games)
  const featuredGames = useMemo(() => {
    if (!visibleGames.length) return [];
    const pool = visibleGames.filter((g) => g.vndbRating != null);
    const candidates = pool.length >= 5 ? pool : visibleGames;
    return shuffle(candidates).slice(0, Math.min(5, candidates.length));
  }, [visibleGames]);

  // Compute Netflix-style category rows
  const rows = useMemo(() => {
    if (!visibleGames.length) return [];
    const result = [];

    // 1. Recently Added — sorted by createdAt desc
    const recentlyAdded = [...visibleGames]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 20);
    if (recentlyAdded.length > 0) {
      result.push({ title: 'Recently Added', games: recentlyAdded });
    }

    // 2. My Favorites — user-curated list (shuffled)
    const favorites = visibleGames.filter((g) => g.favorite);
    if (favorites.length > 0) {
      result.push({ title: '❤️ My Favorites', games: shuffle(favorites) });
    }

    // 3. Top Rated — rating ≥ 7, sorted desc
    const topRated = [...visibleGames]
      .filter((g) => g.vndbRating != null && g.vndbRating >= 7)
      .sort((a, b) => b.vndbRating - a.vndbRating);
    if (topRated.length >= 2) {
      result.push({ title: 'Top Rated', games: topRated });
    }

    // 3. Quick Plays — length < 120 min (shuffled)
    const quickPlays = visibleGames.filter(
      (g) => g.lengthMinutes != null && g.lengthMinutes > 0 && g.lengthMinutes < 120
    );
    if (quickPlays.length >= 2) {
      result.push({ title: 'Quick Plays', games: shuffle(quickPlays) });
    }

    // 4. Tag-based rows — group by most common tags
    const tagMap = new Map();
    for (const game of visibleGames) {
      const tags = Array.isArray(game.tags) ? game.tags : safeJsonParse(game.tags, []);
      for (const tag of tags) {
        if (tag.spoiler && tag.spoiler > 0) continue;
        const name = tag.name;
        if (!tagMap.has(name)) tagMap.set(name, []);
        tagMap.get(name).push(game);
      }
    }

    // Pick tag rows — shuffle which tags appear and shuffle games within each
    const tagRows = shuffle(
      [...tagMap.entries()].filter(([, tagGames]) => tagGames.length >= MIN_TAG_ROW_SIZE)
    ).slice(0, MAX_TAG_ROWS);

    for (const [tagName, tagGames] of tagRows) {
      result.push({ title: tagName, games: shuffle(tagGames) });
    }

    // 5. All Games — full collection sorted by title
    const allGames = [...visibleGames].sort((a, b) => {
      const tA = (a.vndbTitle || a.extractedTitle || '').toLowerCase();
      const tB = (b.vndbTitle || b.extractedTitle || '').toLowerCase();
      return tA.localeCompare(tB);
    });
    if (allGames.length > 0) {
      result.push({ title: 'All Games', games: allGames });
    }

    return result;
  }, [visibleGames]);

  // Search results — flat filtered list when user is searching
  const searchResults = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const q = searchQuery.toLowerCase();
    return visibleGames.filter((g) => {
      const title = (g.vndbTitle || g.extractedTitle || '').toLowerCase();
      const dev = (g.developer || '').toLowerCase();
      const synopsis = (g.synopsis || '').toLowerCase();
      return title.includes(q) || dev.includes(q) || synopsis.includes(q);
    });
  }, [visibleGames, searchQuery]);

  return {
    games: visibleGames,
    loading,
    error,
    refetch: fetchGames,
    featuredGames,
    rows,
    searchQuery,
    setSearchQuery,
    searchResults,
    toggleFavorite,
  };
}

/**
 * Safely parse a JSON string, returning a fallback on failure.
 */
function safeJsonParse(str, fallback) {
  if (Array.isArray(str)) return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/**
 * Fisher-Yates shuffle — returns a new shuffled copy (does not mutate).
 */
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
