import type { FastifyBaseLogger } from "fastify";
import {
  deleteQZoneEmotionComment,
  getQZoneEmotionComments,
  publishQZoneEmotionComment,
  replyQZoneEmotionComment,
  QZoneCommentPublishError,
  type QZoneComment,
  type QZoneCommentPublishResult,
} from "@campux/integrations";
import type { Prisma } from "@campux/db";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { qzoneCookieDomain } from "../lib/bot-workflows";
import { decryptJson } from "../lib/secret-json";
import { isTenantRuntimeActive, tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import { runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { readTenantPluginConfig } from "../lib/tenant-plugin-config";
import { normalizeQZoneComments } from "../lib/posts";
import type { RuntimeJob, RuntimeQueue } from "./queue";

const perBotSpacingMs = 5_000;
const dispatchReservationPayloadKey = "qzoneCommentSyncReservedAt";
const retryBackoffMs = [30_000, 120_000];
const maxSyncAttempts = 3;
const restoreScanIntervalMs = 2 * 60 * 1000;
const stalePendingMs = 5 * 60 * 1000;
const msgdetailResolveNote = "已发布但无法确认空间评论 id";

type SyncOp = "publish" | "delete";

type BotSyncDispatchState = {
  lastStartedAt: number | null;
  nextReservationAt: number;
};

export type QZoneSyncPlanInput = {
  content: string;
  author: { displayName: string | null; qqUin: string };
  replyToId?: string | null;
  replyTo?: {
    status: string;
    qzoneSyncState: string;
    qzoneCommentId: string | null;
    author: { displayName: string | null; qqUin: string };
  } | null;
  replyToQzoneCommentId?: string | null;
  replyToQzoneComment?: {
    id: string;
    authorName: string | null;
    authorQqUin: string | null;
  } | null;
};

export type QZoneSyncPlan =
  | { kind: "unsupported"; reason: string }
  | {
      kind: "publish";
      mode: "publish" | "reply";
      replyToCommentId: string | null;
      replyToCommentUin: string | null;
      atUin: string | null;
      content: string;
      fallbackContent: string;
    };

function trimmed(value: string | null | undefined) {
  return (value ?? "").trim();
}

function displayAuthor(author: { displayName?: string | null; qqUin?: string | null }) {
  const name = trimmed(author.displayName);
  if (name) return name;
  return `用户${trimmed(author.qqUin)}`;
}

function signature(name: string, qqUin: string) {
  return `${name}(${qqUin})`;
}

function digitsOnly(value: string | null | undefined) {
  return (value ?? "").replace(/\D/g, "");
}

/**
 * 纯函数：构造一次 QZone 同步的文案与回复目标。
 * - 顶层评论：`@{作者} 的网页评论：{内容}` + atUin=作者 QQ；回退文案 `{作者}({QQ}) 的网页评论：{内容}`；
 * - 回复原生评论：父必须已 synced 且有 qzoneCommentId，否则 unsupported；
 * - 回复 QZone 原生评论：按快照里的原评论者昵称/QQ 构造 @ 与楼中楼目标；
 * - 回复文案明确写出「{作者} 回复了 {被回复者} 的评论」，避免只 @ 一个人后接正文造成歧义；
 * - 昵称或 QQ 号缺失时 @ 部分降级为带签名的纯文本文案。
 */
export function buildQZoneSyncPlan(input: QZoneSyncPlanInput): QZoneSyncPlan {
  const authorName = displayAuthor(input.author);
  const authorQq = digitsOnly(input.author.qqUin);

  if (input.replyToId) {
    const parent = input.replyTo;
    if (!parent || parent.status !== "visible" || parent.qzoneSyncState !== "synced" || !parent.qzoneCommentId) {
      return { kind: "unsupported", reason: "父评论尚未同步到空间" };
    }
    const parentName = displayAuthor(parent.author);
    const parentQq = digitsOnly(parent.author.qqUin);
    const fallbackContent = `${signature(authorName, authorQq)} 回复 ${parentQq ? signature(parentName, parentQq) : parentName} 的评论：${input.content}`;
    return {
      kind: "publish",
      mode: "reply",
      replyToCommentId: parent.qzoneCommentId,
      replyToCommentUin: parentQq || null,
      atUin: parentQq || null,
      content: parentQq
        ? `@${parentName} 的评论收到回复（${authorName}）：${input.content}`
        : fallbackContent,
      fallbackContent,
    };
  }

  if (input.replyToQzoneCommentId) {
    const target = input.replyToQzoneComment;
    if (!target || target.id !== input.replyToQzoneCommentId) {
      return { kind: "unsupported", reason: "回复的空间评论已不存在" };
    }
    const targetQq = digitsOnly(target.authorQqUin);
    if (!targetQq) {
      return { kind: "unsupported", reason: "回复的空间评论缺少作者信息" };
    }
    const targetName = trimmed(target.authorName);
    const targetDisplayName = targetName || `用户${targetQq}`;
    const fallbackContent = `${signature(authorName, authorQq)} 回复 ${signature(targetDisplayName, targetQq)} 的评论：${input.content}`;
    return {
      kind: "publish",
      mode: "reply",
      replyToCommentId: target.id,
      replyToCommentUin: targetQq,
      atUin: targetName ? targetQq : null,
      content: targetName
        ? `@${targetName} 的评论收到回复（${authorName}）：${input.content}`
        : fallbackContent,
      fallbackContent,
    };
  }

  const atUin = authorQq ? authorQq : null;
  const fallbackContent = `${signature(authorName, authorQq || "未知")} 的网页评论：${input.content}`;
  return {
    kind: "publish",
    mode: "publish",
    replyToCommentId: null,
    replyToCommentUin: null,
    atUin,
    content: atUin ? `@${authorName} 的网页评论：${input.content}` : fallbackContent,
    fallbackContent,
  };
}

function parseSnapshotTime(value: string | null): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function pickLatestById<T extends { id: string; createdAt: string | null }>(items: T[]): T | null {
  if (items.length === 0) return null;
  let best = items[0]!;
  let bestTime = parseSnapshotTime(best.createdAt);
  for (let index = 1; index < items.length; index += 1) {
    const candidate = items[index]!;
    const candidateTime = parseSnapshotTime(candidate.createdAt);
    if (candidateTime !== null && (bestTime === null || candidateTime > bestTime)) {
      best = candidate;
      bestTime = candidateTime;
    } else if (candidateTime === null && bestTime === null) {
      best = candidate;
    }
  }
  return best;
}

/**
 * 纯函数：在 msgdetail 快照里找到墙号刚发表的评论/楼中楼 id。
 * 仅按 `uin === 墙号QQ` + `content === 实际发布文案` + 最新时间匹配，并排除已知评论 id；
 * 这是未联调确认发表接口返回 id 空间前的安全路径（保证删除/挂载/通知同一 id 空间）。
 */
export function findPublishedCommentInSnapshot(
  snapshot: QZoneComment[],
  params: {
    mode: "publish" | "reply";
    botQqUin: string;
    contents: string[];
    replyToCommentId?: string | null;
    excludedIds?: Set<string>;
  },
): { id: string; content: string } | null {
  const { mode, botQqUin, contents, excludedIds } = params;
  if (contents.length === 0) return null;

  if (mode === "publish") {
    const candidates = snapshot.filter(
      (comment) => comment.uin === botQqUin
        && contents.includes(comment.content)
        && Boolean(comment.id)
        && !excludedIds?.has(comment.id),
    );
    const best = pickLatestById(candidates);
    return best ? { id: best.id, content: best.content } : null;
  }

  const parentId = params.replyToCommentId;
  if (!parentId) return null;
  let containers = snapshot.filter((comment) => comment.id === parentId);
  if (containers.length === 0) {
    containers = snapshot.filter((comment) => (comment.replies ?? []).some((reply) => reply.id === parentId));
  }
  if (containers.length === 0) {
    containers = snapshot;
  }
  const replyCandidates = containers.flatMap((comment) => comment.replies ?? []).filter(
    (reply) => reply.uin === botQqUin
      && contents.includes(reply.content)
      && Boolean(reply.id)
      && !excludedIds?.has(reply.id),
  );
  const best = pickLatestById(replyCandidates);
  return best ? { id: best.id, content: best.content } : null;
}

function summarizeVerbose(verbose: unknown) {
  if (!verbose || typeof verbose !== "object") return null;
  const record = verbose as Record<string, unknown>;
  return {
    mode: typeof record.mode === "string" ? record.mode : null,
    note: typeof record.note === "string" ? record.note : null,
    httpCount: Array.isArray(record.http) ? record.http.length : 0,
    publishedAt: typeof record.publishedAt === "string" ? record.publishedAt : null,
    deletedAt: typeof record.deletedAt === "string" ? record.deletedAt : null,
  };
}

function errorVerbose(error: unknown): unknown {
  if (error && typeof error === "object" && "verbose" in error) {
    return (error as { verbose?: unknown }).verbose ?? null;
  }
  return null;
}

function toCookieRecord(value: unknown) {
  const decrypted = decryptJson(value as Prisma.JsonValue);
  if (!decrypted || typeof decrypted !== "object" || Array.isArray(decrypted)) {
    return {};
  }
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(decrypted)) {
    if (typeof item === "string") {
      record[key] = item;
    }
  }
  return record;
}

function triggerForceMetricRefresh(queue: RuntimeQueue, tenantId: string, attemptId: string) {
  const now = new Date();
  const dedupeKey = `refreshQZonePostMetric:${attemptId}`;
  const queued = queue.enqueueUnique(
    {
      name: "refreshQZonePostMetric",
      tenantId,
      payload: { attemptId, force: true },
      runAt: now,
    },
    dedupeKey,
  );
  if (!queued) {
    queue.updateQueued(dedupeKey, { payload: { attemptId, force: true }, runAt: now });
  }
}

async function persistTerminalState(params: {
  comment: { id: string; tenantId: string; postId: string; attemptId: string | null };
  op: SyncOp;
  state: "none" | "deleted" | "unsupported";
  error?: string | null;
  reason?: string;
}) {
  const { comment, op, state, error = null, reason } = params;
  const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
    await transaction.postComment.update({
      where: { id: comment.id },
      data: {
        qzoneSyncState: state,
        qzoneSyncError: error,
        ...(state === "unsupported" || state === "deleted" ? { syncAttempts: 0 } : {}),
      },
    });
    if (state === "unsupported") {
      await writeAuditLog({
        tenantId: comment.tenantId,
        actorId: null,
        action: "comment.qzone_sync.unsupported",
        targetType: "post",
        targetId: comment.postId,
        detail: {
          commentId: comment.id,
          attemptId: comment.attemptId,
          op,
          reason: reason ?? error ?? "unsupported",
        },
      }, transaction);
    }
  });
  return leased.active;
}

