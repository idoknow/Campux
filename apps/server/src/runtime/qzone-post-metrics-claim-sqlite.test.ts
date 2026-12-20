import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const realPrismaModule = await import("../lib/prisma");

// 不 mock @campux/db：测试环境未设 DATABASE_URL，dbProvider=sqlite，
// 覆盖 SQLite 分支（无行锁，事务内直接读 attempt 最新状态校验）。
const state = {
  attemptRow: { qzoneTid: "tid-old", status: "succeeded" } as { qzoneTid: string | null; status: string } | null,
  metricRow: null as { qzoneTid: string } | null,
  updateManyCalls: [] as any[],
  upsertCalls: [] as any[],
  createCalls: [] as any[],
  updateManyCount: 1,
};

const clientMock: any = {
  publishAttempt: {
    findUnique: async () => state.attemptRow,
  },
  qZonePostMetric: {
    findUnique: async () => state.metricRow,
    updateMany: async (args: any) => {
      state.updateManyCalls.push(args);
      return { count: state.updateManyCount };
    },
    upsert: async (args: any) => {
      state.upsertCalls.push(args);
      return {};
    },
    create: async (args: any) => {
      state.createCalls.push(args);
      return args.data;
    },
  },
};

mock.module("../lib/prisma", () => ({
  prisma: {},
}));

const { claimQZonePostMetricRefresh, upsertMetricFailure, writeRefreshedMetric } = await import("./qzone-post-metrics");

function makeAttempt(metrics: any[] = []) {
  return {
    id: "attempt-1",
    tenantId: "tenant-1",
    postId: "post-1",
    publishTargetId: "target-1",
    publishTarget: { botAccountId: "bot-1" },
    qzonePostMetrics: metrics,
  };
}

beforeEach(() => {
  state.attemptRow = { qzoneTid: "tid-old", status: "succeeded" };
  state.metricRow = null;
  state.updateManyCalls = [];
  state.upsertCalls = [];
  state.createCalls = [];
  state.updateManyCount = 1;
});

afterAll(async () => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

describe("SQLite 分支（无行锁，事务内校验最新状态）", () => {
  const claimedAt = new Date("2026-12-20T12:00:00Z");

  test("claim：重发已清空 tid → 拒绝认领", async () => {
    state.attemptRow = { qzoneTid: null, status: "succeeded" };
    const ok = await claimQZonePostMetricRefresh(makeAttempt([{ id: "metric-1", checkedAt: null }]), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(false);
    expect(state.updateManyCalls).toHaveLength(0);
    expect(state.createCalls).toHaveLength(0);
  });

  test("claim：tid 一致且 checkedAt 为 null（被重置）→ 认领成功", async () => {
    const ok = await claimQZonePostMetricRefresh(makeAttempt([{ id: "metric-1", checkedAt: null }]), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(true);
    expect(state.updateManyCalls).toHaveLength(1);
    expect(state.updateManyCalls[0].data.checkedAt).toBe(claimedAt);
  });

  test("upsertMetricFailure：重发已清空 tid → 放弃失败写入（无登录态路径）", async () => {
    state.attemptRow = { qzoneTid: null, status: "succeeded" };
    await upsertMetricFailure(makeAttempt(), "tid-old", "没有可用的 QZone 登录态", undefined, clientMock);
    expect(state.upsertCalls).toHaveLength(0);
    expect(state.updateManyCalls).toHaveLength(0);
    expect(state.createCalls).toHaveLength(0);
  });

  test("upsertMetricFailure：attempt 正常且指标行缺失 → upsert 失败记录", async () => {
    await upsertMetricFailure(makeAttempt(), "tid-old", "刷新失败", undefined, clientMock);
    expect(state.upsertCalls).toHaveLength(1);
    expect(state.upsertCalls[0].create.qzoneTid).toBe("tid-old");
    expect(state.upsertCalls[0].create.lastError).toBe("刷新失败");
  });

  test("upsertMetricFailure：带认领基线且 checkedAt 已被重置 → 条件更新命中 0 行，放弃写入", async () => {
    state.metricRow = { qzoneTid: "tid-old" };
    state.updateManyCount = 0;
    await upsertMetricFailure(makeAttempt(), "tid-old", "刷新失败", undefined, clientMock, claimedAt);
    expect(state.updateManyCalls).toHaveLength(1);
    expect(state.updateManyCalls[0].where.checkedAt).toBe(claimedAt);
    expect(state.upsertCalls).toHaveLength(0);
  });

  test("writeRefreshedMetric：行被清理且重发已清空 tid → 不重建（SQLite 分支）", async () => {
    state.updateManyCount = 0;
    state.metricRow = null;
    state.attemptRow = { qzoneTid: null, status: "succeeded" };
    const ok = await writeRefreshedMetric(clientMock, makeAttempt(), "tid-old", claimedAt, {
      visitorCount: 1, likeCount: 2, commentCount: 3, forwardCount: 4, comments: [], checkedAt: new Date("2026-12-20T12:05:00Z"),
    });
    expect(ok).toBe(false);
    expect(state.createCalls).toHaveLength(0);
  });

  test("writeRefreshedMetric：行被清理但 attempt 正常 → 重建（SQLite 分支）", async () => {
    state.updateManyCount = 0;
    state.metricRow = null;
    const ok = await writeRefreshedMetric(clientMock, makeAttempt(), "tid-old", claimedAt, {
      visitorCount: 1, likeCount: 2, commentCount: 3, forwardCount: 4, comments: [], checkedAt: new Date("2026-12-20T12:05:00Z"),
    });
    expect(ok).toBe(true);
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0].data.qzoneTid).toBe("tid-old");
  });
});
