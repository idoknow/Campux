import { describe, expect, test } from "bun:test";
import {
  createCommentRateLimiter,
  mergeCommentTimeline,
  resolveThread,
  type RawNativeComment,
} from "./comment-thread";
import type { PostQZoneComment } from "./posts";

function native(partial: Partial<RawNativeComment> & { id: string }): RawNativeComment {
  return {
    id: partial.id,
    postId: partial.postId ?? "post-1",
    attemptId: partial.attemptId === undefined ? "attempt-1" : partial.attemptId,
    authorUserId: partial.authorUserId ?? "user-a",
    content: partial.content ?? "评论内容",
    replyToId: partial.replyToId ?? null,
    replyToQzoneCommentId: partial.replyToQzoneCommentId ?? null,
    status: partial.status ?? "visible",
    qzoneSyncState: partial.qzoneSyncState ?? "none",
    qzoneSyncError: partial.qzoneSyncError ?? null,
    qzoneCommentId: partial.qzoneCommentId ?? null,
    syncedViaAt: partial.syncedViaAt ?? null,
    createdAt: partial.createdAt ?? new Date("2026-12-19T10:00:00.000Z"),
    author: partial.author ?? { id: "author-1", displayName: "作者A", qqUin: 10001n },
  };
}

function qzone(partial: Partial<PostQZoneComment> & { id: string }): PostQZoneComment {
  return {
    id: partial.id,
    uin: partial.uin ?? "20001",
    name: partial.name ?? "空间用户",
    content: partial.content ?? "空间评论",
    images: partial.images ?? [],
    createdAt: partial.createdAt === undefined ? "2026-12-19T09:00:00.000Z" : partial.createdAt,
    replies: partial.replies ?? [],
    ...(partial.deleted ? { deleted: true } : {}),
  };
}

const baseViewer = {
  userId: "user-a",
  isReviewer: false,
  isAdmin: false,
  isPostAuthor: false,
  allowUserDeleteOwnPostComments: false,
  hasMixedAuthorBatch: false,
};

