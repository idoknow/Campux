import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

type CommentState = {
  id: string;
  tenantId: string;
  status: string;
  qzoneSyncState: string;
  qzoneSyncPhase: string | null;
  syncAttempts: number;
  qzoneSyncError: string | null;
};

const state = {
  comment: null as CommentState | null,
  tenantActive: true,
  transactionCalls: 0,
  updateManyCalls: 0,
};

const prismaMock: any = {
  $transaction: async (operation: any) => {
    state.transactionCalls += 1;
    return operation(prismaMock);
  },
  $executeRaw: async () => 1,
  tenant: {
    findUnique: async () => ({ status: state.tenantActive ? "active" : "paused" }),
    findFirst: async (args: any) => (state.tenantActive ? { id: args?.where?.id ?? "tenant-1" } : null),
  },
  postComment: {
    findUnique: async () => (state.comment ? { ...state.comment } : null),
    updateMany: async (args: any) => {
      state.updateManyCalls += 1;
      if (!state.comment) return { count: 0 };
      const where = args.where ?? {};
      if (where.id && where.id !== state.comment.id) return { count: 0 };
      if (where.tenantId && where.tenantId !== state.comment.tenantId) return { count: 0 };
      if (where.qzoneSyncPhase !== undefined && where.qzoneSyncPhase !== state.comment.qzoneSyncPhase) return { count: 0 };
      Object.assign(state.comment, args.data);
      return { count: 1 };
    },
    update: async (args: any) => {
      Object.assign(state.comment!, args.data);
      return state.comment;
    },
  },
};

const realPrismaModule = await import("../lib/prisma");
mock.module("../lib/prisma", () => ({ prisma: prismaMock }));

const { recordSyncFailure, resetUnsentDispatchMarker } = await import("./comment-qzone-sync");

afterAll(() => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

beforeEach(() => {
  state.comment = null;
  state.tenantActive = true;
  state.transactionCalls = 0;
  state.updateManyCalls = 0;
});

function loggerStub() {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function queueStub() {
  return { rescheduleCurrent: () => undefined };
}

describe("unsent QZone dispatch marker cleanup", () => {
  test("resetUnsentDispatchMarker clears marker and cancels deleted pending comment atomically", async () => {
    state.comment = {
      id: "c1",
      tenantId: "t1",
      status: "deleted",
      qzoneSyncState: "pending",
      qzoneSyncPhase: "dispatching",
      syncAttempts: 1,
      qzoneSyncError: null,
    };

    const cleared = await resetUnsentDispatchMarker("c1", "t1", loggerStub() as never);
    expect(cleared).toBe(true);
    expect(state.transactionCalls).toBe(1);
    expect(state.updateManyCalls).toBe(1);
    expect(state.comment.qzoneSyncPhase).toBeNull();
    expect(state.comment.qzoneSyncState).toBe("none");
    expect(state.comment.syncAttempts).toBe(0);
  });

  test("resetUnsentDispatchMarker leaves visible comment publishable after clearing marker", async () => {
    state.comment = {
      id: "c2",
      tenantId: "t1",
      status: "visible",
      qzoneSyncState: "pending",
      qzoneSyncPhase: "dispatching",
      syncAttempts: 1,
      qzoneSyncError: "old",
    };

    const cleared = await resetUnsentDispatchMarker("c2", "t1", loggerStub() as never);
    expect(cleared).toBe(true);
    expect(state.comment.qzoneSyncPhase).toBeNull();
    expect(state.comment.qzoneSyncState).toBe("pending");
    expect(state.comment.syncAttempts).toBe(1);
    expect(state.comment.qzoneSyncError).toBeNull();
  });

  test("recordSyncFailure clears known-unsent marker even when tenant lease is inactive", async () => {
    state.tenantActive = false;
    state.comment = {
      id: "c3",
      tenantId: "t1",
      status: "deleted",
      qzoneSyncState: "pending",
      qzoneSyncPhase: "dispatching",
      syncAttempts: 0,
      qzoneSyncError: null,
    };

    await recordSyncFailure({
      comment: { id: "c3", tenantId: "t1", postId: "p1", attemptId: null, syncAttempts: 0 },
      op: "publish",
      message: "lease lost",
      verbose: null,
      queue: queueStub() as never,
      job: {
        id: "job-1",
        name: "syncQZoneComment",
        tenantId: "t1",
        payload: { commentId: "c3", op: "publish" },
        runAt: new Date(),
      } as never,
      logger: loggerStub() as never,
      clearUnsentDispatchMarker: true,
    });

    expect(state.comment.qzoneSyncPhase).toBeNull();
    expect(state.comment.qzoneSyncState).toBe("none");
    expect(state.comment.syncAttempts).toBe(0);
    expect(state.comment.qzoneSyncError).toBe("lease lost");
  });

  test("recordSyncFailure keeps visible comment pending after inactive-tenant known-unsent cleanup", async () => {
    state.tenantActive = false;
    state.comment = {
      id: "c4",
      tenantId: "t1",
      status: "visible",
      qzoneSyncState: "pending",
      qzoneSyncPhase: "dispatching",
      syncAttempts: 2,
      qzoneSyncError: null,
    };

    await recordSyncFailure({
      comment: { id: "c4", tenantId: "t1", postId: "p1", attemptId: null, syncAttempts: 2 },
      op: "publish",
      message: "lease lost",
      verbose: null,
      queue: queueStub() as never,
      job: {
        id: "job-2",
        name: "syncQZoneComment",
        tenantId: "t1",
        payload: { commentId: "c4", op: "publish" },
        runAt: new Date(),
      } as never,
      logger: loggerStub() as never,
      clearUnsentDispatchMarker: true,
    });

    expect(state.comment.qzoneSyncPhase).toBeNull();
    expect(state.comment.qzoneSyncState).toBe("pending");
    expect(state.comment.syncAttempts).toBe(2);
    expect(state.comment.qzoneSyncError).toBeNull();
  });
});
