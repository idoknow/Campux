import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import Fastify, { type FastifyInstance } from "fastify";

type TenantRole = "submitter" | "broadcaster" | "reviewer" | "admin";
const roleRank: Record<TenantRole, number> = { submitter: 1, broadcaster: 2, reviewer: 3, admin: 4 };

const state = {
  context: {
    user: { id: "user-1", displayName: "测试用户", qqUin: 123456n, systemRole: null },
    selectedTenant: { id: "tenant-1", status: "active", readyAt: new Date("2026-12-01T00:00:00Z"), name: "测试墙" },
    selectedMembership: { role: "submitter" as TenantRole },
  },
  pluginConfig: {
    commentManagement: {
      enabled: false,
      allowUserDeleteOwnPostComments: false,
    },
    webComments: {
      enabled: true,
      qzoneSyncEnabled: false,
    },
  } as unknown,
  nativeComment: null as any,
  pathPost: null as any,
  attempts: [] as any[],
  commentUpdates: [] as any[],
  audits: [] as any[],
  enqueueCalls: [] as Array<{ job: any; key: string }>,
  enqueueResult: true,
  updateQueuedCalls: [] as any[],
  updateQueuedResult: true,
  sameBatch: false,
};

const updateMock = async (args: any) => {
  state.commentUpdates.push(args.data);
  return {};
};

const prismaMock: any = {
  tenantMetadata: {
    findUnique: async () => ({ value: state.pluginConfig }),
  },
  postComment: {
    findFirst: async (args: any) => {
      if (state.nativeComment && args.where.id === state.nativeComment.id) {
        return state.nativeComment;
      }
      return null;
    },
    findUnique: async (args: any) => {
      if (state.nativeComment && args.where.id === state.nativeComment.id) {
        return state.nativeComment;
      }
      return null;
    },
    findMany: async () => [],
    update: updateMock,
    updateMany: async () => ({ count: 0 }),
  },
  post: {
    findFirst: async () => state.pathPost,
  },
  publishAttempt: {
    findFirst: async (args: any) => {
      if (args.where.id) {
        return state.attempts.find((attempt) => attempt.id === args.where.id) ?? null;
      }
      return null;
    },
  },
  auditLog: {
    create: async (args: any) => {
      state.audits.push(args.data);
    },
  },
  tenant: {
    findUnique: async () => ({ status: "active" }),
  },
  $executeRaw: async () => 1,
  $transaction: async (operation: any) => operation(prismaMock),
};

const realPrismaModule = await import("../lib/prisma");
mock.module("../lib/prisma", () => ({ prisma: prismaMock }));
mock.module("../lib/auth", () => ({
  requireReadyTenant: async () => state.context,
  hasTenantRole: (actual: TenantRole, required: TenantRole) => (roleRank[actual] ?? 0) >= (roleRank[required] ?? 99),
}));

const { registerCommentModerationRoutes } = await import("./comment-moderation");

let app: FastifyInstance;

function createQueue() {
  return {
    enqueueUnique(job: any, key: string) {
      state.enqueueCalls.push({ job, key });
      return state.enqueueResult ? { ...job, id: "job-id", dedupeKey: key } : null;
    },
    updateQueued(key: string, patch: any) {
      state.updateQueuedCalls.push({ key, patch });
      return state.updateQueuedResult;
    },
  };
}

beforeEach(async () => {
  state.context = {
    user: { id: "user-1", displayName: "测试用户", qqUin: 123456n, systemRole: null },
    selectedTenant: { id: "tenant-1", status: "active", readyAt: new Date("2026-12-01T00:00:00Z"), name: "测试墙" },
    selectedMembership: { role: "submitter" },
  };
  state.pluginConfig = {
    commentManagement: {
      enabled: false,
      allowUserDeleteOwnPostComments: false,
    },
    webComments: {
      enabled: true,
      qzoneSyncEnabled: false,
    },
  };
  state.nativeComment = null;
  state.pathPost = { id: "post-1", displayId: 1, batchItem: { batchId: "batch-1" } };
  state.attempts = [];
  state.commentUpdates = [];
  state.audits = [];
  state.enqueueCalls = [];
  state.enqueueResult = true;
  state.updateQueuedCalls = [];
  state.updateQueuedResult = true;
  state.sameBatch = false;

  app = Fastify();
  registerCommentModerationRoutes(app, createQueue() as never);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  mock.module("../lib/prisma", () => realPrismaModule);
});

