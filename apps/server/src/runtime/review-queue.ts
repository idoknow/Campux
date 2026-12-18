import { randomUUID } from "node:crypto";

import { escapeCqCode, formatReviewQueueReminderMessages, reviewQueueDefaultDisplayLimit, type ReviewQueueItem } from "../lib/bot-messages";
import type { prisma as prismaClient } from "../lib/prisma";
import { tenantRuntimeRelationFilter } from "../lib/tenant-runtime";

export const reviewQueueDisplayLimit = reviewQueueDefaultDisplayLimit;
export const reviewQueueReminderIntervalMs = 5 * 60 * 1000;
/**
 * 认领租期：超过这个时间仍没发送成功（进程崩溃或发送卡死），下一轮扫描可以接管这条认领，
 * 避免「认领后崩溃」把提醒永久卡死。租期短于 5 分钟扫描周期，下一轮即可恢复。
 */
export const reviewQueueReminderClaimTtlMs = 2 * 60 * 1000;

export type ReviewQueueBot = {
  id: string;
  tenantId: string;
  qqUin: bigint;
  reviewGroupId: string | null;
  reviewQueueReminderThresholdHours: number;
  reviewQueueReminderAtAll: boolean;
};

export type ReviewQueueReminder = {
  bot: ReviewQueueBot;
  items: Array<ReviewQueueItem & { id: string }>;
  hiddenCount: number;
  postIds: string[];
  messageChunks: unknown[];
  /** 本次认领写入的唯一 token：提交/释放时用它确认「这条认领仍属于本扫描」。 */
  claimToken: string;
};

type PostForReviewQueue = {
  id: string;
  displayId: number;
  text: string;
  attachments: unknown;
  anonymous: boolean;
  createdAt: Date;
  author: {
    displayName: string | null;
    qqUin: bigint;
  };
};

export function toReviewQueueItem(post: PostForReviewQueue): ReviewQueueItem & { id: string } {
  return {
    id: post.id,
    displayId: post.displayId,
    authorName: post.author.displayName ?? "未命名",
    authorQqUin: post.author.qqUin.toString(),
    anonymous: post.anonymous,
    text: post.text,
    imageCount: countImageAttachments(post.attachments),
    createdAt: post.createdAt,
  };
}

export async function listPendingReviewQueue(prisma: typeof prismaClient, tenantId: string, limit = reviewQueueDisplayLimit) {
  const [posts, total] = await Promise.all([
    prisma.post.findMany({
      where: {
        tenantId,
        status: "pending_approval",
      },
      include: {
        author: true,
      },
      orderBy: {
        createdAt: "asc",
      },
      take: limit,
    }),
    prisma.post.count({
      where: {
        tenantId,
        status: "pending_approval",
      },
    }),
  ]);

  return {
    items: posts.map(toReviewQueueItem),
    total,
    hiddenCount: Math.max(0, total - posts.length),
  };
}

/**
 * 催审到期时刻：从未发过提醒的稿件从投稿时间起算，已发过提醒的稿件从上次提醒起算。
 * 两者都用「阈值小时」作周期，所以未处理稿件会按同一间隔持续催审，而不是只提醒一次。
 */
export function reviewQueueReminderDueAt(
  post: { createdAt: Date; reviewQueueReminderSentAt: Date | null },
  thresholdHours: number,
) {
  const base = post.reviewQueueReminderSentAt ?? post.createdAt;
  return new Date(base.getTime() + thresholdHours * 60 * 60 * 1000);
}

/**
 * 收集到期稿件并**立即原子认领**（发送前）：
 * - 到期：`(reviewQueueReminderSentAt ?? createdAt) + 阈值 <= now`，且当前没有被他人持有认领
 *   （认领为空，或认领时间早于租期起点，可接管）。
 * - 认领：逐条 compare-and-set（仍待审 + 上次提醒时间未变 + 可认领），写入独立的
 *   `reviewQueueReminderClaimedAt + reviewQueueReminderClaimToken`，不碰 `reviewQueueReminderSentAt`。
 *   因此「认领后进程崩溃」不会被当成已发送，超过租期后下一轮扫描可以接管重发。
 * - 只把认领成功且回读 token 匹配的稿件组成 reminders 返回；并发实例抢同一条时只有一个能认领成功。
 */
