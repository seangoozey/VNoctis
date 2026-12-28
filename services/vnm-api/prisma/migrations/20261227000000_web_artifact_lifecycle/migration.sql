ALTER TABLE "Game" ADD COLUMN "activeBuildJobId" TEXT;
ALTER TABLE "Game" ADD COLUMN "webBuildDirName" TEXT;
ALTER TABLE "Game" ADD COLUMN "webArtifactState" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "Game" ADD COLUMN "webArtifactUpdatedAt" DATETIME;
ALTER TABLE "Game" ADD COLUMN "webArtifactReason" TEXT;
ALTER TABLE "Game" ADD COLUMN "webArtifactFreedBytes" BIGINT;
ALTER TABLE "Game" ADD COLUMN "sourceMissing" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Game" ADD COLUMN "sourceLastSeenAt" DATETIME;

UPDATE "Game" SET
  "webArtifactState" = CASE WHEN "buildStatus" = 'built' THEN 'present' ELSE 'none' END,
  "webArtifactUpdatedAt" = CASE WHEN "buildStatus" = 'built' THEN "builtAt" ELSE NULL END,
  "webBuildDirName" = "directoryName",
  "activeBuildJobId" = CASE WHEN "buildStatus" = 'built' THEN "buildJobId" ELSE NULL END;

CREATE TABLE "GameArtifactEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "gameId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actorUserId" TEXT,
    "bytesFreed" BIGINT,
    "previousBuiltAt" DATETIME,
    "previousSdkTarget" TEXT,
    "previousPatchRevision" INTEGER,
    "reason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "GameArtifactEvent_gameId_createdAt_idx" ON "GameArtifactEvent"("gameId", "createdAt");

CREATE TABLE "WebBuildCandidate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "gameId" TEXT NOT NULL,
    "dirName" TEXT NOT NULL UNIQUE,
    "jobId" TEXT,
    "sdkTarget" TEXT,
    "builtAt" DATETIME,
    "sizeBytes" BIGINT,
    "verdict" TEXT NOT NULL DEFAULT 'untested',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "WebBuildCandidate_gameId_createdAt_idx" ON "WebBuildCandidate"("gameId", "createdAt");

ALTER TABLE "Game" ADD COLUMN "buildSource" TEXT;
