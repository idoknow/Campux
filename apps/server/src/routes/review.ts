import type { FastifyInstance } from "fastify";
import type { PostStatus, Prisma } from "@campux/db";
import { insensitiveContains } from "@campux/db";
import { z } from "zod";
import { hasTenantRole, requireReadyTenant, requireTenantRole } from "../lib/auth";
import { toPostListItem, toPostTimeline } from "../lib/posts";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { executePostRecall, PostRecallExecutionError, PostRecallNoRecordError, PostRecallNotSupportedError } from "../lib/post-recall";
import { runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { enqueuePublishFanout } from "../runtime/publishing";
import { addApprovedPostToBatch } from "../runtime/publish-batching";
import { parsePostReviewAnalysisRecord, assessPostForReview } from "../runtime/post-review";
import { readTenantAiSettings } from "../runtime/ai-settings";
import { readTenantOperateMode, readTenantPublishMode } from "../lib/tenant-metadata";
import { parsePostDisplayIdFilter } from "../lib/post-display-id-filter";
import type { RuntimeQueue } from "../runtime/queue";
import type { OneBotRuntime } from "../runtime/onebot";
import type { EventBus } from "@campux/plugin";

const postParamsSchema = z.object({
  id: z.string().min(1),
});

/** 进行中的 AI 重评（按稿件去重）：防止并发重评产生相互竞争的分析与自动决策。 */
const aiReassessInFlight = new Set<string>();

const reviewBodySchema = z.object({
  comment: z.string().max(500).optional(),
});

const reviewQuerySchema = z.object({
  status: z.enum(["all", "pending_approval", "approved", "rejected", "publishing", "partially_failed", "failed", "published", "pending_recall", "pending_recall_ignored", "recalled"]).default("pending_approval"),
  q: z.string().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});


export function isFinalizedAiFeedbackOutcome(postStatus: string, humanAction: "approve" | "reject"): boolean {
  return humanAction === "approve"
    ? postStatus === "approved" || postStatus === "published" || postStatus === "publishing" || postStatus === "partially_failed"
    : postStatus === "rejected";
}

function parsePendingTagNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw.split(",").map((value) => value.trim()).filter(Boolean).slice(0, 5);
}

async function activatePendingTags(transaction: Parameters<Parameters<typeof prisma.$transaction>[0]>[0] | typeof prisma, tenantId: string, postId: string, pendingTags: string | null | undefined) {
  const names = parsePendingTagNames(pendingTags);
  if (names.length === 0) return;
  const now = new Date();
  for (const name of names) {
    const tag = await transaction.postTag.upsert({
      where: { tenantId_name: { tenantId, name } },
      create: {
        tenantId,
        name,
        color: "#F64E54",
        source: "user",
        status: "active",
        lastUsedAt: now,
      },
      update: {
        status: "active",
        lastUsedAt: now,
      },
    });
    await transaction.postTagAssignment.upsert({
      where: { postId_tagId: { postId, tagId: tag.id } },
      create: { tenantId, postId, tagId: tag.id, source: "user" },
      update: {},
    });
  }
}

async function cancelPendingAutoDecisions(transaction: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], tenantId: string, postId: string, actorId: string, reason: string) {
  const pending = await transaction.postAiAnalysis.findMany({
    where: { tenantId, postId, mode: "auto", autoDecision: { in: ["approve", "reject"] }, autoDecisionAt: null, autoDecisionCancelledAt: null, autoDecisionLeaseAt: null, autoDecisionExecutingAt: null },
    select: { id: true, autoDecision: true, autoDecisionReason: true, autoDecisionLeaseAt: true, autoDecisionExecutingAt: true, createdAt: true },
  });
  if (pending.length === 0) return 0;
  const cancelledIds = pending.map((item) => item.id);
  const cancelledAt = new Date();
  const result = await transaction.postAiAnalysis.updateMany({
    where: { id: { in: cancelledIds }, tenantId, autoDecisionAt: null, autoDecisionCancelledAt: null, autoDecisionLeaseAt: null, autoDecisionExecutingAt: null },
    data: { autoDecisionCancelledAt: cancelledAt, autoDecisionReason: reason },
  });
  if (result.count === 0) return 0;
  const cancelled = pending.filter((item) => item.autoDecisionLeaseAt === null && item.autoDecisionExecutingAt === null);
  await transaction.postLog.create({ data: { tenantId, postId, oldStatus: "pending_approval", newStatus: "pending_approval", actorId, comment: reason } });
  await transaction.auditLog.create({ data: { tenantId, actorId, action: "post.auto_decision.cancelled", targetType: "post", targetId: postId, detail: { analysisIds: cancelled.map((item) => item.id), previousDecisions: cancelled.map((item) => ({ analysisId: item.id, action: item.autoDecision, reason: item.autoDecisionReason })), reason } } });
  return result.count;
}