export async function collectOverdueReviewReminders(
  prisma: typeof prismaClient,
  now = new Date(),
  limit = reviewQueueDisplayLimit,
  claimTtlMs = reviewQueueReminderClaimTtlMs,
): Promise<ReviewQueueReminder[]> {
  const bots = await prisma.botAccount.findMany({
    where: {
      enabled: true,
      reviewQueueAutoReminderEnabled: true,
      reviewQueueReminderThresholdHours: {
        gt: 0,
      },
      reviewGroupId: {
        not: null,
      },
      tenant: tenantRuntimeRelationFilter,
    },
    orderBy: {
      createdAt: "asc",
    },
    select: {
      id: true,
      tenantId: true,
      qqUin: true,
      reviewGroupId: true,
      reviewQueueReminderThresholdHours: true,
      reviewQueueReminderAtAll: true,
    },
  });

  const reminders: ReviewQueueReminder[] = [];
  const seenTenantIds = new Set<string>();
  const claimExpiredBefore = new Date(now.getTime() - claimTtlMs);
  for (const bot of bots) {
    if (seenTenantIds.has(bot.tenantId)) {
      continue;
    }
    seenTenantIds.add(bot.tenantId);

    const thresholdHours = bot.reviewQueueReminderThresholdHours;
    const periodMs = thresholdHours * 60 * 60 * 1000;
    const overdueBefore = new Date(now.getTime() - periodMs);
    const overdueBase = {
      tenantId: bot.tenantId,
      status: "pending_approval" as const,
      tenant: tenantRuntimeRelationFilter,
    };
    // 可认领：未认领，或认领已过期（进程崩溃后可恢复，不会永久卡住）。
    const claimable = {
      OR: [
        { reviewQueueReminderClaimedAt: null },
        { reviewQueueReminderClaimedAt: { lte: claimExpiredBefore } },
      ],
    };
    // 到期条件下沉到查询；按「有效到期时间」= COALESCE(上次提醒时间, 创建时间) 排序，
    // 两段分别取前 limit 条再归并排序截断，避免 null 排最后导致已提醒过的老稿件插队、新稿件永远轮不到。
    const [neverReminded, reminded] = await Promise.all([
      prisma.post.findMany({
        where: {
          ...overdueBase,
          ...claimable,
          reviewQueueReminderSentAt: null,
          createdAt: {
            lte: overdueBefore,
          },
        },
        select: {
          id: true,
          createdAt: true,
          reviewQueueReminderSentAt: true,
        },
        orderBy: {
          createdAt: "asc",
        },
        take: limit,
      }),
      prisma.post.findMany({
        where: {
          ...overdueBase,
          ...claimable,
          reviewQueueReminderSentAt: {
            not: null,
            lte: overdueBefore,
          },
        },
        select: {
          id: true,
          createdAt: true,
          reviewQueueReminderSentAt: true,
        },
        orderBy: {
          reviewQueueReminderSentAt: "asc",
        },
        take: limit,
      }),
    ]);
    const candidates = [...neverReminded, ...reminded]
      .sort((a, b) => {
        const dueA = (a.reviewQueueReminderSentAt ?? a.createdAt).getTime();
        const dueB = (b.reviewQueueReminderSentAt ?? b.createdAt).getTime();
        return dueA - dueB || a.id.localeCompare(b.id);
      })
      .slice(0, limit);
    if (candidates.length === 0) {
      continue;
    }

    const token = randomUUID();
    const claimedIds: string[] = [];
    for (const candidate of candidates) {
      // 逐条 compare-and-set：仍待审 + 上次提醒时间等于选择时观察到的值 + 可认领；
      // 写入独立认领字段，不碰 reviewQueueReminderSentAt，避免被当成「已提醒」。
      const result = await prisma.post.updateMany({
        where: {
          id: candidate.id,
          status: "pending_approval",
          reviewQueueReminderSentAt: candidate.reviewQueueReminderSentAt,
          ...claimable,
          tenant: tenantRuntimeRelationFilter,
        },
        data: {
          reviewQueueReminderClaimedAt: now,
          reviewQueueReminderClaimToken: token,
        },
      });
      if (result.count === 1) {
        claimedIds.push(candidate.id);
      }
    }
    if (claimedIds.length === 0) {
      continue;
    }

    // 回读按自己的 token 过滤：只拿本轮真正认领到的稿件（并发实例不会互相串）。
    const posts = await prisma.post.findMany({
      where: {
        id: {
          in: claimedIds,
        },
        tenantId: bot.tenantId,
        status: "pending_approval",
        reviewQueueReminderClaimToken: token,
        tenant: tenantRuntimeRelationFilter,
      },
      include: {
        author: true,
      },
    });
    if (posts.length === 0) {
      continue;
    }
    const postById = new Map(posts.map((post) => [post.id, post]));
    const orderedPosts = claimedIds
      .map((id) => postById.get(id))
      .filter((post): post is NonNullable<typeof post> => Boolean(post));
    if (orderedPosts.length === 0) {
      continue;
    }

    const items = orderedPosts.map(toReviewQueueItem);
    // hiddenCount 统计本墙全部到期未审稿件中未在本次消息展示的部分：
    // 候选查询按 limit 截断，只统计 claimedIds 会把超出 limit 的到期稿件漏掉。
    const totalOverdue = await prisma.post.count({
      where: {
        ...overdueBase,
        OR: [
          { reviewQueueReminderSentAt: null, createdAt: { lte: overdueBefore } },
          { reviewQueueReminderSentAt: { not: null, lte: overdueBefore } },
        ],
      },
    });
    const hiddenCount = Math.max(0, totalOverdue - items.length);
    reminders.push({
      bot: {
        id: bot.id,
        tenantId: bot.tenantId,
        qqUin: bot.qqUin,
        reviewGroupId: bot.reviewGroupId,
        reviewQueueReminderThresholdHours: thresholdHours,
        reviewQueueReminderAtAll: bot.reviewQueueReminderAtAll,
      },
      items,
      hiddenCount,
      postIds: orderedPosts.map((post) => post.id),
      messageChunks: buildReviewQueueReminderMessages(items, thresholdHours, now, hiddenCount, undefined, bot.reviewQueueReminderAtAll),
      claimToken: token,
    });
  }
  return reminders;
}

