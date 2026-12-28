-- Retain build records, labels, and notes even after web build files are deleted.
ALTER TABLE "Game" ADD COLUMN "webBuildLabel" TEXT;
ALTER TABLE "Game" ADD COLUMN "webBuildNotes" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "label" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "notes" TEXT;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "removedAt" DATETIME;
ALTER TABLE "WebBuildCandidate" ADD COLUMN "removedReason" TEXT;