async function recordSyncFailure(params: {
  comment: { id: string; tenantId: string; postId: string; attemptId: string | null; syncAttempts: number };
  op: SyncOp;
  message: string;
  verbose: unknown;
  queue: RuntimeQueue;
  job: RuntimeJob;
  logger: FastifyBaseLogger;
}) {
  const { comment, op, message, verbose, queue, job, logger } = params;
  const truncated = message.slice(0, 500);
  const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
    const fresh = await transaction.postComment.findUnique({
      where: { id: comment.id },
      select: { syncAttempts: true },
    });
    const attempts = (fresh?.syncAttempts ?? comment.syncAttempts) + 1;
    const exhausted = attempts >= maxSyncAttempts;
    const nextState = op === "publish"
      ? (exhausted ? "failed" : "pending")
      : (exhausted ? "delete_failed" : "delete_pending");
    await transaction.postComment.update({
      where: { id: comment.id },
      data: {
        qzoneSyncState: nextState,
        qzoneSyncError: truncated,
        syncAttempts: attempts,
      },
    });
    if (exhausted) {
      await writeAuditLog({
        tenantId: comment.tenantId,
        actorId: null,
        action: op === "publish" ? "comment.qzone_sync.failed" : "post.comment.delete.failed",
        targetType: "post",
        targetId: comment.postId,
        detail: {
          commentId: comment.id,
          attemptId: comment.attemptId,
          op,
          error: truncated,
          verbose: summarizeVerbose(verbose),
        },
      }, transaction);
    }
    return { attempts, exhausted };
  });

  if (!leased.active) {
    logger.info({ commentId: comment.id, op }, "comment qzone sync failure skipped for inactive tenant");
    return;
  }
  if (!leased.value.exhausted) {
    const backoff = retryBackoffMs[Math.min(leased.value.attempts - 1, retryBackoffMs.length - 1)] ?? retryBackoffMs[retryBackoffMs.length - 1]!;
    queue.rescheduleCurrent(job, new Date(Date.now() + backoff));
    logger.warn({ commentId: comment.id, op, attempts: leased.value.attempts, error: truncated }, "comment qzone sync failed; retry scheduled");
  } else {
    logger.warn({ commentId: comment.id, op, error: truncated }, "comment qzone sync failed permanently");
  }
}

