-- CreateTable
CREATE TABLE "PostComment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "attemptId" TEXT,
    "authorUserId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "replyToId" TEXT,
    "replyToQzoneCommentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'visible',
    "deletedAt" TIMESTAMP(3),
    "deletedById" TEXT,
    "qzoneSyncState" TEXT NOT NULL DEFAULT 'none',
    "qzoneSyncError" TEXT,
    "qzoneSyncPhase" TEXT,
    "qzoneSyncSubmittedContent" TEXT,
    "qzoneSyncExcludedIds" JSONB,
    "qzoneSyncResolvedId" TEXT,
    "qzoneCommentId" TEXT,
    "syncedViaAt" BOOLEAN,
    "syncAttempts" INTEGER NOT NULL DEFAULT 0,
    "notifiedReplyIds" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PostComment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PostComment_tenantId_attemptId_createdAt_idx" ON "PostComment"("tenantId", "attemptId", "createdAt");

-- CreateIndex
CREATE INDEX "PostComment_postId_attemptId_createdAt_idx" ON "PostComment"("postId", "attemptId", "createdAt");

-- CreateIndex
CREATE INDEX "PostComment_attemptId_qzoneCommentId_idx" ON "PostComment"("attemptId", "qzoneCommentId");

-- CreateIndex
CREATE INDEX "PostComment_qzoneSyncState_idx" ON "PostComment"("qzoneSyncState");

-- AddForeignKey
ALTER TABLE "PostComment" ADD CONSTRAINT "PostComment_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostComment" ADD CONSTRAINT "PostComment_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostComment" ADD CONSTRAINT "PostComment_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "PostComment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
