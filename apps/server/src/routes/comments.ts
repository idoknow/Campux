import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hasTenantRole, requireReadyTenant } from "../lib/auth";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { readTenantPluginConfig } from "../lib/tenant-plugin-config";
import { normalizeQZoneComments } from "../lib/posts";
import {
  createCommentRateLimiter,
  createNativeCommentNode,
  mergeCommentTimeline,
  resolveCommentThreadForRequest,
  type CommentThread,
  type RawNativeComment,
} from "../lib/comment-thread";
import type { RuntimeQueue } from "../runtime/queue";

const postIdParamsSchema = z.object({
  postId: z.string().min(1),
});

const createCommentBodySchema = z
  .object({
    content: z
      .string({ required_error: "评论内容不能为空", invalid_type_error: "评论内容不能为空" })
      .trim()
      .min(1, "评论内容不能为空")
      .max(500, "评论内容不能超过 500 字"),
    attemptId: z.string().min(1, "发布记录参数无效").optional(),
    replyToId: z.string().min(1, "回复目标无效").optional(),
    replyToQzoneCommentId: z.string().min(1, "回复目标无效").optional(),
  })
  .refine((value) => !(value.replyToId && value.replyToQzoneCommentId), {
    message: "不能同时回复网页评论和空间评论",
    path: ["replyToId"],
  });

function firstIssueMessage(error: z.ZodError, fallback: string) {
  return error.issues[0]?.message || fallback;
}

function buildThreadPayload(
  thread: CommentThread,
  qzoneSyncEnabled: boolean,
  qzoneCommentsCheckedAt: string | null,
) {
  return {
    postId: thread.postId,
    anchorPostId: thread.anchorPostId,
    attemptId: thread.attemptId,
    targetName: thread.targetName,
    qzoneTid: thread.qzoneTid,
    qzoneSyncEnabled,
    qzoneCommentsCheckedAt,
  };
}

function nativeAuthorName(author: { displayName?: string | null; qqUin?: bigint | number | string }) {
  const name = author.displayName?.trim();
  return name || `用户${author.qqUin ?? ""}`;
}

async function loadThreadMetric(tenantId: string, thread: CommentThread) {
  if (!thread.attemptId) {
    return null;
  }
  const metric = await prisma.qZonePostMetric.findFirst({
    where: { tenantId, publishAttemptId: thread.attemptId },
    select: { qzoneTid: true, comments: true, checkedAt: true },
  });
  // 发布记录重新发布成功后会拿到新的 qzoneTid；旧指标属于旧说说，不能继续展示旧评论区或允许回复旧评论。
  if (!metric || metric.qzoneTid !== thread.qzoneTid) {
    return null;
  }
  return metric;
}

