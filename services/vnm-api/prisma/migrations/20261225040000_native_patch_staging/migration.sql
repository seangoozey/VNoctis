ALTER TABLE "NativeSession" ADD COLUMN "patchCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "NativeSession" ADD COLUMN "patchStageToken" TEXT;