async function fetchMsgDetailComments(params: {
  uin: string;
  tid: string;
  cookies: Record<string, string>;
}): Promise<QZoneComment[]> {
  const result = await getQZoneEmotionComments({
    uin: params.uin,
    tid: params.tid,
    cookies: params.cookies,
    num: 50,
    timeoutMs: 10_000,
  });
  return result.comments;
}

async function executePublishCall(params: {
  plan: Extract<QZoneSyncPlan, { kind: "publish" }>;
  targetName: string;
  externalId: string;
  cookies: Record<string, string>;
}) {
  const { plan, targetName, externalId, cookies } = params;
  const call = (content: string, atUin: string | null): Promise<QZoneCommentPublishResult> => {
    const base = {
      targetName,
      externalId,
      content,
      cookies,
      timeoutMs: 10_000,
      ...(atUin ? { atUin } : {}),
    };
    if (plan.mode === "reply") {
      return replyQZoneEmotionComment({
        ...base,
        ...(plan.replyToCommentId ? { replyToCommentId: plan.replyToCommentId } : {}),
        ...(plan.replyToCommentUin ? { replyToCommentUin: plan.replyToCommentUin } : {}),
      });
    }
    return publishQZoneEmotionComment(base);
  };

  try {
    const result = await call(plan.content, plan.atUin);
    return { result, content: plan.content, usedFallback: false };
  } catch (error) {
    if (plan.atUin && error instanceof QZoneCommentPublishError && error.kind === "at_rejected") {
      const retryResult = await call(plan.fallbackContent, null);
      return { result: retryResult, content: plan.fallbackContent, usedFallback: true };
    }
    throw error;
  }
}

