ALTER TABLE "User" ADD COLUMN "nativeStreamAllowed" BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE "NativeSession" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "gameId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'starting',
  "resolution" TEXT NOT NULL DEFAULT '1920x1080',
  "gameFps" INTEGER NOT NULL DEFAULT 30,
  "bitrateMbps" REAL NOT NULL DEFAULT 12.0,
  "skipSplash" BOOLEAN NOT NULL DEFAULT true,
  "hostUdpPort" INTEGER,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastViewerAt" DATETIME,
  "stoppedAt" DATETIME
);
CREATE INDEX "NativeSession_userId_createdAt_idx" ON "NativeSession"("userId", "createdAt");
CREATE INDEX "NativeSession_userId_gameId_status_idx" ON "NativeSession"("userId", "gameId", "status");
