import { prisma } from "./prisma";
import type { PostQZoneComment } from "./posts";

export type CommentThread = {
  kind: "attempt" | "site";
  /** 请求路径里的稿件 id */
  postId: string;
  /** 归一化后的存储稿件 id（attempt 线程为 attempt.postId） */
  anchorPostId: string;
  attemptId: string | null;
  qzoneTid: string | null;
  targetName: string | null;
};

export type CommentThreadPost = {
  id: string;
  displayId: number;
  authorId: string;
  status: string;
  hasMixedAuthorBatch: boolean;
};

export type ThreadAttemptInfo = {
  id: string;
  postId: string;
  batchId: string | null;
  qzoneTid: string | null;
  targetName: string | null;
};

export type ThreadResolution =
  | { ok: true; thread: CommentThread }
  | { ok: false; status: 400 | 404; message: string };

/**
 * 纯函数：根据稿件、可选 attempt 与“是否存在成功的 QZone 发布记录”解析评论线程。
 * 不触碰数据库，便于单测；实际查询在 resolveCommentThreadForRequest 中完成。
 */
export function resolveThread(input: {
  postId: string;
  post: { id: string; batchId: string | null };
  attemptId?: string | null;
  attempt?: ThreadAttemptInfo | null;
  hasQZoneAttempt?: boolean;
}): ThreadResolution {
  const { postId, post, attemptId, attempt, hasQZoneAttempt = false } = input;
  if (attemptId) {
    if (!attempt) {
      return { ok: false, status: 404, message: "评论所属的发布记录不存在或不可操作" };
    }
    const inSamePost = attempt.postId === post.id;
    const inSameBatch = Boolean(post.batchId) && attempt.batchId === post.batchId;
    if (!inSamePost && !inSameBatch) {
      return { ok: false, status: 404, message: "评论所属的发布记录不存在或不可操作" };
    }
    if (!attempt.qzoneTid) {
      return { ok: false, status: 404, message: "评论所属的发布记录不存在或不可操作" };
    }
    return {
      ok: true,
      thread: {
        kind: "attempt",
        postId,
        anchorPostId: attempt.postId,
        attemptId: attempt.id,
        qzoneTid: attempt.qzoneTid,
        targetName: attempt.targetName,
      },
    };
  }

  if (hasQZoneAttempt) {
    return { ok: false, status: 400, message: "请指定要评论的墙号" };
  }

  return {
    ok: true,
    thread: {
      kind: "site",
      postId,
      anchorPostId: post.id,
      attemptId: null,
      qzoneTid: null,
      targetName: null,
    },
  };
}

export type ResolveThreadForRequestResult =
  | { ok: true; thread: CommentThread; post: CommentThreadPost }
  | { ok: false; status: 400 | 404; message: string };

/**
 * DB 查询 + 纯函数解析。线程分区规则见设计文档 4.1 / 4.4：
 * - 传 attemptId：必须是同稿件或同批次、succeeded、有 qzoneTid 的启用 QZone 目标；
 * - 不传 attemptId：存在启用的 QZone 发布尝试（含失败/重试中/跳过）时要求必须指定墙号；
 *   批量稿件只看批次自身的发布尝试，未入批稿件只看稿件自身的发布尝试；
 *   禁用目标不参与；仅完全没有对应启用 QZone 发布尝试的稿件才允许纯站内线程。
 */
