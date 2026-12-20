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
  post: null as any,
  attempts: [] as any[],
  nativeComments: [] as any[],
  parentComment: null as any,
  syncedNativeComments: [] as any[],
  metric: null as any,
  createdReturn: null as any,
  lastCreateData: null as any,
  audits: [] as any[],
  enqueueCalls: [] as Array<{ job: any; key: string }>,
  enqueueResult: true,
};

const realPrismaModule = await import("../lib/prisma");
const prismaMock: any = {
  tenantMetadata: {
    findUnique: async () => ({ value: state.pluginConfig }),
  },
  post: {
    findFirst: async (args: any) => (state.post && state.post.id === args.where.id ? state.post : null),
  },
  publishAttempt: {
    findFirst: async (args: any) => {
      const matches = (attempt: any) => {
        if (args.where.id && attempt.id !== args.where.id) return false;
        if (args.where.status && attempt.status !== args.where.status) return false;
        if (args.where.postId && attempt.postId !== args.where.postId) return false;
        if (args.where.batchId !== undefined && attempt.batchId !== args.where.batchId) return false;
        if (args.where.qzoneTid?.not === null && !attempt.qzoneTid) return false;
        if (args.where.publishTarget?.type && attempt.publishTarget?.type !== args.where.publishTarget.type) return false;
        if (args.where.publishTarget?.enabled === true && attempt.publishTarget?.enabled !== true) return false;
        if (
          Array.isArray(args.where.OR)
          && !args.where.OR.some((clause: any) =>
            (clause.postId && attempt.postId === clause.postId)
            || (clause.batchId && attempt.batchId === clause.batchId),
          )
        ) {
          return false;
        }
        return true;
      };
      return state.attempts.find(matches) ?? null;
    },
  },
  postComment: {
    findMany: async (args: any) => {
      if (args.where?.qzoneCommentId?.not !== undefined) {
        return state.syncedNativeComments;
      }
      return state.nativeComments;
    },
    findUnique: async (args: any) => (state.parentComment && state.parentComment.id === args.where.id ? state.parentComment : null),
    create: async (args: any) => {
      state.lastCreateData = args.data;
      return state.createdReturn ?? {
        id: "comment-new",
        ...args.data,
        deletedAt: null,
        qzoneCommentId: null,
        syncedViaAt: null,
        createdAt: new Date("2026-12-19T10:30:00.000Z"),
        author: { id: state.context.user.id, displayName: state.context.user.displayName, qqUin: state.context.user.qqUin },
      };
    },
  },
  qZonePostMetric: {
    findFirst: async () => state.metric,
  },
  auditLog: {
    create: async (args: any) => {
      state.audits.push(args.data);
    },
  },
};
prismaMock.$transaction = async (operation: any) => operation(prismaMock);
mock.module("../lib/prisma", () => ({
  prisma: prismaMock,
}));

mock.module("../lib/auth", () => ({
  requireReadyTenant: async () => state.context,
  hasTenantRole: (actual: TenantRole, required: TenantRole) => (roleRank[actual] ?? 0) >= (roleRank[required] ?? 99),
}));

const { registerCommentRoutes } = await import("./comments");

const tenantId = "tenant-1";
const postId = "post-1";
const attemptId = "attempt-1";

let app: FastifyInstance;

function createQueue() {
  return {
    enqueueUnique(job: any, key: string) {
      state.enqueueCalls.push({ job, key });
      return state.enqueueResult ? { ...job, id: "job-id", dedupeKey: key } : null;
    },
    updateQueued: () => true,
  };
}

function setAutoPost() {
  state.post = {
    id: postId,
    displayId: 12,
    authorId: "post-author",
    status: "published",
    batchItem: null,
  };
}

function setAttempt(overrides: Record<string, unknown> = {}) {
  state.attempts = [{
    id: attemptId,
    postId,
    batchId: null,
    status: "succeeded",
    qzoneTid: "tid-1",
    publishTarget: { displayName: "一墙", type: "qzone", enabled: true },
    ...overrides,
  }];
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
  state.post = null;
  state.attempts = [];
  state.nativeComments = [];
  state.parentComment = null;
  state.syncedNativeComments = [];
  state.metric = null;
  state.createdReturn = null;
  state.lastCreateData = null;
  state.audits = [];
  state.enqueueCalls = [];
  state.enqueueResult = true;

  app = Fastify();
  registerCommentRoutes(app, createQueue() as never);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  mock.module("../lib/prisma", () => realPrismaModule);
});