function setNativeComment(overrides: Record<string, unknown> = {}) {
  state.nativeComment = {
    id: "native-1",
    tenantId: "tenant-1",
    postId: "post-1",
    attemptId: null,
    authorUserId: "user-1",
    content: "原生评论",
    replyToId: null,
    replyToQzoneCommentId: null,
    status: "visible",
    deletedAt: null,
    deletedById: null,
    qzoneSyncState: "none",
    qzoneSyncError: null,
    qzoneCommentId: null,
    syncedViaAt: null,
    syncAttempts: 0,
    post: { id: "post-1", batchItem: { batchId: "batch-1" } },
    ...overrides,
  };
}

describe("DELETE /api/posts/:id/comments/:commentId native branch", () => {
  test("author deletes own site-only native comment without plugin enabled switch", async () => {
    setNativeComment();
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toEqual({
      ok: true,
      results: [{ targetId: "", targetName: "站内评论", ok: true, message: "评论已删除" }],
    });
    expect(state.commentUpdates).toHaveLength(1);
    expect(state.commentUpdates[0]).toMatchObject({
      status: "deleted",
      deletedById: "user-1",
    });
    expect(state.commentUpdates[0].qzoneSyncState).toBeUndefined();
    expect(state.enqueueCalls).toHaveLength(0);
    expect(state.audits.some((audit) =>
      audit.action === "comment.delete"
      && audit.detail?.native === true
      && audit.detail?.qzoneDeleteQueued === false,
    )).toBe(true);
  });

  test("reviewer deletes another user's synced native comment and queues QZone delete", async () => {
    state.context.selectedMembership = { role: "reviewer" };
    setNativeComment({
      authorUserId: "user-2",
      attemptId: "attempt-1",
      qzoneSyncState: "synced",
      qzoneCommentId: "q-1",
      syncedViaAt: true,
    });
    state.attempts = [{ id: "attempt-1", publishTarget: { displayName: "一墙" } }];
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: { attemptId: "attempt-1" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json() as { ok: boolean; results: unknown[] }).toEqual({
      ok: true,
      results: [{ targetId: "attempt-1", targetName: "一墙", ok: true, message: "评论已删除" }],
    });
    expect(state.commentUpdates[0]).toMatchObject({
      status: "deleted",
      deletedById: "user-1",
      qzoneSyncState: "delete_pending",
      qzoneSyncError: null,
      syncAttempts: 0,
    });
    expect(state.enqueueCalls).toHaveLength(1);
    expect(state.enqueueCalls[0]!.job.name).toBe("syncQZoneComment");
    expect(state.enqueueCalls[0]!.job.payload).toEqual({ commentId: "native-1", op: "delete" });
    expect(state.enqueueCalls[0]!.key).toBe("syncQZoneComment:native-1");
  });

  test("upgrades existing queued sync job to delete op when dedupe key already exists", async () => {
    setNativeComment({
      attemptId: "attempt-1",
      qzoneSyncState: "pending",
      qzoneCommentId: null,
      status: "visible",
    });
    // qzoneCommentId 为空时不入队；改为已同步场景验证 dedupe 升级。
    state.nativeComment.qzoneCommentId = "q-2";
    state.enqueueResult = false;
    state.attempts = [{ id: "attempt-1", publishTarget: { displayName: "一墙" } }];
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(state.updateQueuedCalls).toHaveLength(1);
    expect(state.updateQueuedCalls[0].key).toBe("syncQZoneComment:native-1");
    expect(state.updateQueuedCalls[0].patch.payload).toEqual({ commentId: "native-1", op: "delete" });
  });

  test("does not dispatch synced native reply ids to the top-level QZone delete API", async () => {
    state.context.selectedMembership = { role: "reviewer" };
    setNativeComment({
      authorUserId: "user-2",
      attemptId: "attempt-1",
      qzoneSyncState: "synced",
      qzoneCommentId: "reply-tid",
      replyToId: "native-root",
      syncedViaAt: true,
    });
    state.attempts = [{ id: "attempt-1", publishTarget: { displayName: "一墙" } }];
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: { attemptId: "attempt-1" },
    });
    expect(response.statusCode).toBe(200);
    expect(state.commentUpdates[0]).toMatchObject({
      status: "deleted",
      qzoneSyncState: "delete_failed",
      syncAttempts: 0,
    });
    expect(state.commentUpdates[0].qzoneSyncError).toContain("楼中楼");
    expect(response.json().results[0]).toMatchObject({
      ok: true,
      localOnly: true,
    });
    expect(response.json().results[0].message).toContain("QQ 空间手动删除");
    expect(state.enqueueCalls).toHaveLength(0);
    expect(state.updateQueuedCalls).toHaveLength(0);
    expect(state.audits.some((audit) =>
      audit.action === "comment.delete"
      && audit.detail?.qzoneDeleteQueued === false
      && audit.detail?.nativeReplyRemoteDeleteUnsupported === true,
    )).toBe(true);
  });

  test("cancels unsent pending sync when deleting a native comment locally", async () => {
    setNativeComment({
      authorUserId: "user-1",
      attemptId: "attempt-1",
      qzoneSyncState: "pending",
      qzoneCommentId: null,
      qzoneSyncPhase: null,
    });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: { attemptId: "attempt-1" },
    });
    expect(response.statusCode).toBe(200);
    expect(state.commentUpdates[0]).toMatchObject({
      status: "deleted",
      qzoneSyncState: "none",
      qzoneSyncError: null,
      syncAttempts: 0,
    });
    expect(state.enqueueCalls).toHaveLength(0);
  });

  test("schedules a fallback delete job when the running publish job still holds the dedupe key", async () => {
    state.context.selectedMembership = { role: "reviewer" };
    setNativeComment({
      authorUserId: "user-2",
      attemptId: "attempt-1",
      qzoneSyncState: "synced",
      qzoneCommentId: "q-1",
      syncedViaAt: true,
    });
    state.attempts = [{ id: "attempt-1", publishTarget: { displayName: "一墙" } }];
    // 原键已被正在处理的 publish job 占用：enqueue 返回 null 且无法 updateQueued。
    state.enqueueResult = false;
    state.updateQueuedResult = false;
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: { attemptId: "attempt-1" },
    });
    expect(response.statusCode).toBe(200);
    expect(state.enqueueCalls).toHaveLength(2);
    expect(state.enqueueCalls[0]!.key).toBe("syncQZoneComment:native-1");
    expect(state.enqueueCalls[1]!.key).toBe("syncQZoneComment:native-1:delete");
    expect(state.enqueueCalls[1]!.job.payload).toEqual({ commentId: "native-1", op: "delete" });
    expect(state.updateQueuedCalls.map((call) => call.key)).toEqual([
      "syncQZoneComment:native-1",
      "syncQZoneComment:native-1:delete",
    ]);
  });

  test("rejects non-author submitter and disabled web comments", async () => {
    setNativeComment({ authorUserId: "user-2" });
    const forbidden = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(forbidden.statusCode).toBe(403);

    state.context.selectedMembership = { role: "reviewer" };
    state.pluginConfig = {
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: true,
      },
      webComments: {
        enabled: false,
        qzoneSyncEnabled: false,
      },
    };
    const disabled = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(disabled.statusCode).toBe(403);
    expect(state.commentUpdates).toHaveLength(0);
  });

  test("deleting an already deleted native comment is idempotent", async () => {
    setNativeComment({ status: "deleted", deletedAt: new Date("2026-12-19T10:00:00Z"), deletedById: "user-1" });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().ok).toBe(true);
    expect(state.commentUpdates).toHaveLength(0);
    expect(state.enqueueCalls).toHaveLength(0);
  });

  test("returns 404 when native comment belongs to a different thread", async () => {
    setNativeComment({ postId: "post-2", post: { id: "post-2", batchItem: { batchId: "batch-2" } } });
    state.nativeComment.post.batchItem = null;
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/native-1",
      payload: {},
    });
    expect(response.statusCode).toBe(404);
  });
});

describe("DELETE QZone branch gating kept intact", () => {
  test("requires commentManagement.enabled when comment is not a native PostComment", async () => {
    state.nativeComment = null;
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/qzone-comment-1",
      payload: { attemptId: "attempt-1" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().message).toBe("评论管理插件未启用");
  });

  test("requires attemptId in body on QZone snapshot branch", async () => {
    state.context.selectedMembership = { role: "admin" };
    state.nativeComment = null;
    state.pluginConfig = {
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: false,
      },
    };
    const response = await app.inject({
      method: "DELETE",
      url: "/api/posts/post-1/comments/qzone-comment-1",
      payload: {},
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBe("缺少评论所属的发布记录");
  });
});
