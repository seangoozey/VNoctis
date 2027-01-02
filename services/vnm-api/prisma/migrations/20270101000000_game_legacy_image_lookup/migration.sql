-- Per-game legacy search_prefixes (images/ fallback) policy: auto (collision-guarded), on (forced), off (disabled).
ALTER TABLE "Game" ADD COLUMN "legacyImageLookup" TEXT NOT NULL DEFAULT 'auto';