export async function resolveCommentThreadForRequest(params: {
  tenantId: string;
  postId: string;
  attemptId?: string | null;
}): Promise<ResolveThreadForRequestResult> {
  const { tenantId, postId } = params;
  const attemptId = params.attemptId?.trim() || null;

  const post = await prisma.post.findFirst({
    where: { id: postId, tenantId },
    select: {
      id: true,
      displayId: true,
      authorId: true,
      status: true,
      batchItem: {
        select: {
          batchId: true,
          batch: {
            select: {
              items: {
                select: { post: { select: { authorId: true } } },
              },
            },
          },
        },
      },
    },
  });
  if (!post) {
    return { ok: false, status: 404, message: "稿件不存在" };
  }
  if (post.status !== "published" && post.status !== "pending_recall") {
    return { ok: false, status: 404, message: "稿件尚未发布，无法评论" };
  }

  const batchId = post.batchItem?.batchId ?? null;
  const authorIds = new Set(post.batchItem?.batch.items.map((item) => item.post.authorId) ?? []);
  const threadPost: CommentThreadPost = {
    id: post.id,
    displayId: post.displayId,
    authorId: post.authorId,
    status: post.status,
    hasMixedAuthorBatch: authorIds.size > 1,
  };

  const scopeOr = [
    { postId: post.id },
    ...(batchId ? [{ batchId }] : []),
  ];

  if (attemptId) {
    const attempt = await prisma.publishAttempt.findFirst({
      where: {
        id: attemptId,
        tenantId,
        status: "succeeded",
        qzoneTid: { not: null },
        publishTarget: { type: "qzone", enabled: true },
        OR: scopeOr,
      },
      select: {
        id: true,
        postId: true,
        batchId: true,
        qzoneTid: true,
        publishTarget: { select: { displayName: true } },
      },
    });
    const resolution = resolveThread({
      postId,
      post: { id: post.id, batchId },
      attemptId,
      attempt: attempt
        ? {
            id: attempt.id,
            postId: attempt.postId,
            batchId: attempt.batchId,
            qzoneTid: attempt.qzoneTid,
            targetName: attempt.publishTarget?.displayName ?? null,
          }
        : null,
    });
    if (!resolution.ok) {
      return resolution;
    }
    return { ok: true, thread: resolution.thread, post: threadPost };
  }

  const existingAttempt = await prisma.publishAttempt.findFirst({
    where: {
      tenantId,
      publishTarget: { type: "qzone", enabled: true },
      ...(batchId ? { batchId } : { postId: post.id }),
    },
    select: { id: true },
  });
  const resolution = resolveThread({
    postId,
    post: { id: post.id, batchId },
    attemptId: null,
    hasQZoneAttempt: Boolean(existingAttempt),
  });
  if (!resolution.ok) {
    return resolution;
  }
  return { ok: true, thread: resolution.thread, post: threadPost };
}

export type RawNativeComment = {
  id: string;
  postId: string;
  attemptId: string | null;
  authorUserId: string;
  content: string;
  replyToId: string | null;
  replyToQzoneCommentId: string | null;
  status: string;
  deletedAt?: Date | null;
  qzoneSyncState: string;
  qzoneSyncError: string | null;
  qzoneCommentId: string | null;
  syncedViaAt: boolean | null;
  createdAt: Date;
  author: {
    id?: string;
    displayName: string | null;
    qqUin: bigint | number | string;
  };
};

export type CommentNode = {
  id: string;
  source: "campux" | "qzone";
  authorName: string;
  content: string;
  images?: string[];
  createdAt: string | null;
  mine: boolean;
  canDelete: boolean;
  deleted?: boolean;
  qzoneSync: { state: string; error: string | null; viaAt: boolean | null } | null;
  replyToName?: string | null;
  children: CommentNode[];
};

export type CommentTimelineViewer = {
  userId: string;
  isReviewer: boolean;
  isAdmin: boolean;
  isPostAuthor: boolean;
  allowUserDeleteOwnPostComments: boolean;
  hasMixedAuthorBatch: boolean;
};

export type MergeCommentTimelineInput = {
  nativeComments: RawNativeComment[];
  qzoneComments: PostQZoneComment[];
  viewer: CommentTimelineViewer;
  includeDeleted: boolean;
};

function authorDisplayName(author: { displayName?: string | null; qqUin?: bigint | number | string }) {
  const name = author.displayName?.trim();
  if (name) return name;
  return `用户${author.qqUin ?? ""}`;
}