function loadSyncComment(commentId: string) {
  return prisma.postComment.findUnique({
    where: { id: commentId },
    include: {
      author: { select: { displayName: true, qqUin: true } },
      post: { select: { displayId: true, tenant: { select: { status: true } } } },
      replyTo: {
        select: {
          id: true,
          status: true,
          qzoneSyncState: true,
          qzoneCommentId: true,
          content: true,
          replyToQzoneCommentId: true,
          author: { select: { displayName: true, qqUin: true } },
        },
      },
    },
  });
}

export function registerCommentQZoneSyncWorker(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  const dispatchStateByBot = new Map<string, BotSyncDispatchState>();
  queue.registerHandler("syncQZoneComment", async (job) => {
    await handleCommentQZoneSync(job, queue, dispatchStateByBot, logger);
  });
}

async function handleCommentQZoneSync(
  job: RuntimeJob,
  queue: RuntimeQueue,
  dispatchStateByBot: Map<string, BotSyncDispatchState>,
  logger: FastifyBaseLogger,
) {
  const commentId = typeof job.payload.commentId === "string" ? job.payload.commentId : "";
  const op = job.payload.op === "delete" ? "delete" : job.payload.op === "publish" ? "publish" : null;
  if (!commentId || !op) {
    logger.warn({ jobId: job.id, payload: job.payload }, "comment qzone sync job has invalid payload");
    return;
  }

  const comment = await loadSyncComment(commentId);
  if (!comment) {
    logger.info({ commentId, op }, "comment qzone sync skipped: comment missing");
    return;
  }

  if (op === "publish") {
    if (comment.qzoneSyncState !== "pending" || comment.status !== "visible") {
      logger.debug({ commentId, state: comment.qzoneSyncState, status: comment.status }, "comment qzone sync publish skipped by state");
      return;
    }
  } else if (comment.qzoneSyncState !== "delete_pending" || !comment.qzoneCommentId) {
    logger.debug({ commentId, state: comment.qzoneSyncState }, "comment qzone sync delete skipped by state");
    return;
  }

  if (comment.post.tenant.status !== "active" || !await isTenantRuntimeActive(prisma, comment.tenantId)) {
    logger.info({ commentId, op, tenantId: comment.tenantId }, "comment qzone sync skipped for inactive tenant");
    return;
  }

  const attempt = comment.attemptId
    ? await prisma.publishAttempt.findFirst({
        where: {
          id: comment.attemptId,
          tenantId: comment.tenantId,
          status: "succeeded",
          qzoneTid: { not: null },
          publishTarget: { type: "qzone", enabled: true },
        },
        select: {
          id: true,
          qzoneTid: true,
          publishTarget: {
            select: {
              displayName: true,
              botAccountId: true,
              botAccount: {
                select: {
                  qqUin: true,
                  sessions: {
                    where: { type: "qzone", domain: qzoneCookieDomain },
                    orderBy: { refreshedAt: "desc" },
                    take: 1,
                    select: { cookies: true, healthStatus: true, healthMessage: true },
                  },
                },
              },
            },
          },
        },
      })
    : null;

  if (!attempt || !attempt.qzoneTid) {
    if (op === "publish") {
      await persistTerminalState({ comment, op, state: "unsupported", reason: "没有可用的 QZone 发布记录" });
    } else {
      await persistTerminalState({ comment, op, state: "deleted" });
    }
    logger.info({ commentId, op, attemptId: comment.attemptId }, "comment qzone sync terminal: attempt unavailable");
    return;
  }

  if (op === "publish") {
    const pluginConfig = await readTenantPluginConfig(prisma, comment.tenantId);
    if (!pluginConfig.webComments.enabled || !pluginConfig.webComments.qzoneSyncEnabled) {
      // 开关已关闭：排队中的评论不补发，直接回落为纯站内状态。
      await persistTerminalState({ comment, op, state: "none" });
      logger.info({ commentId }, "comment qzone sync cancelled: plugin switch disabled");
      return;
    }
  }

  const botAccount = attempt.publishTarget.botAccount;
  const botAccountId = attempt.publishTarget.botAccountId;
  const botQqUin = botAccount.qqUin.toString();
  const qzoneTid = attempt.qzoneTid;
  const targetName = attempt.publishTarget.displayName;

  const session = botAccount.sessions[0] ?? null;
  if (!session || session.healthStatus !== "available") {
    await recordSyncFailure({
      comment,
      op,
      message: session ? (session.healthMessage ?? "QZone cookies 不可用") : "这个发布目标还没有 QZone cookies",
      verbose: null,
      queue,
      job,
      logger,
    });
    return;
  }
  const cookies = toCookieRecord(session.cookies);

  // per-bot 间隔（5s）：同 bot 两次 QZone 操作之间留出风控间隔。
  const now = Date.now();
  const dispatchState = dispatchStateByBot.get(botAccountId) ?? {
    lastStartedAt: null,
    nextReservationAt: now,
  };
  dispatchStateByBot.set(botAccountId, dispatchState);
  const payloadReservation = job.payload[dispatchReservationPayloadKey];
  const reservedAt = typeof payloadReservation === "number" && Number.isFinite(payloadReservation)
    ? payloadReservation
    : null;
  const earliestFromLastCall = dispatchState.lastStartedAt === null
    ? now
    : dispatchState.lastStartedAt + perBotSpacingMs;
  let nextCallAt: number | null = null;
  if (reservedAt === null) {
    nextCallAt = Math.max(now, earliestFromLastCall, dispatchState.nextReservationAt);
    dispatchState.nextReservationAt = nextCallAt + perBotSpacingMs;
  } else if (reservedAt > now) {
    nextCallAt = reservedAt;
  } else if (earliestFromLastCall > now) {
    nextCallAt = earliestFromLastCall;
    dispatchState.nextReservationAt = Math.max(dispatchState.nextReservationAt, nextCallAt + perBotSpacingMs);
  }
  if (nextCallAt !== null && nextCallAt > now) {
    job.payload[dispatchReservationPayloadKey] = nextCallAt;
    queue.rescheduleCurrent(job, new Date(nextCallAt));
    logger.debug({ commentId, op, botAccountId, nextCallAt: new Date(nextCallAt) }, "comment qzone sync deferred for per-bot spacing");
    return;
  }
  delete job.payload[dispatchReservationPayloadKey];
  dispatchState.lastStartedAt = now;
  dispatchState.nextReservationAt = Math.max(dispatchState.nextReservationAt, now + perBotSpacingMs);

  try {
    if (op === "delete") {
      await deleteQZoneEmotionComment({
        targetName,
        externalId: qzoneTid,
        commentId: comment.qzoneCommentId!,
        cookies,
        timeoutMs: 10_000,
      });
      const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
        await transaction.postComment.update({
          where: { id: comment.id },
          data: {
            qzoneSyncState: "deleted",
            qzoneSyncError: null,
            syncAttempts: 0,
          },
        });
        await writeAuditLog({
          tenantId: comment.tenantId,
          actorId: null,
          action: "post.comment.delete",
          targetType: "post",
          targetId: comment.postId,
          detail: {
            displayId: comment.post.displayId,
            commentId: comment.id,
            attemptId: comment.attemptId,
            nativeQzoneDelete: true,
          },
        }, transaction);
      });
      if (leased.active) {
        triggerForceMetricRefresh(queue, comment.tenantId, attempt.id);
      }
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone copy deleted");
      return;
    }

    // ── publish 流程 ─────────────────────────────────────────
    let replyToQzoneTarget: { id: string; authorName: string | null; authorQqUin: string | null } | null = null;
    if (comment.replyToQzoneCommentId) {
      const metric = await prisma.qZonePostMetric.findFirst({
        where: { tenantId: comment.tenantId, publishAttemptId: attempt.id },
        select: { comments: true },
      });
      const target = normalizeQZoneComments(metric?.comments).find((item) => item.id === comment.replyToQzoneCommentId);
      replyToQzoneTarget = target
        ? { id: target.id, authorName: target.name || null, authorQqUin: target.uin || null }
        : null;
    }

    const plan = buildQZoneSyncPlan({
      content: comment.content,
      author: { displayName: comment.author.displayName, qqUin: comment.author.qqUin.toString() },
      replyToId: comment.replyToId,
      replyTo: comment.replyTo
        ? {
            status: comment.replyTo.status,
            qzoneSyncState: comment.replyTo.qzoneSyncState,
            qzoneCommentId: comment.replyTo.qzoneCommentId,
            author: { displayName: comment.replyTo.author.displayName, qqUin: comment.replyTo.author.qqUin.toString() },
          }
        : null,
      replyToQzoneCommentId: comment.replyToQzoneCommentId,
      replyToQzoneComment: replyToQzoneTarget,
    });

    if (plan.kind === "unsupported") {
      await persistTerminalState({ comment, op, state: "unsupported", reason: plan.reason });
      logger.info({ commentId, reason: plan.reason }, "comment qzone sync unsupported");
      return;
    }

    const knownQzoneIds = new Set(
      (await prisma.postComment.findMany({
        where: { tenantId: comment.tenantId, attemptId: attempt.id, qzoneCommentId: { not: null } },
        select: { qzoneCommentId: true },
      }))
        .map((item) => item.qzoneCommentId)
        .filter((id): id is string => Boolean(id))
        .filter((id) => id !== comment.qzoneCommentId),
    );

    // 之前可能已发表成功但无法从 msgdetail 确认 id：重试时不重复发表，只再次解析。
    const previousPublishedWithoutId = comment.syncAttempts > 0
      && (comment.qzoneSyncError ?? "").startsWith(msgdetailResolveNote);
    let finalContent: string | null = null;
    let finalViaAt = false;
    let resolvedCommentId: string | null = null;
    let publishResult: QZoneCommentPublishResult | null = null;

    if (previousPublishedWithoutId) {
      const snapshot = await fetchMsgDetailComments({ uin: botQqUin, tid: qzoneTid, cookies });
      const match = findPublishedCommentInSnapshot(snapshot, {
        mode: plan.mode,
        botQqUin,
        contents: [plan.content, plan.fallbackContent],
        replyToCommentId: plan.mode === "reply" ? plan.replyToCommentId : null,
        excludedIds: knownQzoneIds,
      });
      if (match) {
        resolvedCommentId = match.id;
        finalContent = match.content;
        finalViaAt = Boolean(plan.atUin) && match.content === plan.content;
      } else {
        await recordSyncFailure({
          comment,
          op,
          message: `${msgdetailResolveNote}（${comment.content.slice(0, 24)}）`,
          verbose: null,
          queue,
          job,
          logger,
        });
        return;
      }
    } else {
      let published;
      try {
        published = await executePublishCall({ plan, targetName, externalId: qzoneTid, cookies });
      } catch (error) {
        await recordSyncFailure({
          comment,
          op,
          message: error instanceof Error ? error.message : "QZone 评论发表失败",
          verbose: errorVerbose(error),
          queue,
          job,
          logger,
        });
        return;
      }
      publishResult = published.result;
      finalContent = published.content;
      finalViaAt = publishResult.viaAt && !published.usedFallback;

      if (published.usedFallback) {
        await writeAuditLog({
          tenantId: comment.tenantId,
          actorId: null,
          action: "comment.qzone_sync.at_fallback",
          targetType: "post",
          targetId: comment.postId,
          detail: {
            commentId: comment.id,
            attemptId: attempt.id,
            content: plan.fallbackContent,
          },
        });
      }

      // 发表接口返回的 id 尚未与 msgdetail 快照 id 空间做真实墙联调确认：
      // 统一以 msgdetail 匹配解析 id，保证删除/挂载/通知三处共用同一 id 空间。
      try {
        const snapshot = await fetchMsgDetailComments({ uin: botQqUin, tid: qzoneTid, cookies });
        const match = findPublishedCommentInSnapshot(snapshot, {
          mode: plan.mode,
          botQqUin,
          contents: [finalContent],
          replyToCommentId: plan.mode === "reply" ? plan.replyToCommentId : null,
          excludedIds: knownQzoneIds,
        });
        if (match) {
          resolvedCommentId = match.id;
          finalViaAt = Boolean(plan.atUin) && match.content === plan.content;
        }
      } catch (error) {
        logger.warn({ error, commentId, attemptId: attempt.id }, "comment qzone sync msgdetail lookup failed after publish");
      }

      if (!resolvedCommentId && publishResult.commentId) {
        logger.info(
          { commentId, attemptId: attempt.id, returnedCommentId: publishResult.commentId },
          "comment qzone sync publish returned id but msgdetail not matched yet; will resolve on retry",
        );
      }
    }

    if (!resolvedCommentId || !finalContent) {
      await recordSyncFailure({
        comment,
        op,
        message: `${msgdetailResolveNote}（${comment.content.slice(0, 24)}）`,
        verbose: publishResult?.verbose ?? null,
        queue,
        job,
        logger,
      });
      return;
    }

    const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
      await transaction.postComment.update({
        where: { id: comment.id },
        data: {
          qzoneSyncState: "synced",
          qzoneCommentId: resolvedCommentId,
          syncedViaAt: finalViaAt,
          qzoneSyncError: null,
          syncAttempts: 0,
        },
      });
      await writeAuditLog({
        tenantId: comment.tenantId,
        actorId: null,
        action: "comment.qzone_sync.success",
        targetType: "post",
        targetId: comment.postId,
        detail: {
          commentId: comment.id,
          attemptId: attempt.id,
          qzoneCommentId: resolvedCommentId,
          viaAt: finalViaAt,
        },
      }, transaction);
    });
    if (leased.active) {
      triggerForceMetricRefresh(queue, comment.tenantId, attempt.id);
    }
    logger.info({ commentId, attemptId: attempt.id, qzoneCommentId: resolvedCommentId, viaAt: finalViaAt }, "comment qzone sync succeeded");
  } catch (error) {
    await recordSyncFailure({
      comment,
      op,
      message: error instanceof Error ? error.message : "QZone 评论同步失败",
      verbose: errorVerbose(error),
      queue,
      job,
      logger,
    });
  }
}