describe("resolveThread", () => {
  test("resolves attempt thread within same post", () => {
    const result = resolveThread({
      postId: "post-1",
      post: { id: "post-1", batchId: null },
      attemptId: "attempt-1",
      attempt: { id: "attempt-1", postId: "post-1", batchId: null, qzoneTid: "tid-1", targetName: "一墙" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.thread).toEqual({
        kind: "attempt",
        postId: "post-1",
        anchorPostId: "post-1",
        attemptId: "attempt-1",
        qzoneTid: "tid-1",
        targetName: "一墙",
      });
    }
  });

  test("resolves attempt thread from another post in the same batch and normalizes anchor post", () => {
    const result = resolveThread({
      postId: "post-2",
      post: { id: "post-2", batchId: "batch-1" },
      attemptId: "attempt-1",
      attempt: { id: "attempt-1", postId: "post-1", batchId: "batch-1", qzoneTid: "tid-1", targetName: null },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.thread.anchorPostId).toBe("post-1");
      expect(result.thread.postId).toBe("post-2");
    }
  });

  test("rejects attempt from another post/thread", () => {
    const result = resolveThread({
      postId: "post-1",
      post: { id: "post-1", batchId: null },
      attemptId: "attempt-2",
      attempt: { id: "attempt-2", postId: "post-2", batchId: null, qzoneTid: "tid-2", targetName: null },
    });
    expect(result).toEqual({ ok: false, status: 404, message: "评论所属的发布记录不存在或不可操作" });
  });

  test("requires attemptId when a QZone publish record exists", () => {
    const result = resolveThread({
      postId: "post-1",
      post: { id: "post-1", batchId: null },
      attemptId: null,
      hasQZoneAttempt: true,
    });
    expect(result).toEqual({ ok: false, status: 400, message: "请指定要评论的墙号" });
  });

  test("resolves site thread when no QZone attempt exists", () => {
    const result = resolveThread({
      postId: "post-1",
      post: { id: "post-1", batchId: null },
      attemptId: null,
      hasQZoneAttempt: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.thread).toEqual({
        kind: "site",
        postId: "post-1",
        anchorPostId: "post-1",
        attemptId: null,
        qzoneTid: null,
        targetName: null,
      });
    }
  });
});

describe("mergeCommentTimeline", () => {
  test("merges native and QZone comments in ascending time order and dedupes synced QZone ids", () => {
    const nativeComments = [
      native({ id: "n1", content: "网页评论", qzoneSyncState: "synced", qzoneCommentId: "q-synced", createdAt: new Date("2026-12-19T10:00:00Z") }),
      native({ id: "n2", content: "网页回复", replyToId: "n1", createdAt: new Date("2026-12-19T12:00:00Z"), authorUserId: "user-b", qzoneSyncState: "synced", qzoneCommentId: "q-reply-synced", author: { id: "author-2", displayName: "作者B", qqUin: 10002n } }),
    ];
    const qzoneComments = [
      qzone({ id: "q-old", content: "空间旧评论", createdAt: "2026-12-19T08:00:00Z" }),
      qzone({
        id: "q-synced",
        content: "墙号同步评论",
        createdAt: "2026-12-19T10:00:00Z",
        replies: [
          { id: "q-reply-synced", uin: "10001", name: "墙号", content: "墙号回复", images: [], createdAt: "2026-12-19T12:00:00Z" },
          { id: "q-reply-space", uin: "30001", name: "空间路人", content: "空间回复", images: [], createdAt: "2026-12-19T11:00:00Z" },
        ],
      }),
      qzone({ id: "q-null-time", content: "无时间快照", createdAt: null }),
    ];

    const result = mergeCommentTimeline({
      nativeComments,
      qzoneComments,
      viewer: { ...baseViewer, isReviewer: true },
      includeDeleted: false,
    });

    expect(result.items.map((item) => item.id)).toEqual(["q-old", "n1", "q-null-time"]);
    const n1 = result.items.find((item) => item.id === "n1")!;
    expect(n1.children.map((child) => child.id)).toEqual(["q-reply-space", "n2"]);
    const spaceReply = n1.children.find((child) => child.id === "q-reply-space")!;
    expect(spaceReply.source).toBe("qzone");
    expect(spaceReply.canDelete).toBe(false);
    const nativeReply = n1.children.find((child) => child.id === "n2")!;
    expect(nativeReply.replyToName).toBe("作者A");
    // 去重：同步出去的 QZone 评论与墙号发回的楼中楼不再重复作为 QZone 节点出现。
    expect(result.items.some((item) => item.id === "q-synced")).toBe(false);
    expect(n1.children.some((child) => child.id === "q-reply-synced")).toBe(false);
  });

  test("scopes QZone reply tid dedupe to its root comment instead of a global id set", () => {
    const nativeComments = [
      // 已删顶层评论曾同步为空间顶楼 id "1"；回复 tid 也在各自根评论下从 1 编号。
      native({ id: "old-deleted-root", content: "旧评论", status: "deleted", qzoneSyncState: "deleted", qzoneCommentId: "1" }),
      native({ id: "synced-root", content: "同步测试", qzoneSyncState: "synced", qzoneCommentId: "2" }),
    ];
    const qzoneComments = [
      qzone({
        id: "2",
        content: "@作者 的网页评论：同步测试",
        replies: [
          { id: "1", uin: "30001", name: "空间路人", content: "你好你好", images: [], createdAt: "2026-12-19T13:22:48.000Z" },
        ],
      }),
    ];

    const result = mergeCommentTimeline({
      nativeComments,
      qzoneComments,
      viewer: { ...baseViewer, isReviewer: true },
      includeDeleted: true,
    });

    const root = result.items.find((item) => item.id === "synced-root")!;
    expect(result.items.some((item) => item.source === "qzone" && item.id === "2")).toBe(false);
    expect(root.children.map((child) => child.id)).toEqual(["1"]);
    expect(root.children[0]?.content).toBe("你好你好");
    const deleted = result.deletedItems.find((item) => item.id === "old-deleted-root")!;
    expect(deleted.children).toEqual([]);
  });

  test("attaches native replies to QZone comments, flattens one level, and keeps orphans visible", () => {
    const nativeComments = [
      native({ id: "n-q1", content: "回复空间评论", replyToQzoneCommentId: "q1", authorUserId: "user-b", author: { id: "a2", displayName: "作者B", qqUin: 2n } }),
      native({ id: "n-q2", content: "再回复", replyToId: "n-q1", authorUserId: "user-c", author: { id: "a3", displayName: "作者C", qqUin: 3n } }),
      native({ id: "n-orphan", content: "父评论走了", replyToId: "deleted-parent" }),
      native({ id: "n-deleted-parent", content: "已删除父评论", status: "deleted" }),
    ];
    const qzoneComments = [
      qzone({
        id: "q1",
        content: "空间根评论",
        replies: [{ id: "r-existing", uin: "3", name: "空间人", content: "已有回复", images: [], createdAt: "2026-12-19T09:30:00Z" }],
      }),
    ];
    const result = mergeCommentTimeline({
      nativeComments,
      qzoneComments,
      viewer: { ...baseViewer, userId: "user-a" },
      includeDeleted: true,
    });
    const q1 = result.items.find((item) => item.id === "q1")!;
    // n-q2 应扁平挂到 q1 下（与 n-q1 同级），replyToName 指向父评论作者 B
    expect(q1.children.map((child) => child.id)).toContain("n-q1");
    expect(q1.children.map((child) => child.id)).toContain("n-q2");
    expect(q1.children.find((child) => child.id === "n-q2")?.replyToName).toBe("作者B");
    // 父评论已删除的可见回复按顶层独立显示
    expect(result.items.map((item) => item.id)).toContain("n-orphan");
    // 已删除父评论进入 deletedItems
    expect(result.deletedItems.map((item) => item.id)).toContain("n-deleted-parent");
  });

  test("moves deleted QZone comments to deletedItems only when includeDeleted", () => {
    const qzoneComments = [
      qzone({ id: "q-visible", content: "正常" }),
      qzone({ id: "q-deleted", content: "已删", deleted: true }),
    ];
    const hidden = mergeCommentTimeline({
      nativeComments: [],
      qzoneComments,
      viewer: { ...baseViewer, isReviewer: true },
      includeDeleted: false,
    });
    expect(hidden.items.map((item) => item.id)).toEqual(["q-visible"]);
    expect(hidden.deletedItems).toEqual([]);

    const shown = mergeCommentTimeline({
      nativeComments: [],
      qzoneComments,
      viewer: { ...baseViewer, isReviewer: true },
      includeDeleted: true,
    });
    expect(shown.items.map((item) => item.id)).toEqual(["q-visible"]);
    expect(shown.deletedItems.map((item) => item.id)).toEqual(["q-deleted"]);
    expect(shown.deletedItems[0]?.deleted).toBe(true);
    expect(shown.deletedItems[0]?.canDelete).toBe(false);
  });

  test("computes native and QZone delete permissions by viewer role", () => {
    const nativeComments = [
      native({ id: "mine", authorUserId: "user-a" }),
      native({ id: "others", authorUserId: "user-b" }),
    ];
    const qzoneComments = [qzone({ id: "q1" })];
    const submitter = mergeCommentTimeline({
      nativeComments,
      qzoneComments,
      viewer: { ...baseViewer, userId: "user-a", isPostAuthor: true, allowUserDeleteOwnPostComments: true },
      includeDeleted: false,
    });
    expect(submitter.items.find((item) => item.id === "mine")?.canDelete).toBe(true);
    expect(submitter.items.find((item) => item.id === "others")?.canDelete).toBe(false);
    expect(submitter.items.find((item) => item.id === "q1")?.canDelete).toBe(true);

    const mixedBatch = mergeCommentTimeline({
      nativeComments: [],
      qzoneComments,
      viewer: { ...baseViewer, userId: "user-a", isPostAuthor: true, allowUserDeleteOwnPostComments: true, hasMixedAuthorBatch: true },
      includeDeleted: false,
    });
    expect(mixedBatch.items.find((item) => item.id === "q1")?.canDelete).toBe(false);

    const reviewer = mergeCommentTimeline({
      nativeComments,
      qzoneComments,
      viewer: { ...baseViewer, userId: "user-x", isReviewer: true, isAdmin: true },
      includeDeleted: false,
    });
    expect(reviewer.items.find((item) => item.id === "mine")?.canDelete).toBe(true);
    expect(reviewer.items.find((item) => item.id === "others")?.canDelete).toBe(true);
    expect(reviewer.items.find((item) => item.id === "q1")?.canDelete).toBe(true);
  });

  test("keeps QZone snapshot order for comments without createdAt after timed ones", () => {
    const result = mergeCommentTimeline({
      nativeComments: [],
      qzoneComments: [
        qzone({ id: "later", createdAt: "2026-12-19T10:00:00Z" }),
        qzone({ id: "no-time-b", createdAt: null }),
        qzone({ id: "earlier", createdAt: "2026-12-19T08:00:00Z" }),
        qzone({ id: "no-time-a", createdAt: null }),
      ],
      viewer: baseViewer,
      includeDeleted: false,
    });
    expect(result.items.map((item) => item.id)).toEqual(["earlier", "later", "no-time-b", "no-time-a"]);
  });

  test("native node carries qzone sync state and link", () => {
    const result = mergeCommentTimeline({
      nativeComments: [
        native({
          id: "n1",
          authorUserId: "user-a",
          qzoneSyncState: "synced",
          syncedViaAt: false,
          qzoneSyncError: null,
          qzoneCommentId: "q1",
        }),
      ],
      qzoneComments: [],
      viewer: { ...baseViewer, userId: "user-a" },
      includeDeleted: false,
    });
    const node = result.items[0]!;
    expect(node.mine).toBe(true);
    expect(node.canDelete).toBe(true);
    expect(node.qzoneSync).toEqual({ state: "synced", error: null, viaAt: false });
  });
});

describe("createCommentRateLimiter", () => {
  test("allows one comment per window per key", () => {
    let current = 1_000;
    const limiter = createCommentRateLimiter({ windowMs: 10_000, now: () => current });
    expect(limiter.tryAcquire("user-a:attempt:1")).toBe(true);
    expect(limiter.tryAcquire("user-a:attempt:1")).toBe(false);
    expect(limiter.tryAcquire("user-b:attempt:1")).toBe(true);
    current += 10_000;
    expect(limiter.tryAcquire("user-a:attempt:1")).toBe(true);
  });

  test("evicts expired entries when hitting maxEntries", () => {
    let current = 0;
    const limiter = createCommentRateLimiter({ windowMs: 10_000, maxEntries: 2, now: () => current });
    expect(limiter.tryAcquire("k1")).toBe(true);
    current += 11_000;
    expect(limiter.tryAcquire("k2")).toBe(true);
    expect(limiter.tryAcquire("k3")).toBe(true);
    expect(limiter.tryAcquire("k2")).toBe(false);
  });
});