/** 网页评论区：线程合并查询 + 发表评论（支持回复原生评论与 QZone 原生评论）。 */
export function registerCommentRoutes(app: FastifyInstance, queue: RuntimeQueue) {
  const rateLimiter = createCommentRateLimiter();

  app.get("/api/posts/:postId/comments", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const tenantId = context.selectedTenant.id;
    const role = context.selectedMembership.role;

    const params = postIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ message: "稿件参数无效" });
    }

    const pluginConfig = await readTenantPluginConfig(prisma, tenantId);
    if (!pluginConfig.webComments.enabled) {
      return reply.code(403).send({ message: "网页评论区未开启" });
    }

    const query = (request.query ?? {}) as Record<string, unknown>;
    const attemptId = typeof query.attemptId === "string" && query.attemptId.trim() ? query.attemptId.trim() : null;
    const resolved = await resolveCommentThreadForRequest({ tenantId, postId: params.data.postId, attemptId });
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ message: resolved.message });
    }
    const { thread, post: threadPost } = resolved;

    const isReviewer = hasTenantRole(role, "reviewer");
    const isAdmin = hasTenantRole(role, "admin");
    const includeDeleted = isReviewer && query.includeDeleted === "1";

    const where = thread.attemptId
      ? { tenantId, attemptId: thread.attemptId }
      : { tenantId, postId: thread.anchorPostId, attemptId: null };

    const nativeComments = await prisma.postComment.findMany({
      where,
      include: {
        author: { select: { id: true, displayName: true, qqUin: true } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

    const metric = await loadThreadMetric(tenantId, thread);

    const { items, deletedItems } = mergeCommentTimeline({
      nativeComments: nativeComments as unknown as RawNativeComment[],
      qzoneComments: normalizeQZoneComments(metric?.comments),
      viewer: {
        userId: context.user.id,
        isReviewer,
        isAdmin,
        isPostAuthor: threadPost.authorId === context.user.id,
        allowUserDeleteOwnPostComments:
          pluginConfig.commentManagement.enabled && pluginConfig.commentManagement.allowUserDeleteOwnPostComments,
        hasMixedAuthorBatch: threadPost.hasMixedAuthorBatch,
      },
      includeDeleted,
    });

    return {
      thread: buildThreadPayload(
        thread,
        thread.attemptId !== null && pluginConfig.webComments.qzoneSyncEnabled,
        metric?.checkedAt?.toISOString() ?? null,
      ),
      viewer: { canPost: true, canModerate: isReviewer },
      items,
      deletedItems,
    };
  });

  app.post("/api/posts/:postId/comments", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const tenantId = context.selectedTenant.id;
    const role = context.selectedMembership.role;

    const params = postIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ message: "稿件参数无效" });
    }

    const parsedBody = createCommentBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      return reply.code(400).send({ message: firstIssueMessage(parsedBody.error, "评论参数无效") });
    }
    const body = parsedBody.data;

    const pluginConfig = await readTenantPluginConfig(prisma, tenantId);
    if (!pluginConfig.webComments.enabled) {
      return reply.code(403).send({ message: "网页评论区未开启" });
    }

    const resolved = await resolveCommentThreadForRequest({
      tenantId,
      postId: params.data.postId,
      attemptId: body.attemptId ?? null,
    });
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ message: resolved.message });
    }
    const { thread, post: threadPost } = resolved;

    const rateKey = `${context.user.id}:${thread.attemptId ? `attempt:${thread.attemptId}` : `site:${thread.anchorPostId}`}`;
    if (!rateLimiter.tryAcquire(rateKey)) {
      return reply.code(429).send({ message: "评论太频繁，请稍后再试" });
    }

    const metric = await loadThreadMetric(tenantId, thread);

    let parentComment: {
      id: string;
      tenantId: string;
      postId: string;
      attemptId: string | null;
      authorUserId: string;
      status: string;
      qzoneSyncState: string;
      qzoneCommentId: string | null;
      author: { id: string; displayName: string | null; qqUin: bigint | number | string };
    } | null = null;
    let replyToName: string | null = null;

    if (body.replyToId) {
      parentComment = await prisma.postComment.findUnique({
        where: { id: body.replyToId },
        select: {
          id: true,
          tenantId: true,
          postId: true,
          attemptId: true,
          authorUserId: true,
          status: true,
          qzoneSyncState: true,
          qzoneCommentId: true,
          author: { select: { id: true, displayName: true, qqUin: true } },
        },
      });
      const sameThread = parentComment
        && parentComment.tenantId === tenantId
        && (thread.attemptId
          ? parentComment.attemptId === thread.attemptId
          : parentComment.attemptId === null && parentComment.postId === thread.anchorPostId);
      if (!parentComment || !sameThread || parentComment.status !== "visible") {
        return reply.code(404).send({ message: "回复的评论不存在或不可见" });
      }
      replyToName = nativeAuthorName(parentComment.author);
    } else if (body.replyToQzoneCommentId) {
      if (!thread.attemptId) {
        return reply.code(404).send({ message: "回复的空间评论不存在或不可见" });
      }
      const snapshotComments = normalizeQZoneComments(metric?.comments);
      const target = snapshotComments.find((comment) => comment.id === body.replyToQzoneCommentId && comment.deleted !== true);
      if (!target) {
        return reply.code(404).send({ message: "回复的空间评论不存在或不可见" });
      }
      const syncedNative = await prisma.postComment.findMany({
        where: {
          tenantId,
          attemptId: thread.attemptId,
          qzoneCommentId: { not: null },
          replyToId: null,
          replyToQzoneCommentId: null,
        },
        select: { qzoneCommentId: true },
      });
      const syncedQzoneIds = new Set(syncedNative.map((item) => item.qzoneCommentId).filter(Boolean));
      if (syncedQzoneIds.has(target.id)) {
        return reply.code(404).send({ message: "回复的空间评论不存在或不可见" });
      }
      replyToName = target.name || target.uin || "匿名";
    }

    let qzoneSyncState = "none";
    let qzoneSyncError: string | null = null;
    if (thread.kind === "attempt" && pluginConfig.webComments.qzoneSyncEnabled) {
      if (body.replyToId) {
        if (parentComment && parentComment.qzoneSyncState === "synced" && parentComment.qzoneCommentId) {
          qzoneSyncState = "pending";
        } else if (parentComment && parentComment.qzoneSyncState === "pending") {
          // 父评论仍在排队同步：子回复保持 pending，等父评论拿到空间 id 后再调度，
          // 不能立刻判为 unsupported（否则父评论稍后同步成功也不会补发这条回复）。
          qzoneSyncState = "pending";
        } else {
          qzoneSyncState = "unsupported";
          qzoneSyncError = "父评论尚未同步到空间";
        }
      } else {
        qzoneSyncState = "pending";
      }
    }

    const created = await prisma.$transaction(async (transaction) => {
      const comment = await transaction.postComment.create({
        data: {
          tenantId,
          postId: thread.anchorPostId,
          attemptId: thread.attemptId,
          authorUserId: context.user.id,
          content: body.content,
          replyToId: body.replyToId ?? null,
          replyToQzoneCommentId: body.replyToQzoneCommentId ?? null,
          status: "visible",
          qzoneSyncState,
          qzoneSyncError,
        },
        include: {
          author: { select: { id: true, displayName: true, qqUin: true } },
        },
      });
      await writeAuditLog({
        tenantId,
        actorId: context.user.id,
        action: "comment.create",
        targetType: "post",
        targetId: threadPost.id,
        detail: { commentId: comment.id, attemptId: thread.attemptId },
      }, transaction);
      return comment;
    });

    if (qzoneSyncState === "pending") {
      queue.enqueueUnique(
        {
          name: "syncQZoneComment",
          tenantId,
          payload: { commentId: created.id, op: "publish" },
          runAt: new Date(),
        },
        `syncQZoneComment:${created.id}`,
      );
    }

    if (body.replyToId && parentComment && parentComment.authorUserId !== context.user.id) {
      queue.enqueueUnique(
        {
          name: "notifyCommentReply",
          tenantId,
          payload: { commentId: created.id },
          runAt: new Date(),
        },
        `notifyCommentReply:${created.id}`,
      );
    }

    const node = createNativeCommentNode(created as unknown as RawNativeComment, {
      userId: context.user.id,
      isReviewer: hasTenantRole(role, "reviewer"),
    }, replyToName);

    return reply.code(201).send({
      comment: node,
      thread: buildThreadPayload(
        thread,
        thread.attemptId !== null && pluginConfig.webComments.qzoneSyncEnabled,
        metric?.checkedAt?.toISOString() ?? null,
      ),
    });
  });
}
