import type { FastifyBaseLogger } from "fastify";
import { getQZoneEmotionComments, type QZoneComment } from "@campux/integrations";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { qzoneCookieDomain } from "../lib/bot-workflows";
import { decryptJson } from "../lib/secret-json";
import { runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import type { Prisma } from "@campux/db";
import type { RuntimeJob, RuntimeQueue } from "./queue";
import { hasCommittedReconciliation, parseSubmittedContentCandidates } from "./comment-qzone-sync";

const replyPollIntervalMs = 10 * 60 * 1000;
const replyPollInitialDelayMs = 60 * 1000;
const replyPollPerBotSpacingMs = 45 * 1000;
const replyPollAttemptFailureBackoffMs = 30 * 60 * 1000;
const replyPollAttemptFailureThreshold = 3;
const perUserPushSpacingMs = 800;
const maxMessagePreviews = 3;
const maxNotifiedReplyIds = 200;
const webNotifyMaxRetries = 2;
const webNotifyRetryDelaysMs = [30_000, 120_000];
const qzoneReplyMaxConsecutiveFailures = 20;
const previewMaxLength = 30;

export type CommentReplyDeliveryStatus = "delivered" | "unknown" | "failed";

export type CommentReplyNotifierCaller = {
  sendPrivateMessageViaTenantBotAccount(
    tenantId: string,
    botAccountId: string,
    qqUin: string | bigint,
    message: string,
  ): Promise<boolean | CommentReplyDeliveryStatus>;
  sendPrivateMessageViaTenantBots(
    tenantId: string,
    qqUin: string | bigint,
    message: string,
    excludeBotAccountId?: string,
  ): Promise<boolean | CommentReplyDeliveryStatus>;
};

function normalizeDeliveryStatus(value: boolean | CommentReplyDeliveryStatus): CommentReplyDeliveryStatus {
  if (value === true || value === "delivered") return "delivered";
  if (value === "unknown") return "unknown";
  return "failed";
}

function truncateReplyPreview(value: string, max: number) {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) {
    return oneLine || "（无文字内容）";
  }
  return `${oneLine.slice(0, max)}…`;
}

/**
 * 评论回复私聊消息：风格对齐 followed-post-comments 摘要（截断预览 + 引导回站）。
 * count > 1 时合并展示最多 3 条预览，减少打扰。
 */
export function buildReplyNotificationMessage(input: {
  tenantName: string | null | undefined;
  postDisplayId: number | string;
  replierName: string;
  content: string;
  count?: number;
  previews?: string[];
}): string {
  const tenantName = input.tenantName?.trim() || "校园墙";
  const header = `${tenantName} · 稿件 #${input.postDisplayId}`;
  const count = input.count && input.count > 1 ? input.count : 1;
  if (count > 1) {
    const previews = (input.previews && input.previews.length > 0 ? input.previews : [input.content])
      .slice(0, maxMessagePreviews)
      .map((text) => `· ${truncateReplyPreview(text, previewMaxLength)}`);
    return [
      header,
      `你的评论收到 ${count} 条新回复：`,
      ...previews,
      "",
      "打开校园墙查看并回复。",
    ].join("\n");
  }
  return [
    header,
    `${input.replierName} 回复了你的评论：${truncateReplyPreview(input.content, previewMaxLength)}`,
    "",
    "打开校园墙查看并回复。",
  ].join("\n");
}

/**
 * 优先用指定发布记录的墙号 bot 发送；无该 bot / 不在线 / 明确被拒时回退租户其它在线 bot。
 * 超时或连接断开属于「可能已送达」，保留 unknown 状态且不再换 bot 重发，避免收件人收到重复消息。
 */
export async function sendCommentReplyNotification(params: {
  tenantId: string;
  preferredBotAccountId?: string | null;
  qqUin: string | bigint;
  message: string;
  caller: CommentReplyNotifierCaller;
}): Promise<CommentReplyDeliveryStatus> {
  const { tenantId, preferredBotAccountId, qqUin, message, caller } = params;
  if (preferredBotAccountId) {
    try {
      const sent = normalizeDeliveryStatus(await caller.sendPrivateMessageViaTenantBotAccount(tenantId, preferredBotAccountId, qqUin, message));
      if (sent !== "failed") return sent;
    } catch {
      // 发送方法抛错说明投递结果未知，不能换 bot 重发。
      return "unknown";
    }
  }
  try {
    const fallback = await caller.sendPrivateMessageViaTenantBots(tenantId, qqUin, message, preferredBotAccountId ?? undefined);
    return normalizeDeliveryStatus(fallback);
  } catch {
    return "failed";
  }
}