function isAiReviewEnabled(settings: Awaited<ReturnType<typeof readTenantAiSettings>>): boolean {
  return settings.enabled && settings.mode === "llm" && settings.apiKeyConfigured && (settings.rules.aiReviewMode ?? "off") !== "off";
}

export function registerReviewRoutes(app: FastifyInstance, queue: RuntimeQueue, oneBot?: OneBotRuntime) {
  app.get("/api/review/posts", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const query = reviewQuerySchema.parse(request.query);
    const displayId = parsePostDisplayIdFilter(query.q);
    const qqUin = query.q && /^\d+$/.test(query.q) ? BigInt(query.q) : null;
    const concreteStatus = query.status === "pending_recall_ignored" ? "pending_recall" : query.status;
    const statusWhere: Prisma.PostWhereInput =
      query.status === "all"
        ? {}
        : query.status === "pending_recall"
          ? { status: "pending_recall", recallIgnored: false }
          : query.status === "pending_recall_ignored"
            ? { status: "pending_recall", recallIgnored: true }
            : { status: concreteStatus as PostStatus };
    const where: Prisma.PostWhereInput = {
      tenantId: context.selectedTenant.id,
      ...statusWhere,
      ...(query.q
        ? {
            OR: [
              {
                text: insensitiveContains(query.q),
              },
              ...(displayId === null ? [] : [{ displayId }]),
              ...(qqUin === null ? [] : [{ author: { qqUin } }]),
              {
                author: {
                  displayName: insensitiveContains(query.q),
                },
              },
            ],
          }
        : {}),
    };
    const [total, posts, aiSettings] = await Promise.all([
      prisma.post.count({ where }),
      prisma.post.findMany({
        where,
        include: {
          author: true,
          logs: {
            orderBy: {
              createdAt: "asc",
            },
          },
          tagAssignments: {
            include: {
              tag: true,
            },
            orderBy: {
              createdAt: "asc",
            },
          },
          qzonePostMetrics: {
            include: {
              publishAttempt: {
                select: {
                  id: true,
                  publishTarget: {
                    select: {
                      displayName: true,
                      botAccount: {
                        select: {
                          displayName: true,
                          qqUin: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          batchItem: {
            select: {
              batch: {
                select: {
                  status: true,
                  items: {
                    select: { post: { select: { displayId: true } } },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      readTenantAiSettings(context.selectedTenant.id),
    ]);
    const assessmentRows = await Promise.all(posts.map((post) => prisma.postAiAnalysis.findFirst({
      where: { tenantId: context.selectedTenant.id, postId: post.id, mode: { in: ["assist", "auto", "shadow"] } },
      orderBy: [{ version: "desc" }, { createdAt: "desc" }],
    })));
    const assessmentByPost = new Map<string, NonNullable<(typeof assessmentRows)[number]>>(
      posts.map((post, index) => [post.id, assessmentRows[index]] as const).filter((entry): entry is readonly [string, NonNullable<(typeof assessmentRows)[number]>] => Boolean(entry[1])),
    );


    const actorIds = [...new Set(posts.flatMap((post) => post.logs.map((log) => log.actorId).filter((id): id is string => Boolean(id))))];
    const actorRows = actorIds.length > 0
      ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, displayName: true, qqUin: true } })
      : [];
    const actorMap = new Map(actorRows.map((u) => [u.id, { displayName: u.displayName, qqUin: u.qqUin.toString() }]));

    return {
      posts: posts.map((post) => ({
        // 审核列表仅审核员/管理员可见，保留已删除评论供其查看删除痕迹
        ...toPostListItem(post, { keepDeletedComments: true }),
        author: {
          id: post.author.id,
          qqUin: post.author.qqUin.toString(),
          displayName: post.author.displayName,
        },
        timeline: toPostTimeline(post.logs, actorMap),
        aiReview: parsePostReviewAnalysisRecord(assessmentByPost.get(post.id)),
        aiAutoDecision: (() => {
          const record = assessmentByPost.get(post.id);
          if (!record || (record.autoDecision !== "approve" && record.autoDecision !== "reject") || !record.autoDecisionExecuteAfter || record.autoDecisionCancelledAt) return null;
          const action = record.autoDecision;
          const review = parsePostReviewAnalysisRecord(record);
          return { action, reason: record.autoDecisionReason ?? "", analysisId: record.id, ...(review?.autoModerationTrace ? { trace: review.autoModerationTrace } : {}) };
        })(),
      })),
      pagination: toPagination(query.page, query.limit, total),
      aiFeedbackEnabled: aiSettings.rules.aiReviewFeedbackEnabled !== false,
      aiReviewEnabled: isAiReviewEnabled(aiSettings),
    };
  });

  app.get("/api/review/ai-feedback/availability", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const settings = await readTenantAiSettings(context.selectedTenant.id);
    return { enabled: settings.rules.aiReviewFeedbackEnabled !== false, aiReviewEnabled: isAiReviewEnabled(settings) };
  });

  app.post("/api/review/ai-feedback/:analysisId", async (request, reply) => {
    const context = await requireTenantRole(request, reply, "reviewer");
    const { analysisId } = z.object({ analysisId: z.string().uuid() }).parse(request.params);
    const body = z.object({ matched: z.boolean().optional(), humanAction: z.enum(["approve", "reject"]), analysisMode: z.enum(["assist", "auto", "shadow"]), humanComment: z.string().max(500).nullable().optional() }).parse(request.body);
    const saved = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      const settings = await readTenantAiSettings(context.selectedTenant.id, transaction);
      if (settings.rules.aiReviewFeedbackEnabled === false) return { kind: "feedback_disabled" as const };
      const expectedFinalStatus = body.humanAction === "approve" ? "approved" : "rejected";
      const analysis = await transaction.postAiAnalysis.findFirst({ where: { id: analysisId, tenantId: context.selectedTenant.id, mode: body.analysisMode }, select: { id: true, tenantId: true, postId: true, suggestedAction: true, categories: true, post: { select: { tenantId: true, status: true } } } });
      if (!analysis || analysis.post.tenantId !== context.selectedTenant.id) return null;
      const isFinal = isFinalizedAiFeedbackOutcome(analysis.post.status, body.humanAction);
      if (!isFinal) {
        return body.analysisMode === "auto" && analysis.post.status === "approved" && body.humanAction === "reject"
          ? { kind: "action_mismatch" as const }
          : { kind: "not_finalized" as const };
      }
      const matched = analysis.suggestedAction === body.humanAction;
      if (body.matched !== undefined && body.matched !== matched) return { kind: "invalid_feedback" as const };
      const normalizedCategories = Array.isArray(analysis.categories) ? analysis.categories.filter((category): category is string => typeof category === "string") : [];
      const existing = await transaction.aiFeedback.findFirst({ where: { analysisId, tenantId: context.selectedTenant.id }, select: { id: true, humanAction: true } });
      if (existing && existing.humanAction !== body.humanAction) return null;
      return transaction.aiFeedback.upsert({
        where: { id: existing?.id ?? "__missing__" },
        create: { tenantId: context.selectedTenant.id, postId: analysis.postId, analysisId, reviewerId: context.user.id, aiAction: analysis.suggestedAction, humanAction: body.humanAction, humanComment: body.humanComment ?? null, matched, categories: normalizedCategories },
        update: { reviewerId: context.user.id, humanAction: body.humanAction, humanComment: body.humanComment ?? null, matched, categories: normalizedCategories },
      }).then((feedback) => ({ kind: "saved" as const, postId: analysis.postId, feedback }));
    });
    if (!saved.active) return reply.code(409).send({ message: "校园墙已暂停或归档" });
    if (!saved.value) return reply.code(404).send({ message: "AI 分析记录不存在" });
    if (saved.value.kind === "feedback_disabled") return reply.code(409).send({ message: "人工审核 AI 反馈已关闭，不再记录用于训练 AI 的反馈" });
    if (saved.value.kind === "not_finalized") return reply.code(409).send({ message: "请先完成人工审核，再提交 AI 反馈" });
    if (saved.value.kind === "action_mismatch") return reply.code(409).send({ message: "反馈结论与稿件审核结果不一致；请按实际人工审核结论反馈" });
    if (saved.value.kind === "invalid_feedback") return reply.code(409).send({ message: "AI 反馈与分析结果不一致" });
    await writeAuditLog({ tenantId: context.selectedTenant.id, actorId: context.user.id, action: "post.ai_review.feedback", targetType: "post", targetId: saved.value.postId, detail: { analysisId, matched: saved.value.feedback.matched, humanAction: body.humanAction } });
    return { feedback: saved.value };
  });

  app.post("/api/review/ai-auto-decision/:analysisId/revert", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const { analysisId } = z.object({ analysisId: z.string().uuid() }).parse(request.params);
    const lease = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (tx) => {
      const analysis = await tx.postAiAnalysis.findFirst({ where: { id: analysisId, tenantId: context.selectedTenant.id }, select: { id: true, postId: true, autoDecision: true, post: { select: { status: true } } } });
      if (!analysis || (analysis.autoDecision !== "approve" && analysis.autoDecision !== "reject") || analysis.post.status !== "pending_approval") return null;
      const cancelled = await cancelPendingAutoDecisions(tx, context.selectedTenant.id, analysis.postId, context.user.id, "审核员拦截了待执行的自动审核决定");
      return cancelled > 0;
    });
    if (!lease.active) return reply.code(409).send({ error: "校园墙已暂停或归档" });
    if (!lease.value) return reply.code(409).send({ error: "自动审核决定已改变或无法撤销" });
    return { ok: true };
  });

  // AI 分析失败/不可用时的人工重试：重新发起评估（fire-and-forget，结果稍后写入）。
  app.post("/api/review/posts/:id/ai-reassess", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: { id: params.id, tenantId: context.selectedTenant.id, status: "pending_approval" },
      select: { id: true, displayId: true },
    });
    if (!post) {
      return reply.code(404).send({ message: "稿件不存在或不在待审核状态" });
    }
    if (aiReassessInFlight.has(post.id)) {
      return reply.code(409).send({ message: "该稿件的 AI 分析已在进行中，请稍后刷新查看结果" });
    }
    // 先占住进行中标记再做异步预检：两个并发请求都能通过预检的竞态窗口不存在了。
    aiReassessInFlight.add(post.id);
    try {
      // AI 审核未启用时 assessPostForReview 会静默跳过且不写结果，这里提前拒绝。
      const settings = await readTenantAiSettings(context.selectedTenant.id);
      if (!settings.enabled || settings.mode !== "llm" || !settings.apiKeyConfigured || (settings.rules.aiReviewMode ?? "off") === "off") {
        aiReassessInFlight.delete(post.id);
        // 按具体原因返回不同文案：按钮恰好出现在分析"不可用"的场景，多数是缺 Key。
        let reason: string;
        if (!settings.enabled || (settings.rules.aiReviewMode ?? "off") === "off") {
          reason = "AI 审核未启用";
        } else if (settings.mode !== "llm") {
          reason = "当前为规则模式，无法发起 AI 分析";
        } else {
          reason = "请先在 AI 设置中配置 API Key";
        }
        return reply.code(409).send({ message: `无法重新发起 AI 分析：${reason}` });
      }
      // 最新分析已完成（可能是并发重评刚完成）时不再重复评估，避免产生非预期的自动决策。
      const latest = await prisma.postAiAnalysis.findFirst({
        where: { postId: post.id, tenantId: context.selectedTenant.id },
        orderBy: { version: "desc" },
        select: { id: true, status: true },
      });
      if (latest?.status === "completed") {
        aiReassessInFlight.delete(post.id);
        return reply.code(409).send({ message: "该稿件已有完成的 AI 分析，刷新页面即可查看" });
      }
      // reviewer 手动触发的重评写入审计（与 approve/feedback 一致）。
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.ai_review.reassess",
        targetType: "post",
        targetId: post.id,
        detail: { displayId: post.displayId, analysisId: latest?.id ?? null },
      });
      void assessPostForReview({
        tenantId: context.selectedTenant.id,
        postId: post.id,
        logger: request.log,
        // 与创建路径一致：评估完成后通知审核群新的分析与自动决策。
        onAssessmentReady: (readyPostId) => oneBot?.notifyAiReviewAssistance(readyPostId) ?? Promise.resolve(),
      })
        .catch((error) => {
          request.log.warn({ error, tenantId: context.selectedTenant.id, postId: post.id }, "ai review re-assessment failed");
        })
        .finally(() => aiReassessInFlight.delete(post.id));
      return { ok: true, started: true };
    } catch (error) {
      aiReassessInFlight.delete(post.id);
      throw error;
    }
  });

  app.post("/api/review/posts/:id/approve", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const body = reviewBodySchema.parse(request.body ?? {});
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_approval") {
      return reply.code(409).send({ message: "只有待审核稿件可以通过" });
    }

    const approved = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      const updated = await transaction.post.updateMany({
        where: { id: post.id, tenantId: context.selectedTenant.id, status: "pending_approval" },
        data: { status: "approved" },
      });
      if (updated.count !== 1) return null;
      await transaction.postLog.create({ data: {
        tenantId: context.selectedTenant.id,
        postId: post.id,
        actorId: context.user.id,
        oldStatus: "pending_approval",
        newStatus: "approved",
        comment: body.comment?.trim() || "审核通过",
      } });
      await cancelPendingAutoDecisions(transaction, context.selectedTenant.id, post.id, context.user.id, "人工审核通过，自动决策已被人工覆盖");
      await activatePendingTags(transaction, context.selectedTenant.id, post.id, post.pendingTags);
      await transaction.post.update({
        where: { id: post.id },
        data: { pendingTags: null },
      });
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.approve",
        targetType: "post",
        targetId: post.id,
        detail: { displayId: post.displayId },
      }, transaction);
      return readTenantPublishMode(transaction, context.selectedTenant.id);
    });
    if (!approved.active) {
      return reply.code(409).send({ message: "校园墙已暂停或归档" });
    }
    if (!approved.value) return reply.code(409).send({ message: "稿件状态已改变，请刷新后重试" });
    const publishMode = approved.value;
    // 无 Bot 模式：不自动入队，稿件停在「已通过」，由管理员在「待发布」页手动发完后确认。
    const operateMode = await readTenantOperateMode(prisma, context.selectedTenant.id);
    if (operateMode !== "manual") {
      if (publishMode.mode === "accumulate") {
        await addApprovedPostToBatch(queue, context.selectedTenant.id, post.id, context.user.id, request.log);
      } else {
        await enqueuePublishFanout(queue, context.selectedTenant.id, post.id, context.user.id);
      }
    }

    // 触发插件事件
    const events = app.pluginEvents as EventBus | undefined;
    events?.emit({
      type: "review:approved",
      tenantId: context.selectedTenant.id,
      postId: post.id,
      reviewerId: context.user.id,
    });

    return {
      ok: true,
      operateMode,
    };
  });

  // 一键通过当前墙下所有待审核稿件。前端会在调用前弹确认框，要求审核员确认已逐个审核过。
  app.post("/api/review/posts/approve-all", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const pending = await prisma.post.findMany({
      where: {
        tenantId: context.selectedTenant.id,
        status: "pending_approval",
      },
      select: { id: true, displayId: true, status: true },
      orderBy: { createdAt: "asc" },
    });

    if (pending.length === 0) {
      return { ok: true, approved: 0 };
    }

    const publishMode = await readTenantPublishMode(prisma, context.selectedTenant.id);
    const operateMode = await readTenantOperateMode(prisma, context.selectedTenant.id);
    const approvedIds: string[] = [];
    for (const post of pending) {
      const approvedPost = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
        const result = await transaction.post.updateMany({
          where: { id: post.id, tenantId: context.selectedTenant.id, status: "pending_approval" },
          data: { status: "approved" },
        });
        if (result.count === 0) return false;
        await cancelPendingAutoDecisions(transaction, context.selectedTenant.id, post.id, context.user.id, "人工审核通过，自动决策已被人工覆盖");
        await transaction.postLog.create({
          data: {
            postId: post.id,
            tenantId: context.selectedTenant.id,
            actorId: context.user.id,
            oldStatus: "pending_approval",
            newStatus: "approved",
            comment: "一键通过",
          },
        });
        await writeAuditLog({
          tenantId: context.selectedTenant.id,
          actorId: context.user.id,
          action: "post.approve",
          targetType: "post",
          targetId: post.id,
          detail: { displayId: post.displayId, bulk: true },
        }, transaction);
        return true;
      });
      if (!approvedPost.active) break;
      if (!approvedPost.value) continue;

      if (operateMode !== "manual") {
        if (publishMode.mode === "accumulate") {
          await addApprovedPostToBatch(queue, context.selectedTenant.id, post.id, context.user.id, request.log);
        } else {
          await enqueuePublishFanout(queue, context.selectedTenant.id, post.id, context.user.id);
        }
      }
      approvedIds.push(post.id);
    }

    const events = app.pluginEvents as EventBus | undefined;
    for (const postId of approvedIds) {
      events?.emit({ type: "review:approved", tenantId: context.selectedTenant.id, postId, reviewerId: context.user.id });
    }
    return { ok: true, approved: approvedIds.length, operateMode };
  });

  app.post("/api/review/posts/:id/reject", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const body = reviewBodySchema.parse(request.body ?? {});
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_approval") {
      return reply.code(409).send({ message: "只有待审核稿件可以拒绝" });
    }

    // 无 Bot 模式没有私聊通道，用户只能在自己稿件列表里看到这条理由——
    // 它是唯一的解释来源，所以强制要求填写，不接受「无理由」。
    const operateModeForReject = await readTenantOperateMode(prisma, context.selectedTenant.id);
    const rejectReason = body.comment?.trim() ?? "";
    if (operateModeForReject === "manual" && rejectReason.length === 0) {
      return reply.code(400).send({
        code: "REJECT_REASON_REQUIRED",
        message: "无 Bot 模式下必须填写拒绝理由：用户只能通过这条理由了解为什么被拒。",
      });
    }

    const rejectedPost = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      const updated = await transaction.post.updateMany({
        where: { id: post.id, tenantId: context.selectedTenant.id, status: "pending_approval" },
        data: { status: "rejected" },
      });
      if (updated.count !== 1) return null;
      await transaction.postLog.create({ data: {
        tenantId: context.selectedTenant.id,
        postId: post.id,
        actorId: context.user.id,
        oldStatus: "pending_approval",
        newStatus: "rejected",
        comment: rejectReason || "审核拒绝",
      } });
      await cancelPendingAutoDecisions(transaction, context.selectedTenant.id, post.id, context.user.id, "人工审核拒绝，自动决策已被人工覆盖");
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.reject",
        targetType: "post",
        targetId: post.id,
        detail: {
          displayId: post.displayId,
          comment: body.comment?.trim() || null,
        },
      }, transaction);
      return updated;
    });
    if (!rejectedPost.active) {
      return reply.code(409).send({ message: "校园墙已暂停或归档" });
    }
    if (!rejectedPost.value) return reply.code(409).send({ message: "稿件状态已改变，请刷新后重试" });
    const updated = { id: post.id };
    oneBot?.notifyReviewResult(updated.id, "rejected", body.comment?.trim() || "审核拒绝").catch((error) => {
      app.log.warn({ error, postId: updated.id }, "failed to notify review rejection");
    });

    // 触发插件事件
    const events = app.pluginEvents as EventBus | undefined;
    events?.emit({
      type: "review:rejected",
      tenantId: context.selectedTenant.id,
      postId: post.id,
      reviewerId: context.user.id,
      reason: body.comment?.trim(),
    });

    return {
      ok: true,
    };
  });

  app.post("/api/review/posts/:id/recall/approve", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_recall") {
      return reply.code(409).send({ message: "只有待撤回稿件可以执行撤回" });
    }

    try {
      const result = await executePostRecall({
        tenantId: context.selectedTenant.id,
        postId: post.id,
        actorId: context.user.id,
        logger: app.log,
      });
      oneBot?.notifyPostRecalled(result.post.id, result.results.length).catch((error) => {
        app.log.warn({ error, postId: result.post.id }, "failed to notify post recalled");
      });
      return {
        ok: true,
        results: result.results,
      };
    } catch (error) {
      if (error instanceof PostRecallNotSupportedError) {
        return reply.code(409).send({ message: error.message });
      }
      if (error instanceof PostRecallNoRecordError) {
        // 无 Bot 模式：没有 tid，系统删不了说说，不能假装撤回成功。
        return reply.code(409).send({
          message: error.message,
          code: "RECALL_MANUAL_REQUIRED",
          manualRequired: true,
        });
      }
      if (error instanceof PostRecallExecutionError) {
        oneBot?.notifyPostRecallFailed(post.id, error.results).catch((caught) => {
          app.log.warn({ error: caught, postId: post.id }, "failed to notify post recall failure");
        });
        return reply.code(502).send({
          message: "部分发布目标撤回失败，请检查日志后重试",
          results: error.results,
        });
      }
      throw error;
    }
  });

  app.post("/api/review/posts/:id/recall/reject", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const body = reviewBodySchema.parse(request.body ?? {});
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_recall") {
      return reply.code(409).send({ message: "只有待撤回稿件可以拒绝撤回申请" });
    }

    const rejected = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      // 条件更新：校验与写入之间稿件可能已被处理（例如被并发确认撤回），
      // 状态不再是 pending_recall 时放弃，不能把它强行改回 published。
      const updated = await transaction.post.updateMany({
        where: { id: post.id, tenantId: context.selectedTenant.id, status: "pending_recall" },
        data: {
          status: "published",
          recallIgnored: false,
          recallIgnoredAt: null,
        },
      });
      if (updated.count === 0) {
        return false;
      }
      await transaction.postLog.create({
        data: {
          tenantId: context.selectedTenant.id,
          postId: post.id,
          actorId: context.user.id,
          oldStatus: "pending_recall",
          newStatus: "published",
          comment: body.comment?.trim() || "拒绝撤回申请",
        },
      });

      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.recall.reject",
        targetType: "post",
        targetId: post.id,
        detail: {
          displayId: post.displayId,
          comment: body.comment?.trim() || null,
        },
      }, transaction);
      return true;
    });
    if (!rejected.active) {
      return reply.code(409).send({ message: "校园墙已暂停或归档" });
    }
    if (!rejected.value) {
      return reply.code(409).send({ message: "稿件状态已变化，请刷新后重试" });
    }

    oneBot?.notifyPostRecallRejected(post.id, body.comment?.trim() || "撤回申请未通过").catch((error) => {
      app.log.warn({ error, postId: post.id }, "failed to notify post recall rejection");
    });

    return {
      ok: true,
    };
  });

  /**
   * 无 Bot 模式的手动撤回闭环：稿件是管理员手动发到 QQ 空间的，系统没有 tid，
   * 只能由运营者到空间删除说说后，回来点「已手动删除」把状态推到 recalled。
   * 只允许处理 `published` / `pending_recall` 的稿件。
   */
  app.post("/api/review/posts/:id/recall/manual-complete", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: { id: params.id, tenantId: context.selectedTenant.id },
      select: { id: true, displayId: true, status: true },
    });
    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "published" && post.status !== "pending_recall") {
      return reply.code(409).send({ message: "只有已发表或待撤回稿件可以标记为已手动删除" });
    }
    // 待撤回请求由审核员处理；但“已发表”稿件没有任何作者/系统撤回请求，
    // 直接标记删除等于绕过管理员直撤边界，必须要求管理员权限。
    const isAdmin = hasTenantRole(context.selectedMembership.role, "admin");
    if (post.status === "published" && !isAdmin) {
      return reply.code(403).send({ message: "直接完成已发表稿件需要管理员权限" });
    }
    const completed = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      // 在租约内重新读取状态：审核员读到 pending_recall 后，批准撤回可能把它改回 published，
      // 写入和留痕都必须基于本次真正命中的状态，避免记录与事实不一致。
      const current = await transaction.post.findFirst({
        where: { id: post.id, tenantId: context.selectedTenant.id },
        select: { status: true },
      });
      if (!current || (current.status !== "published" && current.status !== "pending_recall")) {
        return { ok: false as const, forbidden: false as const };
      }
      if (current.status === "published" && !isAdmin) {
        return { ok: false as const, forbidden: true as const };
      }
      const changed = await transaction.post.updateMany({
        where: { id: post.id, tenantId: context.selectedTenant.id, status: current.status },
        data: { status: "recalled", recallIgnored: false, recallIgnoredAt: null },
      });
      if (changed.count === 0) return { ok: false as const, forbidden: false as const };
      await transaction.postLog.create({
        data: {
          tenantId: context.selectedTenant.id,
          postId: post.id,
          actorId: context.user.id,
          oldStatus: current.status,
          newStatus: "recalled",
          // 明确写清这是「运营者声明已删除」，不是系统验证过的结果。
          comment: "管理员声明已到 QQ 空间手动删除该说说（系统无法验证），据此确认撤回",
        },
      });
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.recall.manual_complete",
        targetType: "post",
        targetId: post.id,
        detail: {
          displayId: post.displayId,
          previousStatus: current.status,
          // 留痕：这是运营者的声明，系统没有、也无法验证空间侧的真实状态。
          verification: "manual_attestation",
        },
      }, transaction);
      return { ok: true as const, forbidden: false as const };
    });
    if (!completed.active) {
      return reply.code(409).send({ message: "校园墙已暂停或归档" });
    }
    if (!completed.value.ok) {
      if (completed.value.forbidden) {
        return reply.code(403).send({ message: "直接完成已发表稿件需要管理员权限" });
      }
      return reply.code(409).send({ message: "稿件状态已变化，请刷新后重试" });
    }

    oneBot?.notifyPostRecalled(post.id, 0).catch((error) => {
      app.log.warn({ error, postId: post.id }, "failed to notify manual recall completion");
    });
    return { ok: true };
  });

  app.post("/api/review/posts/:id/recall/ignore", async (request, reply) => {    const context = await requireReadyTenant(request, reply, "reviewer");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_recall") {
      return reply.code(409).send({ message: "只有待撤回稿件可以忽略" });
    }
    if (post.recallIgnored) {
      return { ok: true };
    }

    const ignored = await runWithActiveTenantLease(prisma, context.selectedTenant.id, async (transaction) => {
      await transaction.post.update({
        where: { id: post.id },
        data: {
          recallIgnored: true,
          recallIgnoredAt: new Date(),
          logs: {
            create: {
              tenantId: context.selectedTenant.id,
              actorId: context.user.id,
              oldStatus: post.status,
              newStatus: post.status,
              comment: "忽略撤回申请",
            },
          },
        },
      });
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "post.recall.ignore",
        targetType: "post",
        targetId: post.id,
        detail: { displayId: post.displayId },
      }, transaction);
      return true;
    });
    if (!ignored.active) {
      return reply.code(409).send({ message: "校园墙已暂停或归档" });
    }

    return {
      ok: true,
    };
  });

  const adminRecallBodySchema = z.object({
    silent: z.boolean().optional(),
  });

  app.post("/api/review/posts/:id/recall/admin", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const params = postParamsSchema.parse(request.params);
    const body = adminRecallBodySchema.parse(request.body ?? {});
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "published") {
      return reply.code(409).send({ message: "只有已发表稿件可以直接撤回" });
    }

    const silent = body.silent === true;

    try {
      const result = await executePostRecall({
        tenantId: context.selectedTenant.id,
        postId: post.id,
        actorId: context.user.id,
        logger: app.log,
      });
      oneBot?.notifyPostRecalled(result.post.id, result.results.length, { skipAuthor: silent }).catch((error) => {
        app.log.warn({ error, postId: result.post.id }, "failed to notify post recalled");
      });
      return {
        ok: true,
        silent,
        results: result.results,
      };
    } catch (error) {
      if (error instanceof PostRecallNotSupportedError) {
        return reply.code(409).send({ message: error.message });
      }
      if (error instanceof PostRecallNoRecordError) {
        // 无 Bot 模式：没有 tid，系统删不了说说，不能假装撤回成功。
        return reply.code(409).send({
          message: error.message,
          code: "RECALL_MANUAL_REQUIRED",
          manualRequired: true,
        });
      }
      if (error instanceof PostRecallExecutionError) {
        oneBot?.notifyPostRecallFailed(post.id, error.results).catch((caught) => {
          app.log.warn({ error: caught, postId: post.id }, "failed to notify post recall failure");
        });
        return reply.code(502).send({
          message: "部分发布目标撤回失败，请检查日志后重试",
          results: error.results,
        });
      }
      throw error;
    }
  });
}

function toPagination(page: number, limit: number, total: number) {
  return {
    page,
    limit,
    total,
    pageCount: Math.max(1, Math.ceil(total / limit)),
  };
}