export function createNativeCommentNode(
  raw: RawNativeComment,
  viewer: { userId: string; isReviewer: boolean },
  replyToName?: string | null,
): CommentNode {
  const deleted = raw.status === "deleted";
  return {
    id: raw.id,
    source: "campux",
    authorName: authorDisplayName(raw.author),
    content: raw.content,
    createdAt: raw.createdAt instanceof Date ? raw.createdAt.toISOString() : new Date(raw.createdAt).toISOString(),
    mine: raw.authorUserId === viewer.userId,
    canDelete: !deleted && (raw.authorUserId === viewer.userId || viewer.isReviewer),
    ...(deleted ? { deleted: true } : {}),
    qzoneSync: {
      state: raw.qzoneSyncState,
      error: raw.qzoneSyncError,
      viaAt: raw.syncedViaAt,
    },
    ...(replyToName ? { replyToName } : {}),
    children: [],
  };
}

function createQZoneReplyNode(
  reply: { id: string; uin: string; name: string; content: string; images?: string[]; createdAt: string | null },
  fallbackId: string,
): CommentNode {
  return {
    id: reply.id || fallbackId,
    source: "qzone",
    authorName: reply.name || reply.uin || "匿名",
    content: reply.content,
    ...(reply.images && reply.images.length > 0 ? { images: reply.images } : {}),
    createdAt: reply.createdAt,
    mine: false,
    canDelete: false,
    qzoneSync: null,
    children: [],
  };
}

/**
 * 合并线程原生评论与 QZone 快照评论为单棵时间线（楼中楼一层）。
 * 规则见设计文档 5.1：按 qzoneCommentId 去重；原生评论与 QZone 楼中楼互相挂载；
 * 已删除项仅在 includeDeleted 时进入 deletedItems；顶层与 children 各自按时间升序。
 */