export async function scanStaleCommentQZoneSyncs(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  const staleBefore = new Date(Date.now() - stalePendingMs);
  const staleComments = await prisma.postComment.findMany({
    where: {
      qzoneSyncState: { in: ["pending", "delete_pending"] },
      updatedAt: { lt: staleBefore },
      post: { tenant: tenantRuntimeRelationFilter },
    },
    select: {
      id: true,
      tenantId: true,
      qzoneSyncState: true,
      syncAttempts: true,
      postId: true,
      attemptId: true,
    },
  });

  let enqueued = 0;
  let failedDirectly = 0;
  const now = new Date();
  for (const comment of staleComments) {
    if (comment.syncAttempts >= maxSyncAttempts) {
      const nextState = comment.qzoneSyncState === "delete_pending" ? "delete_failed" : "failed";
      await prisma.postComment.updateMany({
        where: { id: comment.id, tenantId: comment.tenantId, qzoneSyncState: comment.qzoneSyncState },
        data: { qzoneSyncState: nextState },
      });
      failedDirectly += 1;
      continue;
    }
    const op: SyncOp = comment.qzoneSyncState === "delete_pending" ? "delete" : "publish";
    const queued = queue.enqueueUnique(
      {
        name: "syncQZoneComment",
        tenantId: comment.tenantId,
        payload: { commentId: comment.id, op },
        runAt: now,
      },
      `syncQZoneComment:${comment.id}`,
    );
    if (queued) {
      enqueued += 1;
    }
  }
  logger.info({ candidates: staleComments.length, enqueued, failedDirectly }, "comment qzone sync restore scan completed");
  return enqueued;
}

export function registerCommentQZoneSyncScheduler({ queue, logger }: { queue: RuntimeQueue; logger: FastifyBaseLogger }) {
  const scan = () => {
    void scanStaleCommentQZoneSyncs(queue, logger).catch((error) => {
      logger.warn({ error }, "comment qzone sync restore scan failed");
    });
  };
  const timer = setInterval(scan, restoreScanIntervalMs);
  scan();
  return () => clearInterval(timer);
}
