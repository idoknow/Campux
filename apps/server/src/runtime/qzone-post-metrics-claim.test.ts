import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const realPrismaModule = await import("../lib/prisma");
const realDbModule = await import("@campux/db");

// 强制 PG 分支（$queryRaw FOR UPDATE），覆盖行锁路径；SQLite 分支见 qzone-post-metrics-claim-sqlite.test.ts。
mock.module("@campux/db", () => ({ ...realDbModule, supportsAdvisoryLock: true }));

const state = {
  // $queryRaw 锁行后读到的 attempt 最新状态（重发提交后 qzoneTid 为 null / 状态为 queued）。
  attemptRow: { qzoneTid: "tid-old", status: "succeeded" } as { qzoneTid: string | null; status: string } | null,
  metric: { id: "metric-1", checkedAt: new Date("2026-12-20T11:00:00Z") } as any,
  updateManyCalls: [] as any[],
  createCalls: [] as any[],
  updateManyCount: 1,
};

const clientMock: any = {
  $queryRaw: async () => (state.attemptRow ? [state.attemptRow] : []),
  qZonePostMetric: {
    updateMany: async (args: any) => {
      state.updateManyCalls.push(args);
      return { count: state.updateManyCount };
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

const { claimQZonePostMetricRefresh } = await import("./qzone-post-metrics");

function makeAttempt(metrics: any[] = [state.metric]) {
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
  state.metric = { id: "metric-1", checkedAt: new Date("2026-12-20T11:00:00Z") };
  state.updateManyCalls = [];
  state.createCalls = [];
  state.updateManyCount = 1;
});

afterAll(async () => {
  mock.module("../lib/prisma", () => realPrismaModule);
  mock.module("@campux/db", () => realDbModule);
});

describe("claimQZonePostMetricRefresh 与重发串行化", () => {
  const claimedAt = new Date("2026-12-20T12:00:00Z");

  test("重发先于认领（qzoneTid 已清空）→ 拒绝认领，不触碰指标行", async () => {
    state.attemptRow = { qzoneTid: null, status: "succeeded" };
    const ok = await claimQZonePostMetricRefresh(makeAttempt(), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(false);
    expect(state.updateManyCalls).toHaveLength(0);
    expect(state.createCalls).toHaveLength(0);
  });

  test("重发先于认领（状态已变 queued）→ 拒绝认领", async () => {
    state.attemptRow = { qzoneTid: "tid-old", status: "queued" };
    const ok = await claimQZonePostMetricRefresh(makeAttempt(), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(false);
    expect(state.updateManyCalls).toHaveLength(0);
  });

  test("重发换了新线程 tid（与刷新任务的 tid 不一致）→ 拒绝认领", async () => {
    state.attemptRow = { qzoneTid: "tid-new", status: "succeeded" };
    const ok = await claimQZonePostMetricRefresh(makeAttempt(), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(false);
    expect(state.updateManyCalls).toHaveLength(0);
  });

  test("认领先于重发（tid 一致且 checkedAt 过期）→ 正常认领", async () => {
    const ok = await claimQZonePostMetricRefresh(makeAttempt(), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(true);
    expect(state.updateManyCalls).toHaveLength(1);
    expect(state.updateManyCalls[0].where.id).toBe("metric-1");
    expect(state.updateManyCalls[0].data.checkedAt).toBe(claimedAt);
  });

  test("认领被并发抢先（checkedAt 已新鲜）→ 返回 false", async () => {
    state.updateManyCount = 0;
    const ok = await claimQZonePostMetricRefresh(makeAttempt(), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(false);
  });

  test("指标行不存在时按原语义创建", async () => {
    const ok = await claimQZonePostMetricRefresh(makeAttempt([]), "tid-old", claimedAt, clientMock);
    expect(ok).toBe(true);
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0].data.publishAttemptId).toBe("attempt-1");
    expect(state.createCalls[0].data.qzoneTid).toBe("tid-old");
    expect(state.createCalls[0].data.checkedAt).toBe(claimedAt);
  });
});