describe("GET /api/posts/:postId/comments", () => {
  test("returns 403 when web comments are disabled", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: false,
        qzoneSyncEnabled: true,
      },
    };
    setAutoPost();
    const response = await app.inject({ method: "GET", url: `/api/posts/${postId}/comments?attemptId=${attemptId}` });
    expect(response.statusCode).toBe(403);
  });

  test("requires attemptId instead of falling back to site thread when QZone attempt is retrying", async () => {
    setAutoPost();
    setAttempt({ status: "queued", qzoneTid: null });
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments`,
    });
    expect(getResponse.statusCode).toBe(400);
    expect(getResponse.json().message).toBe("请指定要评论的墙号");
    const postResponse = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "重试期间评论" },
    });
    expect(postResponse.statusCode).toBe(400);
    expect(state.lastCreateData).toBeNull();
  });

  test("allows site thread when the only QZone target is disabled", async () => {
    setAutoPost();
    setAttempt({ publishTarget: { displayName: "禁用墙", type: "qzone", enabled: false } });
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments`,
    });
    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json().thread.attemptId).toBeNull();
    const postResponse = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "禁用墙稿件站内评论" },
    });
    expect(postResponse.statusCode).toBe(201);
    expect(state.lastCreateData.attemptId).toBeNull();
  });

  test("requires attemptId when post has a succeeded QZone attempt", async () => {
    setAutoPost();
    setAttempt();
    const response = await app.inject({ method: "GET", url: `/api/posts/${postId}/comments` });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBe("请指定要评论的墙号");
  });

  test("returns merged thread items and hides deleted items for normal submitters", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: false,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    };
    setAutoPost();
    setAttempt();
    state.metric = {
      qzoneTid: "tid-1",
      checkedAt: new Date("2026-12-19T11:00:00.000Z"),
      comments: [
        { id: "q-1", uin: "999", name: "空间人", content: "空间评论", images: [], createdAt: "2026-12-19T09:00:00.000Z", replies: [] },
        { id: "q-deleted", uin: "999", name: "空间人", content: "已删", images: [], createdAt: "2026-12-19T08:00:00.000Z", replies: [], deleted: true },
      ],
    };
    state.nativeComments = [
      {
        id: "n-1",
        postId,
        attemptId,
        authorUserId: "user-1",
        content: "网页评论",
        replyToId: null,
        replyToQzoneCommentId: null,
        status: "visible",
        deletedAt: null,
        qzoneSyncState: "synced",
        qzoneSyncError: null,
        qzoneCommentId: "q-synced",
        syncedViaAt: true,
        createdAt: new Date("2026-12-19T10:00:00.000Z"),
        author: { id: "user-1", displayName: "测试用户", qqUin: 123456n },
      },
      {
        id: "n-deleted",
        postId,
        attemptId,
        authorUserId: "user-2",
        content: "删除的网页评论",
        replyToId: null,
        replyToQzoneCommentId: null,
        status: "deleted",
        deletedAt: new Date("2026-12-19T10:30:00.000Z"),
        qzoneSyncState: "none",
        qzoneSyncError: null,
        qzoneCommentId: null,
        syncedViaAt: null,
        createdAt: new Date("2026-12-19T10:10:00.000Z"),
        author: { id: "user-2", displayName: "别人", qqUin: 222n },
      },
    ];

    const response = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments?attemptId=${attemptId}&includeDeleted=1`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.thread).toEqual({
      postId,
      anchorPostId: postId,
      attemptId,
      targetName: "一墙",
      qzoneTid: "tid-1",
      qzoneSyncEnabled: true,
      qzoneCommentsCheckedAt: "2026-12-19T11:00:00.000Z",
    });
    expect(body.viewer).toEqual({ canPost: true, canModerate: false });
    expect(body.items.map((item: any) => item.id)).toEqual(["q-1", "n-1"]);
    expect(body.deletedItems).toEqual([]);
    expect(body.items.find((item: any) => item.id === "n-1").qzoneSync).toEqual({
      state: "synced",
      error: null,
      viaAt: true,
    });
  });

  test("ignores stored metric whose qzoneTid no longer matches the attempt after republish", async () => {
    setAutoPost();
    setAttempt({ qzoneTid: "tid-new" });
    state.metric = {
      qzoneTid: "tid-old",
      checkedAt: new Date("2026-12-19T11:00:00.000Z"),
      comments: [
        { id: "q-old", uin: "999", name: "空间人", content: "旧说说评论", images: [], createdAt: "2026-12-19T09:00:00.000Z", replies: [] },
      ],
    };
    const response = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments?attemptId=${attemptId}`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.thread.qzoneTid).toBe("tid-new");
    expect(body.thread.qzoneCommentsCheckedAt).toBeNull();
    expect(body.items).toEqual([]);
  });

  test("ignores old single-post QZone attempts when resolving a batched post without attemptId", async () => {
    state.post = {
      id: postId,
      displayId: 15,
      authorId: "post-author",
      status: "published",
      batchItem: {
        batchId: "batch-1",
        batch: { items: [{ post: { authorId: "post-author" } }] },
      },
    };
    state.attempts = [{
      id: "attempt-old-single",
      postId,
      batchId: null,
      status: "succeeded",
      qzoneTid: "tid-old",
      publishTarget: { displayName: "一墙", type: "qzone", enabled: true },
    }];
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments`,
    });
    expect(getResponse.statusCode).toBe(200);
    const body = getResponse.json();
    expect(body.thread.attemptId).toBeNull();
    expect(body.thread.anchorPostId).toBe(postId);
  });

  test("returns deleted items for reviewers and allows site thread without attemptId", async () => {
    state.context.selectedMembership = { role: "reviewer" };
    state.post = {
      id: postId,
      displayId: 13,
      authorId: "post-author",
      status: "published",
      batchItem: null,
    };
    state.nativeComments = [
      {
        id: "n-deleted",
        postId,
        attemptId: null,
        authorUserId: "user-2",
        content: "删除的评论",
        replyToId: null,
        replyToQzoneCommentId: null,
        status: "deleted",
        deletedAt: new Date("2026-12-19T10:30:00.000Z"),
        qzoneSyncState: "none",
        qzoneSyncError: null,
        qzoneCommentId: null,
        syncedViaAt: null,
        createdAt: new Date("2026-12-19T10:10:00.000Z"),
        author: { id: "user-2", displayName: "别人", qqUin: 222n },
      },
    ];
    const response = await app.inject({
      method: "GET",
      url: `/api/posts/${postId}/comments?includeDeleted=1`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.thread.attemptId).toBeNull();
    expect(body.thread.anchorPostId).toBe(postId);
    expect(body.viewer.canModerate).toBe(true);
    expect(body.deletedItems.map((item: any) => item.id)).toEqual(["n-deleted"]);
  });
});

describe("POST /api/posts/:postId/comments", () => {
  test("creates top-level comment with pending sync and enqueues sync job when switch is on", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: false,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    };
    setAutoPost();
    setAttempt();
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "  你好世界  ", attemptId },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData).toMatchObject({
      tenantId,
      postId,
      attemptId,
      authorUserId: "user-1",
      content: "你好世界",
      status: "visible",
      qzoneSyncState: "pending",
      qzoneSyncError: null,
    });
    expect(state.lastCreateData.replyToId).toBeNull();
    expect(state.lastCreateData.replyToQzoneCommentId).toBeNull();
    expect(state.enqueueCalls).toHaveLength(1);
    expect(state.enqueueCalls[0]!.job.name).toBe("syncQZoneComment");
    expect(state.enqueueCalls[0]!.job.payload).toEqual({ commentId: "comment-new", op: "publish" });
    expect(state.enqueueCalls[0]!.key).toBe("syncQZoneComment:comment-new");
    expect(state.audits.some((audit) => audit.action === "comment.create")).toBe(true);
    const body = response.json();
    expect(body.comment.id).toBe("comment-new");
    expect(body.comment.source).toBe("campux");
    expect(body.comment.mine).toBe(true);
    expect(body.comment.qzoneSync).toEqual({ state: "pending", error: null, viaAt: null });
    expect(body.thread.attemptId).toBe(attemptId);
  });

  test("creates comment with state none and no sync job when sync switch is off", async () => {
    setAutoPost();
    setAttempt();
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "纯站内评论", attemptId },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData.qzoneSyncState).toBe("none");
    expect(state.enqueueCalls).toHaveLength(0);
  });

  test("creates site thread comment when post has no QZone attempt", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: false,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    };
    state.post = {
      id: postId,
      displayId: 14,
      authorId: "post-author",
      status: "published",
      batchItem: null,
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "手动发布稿件评论" },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData.attemptId).toBeNull();
    expect(state.lastCreateData.qzoneSyncState).toBe("none");
    expect(state.enqueueCalls).toHaveLength(0);
  });

  test("reply to another user's synced native comment queues sync and web notification", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: false,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    };
    setAutoPost();
    setAttempt();
    state.parentComment = {
      id: "parent-1",
      tenantId,
      postId,
      attemptId,
      authorUserId: "user-2",
      status: "visible",
      qzoneSyncState: "synced",
      qzoneCommentId: "q-parent",
      author: { id: "user-2", displayName: "作者B", qqUin: 2222n },
    };
    state.createdReturn = {
      id: "reply-1",
      tenantId,
      postId,
      attemptId,
      authorUserId: "user-1",
      content: "回复你",
      replyToId: "parent-1",
      replyToQzoneCommentId: null,
      status: "visible",
      deletedAt: null,
      qzoneSyncState: "pending",
      qzoneSyncError: null,
      qzoneCommentId: null,
      syncedViaAt: null,
      createdAt: new Date("2026-12-19T10:35:00.000Z"),
      author: { id: "user-1", displayName: "测试用户", qqUin: 123456n },
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "回复你", attemptId, replyToId: "parent-1" },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData.replyToId).toBe("parent-1");
    expect(state.lastCreateData.qzoneSyncState).toBe("pending");
    expect(state.enqueueCalls.map((call) => call.job.name)).toEqual(["syncQZoneComment", "notifyCommentReply"]);
    expect(state.enqueueCalls[1]!.job.payload).toEqual({ commentId: "reply-1" });
    expect(state.enqueueCalls[1]!.key).toBe("notifyCommentReply:reply-1");
    expect(response.json().comment.replyToName).toBe("作者B");
  });

  test("reply to unsynced parent becomes unsupported only site-visible, still notifies parent", async () => {
    state.pluginConfig = {
      commentManagement: {
        enabled: false,
        allowUserDeleteOwnPostComments: false,
      },
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    };
    setAutoPost();
    setAttempt();
    state.parentComment = {
      id: "parent-unsynced",
      tenantId,
      postId,
      attemptId,
      authorUserId: "user-2",
      status: "visible",
      qzoneSyncState: "none",
      qzoneCommentId: null,
      author: { id: "user-2", displayName: "作者B", qqUin: 2222n },
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "回复未同步评论", attemptId, replyToId: "parent-unsynced" },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData.qzoneSyncState).toBe("unsupported");
    expect(state.lastCreateData.qzoneSyncError).toBe("父评论尚未同步到空间");
    expect(state.enqueueCalls.map((call) => call.job.name)).toEqual(["notifyCommentReply"]);
  });

  test("reply to QZone native comment mounts locally even when sync is off", async () => {
    setAutoPost();
    setAttempt();
    state.metric = {
      qzoneTid: "tid-1",
      checkedAt: null,
      comments: [
        { id: "q-native", uin: "999", name: "空间人", content: "空间原生评论", images: [], createdAt: null, replies: [] },
      ],
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "网页回复空间评论", attemptId, replyToQzoneCommentId: "q-native" },
    });
    expect(response.statusCode).toBe(201);
    expect(state.lastCreateData.qzoneSyncState).toBe("none");
    expect(state.lastCreateData.replyToQzoneCommentId).toBe("q-native");
    expect(state.enqueueCalls).toHaveLength(0);
    expect(response.json().comment.replyToName).toBe("空间人");
  });

  test("rejects replying to QZone comments from a stale metric snapshot after republish", async () => {
    setAutoPost();
    setAttempt({ qzoneTid: "tid-new" });
    state.metric = {
      qzoneTid: "tid-old",
      checkedAt: null,
      comments: [
        { id: "q-old", uin: "999", name: "空间人", content: "旧说说评论", images: [], createdAt: null, replies: [] },
      ],
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "网页回复旧评论", attemptId, replyToQzoneCommentId: "q-old" },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().message).toBe("回复的空间评论不存在或不可见");
    expect(state.lastCreateData).toBeNull();
  });

  test("validates content, reply target exclusivity and cross-thread parent", async () => {
    setAutoPost();
    setAttempt();
    const blank = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "   ", attemptId },
    });
    expect(blank.statusCode).toBe(400);
    const tooLong = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "a".repeat(501), attemptId },
    });
    expect(tooLong.statusCode).toBe(400);
    const bothTargets = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "x", attemptId, replyToId: "p1", replyToQzoneCommentId: "q1" },
    });
    expect(bothTargets.statusCode).toBe(400);

    state.parentComment = {
      id: "parent-other-thread",
      tenantId,
      postId,
      attemptId: "attempt-other",
      authorUserId: "user-2",
      status: "visible",
      qzoneSyncState: "synced",
      qzoneCommentId: "q-other",
      author: { id: "user-2", displayName: "作者B", qqUin: 2222n },
    };
    const crossThread = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "跨墙回复", attemptId, replyToId: "parent-other-thread" },
    });
    expect(crossThread.statusCode).toBe(404);
  });

  test("rate limits same user and thread within 10 seconds", async () => {
    setAutoPost();
    setAttempt();
    const first = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "第一条", attemptId },
    });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({
      method: "POST",
      url: `/api/posts/${postId}/comments`,
      payload: { content: "第二条", attemptId },
    });
    expect(second.statusCode).toBe(429);
    expect(second.json().message).toBe("评论太频繁，请稍后再试");
  });
});