export function mergeCommentTimeline(input: MergeCommentTimelineInput): {
  items: CommentNode[];
  deletedItems: CommentNode[];
} {
  const { nativeComments, qzoneComments, viewer, includeDeleted } = input;

  // QZone 顶楼评论 tid 与楼中楼回复 tid 分属不同作用域（回复 tid 只在所属根评论下唯一），
  // 不能混用一个全局集合：否则一条已删顶层评论的 qzoneCommentId 可能误隐藏另一条根评论下的回复。
  const nativeById = new Map(nativeComments.map((comment) => [comment.id, comment]));
  const syncedRootQzoneIds = new Set<string>();
  const syncedReplyIdsByRoot = new Map<string, Set<string>>();
  const resolveNativeRootQzoneId = (raw: RawNativeComment): string | null => {
    let current: RawNativeComment | undefined = raw;
    const seen = new Set<string>();
    while (current) {
      if (current.replyToQzoneCommentId) {
        return current.replyToQzoneCommentId;
      }
      if (!current.replyToId) {
        return current.qzoneCommentId;
      }
      if (seen.has(current.id)) {
        return null;
      }
      seen.add(current.id);
      current = nativeById.get(current.replyToId);
    }
    return null;
  };
  for (const comment of nativeComments) {
    if (!comment.qzoneCommentId) {
      continue;
    }
    if (!comment.replyToId && !comment.replyToQzoneCommentId) {
      syncedRootQzoneIds.add(comment.qzoneCommentId);
      continue;
    }
    const rootId = resolveNativeRootQzoneId(comment);
    if (!rootId) {
      continue;
    }
    const replyIds = syncedReplyIdsByRoot.get(rootId) ?? new Set<string>();
    replyIds.add(comment.qzoneCommentId);
    syncedReplyIdsByRoot.set(rootId, replyIds);
  }

  const qzoneCanDelete = viewer.isAdmin
    || (viewer.isPostAuthor && viewer.allowUserDeleteOwnPostComments && !viewer.hasMixedAuthorBatch);

  type NativeEntry = { node: CommentNode; raw: RawNativeComment; deleted: boolean };
  const nativeEntries = new Map<string, NativeEntry>();
  const visibleNative = new Map<string, NativeEntry>();
  const deletedNative: NativeEntry[] = [];
  for (const raw of nativeComments) {
    const node = createNativeCommentNode(raw, viewer);
    const entry: NativeEntry = { node, raw, deleted: raw.status === "deleted" };
    nativeEntries.set(raw.id, entry);
    if (entry.deleted) {
      deletedNative.push(entry);
    } else {
      visibleNative.set(raw.id, entry);
    }
  }

  // QZone 快照顶层评论：全部可读（用于给已同步原生评论挂楼中楼），
  // visible 的进入时间线；id 在 syncedQzoneIds 里的被原生评论取代，防止重复显示。
  const snapshotById = new Map<string, PostQZoneComment>();
  const qzoneNodes = new Map<string, CommentNode>();
  const visibleQZoneRoots: CommentNode[] = [];
  const deletedQZoneNodes: CommentNode[] = [];

  for (const comment of qzoneComments) {
    if (!comment.id) {
      continue;
    }
    const isDeleted = comment.deleted === true;
    const baseNode: CommentNode = {
      id: comment.id,
      source: "qzone",
      authorName: comment.name || comment.uin || "匿名",
      content: comment.content,
      ...(comment.images && comment.images.length > 0 ? { images: comment.images } : {}),
      createdAt: comment.createdAt,
      mine: false,
      canDelete: !isDeleted && qzoneCanDelete,
      ...(isDeleted ? { deleted: true } : {}),
      qzoneSync: null,
      children: [],
    };

    if (isDeleted) {
      if (includeDeleted) {
        deletedQZoneNodes.push(baseNode);
      }
      continue;
    }

    snapshotById.set(comment.id, comment);
    const syncedReplyIds = syncedReplyIdsByRoot.get(comment.id);
    for (const [replyIndex, reply] of (comment.replies ?? []).entries()) {
      if (reply.id && syncedReplyIds?.has(reply.id)) {
        continue;
      }
      baseNode.children.push(createQZoneReplyNode(reply, `${comment.id}:reply:${replyIndex}`));
    }

    if (syncedRootQzoneIds.has(comment.id)) {
      continue;
    }
    qzoneNodes.set(comment.id, baseNode);
    visibleQZoneRoots.push(baseNode);
  }

  // 已同步原生评论：把对应空间顶层评论的楼中楼挂到原生评论下（过滤墙号替网页发出的回复）。
  for (const entry of visibleNative.values()) {
    // 只有顶层原生评论才对应一条 QZone 顶楼评论；回复自身的 qzoneCommentId 是楼中楼 tid，
    // 可能和另一条顶楼评论的 id 撞号，不能拿它去认领快照里的顶层评论。
    if (entry.raw.replyToId || entry.raw.replyToQzoneCommentId) {
      continue;
    }
    const qzoneCommentId = entry.raw.qzoneCommentId;
    if (!qzoneCommentId) {
      continue;
    }
    const snapshot = snapshotById.get(qzoneCommentId);
    if (!snapshot) {
      continue;
    }
    const syncedReplyIds = syncedReplyIdsByRoot.get(qzoneCommentId);
    for (const [replyIndex, reply] of (snapshot.replies ?? []).entries()) {
      if (reply.id && syncedReplyIds?.has(reply.id)) {
        continue;
      }
      entry.node.children.push(createQZoneReplyNode(reply, `${qzoneCommentId}:reply:${replyIndex}`));
    }
  }

  // 原生评论相互挂载：一层楼中楼扁平化到根评论（根若挂在空间评论下则跟着挂到空间评论下）。
  const visibleNativeRoots: CommentNode[] = [];
  for (const entry of visibleNative.values()) {
    let attached = false;

    if (entry.raw.replyToId) {
      const parentEntry = visibleNative.get(entry.raw.replyToId);
      if (parentEntry && parentEntry.raw.id !== entry.raw.id) {
        entry.node.replyToName = authorDisplayName(parentEntry.raw.author);
        let rootEntry = parentEntry;
        const seen = new Set<string>([entry.raw.id]);
        while (rootEntry.raw.replyToId && !seen.has(rootEntry.raw.replyToId)) {
          const next = visibleNative.get(rootEntry.raw.replyToId);
          if (!next || next.raw.id === entry.raw.id) {
            break;
          }
          seen.add(rootEntry.raw.id);
          rootEntry = next;
        }

        if (rootEntry.raw.replyToQzoneCommentId) {
          const qzoneRoot = qzoneNodes.get(rootEntry.raw.replyToQzoneCommentId);
          if (qzoneRoot) {
            qzoneRoot.children.push(entry.node);
            attached = true;
          }
        }
        if (!attached) {
          rootEntry.node.children.push(entry.node);
          attached = true;
        }
      }
    } else if (entry.raw.replyToQzoneCommentId) {
      const qzoneRoot = qzoneNodes.get(entry.raw.replyToQzoneCommentId);
      if (qzoneRoot) {
        entry.node.replyToName = qzoneRoot.authorName;
        qzoneRoot.children.push(entry.node);
        attached = true;
      }
    }

    if (!attached) {
      visibleNativeRoots.push(entry.node);
    }
  }

  // 已删除原生评论在折叠栏里展示；回复目标已删除时，可见回复按顶层独立显示（自然走上面未命中分支）。
  for (const entry of deletedNative) {
    if (entry.raw.replyToId) {
      const parentEntry = nativeEntries.get(entry.raw.replyToId);
      if (parentEntry) {
        entry.node.replyToName = authorDisplayName(parentEntry.raw.author);
      }
    } else if (entry.raw.replyToQzoneCommentId) {
      const snapshot = snapshotById.get(entry.raw.replyToQzoneCommentId);
      if (snapshot) {
        entry.node.replyToName = snapshot.name || snapshot.uin || "匿名";
      }
    }
  }

  const visibleRoots = [...visibleNativeRoots, ...visibleQZoneRoots];
  const deletedItems = includeDeleted
    ? [...deletedNative.map((entry) => entry.node), ...deletedQZoneNodes]
    : [];

  return {
    items: sortCommentNodeTree(visibleRoots),
    deletedItems: sortCommentNodeTree(deletedItems),
  };
}

