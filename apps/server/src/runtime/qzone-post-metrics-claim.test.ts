import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const realPrismaModule = await import("../lib/prisma");
const realDbModule = await import("@campux/db");

// 强制 PG 分支（$queryRaw FOR UPDATE），覆盖行锁路径；SQLite 分支见 qzone-post-metrics-claim-sqlite.test.ts。
mock.module("@campux/db", () => ({ ...realDbModule, supportsAdvisoryLock: true }));

const state = {
  // $queryRaw 锁行后读到的 attempt 最新状态（重发提交后 qzoneTid 为 null / 状态为 queued）。
  attemptRow: { qzoneTid: "tid-old", status: "succeeded" } as { qzoneTid: string | null; status: string } | null,
  metricRow: null as any,
  updateManyCalls: [] as any[],
  createCalls: [] as any[],
  updateManyCount: 1,
};

const clientMock: any = {
  $queryRaw: async () => (state.attemptRow ? [state.attemptRow] : []),
  qZonePostMetric: {
    findUnique: async () => state.metricRow,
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

const { claimQZonePostMetricRefresh, writeRefreshedMetric } = await import("./qzone-post-metrics");

function makeAttempt(metrics: any[] = [state.metricRow]) {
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
  state.metricRow = { id: "metric-1", checkedAt: new Date("2026-12-20T11:00:00Z") };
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

describe("writeRefreshedMetric 与重发串行化（PG 行锁分支）", () => {
  const claimedAt = new Date("2026-12-20T12:00:00Z");
  const checkedAtValue = new Date("2026-12-20T12:05:00Z");
  const data = { visitorCount: 1, likeCount: 2, commentCount: 3, forwardCount: 4, comments: [], checkedAt: checkedAtValue };

  beforeEach(() => {
    state.metricRow = null;
    state.updateManyCount = 1;
  });

  test("checkedAt 匹配 → 条件更新命中，不重建", async () => {
    const ok = await writeRefreshedMetric(clientMock, makeAttempt([]), "tid-old", claimedAt, data);
    expect(ok).toBe(true);
    expect(state.updateManyCalls).toHaveLength(1);
    expect(state.updateManyCalls[0].where.checkedAt).toBe(claimedAt);
    expect(state.createCalls).toHaveLength(0);
  });

  test("checkedAt 被重置且行存在 → 放弃写入，不重建", async () => {
    state.updateManyCount = 0;
    state.metricRow = { id: "metric-1" };
    const ok = await writeRefreshedMetric(clientMock, makeAttempt([]), "tid-old", claimedAt, data);
    expect(ok).toBe(true);
    expect(state.createCalls).toHaveLength(0);
  });

  test("行被清理且重发已清空 tid → 不重建旧线程指标行", async () => {
    state.updateManyCount = 0;
    state.metricRow = null;
    state.attemptRow = { qzoneTid: null, status: "succeeded" };
    const ok = await writeRefreshedMetric(clientMock, makeAttempt([]), "tid-old", claimedAt, data);
    expect(ok).toBe(false);
    expect(state.createCalls).toHaveLength(0);
  });

  test("行被清理但 attempt 仍同线程 → 按原语义重建", async () => {
    state.updateManyCount = 0;
    state.metricRow = null;
    const ok = await writeRefreshedMetric(clientMock, makeAttempt([]), "tid-old", claimedAt, data);
    expect(ok).toBe(true);
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0].data.qzoneTid).toBe("tid-old");
    expect(state.createCalls[0].data.checkedAt).toBe(checkedAtValue);
    expect(state.createCalls[0].data.lastError).toBeNull();
  });
});
