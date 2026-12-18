import { describe, expect, test } from "bun:test";

import {
  collectOverdueReviewReminders,
  commitReviewQueueReminderSent,
  releaseReviewQueueReminderClaim,
} from "./review-queue";

const HOUR = 60 * 60 * 1000;
const now = new Date("2026-12-18T12:00:00.000Z");

type FakePost = {
  id: string;
  tenantId: string;
  status: string;
  displayId: number;
  text: string;
  attachments: unknown[];
  anonymous: boolean;
  createdAt: Date;
  reviewQueueReminderSentAt: Date | null;
  reviewQueueReminderClaimedAt: Date | null;
  reviewQueueReminderClaimToken: string | null;
  author: { displayName: string | null; qqUin: bigint };
};

type Where = {
  tenantId?: string;
  status?: string;
  id?: string | { in: string[] };
  createdAt?: { lte?: Date };
  reviewQueueReminderSentAt?: Date | null | { not?: Date | null; lte?: Date };
  reviewQueueReminderClaimedAt?: Date | null | { lte?: Date };
  reviewQueueReminderClaimToken?: string | null;
  OR?: Where[];
};

type FindManyArgs = {
  where: Where;
  orderBy?: unknown;
  include?: unknown;
  select?: unknown;
  take?: number;
};

function matchesDateCondition(
  value: Date | null,
  condition: Date | null | { not?: Date | null; lte?: Date } | undefined,
): boolean {
  if (condition === undefined) return true;
  if (condition === null) return value === null;
  if (condition instanceof Date) return value !== null && value.getTime() === condition.getTime();
  if (condition.lte && value === null) return false;
  if (condition.lte && value !== null && value.getTime() > condition.lte.getTime()) return false;
  if (condition.not !== undefined && condition.not !== null && value === null) return false;
  return true;
}

function matchesWhere(post: FakePost, where: Where): boolean {
  if (where.tenantId && post.tenantId !== where.tenantId) return false;
  if (where.status && post.status !== where.status) return false;
  if (typeof where.id === "string" && post.id !== where.id) return false;
  if (typeof where.id === "object" && where.id?.in && !where.id.in.includes(post.id)) return false;
  if (where.createdAt?.lte && post.createdAt.getTime() > where.createdAt.lte.getTime()) return false;
  if (!matchesDateCondition(post.reviewQueueReminderSentAt, where.reviewQueueReminderSentAt)) return false;
  if (where.reviewQueueReminderClaimedAt !== undefined && !matchesDateCondition(post.reviewQueueReminderClaimedAt, where.reviewQueueReminderClaimedAt)) return false;
  if (where.reviewQueueReminderClaimToken !== undefined && post.reviewQueueReminderClaimToken !== where.reviewQueueReminderClaimToken) return false;
  if (where.OR && !where.OR.some((cond) => matchesWhere(post, cond))) return false;
  return true;
}

function createFakePrisma(posts: FakePost[]) {
  const prisma = {
    botAccount: {
      findMany: async () => [
        {
          id: "bot-1",
          tenantId: "tenant-1",
          qqUin: BigInt("10001"),
          reviewGroupId: "group-1",
          reviewQueueReminderThresholdHours: 6,
          reviewQueueReminderAtAll: false,
        },
      ],
    },
    post: {
      findMany: async (args: FindManyArgs) => {
        const matched = posts.filter((post) => matchesWhere(post, args.where));
        return typeof args.take === "number" ? matched.slice(0, args.take) : matched;
      },
      count: async (args: { where: Where }) => posts.filter((post) => matchesWhere(post, args.where)).length,
      updateMany: async (args: {
        where: Where;
        data: Partial<Pick<FakePost, "reviewQueueReminderSentAt" | "reviewQueueReminderClaimedAt" | "reviewQueueReminderClaimToken">>;
      }) => {
        const targets = posts.filter((post) => matchesWhere(post, args.where));
        for (const target of targets) {
          Object.assign(target, args.data);
        }
        return { count: targets.length };
      },
    },
  };

  return prisma as never;
}