/**
 * 发送成功：写入真正的提醒时间（`reviewQueueReminderSentAt = sentAt`）并清空认领。
 * 条件带 token：只有「这条认领仍属于本扫描」的稿件才写入，避免超租期被接管/并发后误写。
 * 调用方必须逐条独立调用（单条失败不影响其他条目提交/释放）。
 */
export async function commitReviewQueueReminderSent(
  prisma: typeof prismaClient,
  reminder: ReviewQueueReminder,
  sentAt: Date,
) {
  if (reminder.postIds.length === 0) {
    return { count: 0 };
  }
  return prisma.post.updateMany({
    where: {
      id: {
        in: reminder.postIds,
      },
      status: "pending_approval",
      reviewQueueReminderClaimToken: reminder.claimToken,
      tenant: tenantRuntimeRelationFilter,
    },
    data: {
      reviewQueueReminderSentAt: sentAt,
      reviewQueueReminderClaimedAt: null,
      reviewQueueReminderClaimToken: null,
    },
  });
}

/**
 * 发送失败：只清空本扫描 token 名下的认领，恢复为「到期可重试」；不影响已写入的 sent 时间或别人的认领。
 * 同样逐条独立调用，单条失败不会阻断其他条目释放。
 */
export async function releaseReviewQueueReminderClaim(
  prisma: typeof prismaClient,
  reminder: ReviewQueueReminder,
) {
  if (reminder.postIds.length === 0) {
    return { count: 0 };
  }
  return prisma.post.updateMany({
    where: {
      id: {
        in: reminder.postIds,
      },
      status: "pending_approval",
      reviewQueueReminderClaimToken: reminder.claimToken,
      tenant: tenantRuntimeRelationFilter,
    },
    data: {
      reviewQueueReminderClaimedAt: null,
      reviewQueueReminderClaimToken: null,
    },
  });
}

export async function markReviewQueueReminderSent(prisma: typeof prismaClient, postIds: string[], sentAt = new Date()) {
  if (postIds.length === 0) {
    return { count: 0 };
  }
  return prisma.post.updateMany({
    where: {
      id: {
        in: postIds,
      },
      status: "pending_approval",
      reviewQueueReminderSentAt: null,
      tenant: tenantRuntimeRelationFilter,
    },
    data: {
      reviewQueueReminderSentAt: sentAt,
    },
  });
}

/**
 * 组装催审消息段。未开启 @全体成员 时发纯文本字符串（OneBot 会解析 CQ 码，所以整段转义）；
 * 开启时用数组段：显式 text 段是字面值、不解析 CQ 码，保持原文不转义，只有第一条分片带 @；
 * 后续纯字符串分片同样转义（OneBot 会把它们当 CQ 码解析）。
 */
export function buildReviewQueueReminderMessages(items: ReviewQueueItem[], thresholdHours: number, now = new Date(), hiddenCount = 0, maxChars?: number, atAll = false) {
  const texts = formatReviewQueueReminderMessages(items, thresholdHours, now, hiddenCount, maxChars);
  if (!atAll) {
    return texts.map((text) => escapeCqCode(text));
  }
  return texts.map((text, index) => {
    if (index > 0) {
      return escapeCqCode(text);
    }
    return [
      { type: "at", data: { qq: "all" } },
      { type: "text", data: { text } },
    ];
  });
}

function countImageAttachments(attachments: unknown) {
  if (!Array.isArray(attachments)) {
    return 0;
  }
  return attachments.filter((attachment) => {
    if (!attachment || typeof attachment !== "object") {
      return false;
    }
    return (attachment as { kind?: unknown }).kind === "image";
  }).length;
}