function parseCommentTime(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function sortCommentNodeTree(nodes: CommentNode[]): CommentNode[] {
  const sorted = nodes
    .map((node, index) => ({ node, index }))
    .sort((left, right) => {
      const leftTime = parseCommentTime(left.node.createdAt);
      const rightTime = parseCommentTime(right.node.createdAt);
      if (leftTime !== null && rightTime !== null) {
        if (leftTime !== rightTime) {
          return leftTime - rightTime;
        }
        if (left.node.id !== right.node.id) {
          return left.node.id.localeCompare(right.node.id, undefined, { numeric: true });
        }
        return left.index - right.index;
      }
      if (leftTime !== null) {
        return -1;
      }
      if (rightTime !== null) {
        return 1;
      }
      // createdAt 为空的 QZone 快照保持快照顺序排在最后。
      return left.index - right.index;
    })
    .map((item) => item.node);

  for (const node of sorted) {
    if (node.children.length > 0) {
      node.children = sortCommentNodeTree(node.children);
    }
  }
  return sorted;
}

/** 同用户同线程 10 秒 1 条的文本限频器（内存 Map，惰性清理 + 上限保护）。 */
export function createCommentRateLimiter(options?: {
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
}) {
  const windowMs = options?.windowMs ?? 10_000;
  const maxEntries = options?.maxEntries ?? 10_000;
  const now = options?.now ?? Date.now;
  const entries = new Map<string, number>();

  function prune(current: number) {
    for (const [key, timestamp] of entries) {
      if (current - timestamp >= windowMs) {
        entries.delete(key);
      }
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      entries.delete(oldestKey);
    }
  }

  return {
    tryAcquire(key: string): boolean {
      const current = now();
      const last = entries.get(key);
      if (last !== undefined && current - last < windowMs) {
        return false;
      }
      // 只有写入新 key 且达到上限时才清理，避免误删仍在窗口内的既有 key。
      if (!entries.has(key) && entries.size >= maxEntries) {
        prune(current);
      }
      entries.set(key, current);
      return true;
    },
    clear() {
      entries.clear();
    },
  };
}