function makePost(overrides: Partial<FakePost> = {}): FakePost {
  return {
    id: "post-1",
    tenantId: "tenant-1",
    status: "pending_approval",
    displayId: 1,
    text: "审核测试稿件",
    attachments: [],
    anonymous: false,
    createdAt: new Date(now.getTime() - 7 * HOUR),
    reviewQueueReminderSentAt: null,
    reviewQueueReminderClaimedAt: null,
    reviewQueueReminderClaimToken: null,
    author: { displayName: "张三", qqUin: BigInt("20001") },
    ...overrides,
  };
}

describe("collectOverdueReviewReminders", () => {
  test("reminds once per threshold interval while a post stays pending", async () => {
    const posts = [makePost()];
    const prisma = createFakePrisma(posts);

    const first = await collectOverdueReviewReminders(prisma, now);
    expect(first).toHaveLength(1);
    expect(first[0]?.items.map((item) => item.id)).toEqual(["post-1"]);
    // 认领只写 claim 字段，不写 sent；发送成功提交后才写 sent。
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();
    expect(posts[0]?.reviewQueueReminderClaimedAt?.getTime()).toBe(now.getTime());
    expect(posts[0]?.reviewQueueReminderClaimToken).toBe(first[0]!.claimToken);

    const sentAt = new Date(now.getTime() + 1000);
    await commitReviewQueueReminderSent(prisma, first[0]!, sentAt);
    expect(posts[0]?.reviewQueueReminderSentAt?.getTime()).toBe(sentAt.getTime());
    expect(posts[0]?.reviewQueueReminderClaimedAt).toBeNull();
    expect(posts[0]?.reviewQueueReminderClaimToken).toBeNull();

    const tooEarly = await collectOverdueReviewReminders(prisma, new Date(sentAt.getTime() + 5 * HOUR));
    expect(tooEarly).toHaveLength(0);

    const second = await collectOverdueReviewReminders(prisma, new Date(sentAt.getTime() + 6 * HOUR));
    expect(second).toHaveLength(1);
    expect(second[0]?.items.map((item) => item.id)).toEqual(["post-1"]);
  });

  test("keeps the post retryable when sending failed and releases only own claim", async () => {
    const posts = [makePost()];
    const prisma = createFakePrisma(posts);

    const first = await collectOverdueReviewReminders(prisma, now);
    expect(first).toHaveLength(1);
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();
    await releaseReviewQueueReminderClaim(prisma, first[0]!);
    expect(posts[0]?.reviewQueueReminderClaimToken).toBeNull();
    expect(posts[0]?.reviewQueueReminderClaimedAt).toBeNull();
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();

    const retry = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 5 * 60 * 1000));
    expect(retry).toHaveLength(1);
  });

  test("a concurrent scanner cannot claim the same post twice", async () => {
    const posts = [makePost()];
    const prisma = createFakePrisma(posts);

    const a = await collectOverdueReviewReminders(prisma, now);
    const b = await collectOverdueReviewReminders(prisma, now);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  test("counts overdue posts beyond the display limit in hiddenCount", async () => {
    const posts = [
      makePost({ id: "post-1", displayId: 1, createdAt: new Date(now.getTime() - 9 * HOUR) }),
      makePost({ id: "post-2", displayId: 2, createdAt: new Date(now.getTime() - 8 * HOUR) }),
      makePost({ id: "post-3", displayId: 3, createdAt: new Date(now.getTime() - 7 * HOUR) }),
    ];
    const prisma = createFakePrisma(posts);

    const reminders = await collectOverdueReviewReminders(prisma, now, 1);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.items).toHaveLength(1);
    expect(reminders[0]?.hiddenCount).toBe(2);
  });

  test("an interrupted claim can be recovered after the claim TTL expires", async () => {
    const posts = [makePost()];
    const prisma = createFakePrisma(posts);

    const first = await collectOverdueReviewReminders(prisma, now);
    expect(first).toHaveLength(1);
    // 模拟进程崩溃：不 commit 也不 release；未到 TTL 时抢不到。
    const blocked = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 60 * 1000));
    expect(blocked).toHaveLength(0);
    // TTL 过期后下一个扫描可以接管（sent 仍为 null，不算已提醒）。
    const recovered = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 3 * 60 * 1000));
    expect(recovered).toHaveLength(1);
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();
  });
});
