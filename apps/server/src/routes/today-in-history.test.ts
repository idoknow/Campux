import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import Fastify, { type FastifyInstance } from "fastify";

type TenantRole = "submitter" | "reviewer" | "admin";
const roleRank: Record<TenantRole, number> = { submitter: 1, reviewer: 3, admin: 4 };

const state = {
  context: {
    user: { id: "user-1", displayName: "测试用户", qqUin: 123456n, systemRole: null },
    selectedTenant: { id: "tenant-1", status: "active", readyAt: new Date("2026-12-01T00:00:00Z"), name: "测试墙" },
    selectedMembership: { role: "submitter" as TenantRole },
  },
  singles: [] as any[],
  batches: [] as any[],
  singlesWhere: null as any,
  batchesWhere: null as any,
};

const realPrismaModule = await import("../lib/prisma");
const prismaMock: any = {
  post: {
    findMany: async (args: any) => {
      state.singlesWhere = args.where;
      // 模拟 DB 层按 OR 窗口过滤，验证窗口本身能接住目标本地日的边界时刻。
      const windows: Array<{ gte: Date; lt: Date }> = args.where.OR.map((clause: any) => clause.updatedAt);
      return state.singles.filter((post) =>
        windows.some((w) => post.updatedAt.getTime() >= w.gte.getTime() && post.updatedAt.getTime() < w.lt.getTime()),
      );
    },
  },
  publishBatch: {
    findMany: async (args: any) => {
      state.batchesWhere = args.where;
      const windows: Array<{ gte: Date; lt: Date }> = args.where.OR.map((clause: any) => clause.flushedAt);
      return state.batches.filter((batch) =>
        windows.some(
          (w) => batch.flushedAt instanceof Date
            && batch.flushedAt.getTime() >= w.gte.getTime()
            && batch.flushedAt.getTime() < w.lt.getTime(),
        ),
      );
    },
  },
};
mock.module("../lib/prisma", () => ({
  prisma: prismaMock,
}));

mock.module("../lib/auth", () => ({
  requireReadyTenant: async () => state.context,
  hasTenantRole: (actual: TenantRole, required: TenantRole) => (roleRank[actual] ?? 0) >= (roleRank[required] ?? 99),
}));

mock.module("../lib/tenant-plugin-config", () => ({
  readTenantPluginConfig: async () => ({ todayInHistory: { enabled: true } }),
}));

const { registerTodayInHistoryRoutes } = await import("./today-in-history");

const tenantId = "tenant-1";
let app: FastifyInstance;

function makePost(id: string, updatedAt: Date) {
  return {
    id,
    displayId: 1,
    text: `内容${id}`,
    attachments: [],
    anonymous: false,
    authorId: null,
    bgColor: null,
    textColor: null,
    font: null,
    createdAt: updatedAt,
    updatedAt,
    author: null,
    tagAssignments: [],
    qzonePostMetrics: [],
    publishAttempts: [],
    batchItem: null,
  };
}

beforeEach(() => {
  state.singles = [];
  state.batches = [];
  state.singlesWhere = null;
  state.batchesWhere = null;
});

afterAll(async () => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

describe("today-in-history 按年本地日窗口", () => {
  test("where 层为每个保留年份生成目标本地日的 UTC 区间", async () => {
    app = Fastify();
    app.register(registerTodayInHistoryRoutes);
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/api/posts/today-in-history?date=2024-06-15" });
    expect(res.statusCode).toBe(200);

    expect(state.singlesWhere.tenantId).toBe(tenantId);
    const orSingles: Array<{ updatedAt: { gte: Date; lt: Date } }> = state.singlesWhere.OR;
    // 当前年往前最多回看 40 年，每个年份一个窗口。
    expect(orSingles.length).toBe(40);
    const w2024 = orSingles.map((clause) => clause.updatedAt).find((w) => w.gte.getUTCFullYear() === 2024);
    expect(w2024).toBeDefined();
    // 本地 2024-06-15 00:00（Asia/Shanghai, +8h）= 2024-06-14T16:00Z；两端各放宽 1 小时兼容 1986–1991 夏令时年份。
    expect(w2024!.gte.getTime()).toBe(Date.UTC(2024, 5, 15) - 9 * 3_600_000);
    expect(w2024!.lt.getTime()).toBe(Date.UTC(2024, 5, 16) - 7 * 3_600_000);

    const orBatches: Array<{ flushedAt: { gte: Date; lt: Date } }> = state.batchesWhere.OR;
    expect(orBatches.length).toBe(40);
    const bw2024 = orBatches.map((clause) => clause.flushedAt).find((w) => w.gte.getUTCFullYear() === 2024);
    expect(bw2024).toBeDefined();
    await app.close();
  });

  test("本地日凌晨稿件落窗并按年份归组，前一日深夜与窗口外稿件不出现", async () => {
    app = Fastify();
    app.register(registerTodayInHistoryRoutes);
    await app.ready();

    // 本地 2024-06-15 00:10 → 2024-06-14T16:10Z，目标本地日内。
    const early = makePost("post-early", new Date("2024-06-14T16:10:00Z"));
    // 本地 2024-06-14 23:30 → 2024-06-14T15:30Z：在放宽窗口内，但本地日期是 14 日，精确过滤后不应出现。
    const eve = makePost("post-eve", new Date("2024-06-14T15:30:00Z"));
    // 本地 2024-07-01 00:00 → 2024-06-30T16:00Z：完全在窗口外，DB 层即被过滤。
    const far = makePost("post-far", new Date("2024-06-30T16:00:00Z"));
    state.singles = [early, eve, far];

    const res = await app.inject({ method: "GET", url: "/api/posts/today-in-history?date=2024-06-15" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(1);
    expect(body.groups.length).toBe(1);
    expect(body.groups[0].year).toBe(2024);
    expect(body.groups[0].items.length).toBe(1);
    expect(body.groups[0].items[0].posts[0].id).toBe("post-early");
    await app.close();
  });

  test("批次按 flushedAt 的本地日归入对应年份", async () => {
    app = Fastify();
    app.register(registerTodayInHistoryRoutes);
    await app.ready();

    // 本地 2023-06-15 11:00 → 2023-06-15T03:00Z。
    state.batches = [
      {
        id: "batch-1",
        tenantId,
        status: "published",
        flushedAt: new Date("2023-06-15T03:00:00Z"),
        items: [{ position: 0, post: makePost("post-b1", new Date("2023-06-15T03:00:00Z")) }],
        attempts: [],
      },
    ];

    const res = await app.inject({ method: "GET", url: "/api/posts/today-in-history?date=2023-06-15" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(1);
    expect(body.groups.length).toBe(1);
    expect(body.groups[0].year).toBe(2023);
    expect(body.groups[0].items.length).toBe(1);
    expect(body.groups[0].items[0].posts[0].id).toBe("post-b1");
    await app.close();
  });
});
