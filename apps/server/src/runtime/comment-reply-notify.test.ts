import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { QZoneComment } from "@campux/integrations";

process.env.CAMPUX_BOT_SESSION_SECRET = process.env.CAMPUX_BOT_SESSION_SECRET ?? "test-signing-secret";

const state = {
  commentRecord: null as any,
  attemptRecord: null as any,
  candidates: [] as any[],
  attempts: [] as any[],
  syncedRows: [] as any[],
  updates: [] as any[],
  audits: [] as any[],
  tenant: { status: "active" },
};

const prismaMock: any = {
  postComment: {
    findUnique: async (args: any) => {
      if (state.commentRecord && state.commentRecord.id === args.where.id) {
        return state.commentRecord;
      }
      const candidate = state.candidates.find((item) => item.id === args.where.id);
      return candidate ? { id: candidate.id, notifiedReplyIds: candidate.notifiedReplyIds } : null;
    },
    findMany: async (args: any) => {
      if (args.where?.status === "visible") {
        return state.candidates;
      }
      return state.syncedRows;
    },
    update: async (args: any) => {
      state.updates.push({ where: args.where, data: args.data });
      return {};
    },
  },
  publishAttempt: {
    findFirst: async () => state.attemptRecord,
    findMany: async () => state.attempts,
  },
  auditLog: {
    create: async (args: any) => {
      state.audits.push(args.data);
    },
  },
  tenant: {
    findUnique: async () => state.tenant,
  },
  $executeRaw: async () => 1,
  $transaction: async (operation: any) => operation(prismaMock),
};

const realPrismaModule = await import("../lib/prisma");
mock.module("../lib/prisma", () => ({ prisma: prismaMock }));

const {
  buildReplyNotificationMessage,
  collectNewReplies,
  createReplyNotifyRuntimeState,
  parseNotifiedReplyIds,
  registerCommentReplyNotifyWorker,
  runCommentQzoneReplyNotifyTick,
  sendCommentReplyNotification,
} = await import("./comment-reply-notify");
const { serializeSubmittedContentCandidates } = await import("./comment-qzone-sync");

