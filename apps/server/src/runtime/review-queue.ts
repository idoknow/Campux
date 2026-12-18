import { escapeCqCode, formatReviewQueueReminderMessages, reviewQueueDefaultDisplayLimit, type ReviewQueueItem } from "../lib/bot-messages";
import type { prisma as prismaClient } from "../lib/prisma";
import { tenantRuntimeRelationFilter } from "../lib/tenant-runtime";

export const reviewQueueDisplayLimit = reviewQueueDefaultDisplayLimit;
export const reviewQueueReminderIntervalMs = 5 * 60 * 1000;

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
  priorSentAtById: Map<string, Date | null>;
  messageChunks: unknown[];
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

export async function collectOverdueReviewReminders(
  prisma: typeof prismaClient,
  now = new Date(),
  limit = reviewQueueDisplayLimit,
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
  for (const bot of bots) {
    if (seenTenantIds.has(bot.tenantId)) {
      continue;
    }
    seenTenantIds.add(bot.tenantId);

    const thresholdHours = bot.reviewQueueReminderThresholdHours;
    const periodMs = thresholdHours * 60 * 60 * 1000;
    const overdueBefore = new Date(now.getTime() - periodMs);
    // 到期条件下沉到查询：从未提醒的按 createdAt、已提醒的按上次提醒时间各自 + 阈值 <= now。
    // 只取到期稿件本身，不把整条积压队列读进内存；排序按「有效到期时间」= COALESCE(上次提醒时间, 创建时间)，
    // 两段分别取前 limit 条再归并排序截断，避免 null 排最后导致已提醒过的老稿件插队、新稿件永远轮不到。
    const overdueBase = {
      tenantId: bot.tenantId,
      status: "pending_approval" as const,
      tenant: tenantRuntimeRelationFilter,
    };
    const [neverReminded, reminded] = await Promise.all([
      prisma.post.findMany({
        where: {
          ...overdueBase,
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

    const totalOverdue = await prisma.post.count({
      where: {
        ...overdueBase,
        OR: [
          {
            reviewQueueReminderSentAt: null,
            createdAt: {
              lte: overdueBefore,
            },
          },
          {
            reviewQueueReminderSentAt: {
              not: null,
              lte: overdueBefore,
            },
          },
        ],
      },
    });

    // 收集阶段只读不写：发送成功后才由 recordReviewQueueReminderSent 落库，
    // 这样发送失败时稿件保持到期状态，下一轮扫描（5 分钟）会重试，不会静默吞掉一次催审。
    const orderedIds = candidates.map((candidate) => candidate.id);
    const posts = await prisma.post.findMany({
      where: {
        id: {
          in: orderedIds,
        },
        tenantId: bot.tenantId,
        status: "pending_approval",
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
    const orderedPosts = orderedIds
      .map((id) => postById.get(id))
      .filter((post): post is NonNullable<typeof post> => Boolean(post));
    if (orderedPosts.length === 0) {
      continue;
    }

    const items = orderedPosts.map(toReviewQueueItem);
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
      priorSentAtById: new Map(orderedPosts.map((post) => [post.id, post.reviewQueueReminderSentAt])),
      messageChunks: buildReviewQueueReminderMessages(items, thresholdHours, now, hiddenCount, undefined, bot.reviewQueueReminderAtAll),
    });
  }
  return reminders;
}

/**
 * 记录本次提醒：按「上次提醒时间」分组批量 compare-and-set，只有条件仍匹配上一轮的稿件才写入。
 * 调用方必须在群消息发送成功后才调用，发送失败则保持原状态，下一轮扫描会重试。
 */
export async function recordReviewQueueReminderSent(
  prisma: typeof prismaClient,
  reminders: ReviewQueueReminder[],
  sentAt: Date,
) {
  let total = 0;
  for (const reminder of reminders) {
    const groups = new Map<string | null, string[]>();
    for (const postId of reminder.postIds) {
      const prior = reminder.priorSentAtById.get(postId) ?? null;
      const key = prior ? prior.toISOString() : null;
      const list = groups.get(key) ?? [];
      list.push(postId);
      groups.set(key, list);
    }
    for (const [key, ids] of groups) {
      const expected = key === null ? null : new Date(key);
      const result = await prisma.post.updateMany({
        where: {
          id: {
            in: ids,
          },
          status: "pending_approval",
          reviewQueueReminderSentAt: expected,
          tenant: tenantRuntimeRelationFilter,
        },
        data: {
          reviewQueueReminderSentAt: sentAt,
        },
      });
      total += result.count;
    }
  }
  return { count: total };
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
 * 开启时用数组段：显式 text 段是字面值、不解析 CQ 码，保持原文不转义，只有第一条分片带 @。
 */
export function buildReviewQueueReminderMessages(items: ReviewQueueItem[], thresholdHours: number, now = new Date(), hiddenCount = 0, maxChars?: number, atAll = false) {
  const texts = formatReviewQueueReminderMessages(items, thresholdHours, now, hiddenCount, maxChars);
  if (!atAll) {
    return texts.map((text) => escapeCqCode(text));
  }
  return texts.map((text, index) => {
    if (index > 0) {
      return text;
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
