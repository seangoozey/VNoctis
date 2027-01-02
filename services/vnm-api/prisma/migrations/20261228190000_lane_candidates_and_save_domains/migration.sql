-- Additive candidate lane/playwright/build-outcome facts and sidecar non-default save domains.
-- No legacy save tables or primary keys are modified. Default-domain saves keep their
-- existing storage rows and namespaces, so older API code ignores these columns/tables.

ALTER TABLE "WebBuildCandidate" ADD COLUMN "buildStatus" TEXT NOT NULL DEFAULT 'succeeded';
ALTER TABLE "WebBuildCandidate" ADD COLUMN "completedAt" DATETIME;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "failureSummary" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "lane" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "hostSdkVersion" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "sourceProfile" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "saveDomain" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "promoteOnPass" BOOLEAN;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "offlineSupported" BOOLEAN;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "videoExternalizedCount" INTEGER;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "normalizerSummary" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "pluginSummary" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "playwrightStatus" TEXT NOT NULL DEFAULT 'not-run';
ALTER TABLE "WebBuildCandidate" ADD COLUMN "playwrightSummary" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "verifiedAt" DATETIME;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "promotedAt" DATETIME;

CREATE TABLE "SaveDomainSnapshot" (
    "userId" TEXT NOT NULL,
    "gameId" TEXT NOT NULL,
    "saveDomain" TEXT NOT NULL,
    "payload" TEXT NOT NULL DEFAULT '',
    "checksum" TEXT NOT NULL DEFAULT '',
    "saveChecksum" TEXT NOT NULL DEFAULT '',
    "uploadId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "directory" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    PRIMARY KEY ("userId", "gameId", "saveDomain"),
    CONSTRAINT "SaveDomainSnapshot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SaveDomainSnapshot_gameId_saveDomain_idx" ON "SaveDomainSnapshot"("gameId", "saveDomain");
