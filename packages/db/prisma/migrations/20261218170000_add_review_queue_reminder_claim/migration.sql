-- 催审认领：把「发送前认领」与「发送成功」两个时间点分开存。
-- sent 只在群消息成功发出后写入；claimedAt 用于多实例并发去重，claimToken 用于认领回读/提交/释放时校验归属。
ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimedAt" TIMESTAMP(3);
ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimToken" TEXT;