afterAll(() => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

beforeEach(() => {
  state.commentRecord = null;
  state.attemptRecord = null;
  state.candidates = [];
  state.attempts = [];
  state.syncedRows = [];
  state.updates = [];
  state.audits = [];
  state.tenant = { status: "active" };
});

function loggerStub() {
  const records: { level: string; args: unknown[] }[] = [];
  const push = (level: string) => (...args: unknown[]) => {
    records.push({ level, args });
  };
  return {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    records,
  };
}

function callerStub(options?: { preferred?: boolean; fallback?: boolean }) {
  const preferredCalls: Array<{ tenantId: string; botAccountId: string; qqUin: string | bigint; message: string }> = [];
  const fallbackCalls: Array<{ tenantId: string; qqUin: string | bigint; message: string }> = [];
  return {
    preferredCalls,
    fallbackCalls,
    caller: {
      sendPrivateMessageViaTenantBotAccount: async (tenantId: string, botAccountId: string, qqUin: string | bigint, message: string) => {
        preferredCalls.push({ tenantId, botAccountId, qqUin, message });
        return options?.preferred ?? true;
      },
      sendPrivateMessageViaTenantBots: async (tenantId: string, qqUin: string | bigint, message: string) => {
        fallbackCalls.push({ tenantId, qqUin, message });
        return options?.fallback ?? false;
      },
    },
  };
}

function jobStub(payload: Record<string, unknown>) {
  return {
    id: "job-1",
    name: "notifyCommentReply" as const,
    tenantId: "tenant-1",
    payload,
    runAt: new Date(),
  };
}

function queueStub() {
  const handlers = new Map<string, (job: any) => Promise<void>>();
  const rescheduled: Array<{ job: any; runAt: Date }> = [];
  return {
    handlers,
    rescheduled,
    queue: {
      registerHandler(name: string, handler: (job: any) => Promise<void>) {
        handlers.set(name, handler);
      },
      rescheduleCurrent(job: any, runAt: Date) {
        rescheduled.push({ job, runAt });
      },
    },
  };
}

function qzoneComment(partial: Partial<QZoneComment> & { id: string }): QZoneComment {
  return {
    id: partial.id,
    uin: partial.uin ?? "10001",
    name: partial.name ?? "墙号",
    content: partial.content ?? "内容",
    images: [],
    createdAt: partial.createdAt ?? "2026-12-19T10:00:00Z",
    replies: partial.replies ?? [],
  };
}

describe("buildReplyNotificationMessage", () => {
  test("truncates long content, collapses whitespace and includes guidance", () => {
    const message = buildReplyNotificationMessage({
      tenantName: "测试墙",
      postDisplayId: 12,
      replierName: "作者B",
      content: "  这里   有\n很多空白   而且内容非常非常非常非常非常非常非常非常长  ",
    });
    expect(message).toContain("测试墙 · 稿件 #12");
    expect(message).toContain("作者B 回复了你的评论：");
    expect(message).toContain("…");
    expect(message).toContain("打开校园墙查看并回复。");
    const line = message.split("\n").find((item) => item.startsWith("作者B 回复了你的评论："))!;
    expect(line.length).toBeLessThanOrEqual("作者B 回复了你的评论：".length + 31);
  });

  test("renders empty content as placeholder", () => {
    const message = buildReplyNotificationMessage({
      tenantName: "",
      postDisplayId: 1,
      replierName: "某人",
      content: "   ",
    });
    expect(message).toContain("校园墙 · 稿件 #1");
    expect(message).toContain("某人 回复了你的评论：（无文字内容）");
  });

  test("merges multiple replies with at most 3 previews", () => {
    const message = buildReplyNotificationMessage({
      tenantName: "测试墙",
      postDisplayId: 8,
      replierName: "甲",
      content: "第一条",
      count: 4,
      previews: ["甲：一", "乙：二", "丙：三", "丁：四"],
    });
    expect(message).toContain("你的评论收到 4 条新回复：");
    expect(message).toContain("· 甲：一");
    expect(message).toContain("· 丙：三");
    expect(message).not.toContain("· 丁：四");
  });
});

describe("collectNewReplies", () => {
  test("returns replies that are neither wall-synced nor already notified", () => {
    const snapshot: QZoneComment[] = [
      qzoneComment({
        id: "q1",
        replies: [
          { id: "r1", uin: "888", name: "路人甲", content: "第一条", images: [], createdAt: "2026-12-19T10:01:00Z" },
          { id: "r2", uin: "10001", name: "墙号", content: "墙号回复", images: [], createdAt: "2026-12-19T10:02:00Z" },
          { id: "r3", uin: "889", name: "路人乙", content: "@某人 第二条", images: [], createdAt: "2026-12-19T10:03:00Z" },
        ],
      }),
      qzoneComment({ id: "q2", replies: [{ id: "r4", uin: "890", name: "路人丙", content: "别处", images: [], createdAt: "2026-12-19T10:04:00Z" }] }),
    ];
    const replies = collectNewReplies(
      { qzoneCommentId: "q1", notifiedReplyIds: ["r1"] },
      snapshot,
      new Set(["r2"]),
    );
    expect(replies.map((reply) => reply.id)).toEqual(["r3"]);
  });

  test("ignores comments without qzoneCommentId or missing container", () => {
    const snapshot: QZoneComment[] = [qzoneComment({ id: "q1", replies: [{ id: "r1", uin: "2", name: "a", content: "b", images: [], createdAt: null }] })];
    expect(collectNewReplies({ qzoneCommentId: null, notifiedReplyIds: null }, snapshot, new Set())).toEqual([]);
    expect(collectNewReplies({ qzoneCommentId: "missing", notifiedReplyIds: null }, snapshot, new Set())).toEqual([]);
    expect(collectNewReplies({ qzoneCommentId: "q1", notifiedReplyIds: "invalid-json" }, snapshot, new Set())).toHaveLength(1);
  });
});

describe("parseNotifiedReplyIds", () => {
  test("parses arrays and JSON strings defensively", () => {
    expect(parseNotifiedReplyIds(["a", "b"])).toEqual(["a", "b"]);
    expect(parseNotifiedReplyIds('["a","b"]')).toEqual(["a", "b"]);
    expect(parseNotifiedReplyIds('{"x":1}')).toEqual([]);
    expect(parseNotifiedReplyIds(null)).toEqual([]);
    expect(parseNotifiedReplyIds(["a", 1, null])).toEqual(["a"]);
  });
});

describe("sendCommentReplyNotification", () => {
  test("prefers the attempt bot and falls back to any tenant bot", async () => {
    const failed = callerStub({ preferred: false, fallback: true });
    await expect(sendCommentReplyNotification({
      tenantId: "tenant-1",
      preferredBotAccountId: "bot-1",
      qqUin: "123",
      message: "hello",
      caller: failed.caller,
    })).resolves.toBe("delivered");
    expect(failed.preferredCalls).toHaveLength(1);
    expect(failed.fallbackCalls).toHaveLength(1);

    const noPreferred = callerStub({ fallback: true });
    await expect(sendCommentReplyNotification({
      tenantId: "tenant-1",
      preferredBotAccountId: null,
      qqUin: "123",
      message: "hello",
      caller: noPreferred.caller,
    })).resolves.toBe("delivered");
    expect(noPreferred.preferredCalls).toHaveLength(0);
    expect(noPreferred.fallbackCalls).toHaveLength(1);
  });

  test("does not fall back on unknown delivery", async () => {
    const calls = { preferred: 0, fallback: 0 };
    const caller = {
      sendPrivateMessageViaTenantBotAccount: async () => {
        calls.preferred += 1;
        return "unknown" as const;
      },
      sendPrivateMessageViaTenantBots: async () => {
        calls.fallback += 1;
        return "delivered" as const;
      },
    };
    await expect(sendCommentReplyNotification({
      tenantId: "tenant-1",
      preferredBotAccountId: "bot-1",
      qqUin: "123",
      message: "hello",
      caller,
    })).resolves.toBe("unknown");
    expect(calls).toEqual({ preferred: 1, fallback: 0 });
  });
});

describe("notifyCommentReply worker", () => {
  function commentRecord(overrides: Record<string, unknown> = {}) {
    return {
      id: "c1",
      tenantId: "tenant-1",
      postId: "post-1",
      attemptId: "attempt-1",
      authorUserId: "user-1",
      content: "这是一条回复内容非常非常非常非常非常非常非常非常非常非常非常长需要被截断显示",
      replyToId: "p1",
      status: "visible",
      qzoneSyncState: "none",
      qzoneCommentId: null,
      author: { displayName: "回复者", qqUin: 123456n },
      replyTo: {
        id: "p1",
        authorUserId: "user-2",
        status: "visible",
        author: { displayName: "父评论作者", qqUin: 99999n },
      },
      post: {
        id: "post-1",
        displayId: 12,
        tenant: { name: "测试墙", status: "active" },
      },
      ...overrides,
    };
  }

  test("sends to the parent comment author via attempt bot with truncated message", async () => {
    state.commentRecord = commentRecord();
    state.attemptRecord = { publishTarget: { botAccountId: "bot-1" } };
    const q = queueStub();
    const c = callerStub({ preferred: true });
    registerCommentReplyNotifyWorker(q.queue as never, c.caller, loggerStub() as never);
    const handler = q.handlers.get("notifyCommentReply")!;
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(1);
    expect(c.preferredCalls[0]).toMatchObject({
      tenantId: "tenant-1",
      botAccountId: "bot-1",
      qqUin: 99999n,
    });
    expect(c.preferredCalls[0]!.message).toContain("回复者 回复了你的评论：");
    expect(c.preferredCalls[0]!.message).toContain("…");
    expect(c.fallbackCalls).toHaveLength(0);
  });

  test("skips self replies, deleted comments and reply-to-qzone comments", async () => {
    state.commentRecord = commentRecord({
      replyTo: { id: "p1", authorUserId: "user-1", status: "visible", author: { displayName: "父", qqUin: 999n } },
    });
    const q = queueStub();
    const c = callerStub();
    registerCommentReplyNotifyWorker(q.queue as never, c.caller, loggerStub() as never);
    const handler = q.handlers.get("notifyCommentReply")!;
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(0);

    state.commentRecord = commentRecord({ replyTo: { ...commentRecord().replyTo, status: "deleted" } });
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(0);

    state.commentRecord = commentRecord({ replyToId: null, replyTo: null });
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(0);
  });

  test("skips inactive tenant and falls back when preferred bot unavailable", async () => {
    state.commentRecord = commentRecord({
      post: { id: "post-1", displayId: 12, tenant: { name: "测试墙", status: "paused" } },
    });
    state.attemptRecord = { publishTarget: { botAccountId: "bot-1" } };
    const q = queueStub();
    const c = callerStub({ preferred: false, fallback: true });
    registerCommentReplyNotifyWorker(q.queue as never, c.caller, loggerStub() as never);
    const handler = q.handlers.get("notifyCommentReply")!;
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(0);

    state.commentRecord = commentRecord();
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(1);
    expect(c.fallbackCalls).toHaveLength(1);
  });

  test("reschedules up to 2 times then audits final failure", async () => {
    state.commentRecord = commentRecord();
    state.attemptRecord = null;
    const q = queueStub();
    const c = callerStub({ preferred: false, fallback: false });
    registerCommentReplyNotifyWorker(q.queue as never, c.caller, loggerStub() as never);
    const handler = q.handlers.get("notifyCommentReply")!;

    const firstJob = jobStub({ commentId: "c1" });
    await handler(firstJob);
    expect(q.rescheduled).toHaveLength(1);
    expect(firstJob.payload.notifyAttempts).toBe(1);

    await handler(firstJob);
    expect(q.rescheduled).toHaveLength(2);
    expect(firstJob.payload.notifyAttempts).toBe(2);

    await handler(firstJob);
    expect(q.rescheduled).toHaveLength(2);
    expect(state.audits.some((audit) =>
      audit.action === "comment.reply.notify_failed"
      && audit.detail?.channel === "web"
      && audit.detail?.commentId === "c1"
      && audit.detail?.parentCommentId === "p1",
    )).toBe(true);
  });

  test("uses tenant bot fallback for site-only thread comments", async () => {
    state.commentRecord = commentRecord({ attemptId: null });
    const q = queueStub();
    const c = callerStub({ preferred: true, fallback: true });
    registerCommentReplyNotifyWorker(q.queue as never, c.caller, loggerStub() as never);
    const handler = q.handlers.get("notifyCommentReply")!;
    await handler(jobStub({ commentId: "c1" }));
    expect(c.preferredCalls).toHaveLength(0);
    expect(c.fallbackCalls).toHaveLength(1);
  });
});

describe("runCommentQzoneReplyNotifyTick", () => {
  function candidate(overrides: Record<string, unknown> = {}) {
    return {
      id: "c1",
      tenantId: "tenant-1",
      postId: "post-1",
      attemptId: "attempt-1",
      qzoneCommentId: "q1",
      replyToQzoneCommentId: null,
      notifiedReplyIds: null,
      createdAt: new Date("2026-12-19T10:00:00Z"),
      author: { qqUin: 123456n, displayName: "评论作者" },
      post: { displayId: 12, tenantId: "tenant-1", tenant: { name: "测试墙" } },
      ...overrides,
    };
  }

  function attemptRecord() {
    return {
      id: "attempt-1",
      qzoneTid: "tid-1",
      publishTarget: {
        botAccountId: "bot-1",
        botAccount: {
          qqUin: 10001n,
          sessions: [{ cookies: {}, healthStatus: "available", healthMessage: null }],
        },
      },
    };
  }

  test("fetches each attempt once, filters synced replies and advances baseline after successful push", async () => {
    state.candidates = [
      candidate(),
      candidate({
        id: "c2",
        qzoneCommentId: "q2",
        author: { qqUin: 222n, displayName: "另一个人" },
      }),
    ];
    state.attempts = [attemptRecord()];
    state.syncedRows = [{
      id: "row-r-synced",
      attemptId: "attempt-1",
      qzoneCommentId: "r-synced",
      replyToId: null,
      replyToQzoneCommentId: "q1",
    }];
    const fetchCalls: any[] = [];
    const c = callerStub({ preferred: true });
    const result = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async (input: any) => {
        fetchCalls.push(input);
        return {
          comments: [
            qzoneComment({
              id: "q1",
              replies: [
                { id: "r1", uin: "900", name: "空间路人", content: "回复你", images: [], createdAt: "2026-12-19T10:05:00Z" },
                { id: "r-synced", uin: "10001", name: "墙号", content: "墙号回复", images: [], createdAt: "2026-12-19T10:06:00Z" },
              ],
            }),
            qzoneComment({ id: "q2", replies: [] }),
          ],
          verbose: {},
        };
      }) as never,
    }, new Date("2026-12-19T12:00:00Z"));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toMatchObject({ uin: "10001", tid: "tid-1", num: 50 });
    expect(c.preferredCalls).toHaveLength(1);
    expect(c.preferredCalls[0]).toMatchObject({ tenantId: "tenant-1", botAccountId: "bot-1", qqUin: 123456n });
    expect(c.preferredCalls[0]!.message).toContain("空间路人 回复了你的评论：回复你");
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].where).toEqual({ id: "c1" });
    expect(state.updates[0].data.notifiedReplyIds).toEqual(["r1"]);
    expect(result.sentMessages).toBe(1);
  });

  test("defers wall-bot replies that may be pending native mirror while still notifying human replies", async () => {
    state.candidates = [candidate()];
    state.attempts = [attemptRecord()];
    state.syncedRows = [{
      id: "pending-mirror",
      attemptId: "attempt-1",
      qzoneCommentId: null,
      replyToId: null,
      replyToQzoneCommentId: "q1",
      qzoneSyncState: "pending",
    }];
    const c = callerStub({ preferred: true });
    const first = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "r-human", uin: "900", name: "空间路人", content: "真人回复", images: [], createdAt: "2026-12-19T10:05:00Z" },
            { id: "r-mirror", uin: "10001", name: "墙号", content: "镜像中的网页回复", images: [], createdAt: "2026-12-19T10:06:00Z" },
          ],
        })],
        verbose: {},
      })) as never,
    }, new Date("2026-12-19T12:00:00Z"));
    expect(first.sentMessages).toBe(1);
    expect(c.preferredCalls).toHaveLength(1);
    expect(c.preferredCalls[0]!.message).toContain("真人回复");
    expect(c.preferredCalls[0]!.message).not.toContain("镜像中的网页回复");
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].data.notifiedReplyIds).toEqual(["r-human"]);

    // 对账完成后镜像回复已写入真实 qzoneCommentId，按 synced id 过滤而不是占用通知基线。
    state.syncedRows = [{
      id: "pending-mirror",
      attemptId: "attempt-1",
      qzoneCommentId: "r-mirror",
      replyToId: null,
      replyToQzoneCommentId: "q1",
      qzoneSyncState: "synced",
    }];
    state.candidates = [candidate({ notifiedReplyIds: ["r-human"] })];
    state.updates = [];
    const secondCaller = callerStub({ preferred: true });
    const second = await runCommentQzoneReplyNotifyTick({
      caller: secondCaller.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "r-human", uin: "900", name: "空间路人", content: "真人回复", images: [], createdAt: "2026-12-19T10:05:00Z" },
            { id: "r-mirror", uin: "10001", name: "墙号", content: "镜像中的网页回复", images: [], createdAt: "2026-12-19T10:06:00Z" },
            { id: "r-later", uin: "901", name: "另一个路人", content: "后来的回复", images: [], createdAt: "2026-12-19T10:07:00Z" },
          ],
        })],
        verbose: {},
      })) as never,
    }, new Date("2026-12-19T12:10:00Z"));
    expect(second.sentMessages).toBe(1);
    expect(secondCaller.preferredCalls[0]!.message).toContain("后来的回复");
    expect(secondCaller.preferredCalls[0]!.message).not.toContain("镜像中的网页回复");
  });

  test("matches failed unresolved mirror sends by persisted text candidates without suppressing unrelated wall-bot replies", async () => {
    state.candidates = [candidate()];
    state.attempts = [attemptRecord()];
    state.syncedRows = [{
      id: "failed-mirror",
      attemptId: "attempt-1",
      qzoneCommentId: null,
      replyToId: null,
      replyToQzoneCommentId: "q1",
      qzoneSyncState: "failed",
      qzoneSyncPhase: "dispatching",
      syncAttempts: 3,
      qzoneSyncError: "已发布但无法确认空间评论 id（旧回复）",
      qzoneSyncSubmittedContent: serializeSubmittedContentCandidates([
        "@评论作者 的网页评论：镜像回复",
        "评论作者(123456) 的网页评论：镜像回复",
      ]),
    }];
    const c = callerStub({ preferred: true });
    const result = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "r-mirror", uin: "10001", name: "墙号", content: "@评论作者 的网页评论：镜像回复", images: [], createdAt: "2026-12-19T10:06:00Z" },
            { id: "r-genuine", uin: "10001", name: "墙号", content: "墙号手动回复", images: [], createdAt: "2026-12-19T10:07:00Z" },
          ],
        })],
        verbose: {},
      })) as never,
    }, new Date("2026-12-19T12:00:00Z"));
    expect(result.sentMessages).toBe(1);
    expect(c.preferredCalls[0]!.message).toContain("墙号手动回复");
    expect(c.preferredCalls[0]!.message).not.toContain("镜像回复");
    expect(state.updates[0].data.notifiedReplyIds).toEqual(["r-genuine"]);
  });

  test("does not suppress wall-bot replies for known pre-dispatch failures", async () => {
    state.candidates = [candidate()];
    state.attempts = [attemptRecord()];
    state.syncedRows = [{
      id: "known-failure",
      attemptId: "attempt-1",
      qzoneCommentId: null,
      replyToId: null,
      replyToQzoneCommentId: "q1",
      qzoneSyncState: "failed",
      qzoneSyncPhase: null,
      syncAttempts: 3,
      qzoneSyncError: "QZone 拒绝发表",
      qzoneSyncSubmittedContent: null,
    }];
    const c = callerStub({ preferred: true });
    const result = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "r-genuine", uin: "10001", name: "墙号", content: "墙号手动回复", images: [], createdAt: "2026-12-19T10:07:00Z" },
          ],
        })],
        verbose: {},
      })) as never,
    }, new Date("2026-12-19T12:00:00Z"));
    expect(result.sentMessages).toBe(1);
    expect(c.preferredCalls[0]!.message).toContain("墙号手动回复");
    expect(state.updates[0].data.notifiedReplyIds).toEqual(["r-genuine"]);
  });

  test("reloads mirror state after the snapshot fetch to exclude replies mirrored mid-poll", async () => {
    state.candidates = [candidate()];
    state.attempts = [attemptRecord()];
    state.syncedRows = [];
    const c = callerStub({ preferred: true });
    const result = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => {
        // 拉取快照期间新建并已镜像的网页回复：本地先读时还不存在，快照拉取后才写入。
        state.syncedRows = [{
          id: "late-mirror",
          attemptId: "attempt-1",
          qzoneCommentId: "r-late-mirror",
          replyToId: null,
          replyToQzoneCommentId: "q1",
          qzoneSyncState: "synced",
        }];
        return {
          comments: [qzoneComment({
            id: "q1",
            replies: [
              { id: "r-human", uin: "900", name: "空间路人", content: "真人回复", images: [], createdAt: "2026-12-19T10:05:00Z" },
              { id: "r-late-mirror", uin: "10001", name: "墙号", content: "轮询期间刚镜像的回复", images: [], createdAt: "2026-12-19T10:06:00Z" },
            ],
          })],
          verbose: {},
        };
      }) as never,
    }, new Date("2026-12-19T12:00:00Z"));
    expect(result.sentMessages).toBe(1);
    expect(c.preferredCalls[0]!.message).toContain("真人回复");
    expect(c.preferredCalls[0]!.message).not.toContain("轮询期间刚镜像的回复");
    expect(state.updates[0].data.notifiedReplyIds).toEqual(["r-human"]);
  });

  test("does not send or advance baseline when there are no new replies", async () => {
    state.candidates = [candidate({ notifiedReplyIds: ["r1"] })];
    state.attempts = [attemptRecord()];
    const c = callerStub({ preferred: true });
    const result = await runCommentQzoneReplyNotifyTick({
      caller: c.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [{ id: "r1", uin: "900", name: "路人", content: "旧回复", images: [], createdAt: null }],
        })],
        verbose: {},
      })) as never,
    });
    expect(c.preferredCalls).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    expect(result.sentMessages).toBe(0);
  });

  test("keeps baseline when delivery fails and truncates notified ids to latest 200", async () => {
    state.candidates = [candidate({ notifiedReplyIds: Array.from({ length: 199 }, (_, index) => `old-${index}`) })];
    state.attempts = [attemptRecord()];
    const failing = callerStub({ preferred: false, fallback: false });
    const failed = await runCommentQzoneReplyNotifyTick({
      caller: failing.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "new-1", uin: "900", name: "路人", content: "新回复1", images: [], createdAt: null },
            { id: "new-2", uin: "901", name: "路人2", content: "新回复2", images: [], createdAt: null },
          ],
        })],
        verbose: {},
      })) as never,
    });
    expect(failed.sentMessages).toBe(0);
    expect(state.updates).toHaveLength(0);

    const succeeding = callerStub({ preferred: true });
    await runCommentQzoneReplyNotifyTick({
      caller: succeeding.caller,
      logger: loggerStub() as never,
      fetchComments: (async () => ({
        comments: [qzoneComment({
          id: "q1",
          replies: [
            { id: "new-1", uin: "900", name: "路人", content: "新回复1", images: [], createdAt: null },
            { id: "new-2", uin: "901", name: "路人2", content: "新回复2", images: [], createdAt: null },
          ],
        })],
        verbose: {},
      })) as never,
    });
    expect(state.updates).toHaveLength(1);
    const ids = state.updates[0].data.notifiedReplyIds as string[];
    expect(ids).toHaveLength(200);
    expect(ids.slice(-2)).toEqual(["new-1", "new-2"]);
    expect(ids[0]).toBe("old-1");
  });

  test("backs off per attempt after repeated msgdetail failures and respects per-bot spacing", async () => {
    state.candidates = [candidate()];
    state.attempts = [attemptRecord()];
    const runtimeState = createReplyNotifyRuntimeState();
    let fetchCount = 0;
    const deps = {
      caller: callerStub().caller,
      logger: loggerStub() as never,
      fetchComments: (async () => {
        fetchCount += 1;
        throw new Error("network down");
      }) as never,
    };
    const now = new Date("2026-12-19T12:00:00Z");
    await runCommentQzoneReplyNotifyTick(deps, now, runtimeState);
    await runCommentQzoneReplyNotifyTick(deps, new Date(now.getTime() + 1_000), runtimeState);
    // 同 bot 45 秒间隔内第二次 tick 不发请求
    expect(fetchCount).toBe(1);
    await runCommentQzoneReplyNotifyTick(deps, new Date(now.getTime() + 50_000), runtimeState);
    await runCommentQzoneReplyNotifyTick(deps, new Date(now.getTime() + 100_000), runtimeState);
    expect(runtimeState.attemptFailures.get("attempt-1")?.count).toBe(3);
    const skipsBefore = fetchCount;
    await runCommentQzoneReplyNotifyTick(deps, new Date(now.getTime() + 200_000), runtimeState);
    expect(fetchCount).toBe(skipsBefore);
  });
});
