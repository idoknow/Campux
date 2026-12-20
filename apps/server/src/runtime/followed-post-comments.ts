import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../lib/prisma";
import { tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import { readFollowedPostCommentNotifyDisabledTenantIds } from "../lib/tenant-metadata";

/**
 * Pushes an abbreviated "new comments" digest to users who followed their own
 * published posts. Fires twice a day at Beijing 10:00 and 22:00 (12h apart),
 * both well clear of the UTC+8 sleeping window. Content is intentionally
 * truncated — we only tell the user how many new comments arrived plus a short
 * preview, not the full comment text, and point them to the site for details.
 *
 * The scheduler ticks every 10 minutes and only acts when the current Beijing
 * hour matches a push slot and that slot has not already run today (tracked via
 * each follow's lastPushedAt). "New" is measured against lastPushedCommentCount,
 * which is seeded at follow time so a user is never spammed with comments that
 * predate their follow.
 */

const tickIntervalMs = 10 * 60 * 1000;
const beijingPushHours = [10, 22];
const beijingOffsetMs = 8 * 60 * 60 * 1000;
const perUserSpacingMs = 800;
const maxPreviewComments = 3;
const previewContentMax = 18;

type CommentDigestSender = {
  sendPrivateMessageViaTenantBots(
    tenantId: string,
    userQqUin: string | bigint,
    message: string,
    excludeBotAccountId?: string,
  ): Promise<boolean | "delivered" | "unknown" | "failed">;
};

type StoredComment = {
  uin?: unknown;
  name?: unknown;
  content?: unknown;
  createdAt?: unknown;
};

export function registerFollowedPostCommentScheduler({ caller, logger }: { caller: CommentDigestSender; logger: FastifyBaseLogger }) {
  async function tick() {
    const now = new Date();
    if (!isBeijingPushHour(now)) {
      return;
    }
    const result = await pushFollowedPostCommentDigests(caller, logger, now);
    if (result.pushed > 0 || result.uncertain > 0) {
      logger.info({ pushed: result.pushed, uncertain: result.uncertain }, "followed post comment digest processed");
    }
  }

  const timer = setInterval(() => {
    void tick().catch((error) => logger.warn({ error }, "followed post comment digest tick failed"));
  }, tickIntervalMs);
  return () => clearInterval(timer);
}

export function beijingParts(date: Date) {
  const shifted = new Date(date.getTime() + beijingOffsetMs);
  return {
    hour: shifted.getUTCHours(),
    // YYYY-MM-DD in Beijing time, used to detect "already pushed in this slot today".
    dayKey: `${shifted.getUTCFullYear()}-${shifted.getUTCMonth() + 1}-${shifted.getUTCDate()}`,
  };
}

export function isBeijingPushHour(date: Date) {
  return beijingPushHours.includes(beijingParts(date).hour);
}

/**
 * Returns the start of the current push slot (the most recent Beijing push-hour
 * boundary) as a UTC Date. A follow whose lastPushedAt is at/after this instant
 * has already been handled in this slot.
 */
function currentSlotStart(now: Date): Date {
  const shifted = new Date(now.getTime() + beijingOffsetMs);
  shifted.setUTCMinutes(0, 0, 0);
  return new Date(shifted.getTime() - beijingOffsetMs);
}

const followDigestInclude = {
  user: {
    select: {
      qqUin: true,
    },
  },
  post: {
    select: {
      id: true,
      displayId: true,
      tenantId: true,
      qzonePostMetrics: {
        select: {
          commentCount: true,
          comments: true,
        },
      },
    },
  },
} as const;

type FollowDigestRow = {
  id: string;
  lastPushedAt: Date | null;
  lastPushedCommentCount: number;
  user: { qqUin: bigint };
  post: {
    id: string;
    displayId: number;
    tenantId: string;
    qzonePostMetrics: { commentCount: number | null; comments: unknown }[];
  };
};

/**
 * 墙面设置里可关闭「关注稿件评论通知」。关闭后整墙停止推送（含定时与手动），
 * 且不推进 lastPushedAt 基线，重新开启后下一轮补推关闭期间的新增评论。
 */
async function filterFollowerDigestsByNotifySwitch<T extends { post: { tenantId: string } }>(follows: T[]): Promise<T[]> {
  const disabledTenantIds = await readFollowedPostCommentNotifyDisabledTenantIds(prisma);
  if (disabledTenantIds.size === 0) {
    return follows;
  }
  return follows.filter((follow) => !disabledTenantIds.has(follow.post.tenantId));
}

type FollowDigestOutcome = "pushed" | "uncertain" | "none" | "failed";

type FollowBaselineWrite = {
  lastPushedAt: Date;
  lastPushedCommentCount: number;
  /** 进程内单调序号：评论数可下降，必须按基线写入顺序判断新旧。 */
  sequence: number;
  /** 读到该关注行与指标快照后的观测时间，仅在没有进程内序号记录时作为新旧兜底依据。 */
  observedAt: Date;
};

/** 发送成功后基线写入失败的回调记录：与发送结果分离，下一次处理时先补齐基线避免重复发送同一批摘要。 */
const pendingFollowBaselineWrites = new Map<string, FollowBaselineWrite>();
let followBaselineSequence = 0;
const latestPersistedFollowBaselineSequence = new Map<string, number>();

export function isPendingFollowBaselineStale(
  pending: { observedAt: Date; sequence: number },
  follow: { lastPushedAt: Date | null },
  latestPersistedSequence: number | undefined,
) {
  // 同一进程内按观测/决策顺序判断新旧：请求入口的 now 可能早于实际读到的新基线，
  // 评论数也可能下降，因此都不能替代序号。
  if (latestPersistedSequence !== undefined) {
    return pending.sequence <= latestPersistedSequence;
  }
  if (follow.lastPushedAt && pending.observedAt.getTime() < follow.lastPushedAt.getTime()) {
    return true;
  }
  return false;
}

async function persistFollowBaseline(followId: string, data: FollowBaselineWrite, logger: FastifyBaseLogger): Promise<boolean> {
  try {
    const latestSequence = latestPersistedFollowBaselineSequence.get(followId);
    if (latestSequence !== undefined && data.sequence < latestSequence) {
      logger.warn(
        { followId, sequence: data.sequence, latestSequence },
        "skipped stale follow digest baseline write",
      );
      const pending = pendingFollowBaselineWrites.get(followId);
      if (pending && pending.sequence <= data.sequence) {
        pendingFollowBaselineWrites.delete(followId);
      }
      return true;
    }
    await prisma.postFollow.update({
      where: { id: followId },
      data: {
        lastPushedAt: data.lastPushedAt,
        lastPushedCommentCount: data.lastPushedCommentCount,
      },
    });
    if (latestSequence === undefined || data.sequence > latestSequence) {
      latestPersistedFollowBaselineSequence.set(followId, data.sequence);
    }
    const pending = pendingFollowBaselineWrites.get(followId);
    if (pending && pending.sequence <= data.sequence) {
      pendingFollowBaselineWrites.delete(followId);
    }
    return true;
  } catch (error) {
    logger.warn({ error, followId }, "failed to persist follow digest baseline");
    return false;
  }
}

/**
 * Sends (or advances the marker for) a single follow's comment digest. Shared by
 * the twice-daily scheduler and the manual single-post push endpoint so both
 * behave identically. `uncertain` means the message may have reached the user
 * (timeout/disconnect): the baseline still advances to avoid duplicate resends,
 * but the send is not counted as a confirmed push.
 */
async function processFollowDigest(follow: FollowDigestRow, caller: CommentDigestSender, logger: FastifyBaseLogger, now: Date): Promise<FollowDigestOutcome> {
  const metrics = follow.post.qzonePostMetrics;
  const totalCommentCount = metrics.reduce((sum, metric) => sum + (metric.commentCount ?? 0), 0);
  let previous = follow.lastPushedCommentCount;
  const sequence = ++followBaselineSequence;
  const observedAt = new Date();

  // 上一次已发送但基线写入失败的记录：先尝试补写基线；补写仍失败时本轮不再发送，避免重复摘要。
  // 若期间已有更新基线落库（重叠调用），丢弃过期 pending，避免覆盖更新基线造成重复通知。
  const pendingBaseline = pendingFollowBaselineWrites.get(follow.id);
  if (pendingBaseline) {
    const latestPersistedSequence = latestPersistedFollowBaselineSequence.get(follow.id);
    if (isPendingFollowBaselineStale(pendingBaseline, follow, latestPersistedSequence)) {
      pendingFollowBaselineWrites.delete(follow.id);
      logger.warn({ followId: follow.id, postId: follow.post.id }, "discarded stale pending follow digest baseline");
    } else {
      const flushed = await persistFollowBaseline(follow.id, pendingBaseline, logger);
      if (!flushed) {
        logger.warn({ followId: follow.id, postId: follow.post.id }, "pending follow digest baseline not persisted; skipping digest send");
        return "none";
      }
      pendingFollowBaselineWrites.delete(follow.id);
      previous = Math.max(previous, pendingBaseline.lastPushedCommentCount);
    }
  }

  const newCount = totalCommentCount - previous;

  // Nothing new since last push (or comments were deleted): just advance the
  // slot marker without messaging, so we don't recheck this follow until the
  // next slot.
  if (newCount <= 0) {
    await persistFollowBaseline(
      follow.id,
      { lastPushedAt: now, lastPushedCommentCount: Math.max(totalCommentCount, 0), sequence, observedAt },
      logger,
    );
    return "none";
  }

  const previews = collectCommentPreviews(metrics.map((metric) => metric.comments));
  const message = buildDigestMessage(follow.post.displayId, totalCommentCount, newCount, previews);

  let delivered: boolean | "delivered" | "unknown" | "failed";
  try {
    delivered = await caller.sendPrivateMessageViaTenantBots(follow.post.tenantId, follow.user.qqUin, message);
  } catch (error) {
    logger.warn({ error, followId: follow.id, postId: follow.post.id }, "followed post comment digest send failed");
    return "failed";
  }

  const isDelivered = delivered === true || delivered === "delivered";
  const isUnknown = delivered === "unknown";
  if (!isDelivered && !isUnknown) {
    // 明确的发送前失败/拒绝：基线不推进，下一轮仍可重新发送。
    logger.debug({ followId: follow.id, postId: follow.post.id }, "followed post comment digest not delivered, no online bot");
    return "failed";
  }

  const baseline: FollowBaselineWrite = { lastPushedAt: now, lastPushedCommentCount: totalCommentCount, sequence, observedAt };
  const persisted = await persistFollowBaseline(follow.id, baseline, logger);
  if (!persisted) {
    const latestPersistedSequence = latestPersistedFollowBaselineSequence.get(follow.id);
    if (isPendingFollowBaselineStale(baseline, follow, latestPersistedSequence)) {
      logger.warn(
        { followId: follow.id, postId: follow.post.id, delivery: isUnknown ? "unknown" : "delivered" },
        "discarded stale follow digest baseline write failure after newer baseline persisted",
      );
    } else {
      const existingPending = pendingFollowBaselineWrites.get(follow.id);
      if (!existingPending || baseline.sequence > existingPending.sequence) {
        pendingFollowBaselineWrites.set(follow.id, baseline);
      }
      logger.warn(
        { followId: follow.id, postId: follow.post.id, delivery: isUnknown ? "unknown" : "delivered" },
        "followed post comment digest baseline write failed; delivery outcome preserved for later retry",
      );
    }
  }
  if (isUnknown) {
    logger.warn({ followId: follow.id, postId: follow.post.id }, "followed post comment digest delivery uncertain; baseline advanced");
    return "uncertain";
  }
  return "pushed";
}

export async function pushFollowedPostCommentDigests(caller: CommentDigestSender, logger: FastifyBaseLogger, now: Date = new Date()) {
  const slotStart = currentSlotStart(now);
  const follows = await filterFollowerDigestsByNotifySwitch(await prisma.postFollow.findMany({
    where: {
      OR: [{ lastPushedAt: null }, { lastPushedAt: { lt: slotStart } }],
      post: {
        status: "published",
        tenant: tenantRuntimeRelationFilter,
      },
    },
    include: followDigestInclude,
  }));

  let pushed = 0;
  let uncertain = 0;
  let spacingIndex = 0;
  for (const follow of follows) {
    if (spacingIndex > 0) {
      await delay(perUserSpacingMs);
    }
    spacingIndex += 1;
    const outcome = await processFollowDigest(follow, caller, logger, now);
    if (outcome === "pushed") {
      pushed += 1;
    } else if (outcome === "uncertain") {
      uncertain += 1;
    }
  }

  return { pushed, uncertain };
}

/**
 * Manually pushes the comment digest for every follow on a single post,
 * bypassing the twice-daily Beijing-hour gate. Used by the admin "立即推送评论
 * 摘要" endpoint to notify an author on demand right after a comment collection.
 * Reuses the same per-follow logic (baseline diff, marker advance, single online
 * tenant bot) so a manual push and the scheduled push stay consistent and never
 * double-report the same comments.
 */
export async function pushFollowedPostCommentDigestForPost(postId: string, caller: CommentDigestSender, logger: FastifyBaseLogger, now: Date = new Date()) {
  const follows = await filterFollowerDigestsByNotifySwitch(await prisma.postFollow.findMany({
    where: {
      postId,
      post: {
        status: "published",
        tenant: tenantRuntimeRelationFilter,
      },
    },
    include: followDigestInclude,
  }));

  let pushed = 0;
  let uncertain = 0;
  let spacingIndex = 0;
  for (const follow of follows) {
    if (spacingIndex > 0) {
      await delay(perUserSpacingMs);
    }
    spacingIndex += 1;
    const outcome = await processFollowDigest(follow, caller, logger, now);
    if (outcome === "pushed") {
      pushed += 1;
    } else if (outcome === "uncertain") {
      uncertain += 1;
    }
  }

  return { follows: follows.length, pushed, uncertain };
}

export function collectCommentPreviews(rawColumns: unknown[]): string[] {
  const all: { createdAt: number; text: string }[] = [];
  for (const column of rawColumns) {
    if (!Array.isArray(column)) {
      continue;
    }
    for (const raw of column as StoredComment[]) {
      if (!raw || typeof raw !== "object") {
        continue;
      }
      const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "匿名";
      const content = typeof raw.content === "string" ? raw.content.trim() : "";
      const createdAt = typeof raw.createdAt === "string" ? Date.parse(raw.createdAt) : NaN;
      all.push({
        createdAt: Number.isNaN(createdAt) ? 0 : createdAt,
        text: `${name}：${truncate(content || "（无文字内容）", previewContentMax)}`,
      });
    }
  }
  // Newest first so the preview shows the latest activity.
  all.sort((left, right) => right.createdAt - left.createdAt);
  return all.slice(0, maxPreviewComments).map((entry) => entry.text);
}

export function buildDigestMessage(displayId: number, totalCount: number, newCount: number, previews: string[]): string {
  const lines = [
    `你关注的稿件 #${displayId} 有新评论`,
    `新增 ${newCount} 条，当前共 ${totalCount} 条`,
  ];
  if (previews.length > 0) {
    lines.push("", "最新几条：");
    for (const preview of previews) {
      lines.push(`· ${preview}`);
    }
  }
  lines.push("", "完整评论请在稿件页查看。");
  return lines.join("\n");
}

function truncate(value: string, max: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) {
    return oneLine;
  }
  return `${oneLine.slice(0, max)}…`;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