export function parseNotifiedReplyIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

export type SnapshotReply = {
  id: string;
  uin: string;
  name: string;
  content: string;
  createdAt: string | null;
};

/**
 * 纯函数：从空间快照里提取尚未通知过的新回复。
 * - 仅处理顶层同步评论（qzoneCommentId 对应顶层评论 id）的 replies；
 *   楼中楼同步评论的回复通知受 msgdetail list_3 结构限制，待测试墙联调后再补。
 * - 过滤墙号替网页用户发出的回复（id ∈ syncedQzoneIds）与已通知过的回复（notifiedReplyIds）。
 * - 回复文字里手打 @ 原评论者不影响 diff；通知不依赖空间 @ 提醒。
 */
export function collectNewReplies(
  comment: {
    qzoneCommentId: string | null;
    notifiedReplyIds?: unknown;
  },
  snapshot: QZoneComment[],
  syncedQzoneIds: Set<string>,
): SnapshotReply[] {
  if (!comment.qzoneCommentId) {
    return [];
  }
  const container = snapshot.find((item) => item.id === comment.qzoneCommentId);
  if (!container) {
    return [];
  }
  const notified = new Set(parseNotifiedReplyIds(comment.notifiedReplyIds));
  return (container.replies ?? []).filter(
    (reply) => Boolean(reply.id) && !syncedQzoneIds.has(reply.id) && !notified.has(reply.id),
  );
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

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** 网页回复即时通知 worker（Task 8A）：评论创建时入队，best-effort 重试 2 次。 */
export function registerCommentReplyNotifyWorker(
  queue: RuntimeQueue,
  caller: CommentReplyNotifierCaller,
  logger: FastifyBaseLogger,
) {
  queue.registerHandler("notifyCommentReply", async (job) => {
    await handleCommentReplyNotifyJob(job, queue, caller, logger);
  });
}

async function handleCommentReplyNotifyJob(
  job: RuntimeJob,
  queue: RuntimeQueue,
  caller: CommentReplyNotifierCaller,
  logger: FastifyBaseLogger,
) {
  const commentId = typeof job.payload.commentId === "string" ? job.payload.commentId : "";
  if (!commentId) {
    return;
  }
  const comment = await prisma.postComment.findUnique({
    where: { id: commentId },
    include: {
      author: { select: { displayName: true, qqUin: true } },
      replyTo: {
        select: {
          id: true,
          authorUserId: true,
          status: true,
          author: { select: { displayName: true, qqUin: true } },
        },
      },
      post: {
        select: {
          id: true,
          displayId: true,
          tenant: { select: { name: true, status: true } },
        },
      },
    },
  });
  if (!comment || !comment.replyToId || !comment.replyTo) {
    return;
  }
  if (comment.status !== "visible" || comment.replyTo.status !== "visible") {
    return;
  }
  if (comment.replyTo.authorUserId === comment.authorUserId) {
    return;
  }
  if (comment.post.tenant.status !== "active") {
    return;
  }

  let preferredBotAccountId: string | null = null;
  if (comment.attemptId) {
    const attempt = await prisma.publishAttempt.findFirst({
      where: { id: comment.attemptId, tenantId: comment.tenantId },
      select: { publishTarget: { select: { botAccountId: true } } },
    });
    preferredBotAccountId = attempt?.publishTarget.botAccountId ?? null;
  }

  const replierName = comment.author.displayName?.trim() || `用户${comment.author.qqUin}`;
  const message = buildReplyNotificationMessage({
    tenantName: comment.post.tenant.name,
    postDisplayId: comment.post.displayId,
    replierName,
    content: comment.content,
  });

  const delivered = await sendCommentReplyNotification({
    tenantId: comment.tenantId,
    preferredBotAccountId,
    qqUin: comment.replyTo.author.qqUin,
    message,
    caller,
  });
  if (delivered !== "failed") {
    logger.debug({ commentId, parentCommentId: comment.replyToId, delivery: delivered }, "web comment reply notification delivered");
    return;
  }

  const notifyAttempts = typeof job.payload.notifyAttempts === "number" ? job.payload.notifyAttempts : 0;
  if (notifyAttempts < webNotifyMaxRetries) {
    job.payload.notifyAttempts = notifyAttempts + 1;
    const waitMs = webNotifyRetryDelaysMs[Math.min(notifyAttempts, webNotifyRetryDelaysMs.length - 1)] ?? 120_000;
    queue.rescheduleCurrent(job, new Date(Date.now() + waitMs));
    logger.debug({ commentId, nextAttempt: notifyAttempts + 1 }, "web comment reply notification retry scheduled");
    return;
  }

  logger.warn({ commentId, parentCommentId: comment.replyToId }, "web comment reply notification failed permanently");
  await writeAuditLog({
    tenantId: comment.tenantId,
    actorId: null,
    action: "comment.reply.notify_failed",
    targetType: "post",
    targetId: comment.postId,
    detail: {
      commentId: comment.id,
      parentCommentId: comment.replyToId,
      channel: "web",
      reason: "私聊通知发送失败或无在线墙号",
    },
  });
}

export type CommentReplyNotifySchedulerDeps = {
  caller: CommentReplyNotifierCaller;
  fetchComments?: typeof getQZoneEmotionComments;
  logger: FastifyBaseLogger;
  intervalMs?: number;
};

/** 空间回复轮询通知（Task 8B）：只读 msgdetail，不受 qzoneSyncEnabled 开关影响。 */
export function registerCommentReplyNotifyScheduler(deps: CommentReplyNotifySchedulerDeps) {
  const intervalMs = deps.intervalMs ?? replyPollIntervalMs;
  const runtimeState = createReplyNotifyRuntimeState();
  const tick = () => {
    void runCommentQzoneReplyNotifyTick(deps, new Date(), runtimeState).catch((error) => {
      deps.logger.warn({ error }, "comment qzone reply notify tick failed");
    });
  };
  const initialTimer = setTimeout(tick, replyPollInitialDelayMs);
  const timer = setInterval(tick, intervalMs);
  return () => {
    clearTimeout(initialTimer);
    clearInterval(timer);
  };
}

export type ReplyNotifyRuntimeState = {
  botLastFetchAt: Map<string, number>;
  attemptLastPolledAt: Map<string, number>;
  attemptFailures: Map<string, { count: number; skipUntil: number }>;
  commentFailures: Map<string, number>;
};

export function createReplyNotifyRuntimeState(): ReplyNotifyRuntimeState {
  return {
    botLastFetchAt: new Map(),
    attemptLastPolledAt: new Map(),
    attemptFailures: new Map(),
    commentFailures: new Map(),
  };
}

type ReplyMirrorRow = {
  id: string;
  attemptId: string | null;
  qzoneCommentId: string | null;
  replyToId: string | null;
  replyToQzoneCommentId: string | null;
  qzoneSyncState: string;
  qzoneSyncPhase: string | null;
  syncAttempts: number;
  qzoneSyncError: string | null;
  qzoneSyncSubmittedContent: string | null;
};

type AttemptMirrorIndex = {
  syncedReplyIdsByRoot: Map<string, Set<string>>;
  mirrorStateByRoot: Map<string, { deferAllBotReplies: boolean; contents: Set<string> }>;
};

function buildAttemptMirrorIndex(rows: ReplyMirrorRow[]): AttemptMirrorIndex {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const syncedReplyIdsByRoot = new Map<string, Set<string>>();
  const mirrorStateByRoot = new Map<string, { deferAllBotReplies: boolean; contents: Set<string> }>();
  const resolveRoot = (row: ReplyMirrorRow): string | null => {
    let current: ReplyMirrorRow | undefined = row;
    const seen = new Set<string>();
    while (current) {
      if (current.replyToQzoneCommentId) return current.replyToQzoneCommentId;
      if (!current.replyToId) return current.qzoneCommentId;
      if (seen.has(current.id)) return null;
      seen.add(current.id);
      current = byId.get(current.replyToId);
    }
    return null;
  };
  for (const row of rows) {
    const isReply = Boolean(row.replyToId || row.replyToQzoneCommentId);
    if (row.qzoneCommentId) {
      if (!isReply) continue;
      const rootId = resolveRoot(row);
      if (!rootId) continue;
      const set = syncedReplyIdsByRoot.get(rootId) ?? new Set<string>();
      set.add(row.qzoneCommentId);
      syncedReplyIdsByRoot.set(rootId, set);
      continue;
    }
    const committed = hasCommittedReconciliation({
      qzoneSyncPhase: row.qzoneSyncPhase ?? null,
      syncAttempts: row.syncAttempts ?? 0,
      qzoneSyncError: row.qzoneSyncError ?? null,
    });
    const pendingBeforeDispatch = row.qzoneSyncState === "pending" && !committed;
    // 仍未派发或已派发/对账中的网页回复都可能是空间里的墙号镜像；
    // 明确的发送前失败（无派发/对账标记）不再抑制真实墙号回复。
    if (!committed && !pendingBeforeDispatch) continue;
    const rootId = resolveRoot(row);
    if (!rootId) continue;
    const entry = mirrorStateByRoot.get(rootId) ?? { deferAllBotReplies: false, contents: new Set<string>() };
    const contents = parseSubmittedContentCandidates(row.qzoneSyncSubmittedContent ?? null);
    if (contents.length > 0) {
      for (const content of contents) entry.contents.add(content);
    } else {
      // 旧数据缺少提交文案候选时只能保守暂缓该根下墙号回复；有待核对文案时只抑制匹配的镜像。
      entry.deferAllBotReplies = true;
    }
    mirrorStateByRoot.set(rootId, entry);
  }
  return { syncedReplyIdsByRoot, mirrorStateByRoot };
}

export async function runCommentQzoneReplyNotifyTick(
  deps: CommentReplyNotifySchedulerDeps,
  now: Date = new Date(),
  runtimeState: ReplyNotifyRuntimeState = createReplyNotifyRuntimeState(),
) {
  const candidates = await prisma.postComment.findMany({
    where: {
      status: "visible",
      qzoneSyncState: "synced",
      qzoneCommentId: { not: null },
      // 只轮询网页端同步出去的顶层评论；楼中楼 tid 与顶层评论 id 分属不同命名空间，
      // 且楼中楼回复通知受 msgdetail list_3 结构限制，待联调后再支持。
      replyToId: null,
      replyToQzoneCommentId: null,
      post: {
        status: { in: ["published", "pending_recall"] },
        tenant: tenantRuntimeRelationFilter,
      },
    },
    select: {
      id: true,
      tenantId: true,
      postId: true,
      attemptId: true,
      qzoneCommentId: true,
      replyToQzoneCommentId: true,
      notifiedReplyIds: true,
      createdAt: true,
      author: { select: { qqUin: true, displayName: true } },
      post: { select: { displayId: true, tenantId: true, tenant: { select: { name: true } } } },
    },
    orderBy: { createdAt: "asc" },
  });

  const syncCandidates = candidates.filter((item) => item.attemptId && item.qzoneCommentId);
  if (syncCandidates.length === 0) {
    return { candidates: 0, fetchedAttempts: 0, notifiedComments: 0, sentMessages: 0 };
  }

  const attemptIds = Array.from(new Set(syncCandidates.map((item) => item.attemptId!)));
  const attempts = await prisma.publishAttempt.findMany({
    where: {
      id: { in: attemptIds },
      status: "succeeded",
      qzoneTid: { not: null },
      publishTarget: { type: "qzone", enabled: true },
    },
    select: {
      id: true,
      qzoneTid: true,
      publishTarget: {
        select: {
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
  });
  const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]));

  const groups = new Map<string, typeof syncCandidates>();
  for (const candidate of syncCandidates) {
    const key = candidate.attemptId!;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }

  const fetchComments = deps.fetchComments ?? getQZoneEmotionComments;
  const botLastFetchAt = runtimeState.botLastFetchAt;
  const attemptLastPolledAt = runtimeState.attemptLastPolledAt;
  const attemptFailures = runtimeState.attemptFailures;
  const commentFailures = runtimeState.commentFailures;
  const notifiedCommentIds: string[] = [];
  let fetchedAttempts = 0;
  let sentMessages = 0;

  const nowMs = now.getTime();
  // 同一 bot 服务多条稿件时按最近轮询时间升序轮转，避免第一条稿件永久占住 45s 间隔。
  const orderedGroups = Array.from(groups.entries()).sort((left, right) => (
    (attemptLastPolledAt.get(left[0]) ?? 0) - (attemptLastPolledAt.get(right[0]) ?? 0)
  ));
  for (const [attemptId, group] of orderedGroups) {
    const attempt = attemptById.get(attemptId);
    if (!attempt || !attempt.qzoneTid) {
      continue;
    }
    const failureState = attemptFailures.get(attemptId);
    if (failureState && failureState.count >= replyPollAttemptFailureThreshold && nowMs < failureState.skipUntil) {
      continue;
    }

    const botAccountId = attempt.publishTarget.botAccountId;
    const botQqUin = attempt.publishTarget.botAccount.qqUin.toString();
    const lastFetch = botLastFetchAt.get(botAccountId);
    if (lastFetch !== undefined && nowMs - lastFetch < replyPollPerBotSpacingMs) {
      continue;
    }
    const session = attempt.publishTarget.botAccount.sessions[0] ?? null;
    if (!session || session.healthStatus !== "available") {
      const nextCount = (failureState?.count ?? 0) + 1;
      attemptFailures.set(attemptId, {
        count: nextCount,
        skipUntil: nextCount >= replyPollAttemptFailureThreshold
          ? nowMs + replyPollAttemptFailureBackoffMs
          : failureState?.skipUntil ?? 0,
      });
      if (nextCount >= replyPollAttemptFailureThreshold) {
        deps.logger.warn({ attemptId, botAccountId }, "comment qzone reply poll skipped after repeated session failures");
      }
      continue;
    }

    let snapshot: QZoneComment[] = [];
    try {
      botLastFetchAt.set(botAccountId, nowMs);
      attemptLastPolledAt.set(attemptId, nowMs);
      fetchedAttempts += 1;
      const result = await fetchComments({
        uin: botQqUin,
        tid: attempt.qzoneTid,
        cookies: toCookieRecord(session.cookies),
        num: 50,
        timeoutMs: 10_000,
      });
      snapshot = result.comments;
      attemptFailures.delete(attemptId);
    } catch (error) {
      const nextCount = (failureState?.count ?? 0) + 1;
      attemptFailures.set(attemptId, {
        count: nextCount,
        skipUntil: nextCount >= replyPollAttemptFailureThreshold
          ? nowMs + replyPollAttemptFailureBackoffMs
          : failureState?.skipUntil ?? 0,
      });
      deps.logger.warn(
        { error, attemptId, botAccountId, consecutiveFailures: nextCount },
        nextCount >= replyPollAttemptFailureThreshold
          ? "comment qzone reply poll backing off after repeated failures"
          : "comment qzone reply poll failed for attempt",
      );
      continue;
    }

    let mirrorIndex: AttemptMirrorIndex;
    try {
      // 快照拉取后再读取本地镜像状态：覆盖拉取期间刚创建并开始/完成镜像的网页回复。
      const mirrorRows = await prisma.postComment.findMany({
        where: { attemptId },
        select: {
          id: true,
          attemptId: true,
          qzoneCommentId: true,
          replyToId: true,
          replyToQzoneCommentId: true,
          qzoneSyncState: true,
          qzoneSyncPhase: true,
          syncAttempts: true,
          qzoneSyncError: true,
          qzoneSyncSubmittedContent: true,
        },
      });
      mirrorIndex = buildAttemptMirrorIndex(mirrorRows);
    } catch (error) {
      deps.logger.warn({ error, attemptId }, "failed to reload comment mirror state after snapshot fetch; skipping notifications");
      continue;
    }

    for (const candidate of group) {
      const rootQzoneId = candidate.qzoneCommentId ?? null;
      const syncedReplyIds = rootQzoneId
        ? mirrorIndex.syncedReplyIdsByRoot.get(rootQzoneId) ?? new Set<string>()
        : new Set<string>();
      const mirrorState = rootQzoneId ? mirrorIndex.mirrorStateByRoot.get(rootQzoneId) : undefined;
      const newReplies = collectNewReplies(candidate, snapshot, syncedReplyIds).filter((reply) => {
        if (reply.uin !== botQqUin || !mirrorState) return true;
        if (mirrorState.deferAllBotReplies) return false;
        return !mirrorState.contents.has(reply.content);
      });
      if (newReplies.length === 0) {
        continue;
      }
      const consecutiveFailures = commentFailures.get(candidate.id) ?? 0;
      if (consecutiveFailures >= qzoneReplyMaxConsecutiveFailures) {
        continue;
      }

      const firstReply = newReplies[0]!;
      const previews = newReplies.slice(0, maxMessagePreviews).map(
        (reply) => `${reply.name || reply.uin || "匿名"}：${reply.content}`,
      );
      const replierName = firstReply.name || firstReply.uin || "匿名";
      const message = buildReplyNotificationMessage({
        tenantName: candidate.post.tenant.name,
        postDisplayId: candidate.post.displayId,
        replierName,
        content: firstReply.content,
        count: newReplies.length,
        previews,
      });

      if (sentMessages > 0) {
        await delay(perUserPushSpacingMs);
      }
      const delivered = await sendCommentReplyNotification({
        tenantId: candidate.tenantId,
        preferredBotAccountId: botAccountId,
        qqUin: candidate.author.qqUin,
        message,
        caller: deps.caller,
      });

      if (delivered === "failed") {
        const nextFailures = consecutiveFailures + 1;
        commentFailures.set(candidate.id, nextFailures);
        if (nextFailures === qzoneReplyMaxConsecutiveFailures) {
          await writeAuditLog({
            tenantId: candidate.tenantId,
            actorId: null,
            action: "comment.reply.notify_failed",
            targetType: "post",
            targetId: candidate.postId,
            detail: {
              commentId: candidate.id,
              parentCommentId: null,
              channel: "qzone",
              reason: "空间回复私聊通知连续失败",
              attemptId,
              pendingReplyIds: newReplies.map((reply) => reply.id),
            },
          });
        }
        deps.logger.debug({ commentId: candidate.id, attemptId }, "comment qzone reply notification not delivered; baseline kept");
        continue;
      }

      sentMessages += 1;
      if (delivered === "unknown") {
        deps.logger.warn({ commentId: candidate.id, attemptId }, "comment qzone reply notification delivery uncertain; baseline advanced to avoid duplicate");
      }
      commentFailures.delete(candidate.id);
      notifiedCommentIds.push(candidate.id);

      const replyIds = newReplies.map((reply) => reply.id);
      const leased = await runWithActiveTenantLease(prisma, candidate.tenantId, async (transaction) => {
        const fresh = await transaction.postComment.findUnique({
          where: { id: candidate.id },
          select: { notifiedReplyIds: true },
        });
        const merged = Array.from(new Set([...parseNotifiedReplyIds(fresh?.notifiedReplyIds), ...replyIds]));
        const trimmed = merged.length > maxNotifiedReplyIds
          ? merged.slice(merged.length - maxNotifiedReplyIds)
          : merged;
        await transaction.postComment.update({
          where: { id: candidate.id },
          data: { notifiedReplyIds: trimmed as Prisma.InputJsonValue },
        });
      });
      if (!leased.active) {
        deps.logger.info({ commentId: candidate.id }, "comment qzone reply baseline not advanced for inactive tenant");
      }
    }
  }

  deps.logger.info(
    { candidates: syncCandidates.length, fetchedAttempts, notifiedComments: notifiedCommentIds.length, sentMessages },
    "comment qzone reply notify tick completed",
  );
  return {
    candidates: syncCandidates.length,
    fetchedAttempts,
    notifiedComments: notifiedCommentIds.length,
    sentMessages,
  };
}
