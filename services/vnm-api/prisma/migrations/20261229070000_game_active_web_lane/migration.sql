-- Track lane and offline capability of the active web build for save domain selection.
ALTER TABLE "Game" ADD COLUMN "activeWebLane" TEXT;
ALTER TABLE "Game" ADD COLUMN "activeWebOfflineSupported" BOOLEAN;
