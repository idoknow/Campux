import { describe, expect, test } from "bun:test";

import { collectOverdueReviewReminders, recordReviewQueueReminderSent } from "./review-queue";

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
  author: { displayName: string | null; qqUin: bigint };
};

type FindManyArgs = {
  where: {
    tenantId?: string;
    status?: string;
    id?: { in: string[] };
    createdAt?: { lte?: Date };
    reviewQueueReminderSentAt?: Date | null | { not?: Date | null; lte?: Date };
    OR?: Array<{
      reviewQueueReminderSentAt?: Date | null | { not?: Date | null; lte?: Date };
      createdAt?: { lte?: Date };
    }>;
  };
  orderBy?: unknown;
  include?: unknown;
  select?: unknown;
  take?: number;
};

function matchesDateCondition(value: Date | null, condition: Date | null | { not?: Date | null; lte?: Date } | undefined): boolean {
  if (condition === undefined) return true;
  if (condition === null) return value === null;
  if (condition instanceof Date) return value !== null && value.getTime() === condition.getTime();
  if (condition.lte && value === null) return false;
  if (condition.lte && value !== null && value.getTime() > condition.lte.getTime()) return false;
  if (condition.not !== undefined && condition.not !== null && value === null) return false;
  return true;
}

function matchesWhere(post: FakePost, where: FindManyArgs["where"]): boolean {
  if (where.tenantId && post.tenantId !== where.tenantId) return false;
  if (where.status && post.status !== where.status) return false;
  if (where.id?.in && !where.id.in.includes(post.id)) return false;
  if (where.createdAt?.lte && post.createdAt.getTime() > where.createdAt.lte.getTime()) return false;
  if (!matchesDateCondition(post.reviewQueueReminderSentAt, where.reviewQueueReminderSentAt)) return false;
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
      count: async (args: { where: FindManyArgs["where"] }) =>
        posts.filter((post) => matchesWhere(post, args.where)).length,
      updateMany: async (args: { where: { id: { in: string[] }; reviewQueueReminderSentAt: Date | null }; data: { reviewQueueReminderSentAt: Date } }) => {
        const targets = posts.filter((post) => args.where.id.in.includes(post.id) && matchesDateCondition(post.reviewQueueReminderSentAt, args.where.reviewQueueReminderSentAt));
        for (const target of targets) {
          target.reviewQueueReminderSentAt = args.data.reviewQueueReminderSentAt;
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

    // 收集阶段不落库：发送前稿件状态仍是未提醒，发送成功后才由 recordReviewQueueReminderSent 写入。
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();
    await recordReviewQueueReminderSent(prisma, first, now);
    expect(posts[0]?.reviewQueueReminderSentAt?.getTime()).toBe(now.getTime());

    const tooEarly = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 5 * HOUR));
    expect(tooEarly).toHaveLength(0);

    const second = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 6 * HOUR));
    expect(second).toHaveLength(1);
    expect(second[0]?.items.map((item) => item.id)).toEqual(["post-1"]);
  });

  test("does not advance the reminder time when sending failed", async () => {
    const posts = [makePost()];
    const prisma = createFakePrisma(posts);

    const first = await collectOverdueReviewReminders(prisma, now);
    expect(first).toHaveLength(1);
    // 模拟发送失败：不调用 recordReviewQueueReminderSent，时间保持 null，下一轮仍会再次被收集到。
    expect(posts[0]?.reviewQueueReminderSentAt).toBeNull();

    const retry = await collectOverdueReviewReminders(prisma, new Date(now.getTime() + 5 * 60 * 1000));
    expect(retry).toHaveLength(1);
    expect(retry[0]?.items.map((item) => item.id)).toEqual(["post-1"]);
  });
});
