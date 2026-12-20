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
import { DbNull } from "@campux/db";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { qzoneCookieDomain } from "../lib/bot-workflows";
import { decryptJson } from "../lib/secret-json";
import { isTenantRuntimeActive, tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import { lockTenantRuntime, runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { readTenantPluginConfig } from "../lib/tenant-plugin-config";
import { normalizeQZoneComments } from "../lib/posts";
import type { RuntimeJob, RuntimeQueue } from "./queue";

const perBotSpacingMs = 5_000;
const preSnapshotStagePayloadKey = "qzoneCommentSyncPreSnapshotStage";
const submittedContentCandidatesPrefix = "campux-candidates-v1:";
const retryBackoffMs = [30_000, 120_000];
const maxSyncAttempts = 3;
const restoreScanIntervalMs = 2 * 60 * 1000;
const stalePendingMs = 5 * 60 * 1000;
const msgdetailResolveNote = "已发布但无法确认空间评论 id";
const nativeReplyDeleteUnsupportedNote = "空间楼中楼回复暂不支持从网页删除，请到 QQ 空间手动删除";

type SyncOp = "publish" | "delete";

type BotSyncDispatchState = {
  lastStartedAt: number | null;
};

function recordQZoneCall(dispatchState: BotSyncDispatchState, at = Date.now()) {
  dispatchState.lastStartedAt = at;
}

function remainingBotSpacingMs(dispatchState: BotSyncDispatchState, now = Date.now()) {
  if (dispatchState.lastStartedAt === null) return 0;
  return Math.max(0, dispatchState.lastStartedAt + perBotSpacingMs - now);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitForBotSpacing(dispatchState: BotSyncDispatchState) {
  const remaining = remainingBotSpacingMs(dispatchState);
  if (remaining > 0) {
    await delay(remaining);
  }
}

function deferForBotSpacing(params: {
  job: RuntimeJob;
  queue: RuntimeQueue;
  dispatchState: BotSyncDispatchState;
  logger: FastifyBaseLogger;
  meta: Record<string, unknown>;
}) {
  const remaining = remainingBotSpacingMs(params.dispatchState);
  if (remaining <= 0) return false;
  const runAt = new Date(Date.now() + remaining);
  params.queue.rescheduleCurrent(params.job, runAt);
  params.logger.debug({ ...params.meta, nextCallAt: runAt }, "comment qzone sync deferred for per-bot spacing");
  return true;
}

export function serializeSubmittedContentCandidates(contents: string[]) {
  const unique = Array.from(new Set(contents.filter((item) => item.length > 0)));
  return `${submittedContentCandidatesPrefix}${JSON.stringify(unique)}`;
}

export function parseStoredSubmittedContent(value: string | null | undefined): {
  candidates: string[];
  singleContent: string | null;
} {
  if (!value) {
    return { candidates: [], singleContent: null };
  }
  if (value.startsWith(submittedContentCandidatesPrefix)) {
    try {
      const parsed = JSON.parse(value.slice(submittedContentCandidatesPrefix.length));
      if (Array.isArray(parsed)) {
        const candidates = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (candidates.length > 0) {
          return { candidates, singleContent: null };
        }
      }
    } catch {
      // 损坏的候选标记按普通单文案处理，避免丢失去匹配依据。
    }
  }
  return { candidates: [], singleContent: value };
}

export function parseSubmittedContentCandidates(value: string | null | undefined): string[] {
  const parsed = parseStoredSubmittedContent(value);
  return parsed.singleContent ? [parsed.singleContent] : parsed.candidates;
}

export type PreSnapshotStagePayload = {
  planIdentity: string;
  excludedIds: string[];
};

function preSnapshotPlanIdentity(plan: Extract<QZoneSyncPlan, { kind: "publish" }>) {
  return JSON.stringify({
    mode: plan.mode,
    replyToCommentId: plan.replyToCommentId,
    replyToCommentUin: plan.replyToCommentUin,
    atUin: plan.atUin,
    content: plan.content,
    fallbackContent: plan.fallbackContent,
  });
}

export function buildPreSnapshotStagePayload(
  plan: Extract<QZoneSyncPlan, { kind: "publish" }>,
  excludedIds: string[],
): PreSnapshotStagePayload {
  return {
    planIdentity: preSnapshotPlanIdentity(plan),
    excludedIds: Array.from(new Set(excludedIds)),
  };
}

export function parsePreSnapshotStagePayload(value: unknown): PreSnapshotStagePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    // 旧版本暂存只保存排除列表，缺少文案/回复目标身份，无法确认仍与新 plan 匹配：丢弃后重做 preflight。
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.planIdentity !== "string" || record.planIdentity.length === 0) {
    return null;
  }
  if (!Array.isArray(record.excludedIds)) {
    return null;
  }
  const excludedIds = record.excludedIds.filter((item): item is string => typeof item === "string");
  return { planIdentity: record.planIdentity, excludedIds };
}

export function isPreSnapshotStageReusable(
  staged: PreSnapshotStagePayload | null,
  plan: Extract<QZoneSyncPlan, { kind: "publish" }>,
) {
  return staged !== null && staged.planIdentity === preSnapshotPlanIdentity(plan);
}

export function hasCommittedReconciliation(comment: {
  qzoneSyncPhase: string | null;
  syncAttempts: number;
  qzoneSyncError: string | null;
}) {
  return comment.qzoneSyncPhase === "reconciling"
    || comment.qzoneSyncPhase === "dispatching"
    || (comment.syncAttempts > 0 && (comment.qzoneSyncError ?? "").startsWith(msgdetailResolveNote));
}

function isAmbiguousQZonePublishFailure(error: unknown) {
  if (error instanceof QZoneCommentPublishError) {
    return error.kind === "network" || error.kind === "unknown";
  }
  return true;
}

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
  /** 已派发/对账中的回复：即使父评论之后被本地删除或进入删除流程，也继续用既有父评论空间 id 解析目标。 */
  allowUnavailableParent?: boolean;
  replyToQzoneCommentId?: string | null;
  replyToQzoneComment?: {
    id: string;
    authorName: string | null;
    authorQqUin: string | null;
  } | null;
  /** 回复网页原生评论时，QZone 楼中楼接口必须挂在顶层评论下：这里给出顶层 root 的实际 id 与作者 QQ。 */
  replyToRoot?: {
    qzoneRootId: string | null;
    authorQqUin: string | null;
  } | null;
};

export type QZoneSyncPlan =
  | { kind: "unsupported"; reason: string }
  | { kind: "wait"; reason: string }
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
    if (!parent) {
      return { kind: "unsupported", reason: "父评论尚未同步到空间" };
    }
    if (input.allowUnavailableParent) {
      // 已经派发/对账中的回复只需要父评论曾同步到的空间 id 来定位顶层根容器，不再要求父评论当前仍可见。
      if (!parent.qzoneCommentId) {
        return { kind: "unsupported", reason: "父评论尚未同步到空间" };
      }
    } else {
      if (parent.status !== "visible") {
        return { kind: "unsupported", reason: "父评论已删除或不可见" };
      }
      if (parent.qzoneSyncState === "pending") {
        return { kind: "wait", reason: "父评论正在同步到空间" };
      }
      if (parent.qzoneSyncState !== "synced" || !parent.qzoneCommentId) {
        return { kind: "unsupported", reason: "父评论尚未同步到空间" };
      }
    }
    const parentName = displayAuthor(parent.author);
    const parentQq = digitsOnly(parent.author.qqUin);
    const rootId = trimmed(input.replyToRoot?.qzoneRootId);
    const rootAuthorQq = digitsOnly(input.replyToRoot?.authorQqUin);
    if (!rootId || !rootAuthorQq) {
      return { kind: "unsupported", reason: "无法确定父评论所在的空间顶层评论" };
    }
    const fallbackContent = `${signature(authorName, authorQq)} 回复 ${parentQq ? signature(parentName, parentQq) : parentName} 的评论：${input.content}`;
    return {
      kind: "publish",
      mode: "reply",
      // addreply_ugc 的 commentId/commentUin 必须是顶层评论及其作者（网页评论由墙号镜像出去时顶层作者是墙号），
      // @ 对象仍指向被回复的网页评论作者。
      replyToCommentId: rootId,
      replyToCommentUin: rootAuthorQq,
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
 * 纯函数：解析回复目标所在的顶层评论容器。
 * 调用方传入的始终是 QZone 顶层评论 id；楼中楼 tid 只在所属根下唯一，
 * 不能用来反查其它顶层容器，因此只做精确的顶层 id 匹配。
 */
function resolvePublishedReplyContainers(snapshot: QZoneComment[], parentId: string | null | undefined): QZoneComment[] {
  if (!parentId) return [];
  return snapshot.filter((comment) => comment.id === parentId);
}

/** 收集快照中与给定文案/墙号/容器匹配的全部评论 id（发布前用，避免把旧评论误认成新评论）。 */
export function findMatchingPublishedCommentIds(
  snapshot: QZoneComment[],
  params: {
    mode: "publish" | "reply";
    botQqUin: string;
    contents: string[];
    replyToCommentId?: string | null;
  },
): Set<string> {
  const { mode, botQqUin, contents } = params;
  const ids = new Set<string>();
  if (contents.length === 0) return ids;
  if (mode === "publish") {
    for (const comment of snapshot) {
      if (comment.uin === botQqUin && contents.includes(comment.content) && comment.id) {
        ids.add(comment.id);
      }
    }
    return ids;
  }
  for (const container of resolvePublishedReplyContainers(snapshot, params.replyToCommentId)) {
    for (const reply of container.replies ?? []) {
      if (reply.uin === botQqUin && contents.includes(reply.content) && reply.id) {
        ids.add(reply.id);
      }
    }
  }
  return ids;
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

  const containers = resolvePublishedReplyContainers(snapshot, params.replyToCommentId);
  if (containers.length === 0) return null;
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
  const job = {
    name: "refreshQZonePostMetric" as const,
    tenantId,
    payload: { attemptId, force: true },
    runAt: now,
  };
  const queued = queue.enqueueUnique(job, dedupeKey);
  if (queued) return;
  if (queue.updateQueued(dedupeKey, { payload: { attemptId, force: true }, runAt: now })) return;
  // 既有刷新任务正在处理（不在待执行队列里），无法原地升级：补一个后续强刷任务，
  // 让本次变更后的快照刷新意图不丢失。
  const followupKey = `${dedupeKey}:followup`;
  if (queue.enqueueUnique(job, followupKey)) return;
  if (!queue.updateQueued(followupKey, { payload: { attemptId, force: true }, runAt: now })) {
    queue.enqueueUnique({ ...job }, `${followupKey}:${Date.now()}`);
  }
}

async function persistTerminalState(params: {
  comment: { id: string; tenantId: string; postId: string; attemptId: string | null };
  op: SyncOp;
  state: "none" | "deleted" | "unsupported" | "delete_failed";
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
        ...(state === "unsupported" || state === "deleted" || state === "delete_failed" ? { syncAttempts: 0 } : {}),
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

const unsentDispatchMarkerClearedData = {
  qzoneSyncPhase: null,
  qzoneSyncSubmittedContent: null,
  qzoneSyncExcludedIds: DbNull,
  qzoneSyncResolvedId: null,
  syncedViaAt: null,
};

type UnsentDispatchCleanupResult = {
  cleared: boolean;
  cancelled: boolean;
};

/**
 * 原子清除从未执行 POST 的 dispatching 标记，并在同一事务里决定已本地删除评论的取消状态：
 * 标记清除与 `qzoneSyncState: "none"` 要么同时提交、要么同时回滚，避免留下无标记的 pending 行。
 */
async function clearUnsentDispatchMarkerAtomically(params: {
  commentId: string;
  tenantId: string;
  failureMessage?: string | null;
}): Promise<UnsentDispatchCleanupResult> {
  const { commentId, tenantId, failureMessage = null } = params;
  return prisma.$transaction(async (transaction) => {
    // 与删除事务/租户状态转换使用同一把租户行锁串行化，避免两边都先读到旧的
    // visible/dispatching 后交错提交，留下无标记的 pending 删除评论。
    const lockedTenant = await lockTenantRuntime(transaction, tenantId);
    if (!lockedTenant) {
      return { cleared: false, cancelled: false };
    }
    const fresh = await transaction.postComment.findUnique({
      where: { id: commentId },
      select: { status: true, qzoneSyncState: true, qzoneSyncPhase: true },
    });
    if (!fresh || fresh.qzoneSyncPhase !== "dispatching") {
      return { cleared: false, cancelled: false };
    }
    const cancelled = fresh.qzoneSyncState === "pending" && fresh.status !== "visible";
    const updated = await transaction.postComment.updateMany({
      where: { id: commentId, tenantId, qzoneSyncPhase: "dispatching" },
      data: {
        ...unsentDispatchMarkerClearedData,
        qzoneSyncError: cancelled ? failureMessage : null,
        ...(cancelled
          ? { qzoneSyncState: "none", syncAttempts: 0 }
          : {}),
      },
    });
    const cleared = updated.count > 0;
    return { cleared, cancelled: cleared && cancelled };
  });
}

export async function resetUnsentDispatchMarker(commentId: string, tenantId: string, logger: FastifyBaseLogger) {
  try {
    const result = await clearUnsentDispatchMarkerAtomically({ commentId, tenantId });
    if (!result.cleared) {
      return false;
    }
    logger.info({ commentId, cancelled: result.cancelled }, "unsent comment qzone publish dispatch marker cleared");
    return true;
  } catch (error) {
    logger.warn({ error, commentId }, "failed to clear unsent comment qzone publish dispatch marker");
    return false;
  }
}

export async function recordSyncFailure(params: {
  comment: { id: string; tenantId: string; postId: string; attemptId: string | null; syncAttempts: number };
  op: SyncOp;
  message: string;
  verbose: unknown;
  queue: RuntimeQueue;
  job: RuntimeJob;
  logger: FastifyBaseLogger;
  /** 清除未执行的 dispatching 标记，并从最新评论状态决定取消还是重试。 */
  clearUnsentDispatchMarker?: boolean;
}) {
  const { comment, op, message, verbose, queue, job, logger, clearUnsentDispatchMarker = false } = params;
  const truncated = message.slice(0, 500);
  const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
    const fresh = await transaction.postComment.findUnique({
      where: { id: comment.id },
      select: { syncAttempts: true, status: true, qzoneSyncState: true, qzoneSyncPhase: true },
    });
    const clearMarker = clearUnsentDispatchMarker && fresh?.qzoneSyncPhase === "dispatching";
    const cancelledUnsentPublish = op === "publish"
      && (
        (clearMarker && fresh?.qzoneSyncState === "pending" && fresh?.status !== "visible")
        || (fresh?.status !== "visible" && fresh?.qzoneSyncState === "none")
      );
    if (cancelledUnsentPublish) {
      await transaction.postComment.update({
        where: { id: comment.id },
        data: {
          ...(clearMarker ? unsentDispatchMarkerClearedData : {}),
          qzoneSyncState: "none",
          qzoneSyncError: truncated,
          syncAttempts: 0,
        },
      });
      return { attempts: 0, exhausted: false, cancelled: true };
    }
    const attempts = (fresh?.syncAttempts ?? comment.syncAttempts) + 1;
    const exhausted = attempts >= maxSyncAttempts;
    const nextState = op === "publish"
      ? (exhausted ? "failed" : "pending")
      : (exhausted ? "delete_failed" : "delete_pending");
    await transaction.postComment.update({
      where: { id: comment.id },
      data: {
        ...(clearMarker ? unsentDispatchMarkerClearedData : {}),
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
    return { attempts, exhausted, cancelled: false };
  });

  if (!leased.active) {
    if (clearUnsentDispatchMarker) {
      // 已知未发送的清理与租约-gated 的失败记录分开：即使租户刚暂停，也要清掉 dispatching 标记，
      // 让可见评论保持 pending 可在恢复后重新发布，已删除评论在同一事务里原子取消。
      try {
        const cleanup = await clearUnsentDispatchMarkerAtomically({
          commentId: comment.id,
          tenantId: comment.tenantId,
          failureMessage: truncated,
        });
        if (cleanup.cleared) {
          logger.info(
            { commentId: comment.id, op, cancelled: cleanup.cancelled, error: truncated },
            "known-unsent comment qzone dispatch marker cleared for inactive tenant",
          );
        }
      } catch (error) {
        logger.warn({ error, commentId: comment.id, op }, "failed to clear known-unsent comment qzone dispatch marker for inactive tenant");
      }
    }
    logger.info({ commentId: comment.id, op }, "comment qzone sync failure skipped for inactive tenant");
    return;
  }
  if (leased.value.cancelled) {
    logger.info({ commentId: comment.id, op, error: truncated }, "comment qzone sync failure kept cancelled state");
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
  beforeCall?: () => void | Promise<void>;
}) {
  const { plan, targetName, externalId, cookies, beforeCall } = params;
  const call = async (content: string, atUin: string | null): Promise<QZoneCommentPublishResult> => {
    await beforeCall?.();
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
          replyToId: true,
          replyToQzoneCommentId: true,
          author: { select: { displayName: true, qqUin: true } },
        },
      },
    },
  });
}

function parseStringArray(value: unknown): string[] {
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

type CommentIdRow = {
  id: string;
  replyToId: string | null;
  replyToQzoneCommentId: string | null;
  qzoneCommentId: string | null;
};

function resolveNativeRootQzoneId(row: CommentIdRow, byId: Map<string, CommentIdRow>): string | null {
  let current: CommentIdRow | undefined = row;
  const seen = new Set<string>();
  while (current) {
    if (current.replyToQzoneCommentId) return current.replyToQzoneCommentId;
    if (!current.replyToId) return current.qzoneCommentId;
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    current = byId.get(current.replyToId);
  }
  return null;
}

/**
 * 解析当前发布/回复目标作用域内已被占用的 QZone id：
 * - 顶层评论只与其他顶层评论比较；
 * - 楼中楼只与同一 QZone 顶层根下的楼中楼比较（回复 tid 只在所属根下唯一）。
 */
async function loadKnownQzoneIds(params: {
  tenantId: string;
  attemptId: string;
  currentCommentId: string;
  plan: Extract<QZoneSyncPlan, { kind: "publish" }>;
}): Promise<Set<string>> {
  const rows = await prisma.postComment.findMany({
    where: { tenantId: params.tenantId, attemptId: params.attemptId },
    select: { id: true, replyToId: true, replyToQzoneCommentId: true, qzoneCommentId: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const known = new Set<string>();
  if (params.plan.mode === "publish") {
    for (const row of rows) {
      if (row.id === params.currentCommentId) continue;
      if (!row.replyToId && !row.replyToQzoneCommentId && row.qzoneCommentId) {
        known.add(row.qzoneCommentId);
      }
    }
    return known;
  }
  const rootId = params.plan.replyToCommentId;
  if (!rootId) return known;
  for (const row of rows) {
    if (row.id === params.currentCommentId) continue;
    if (!row.qzoneCommentId || (!row.replyToId && !row.replyToQzoneCommentId)) continue;
    if (resolveNativeRootQzoneId(row, byId) === rootId) {
      known.add(row.qzoneCommentId);
    }
  }
  return known;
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
    // 已提交发布对账阶段的评论即使已被本地删除，也要继续只读核对以清理远端副本；
    // 全新的 POST 仍要求评论可见。
    const committedReconcile = hasCommittedReconciliation(comment);
    if (comment.qzoneSyncState !== "pending" || (comment.status !== "visible" && !committedReconcile)) {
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
          publishTarget: { type: "qzone" },
        },
        select: {
          id: true,
          qzoneTid: true,
          publishTarget: {
            select: {
              displayName: true,
              enabled: true,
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
      // 无法确认远端评论存在，不能当作已确认删除；保留失败状态提示人工/后续处理。
      await persistTerminalState({ comment, op, state: "delete_failed", error: "没有可用的 QZone 发布记录" });
    }
    logger.info({ commentId, op, attemptId: comment.attemptId }, "comment qzone sync terminal: attempt unavailable");
    return;
  }

  if (!attempt.publishTarget.enabled) {
    if (op === "publish") {
      await persistTerminalState({ comment, op, state: "unsupported", reason: "QZone 发布目标已停用" });
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone sync unsupported: target disabled");
    } else {
      // 目标停用只是暂时阻止清理：保持 delete_pending，等待重新启用后由恢复扫描继续删除。
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone delete deferred: publish target disabled");
    }
    return;
  }

  if (op === "publish") {
    const pluginConfig = await readTenantPluginConfig(prisma, comment.tenantId);
    if (!pluginConfig.webComments.enabled || !pluginConfig.webComments.qzoneSyncEnabled) {
      if (hasCommittedReconciliation(comment)) {
        // 已提交发布对账（含仍在可见状态的未决发布）继续完成只读对账与清理，不因开关关闭而遗留远端评论；
        // 全新的 POST 仍会被阻断（后面非对账路径不会再发起发布）。
        logger.info({ commentId }, "comment qzone sync reconcile continues after plugin switch disabled");
      } else {
        // 开关已关闭：排队中的评论不补发，直接回落为纯站内状态。
        await persistTerminalState({ comment, op, state: "none" });
        logger.info({ commentId }, "comment qzone sync cancelled: plugin switch disabled");
        return;
      }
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

  // per-bot 间隔（5s）：同 bot 两次实际 QZone 调用之间留出风控间隔；
  // 每个调用边界都会单独检查，而不是只在任务入口检查一次。
  const dispatchState = dispatchStateByBot.get(botAccountId) ?? { lastStartedAt: null };
  dispatchStateByBot.set(botAccountId, dispatchState);

  try {
    if (op === "delete") {
      if (deferForBotSpacing({ job, queue, dispatchState, logger, meta: { commentId, op, botAccountId, phase: "delete" } })) {
        return;
      }
      // 远端删除是不可逆副作用：和租户暂停/归档互斥，原子检查评论仍处于待删除状态后执行。
      const leased = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
        const fresh = await transaction.postComment.findUnique({
          where: { id: comment.id },
          select: { qzoneSyncState: true, qzoneCommentId: true, replyToId: true, replyToQzoneCommentId: true },
        });
        if (!fresh || fresh.qzoneSyncState !== "delete_pending" || !fresh.qzoneCommentId) {
          return { skipped: true as const };
        }
        if (fresh.replyToId || fresh.replyToQzoneCommentId) {
          // 楼中楼 tid 只在所属根评论下唯一，顶层删除接口可能误删其它根评论：暂不调用远端删除接口。
          await transaction.postComment.update({
            where: { id: comment.id },
            data: {
              qzoneSyncState: "delete_failed",
              qzoneSyncError: nativeReplyDeleteUnsupportedNote,
              syncAttempts: 0,
            },
          });
          await writeAuditLog({
            tenantId: comment.tenantId,
            actorId: null,
            action: "post.comment.delete.failed",
            targetType: "post",
            targetId: comment.postId,
            detail: {
              displayId: comment.post.displayId,
              commentId: comment.id,
              attemptId: comment.attemptId,
              reason: "nativeReplyRemoteDeleteUnsupported",
            },
          }, transaction);
          return { skipped: true as const, unsupportedReply: true as const };
        }
        recordQZoneCall(dispatchState);
        await deleteQZoneEmotionComment({
          targetName,
          externalId: qzoneTid,
          commentId: fresh.qzoneCommentId,
          cookies,
          timeoutMs: 10_000,
        });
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
        return { skipped: false as const };
      });
      if (!leased.active) {
        logger.info({ commentId, attemptId: attempt.id }, "comment qzone delete skipped for inactive tenant");
        return;
      }
      if (leased.value.skipped) {
        if ("unsupportedReply" in leased.value) {
          logger.info({ commentId, attemptId: attempt.id }, "comment qzone reply delete skipped: native reply deletion unsupported");
        } else {
          logger.debug({ commentId }, "comment qzone delete skipped: state changed");
        }
        return;
      }
      triggerForceMetricRefresh(queue, comment.tenantId, attempt.id);
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone copy deleted");
      return;
    }

    // ── publish 流程 ─────────────────────────────────────────
    const metric = await prisma.qZonePostMetric.findFirst({
      where: { tenantId: comment.tenantId, publishAttemptId: attempt.id },
      select: { comments: true },
    });
    const snapshotComments = normalizeQZoneComments(metric?.comments);
    let replyToQzoneTarget: { id: string; authorName: string | null; authorQqUin: string | null } | null = null;
    if (comment.replyToQzoneCommentId) {
      const target = snapshotComments.find((item) => item.id === comment.replyToQzoneCommentId && item.deleted !== true);
      replyToQzoneTarget = target
        ? { id: target.id, authorName: target.name || null, authorQqUin: target.uin || null }
        : null;
    }
    const snapshotRootAuthorQq = (rootId: string): string | null => {
      const root = snapshotComments.find((item) => item.id === rootId && item.deleted !== true);
      return root ? digitsOnly(root.uin) || null : null;
    };

    const storedPhase = comment.qzoneSyncPhase ?? null;
    const storedReconcilePhase = storedPhase === "reconciling" || storedPhase === "dispatching";
    const legacyPreviousPublishedWithoutId = !storedReconcilePhase
      && comment.syncAttempts > 0
      && (comment.qzoneSyncError ?? "").startsWith(msgdetailResolveNote);
    const reconciling = storedReconcilePhase || legacyPreviousPublishedWithoutId;

    // 回复网页原生评论时解析其所在的 QZone 顶层评论（id + 顶层作者），@ 对象仍是直接父评论作者。
    // 已进入对账阶段的回复即使父评论随后被删除/进入删除流程，也继续使用父评论既有空间 id 定位根容器。
    let replyToRoot: { qzoneRootId: string | null; authorQqUin: string | null } | null = null;
    if (
      comment.replyToId
      && comment.replyTo
      && comment.replyTo.qzoneCommentId
      && (
        reconciling
        || (comment.replyTo.status === "visible" && comment.replyTo.qzoneSyncState === "synced")
      )
    ) {
      type RootWalkNode = {
        id: string;
        replyToId: string | null;
        replyToQzoneCommentId: string | null;
        qzoneCommentId: string | null;
      };
      let current: RootWalkNode | null = {
        id: comment.replyTo.id,
        replyToId: comment.replyTo.replyToId,
        replyToQzoneCommentId: comment.replyTo.replyToQzoneCommentId,
        qzoneCommentId: comment.replyTo.qzoneCommentId,
      };
      const seen = new Set<string>();
      while (current) {
        if (seen.has(current.id)) {
          current = null;
          break;
        }
        seen.add(current.id);
        if (current.replyToQzoneCommentId) {
          replyToRoot = {
            qzoneRootId: current.replyToQzoneCommentId,
            authorQqUin: snapshotRootAuthorQq(current.replyToQzoneCommentId),
          };
          break;
        }
        if (!current.replyToId) {
          // 顶层网页评论由墙号镜像到空间，顶层评论的作者就是当前发布目标的墙号。
          replyToRoot = { qzoneRootId: current.qzoneCommentId, authorQqUin: botQqUin };
          break;
        }
        const next: RootWalkNode | null = await prisma.postComment.findFirst({
          where: { id: current.replyToId, tenantId: comment.tenantId },
          select: { id: true, replyToId: true, replyToQzoneCommentId: true, qzoneCommentId: true },
        });
        current = next
          ? {
              id: next.id,
              replyToId: next.replyToId,
              replyToQzoneCommentId: next.replyToQzoneCommentId,
              qzoneCommentId: next.qzoneCommentId,
            }
          : null;
      }
      if (!replyToRoot) {
        replyToRoot = { qzoneRootId: null, authorQqUin: null };
      }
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
      allowUnavailableParent: reconciling,
      replyToQzoneCommentId: comment.replyToQzoneCommentId,
      replyToQzoneComment: replyToQzoneTarget,
      replyToRoot,
    });

    if (plan.kind === "unsupported") {
      await persistTerminalState({ comment, op, state: "unsupported", reason: plan.reason });
      logger.info({ commentId, reason: plan.reason }, "comment qzone sync unsupported");
      return;
    }
    if (plan.kind === "wait") {
      queue.rescheduleCurrent(job, new Date(Date.now() + 30_000));
      logger.debug({ commentId, reason: plan.reason }, "comment qzone sync waiting for parent sync");
      return;
    }

    const knownQzoneIds = await loadKnownQzoneIds({
      tenantId: comment.tenantId,
      attemptId: attempt.id,
      currentCommentId: comment.id,
      plan,
    });

    const storedSubmitted = parseStoredSubmittedContent(comment.qzoneSyncSubmittedContent);
    let finalContent: string | null = reconciling ? storedSubmitted.singleContent : null;
    let finalViaAt = reconciling ? Boolean(comment.syncedViaAt) : false;
    let resolvedCommentId: string | null = storedReconcilePhase ? (comment.qzoneSyncResolvedId ?? null) : null;
    let publishResult: QZoneCommentPublishResult | null = null;
    let preexistingExcludedIds = storedReconcilePhase ? parseStringArray(comment.qzoneSyncExcludedIds) : [];

    if (reconciling) {
      // 已成功 POST 或已持久化派发标记：只解析/确认评论 id，任何情况下都不再重复 POST。
      if (!resolvedCommentId) {
        const contents = storedSubmitted.singleContent
          ? [storedSubmitted.singleContent]
          : storedSubmitted.candidates.length > 0
            ? storedSubmitted.candidates
            : [plan.content, plan.fallbackContent];
        if (deferForBotSpacing({ job, queue, dispatchState, logger, meta: { commentId, op, botAccountId, phase: "reconcileSnapshot" } })) {
          return;
        }
        recordQZoneCall(dispatchState);
        const snapshot = await fetchMsgDetailComments({ uin: botQqUin, tid: qzoneTid, cookies });
        const match = findPublishedCommentInSnapshot(snapshot, {
          mode: plan.mode,
          botQqUin,
          contents,
          replyToCommentId: plan.mode === "reply" ? plan.replyToCommentId : null,
          excludedIds: new Set([...knownQzoneIds, ...preexistingExcludedIds]),
        });
        if (!match) {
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
        resolvedCommentId = match.id;
        if (!finalContent) finalContent = match.content;
        if (storedPhase !== "reconciling") {
          const mentionContent = storedSubmitted.candidates[0] ?? storedSubmitted.singleContent ?? plan.content;
          finalViaAt = Boolean(plan.atUin) && match.content === mentionContent;
        }
      }
    } else {
      // 发布前先取快照，记录已存在的同文案评论 id，避免 POST 后新评论尚未入快照时把旧评论误认成新评论。
      // 预快照完成后先暂存 plan 身份与排除列表并让出队列，待 per-bot 间隔满足后再写派发标记并 POST；
      // 若延后期间文案/回复目标因昵称等变化，旧排除列表不再适用，需要重新做 preflight。
      const stagedPreSnapshot = parsePreSnapshotStagePayload(job.payload[preSnapshotStagePayloadKey]);
      if (stagedPreSnapshot === null || !isPreSnapshotStageReusable(stagedPreSnapshot, plan)) {
        if (job.payload[preSnapshotStagePayloadKey] !== undefined) {
          delete job.payload[preSnapshotStagePayloadKey];
          logger.info({ commentId, op, botAccountId }, "comment qzone sync discarded stale pre-publish snapshot stage");
        }
        if (deferForBotSpacing({ job, queue, dispatchState, logger, meta: { commentId, op, botAccountId, phase: "preSnapshot" } })) {
          return;
        }
        let preSnapshot: QZoneComment[];
        try {
          recordQZoneCall(dispatchState);
          preSnapshot = await fetchMsgDetailComments({ uin: botQqUin, tid: qzoneTid, cookies });
        } catch (error) {
          await recordSyncFailure({
            comment,
            op,
            message: error instanceof Error ? error.message : "QZone 评论发表前快照获取失败",
            verbose: errorVerbose(error),
            queue,
            job,
            logger,
          });
          return;
        }
        preexistingExcludedIds = Array.from(findMatchingPublishedCommentIds(preSnapshot, {
          mode: plan.mode,
          botQqUin,
          contents: [plan.content, plan.fallbackContent],
          replyToCommentId: plan.mode === "reply" ? plan.replyToCommentId : null,
        }));
        job.payload[preSnapshotStagePayloadKey] = buildPreSnapshotStagePayload(plan, preexistingExcludedIds);
        const nextSlot = dispatchState.lastStartedAt !== null
          ? dispatchState.lastStartedAt + perBotSpacingMs
          : Date.now();
        queue.rescheduleCurrent(job, new Date(Math.max(Date.now(), nextSlot)));
        logger.debug({ commentId, op, botAccountId, nextCallAt: new Date(Math.max(Date.now(), nextSlot)) }, "comment qzone sync pre-publish snapshot staged; publish deferred for per-bot spacing");
        return;
      }
      preexistingExcludedIds = stagedPreSnapshot.excludedIds;
      if (deferForBotSpacing({ job, queue, dispatchState, logger, meta: { commentId, op, botAccountId, phase: "publish" } })) {
        return;
      }
      delete job.payload[preSnapshotStagePayloadKey];

      // 先持久化派发标记与核对输入并提交事务，再调用 QZone POST：
      // 即使 POST 成功后进程崩溃或标记回写失败，重试也只会进入只读核对，不会重复发表。
      const marked = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
        const fresh = await transaction.postComment.findUnique({
          where: { id: comment.id },
          select: { status: true, qzoneSyncState: true, qzoneSyncPhase: true },
        });
        if (!fresh || fresh.status !== "visible" || fresh.qzoneSyncState !== "pending" || fresh.qzoneSyncPhase !== null) {
          return { skipped: true as const };
        }
        await transaction.postComment.update({
          where: { id: comment.id },
          data: {
            qzoneSyncPhase: "dispatching",
            qzoneSyncSubmittedContent: serializeSubmittedContentCandidates([plan.content, plan.fallbackContent]),
            qzoneSyncExcludedIds: (preexistingExcludedIds.length > 0 ? preexistingExcludedIds : DbNull) as Prisma.InputJsonValue,
            qzoneSyncResolvedId: null,
            syncedViaAt: false,
            qzoneSyncError: null,
          },
        });
        return { skipped: false as const };
      });
      if (!marked.active) {
        logger.info({ commentId, attemptId: attempt.id }, "comment qzone publish dispatch marker skipped for inactive tenant");
        return;
      }
      if (marked.value.skipped) {
        logger.debug({ commentId }, "comment qzone publish dispatch marker skipped: state changed");
        return;
      }

      let published;
      let dispatchCallbackRan = false;
      try {
        const dispatch = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
          const fresh = await transaction.postComment.findUnique({
            where: { id: comment.id },
            select: { status: true, qzoneSyncState: true, qzoneSyncPhase: true },
          });
          if (!fresh || fresh.status !== "visible" || fresh.qzoneSyncState !== "pending" || fresh.qzoneSyncPhase !== "dispatching") {
            return { skipped: true as const };
          }
          dispatchCallbackRan = true;
          try {
            const result = await executePublishCall({
              plan,
              targetName,
              externalId: qzoneTid,
              cookies,
              beforeCall: async () => {
                await waitForBotSpacing(dispatchState);
                recordQZoneCall(dispatchState);
              },
            });
            // 与远端 POST 同一租约事务持久化对账阶段，后续审计/快照解析/收尾失败都不会触发重复 POST。
            await transaction.postComment.update({
              where: { id: comment.id },
              data: {
                qzoneSyncPhase: "reconciling",
                qzoneSyncSubmittedContent: result.content,
                qzoneSyncExcludedIds: (preexistingExcludedIds.length > 0 ? preexistingExcludedIds : DbNull) as Prisma.InputJsonValue,
                qzoneSyncResolvedId: null,
                syncedViaAt: result.result.viaAt && !result.usedFallback,
                qzoneSyncError: null,
                syncAttempts: 0,
              },
            });
            return { skipped: false as const, published: result };
          } catch (error) {
            if (isAmbiguousQZonePublishFailure(error)) {
              // 超时/断连等结果未知：保留已提交的 dispatching 标记，下次只做核对不再 POST。
              return { skipped: false as const, error, ambiguous: true as const };
            }
            // 明确的发送前校验失败或业务拒绝：远端未产生评论，清除标记允许下次正常重试 POST。
            await transaction.postComment.update({
              where: { id: comment.id },
              data: {
                qzoneSyncPhase: null,
                qzoneSyncSubmittedContent: null,
                qzoneSyncExcludedIds: DbNull,
                qzoneSyncResolvedId: null,
                syncedViaAt: null,
                qzoneSyncError: null,
              },
            });
            return { skipped: false as const, error, ambiguous: false as const };
          }
        });
        if (!dispatch.active) {
          // 第二个租约未执行发布回调：确认 POST 未发出，清除 dispatching 标记以便租户恢复后重新发布。
          await resetUnsentDispatchMarker(comment.id, comment.tenantId, logger);
          logger.info({ commentId, attemptId: attempt.id }, "comment qzone publish skipped for inactive tenant; unsent dispatch marker cleared");
          return;
        }
        if (dispatch.value.skipped) {
          // 本轮刚提交的 dispatching 标记未执行发布回调（状态已变化）：POST 未发出，清除标记。
          await resetUnsentDispatchMarker(comment.id, comment.tenantId, logger);
          logger.debug({ commentId }, "comment qzone publish skipped: state changed");
          return;
        }
        if ("error" in dispatch.value) {
          await recordSyncFailure({
            comment,
            op,
            message: dispatch.value.error instanceof Error ? dispatch.value.error.message : "QZone 评论发表失败",
            verbose: errorVerbose(dispatch.value.error),
            queue,
            job,
            logger,
          });
          return;
        }
        published = dispatch.value.published;
      } catch (error) {
        await recordSyncFailure({
          comment,
          op,
          message: error instanceof Error ? error.message : "QZone 评论发表失败",
          verbose: errorVerbose(error),
          queue,
          job,
          logger,
          // 发布回调未运行即因数据库/租约错误退出：POST 未发出，需在同一事务里清除标记；
          // 最新行若已本地删除则保持 none，可见评论继续按失败重试。
          clearUnsentDispatchMarker: !dispatchCallbackRan,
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
      if (deferForBotSpacing({ job, queue, dispatchState, logger, meta: { commentId, op, botAccountId, phase: "postPublishSnapshot" } })) {
        return;
      }
      try {
        recordQZoneCall(dispatchState);
        const snapshot = await fetchMsgDetailComments({ uin: botQqUin, tid: qzoneTid, cookies });
        const match = findPublishedCommentInSnapshot(snapshot, {
          mode: plan.mode,
          botQqUin,
          contents: [finalContent],
          replyToCommentId: plan.mode === "reply" ? plan.replyToCommentId : null,
          excludedIds: new Set([...knownQzoneIds, ...preexistingExcludedIds]),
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

    // 先把解析到的 id 与提交文案持久化到对账阶段，再写审计与最终状态：
    // 即便后续步骤失败，重试也只会进入收尾，不会重新 POST。
    const resolvedSaved = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
      await transaction.postComment.update({
        where: { id: comment.id },
        data: {
          qzoneSyncPhase: "reconciling",
          qzoneSyncSubmittedContent: finalContent,
          qzoneSyncResolvedId: resolvedCommentId,
          syncedViaAt: finalViaAt,
          qzoneSyncError: null,
          ...(storedReconcilePhase
            ? {}
            : {
                qzoneSyncExcludedIds: (preexistingExcludedIds.length > 0 ? preexistingExcludedIds : DbNull) as Prisma.InputJsonValue,
                syncAttempts: 0,
              }),
        },
      });
      return true;
    });
    if (!resolvedSaved.active) {
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone sync result not confirmed for inactive tenant");
      return;
    }

    let deletedDuringPublish = false;
    const finalLease = await runWithActiveTenantLease(prisma, comment.tenantId, async (transaction) => {
      const fresh = await transaction.postComment.findUnique({
        where: { id: comment.id },
        select: { status: true, qzoneSyncState: true },
      });
      deletedDuringPublish = !fresh || fresh.status === "deleted" || fresh.qzoneSyncState === "delete_pending";
      const finalizedData = {
        qzoneSyncState: deletedDuringPublish ? "delete_pending" : "synced",
        qzoneCommentId: resolvedCommentId,
        syncedViaAt: finalViaAt,
        qzoneSyncError: null,
        syncAttempts: 0,
        qzoneSyncPhase: null,
        qzoneSyncSubmittedContent: null,
        qzoneSyncExcludedIds: DbNull,
        qzoneSyncResolvedId: null,
      };
      await transaction.postComment.update({
        where: { id: comment.id },
        data: finalizedData,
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
          deletePending: deletedDuringPublish,
        },
      }, transaction);
    });
    if (!finalLease.active) {
      logger.info({ commentId, attemptId: attempt.id }, "comment qzone sync finalization skipped for inactive tenant");
      return;
    }
    if (deletedDuringPublish) {
      // 发布在途时用户删除了网页评论：保留远端评论 id 并立刻转入删除队列，避免空间残留可见评论。
      job.payload = { commentId: comment.id, op: "delete" };
      queue.rescheduleCurrent(job, new Date());
      logger.info({ commentId, attemptId: attempt.id, qzoneCommentId: resolvedCommentId }, "comment deleted during publish; scheduled qzone cleanup");
      return;
    }
    try {
      triggerForceMetricRefresh(queue, comment.tenantId, attempt.id);
      if (comment.attemptId) {
        // 父评论刚拿到空间 id：把等待中的子回复立即入队，不必等恢复扫描。
        const waitingChildren = await prisma.postComment.findMany({
          where: {
            tenantId: comment.tenantId,
            attemptId: comment.attemptId,
            replyToId: comment.id,
            status: "visible",
            qzoneSyncState: "pending",
          },
          select: { id: true },
        });
        for (const child of waitingChildren) {
          queue.enqueueUnique(
            {
              name: "syncQZoneComment",
              tenantId: comment.tenantId,
              payload: { commentId: child.id, op: "publish" },
              runAt: new Date(),
            },
            `syncQZoneComment:${child.id}`,
          );
        }
      }
    } catch (error) {
      // 父评论已提交为 synced：子任务调度失败不能回滚父评论状态，等待子任务恢复扫描处理。
      logger.warn({ error, commentId, attemptId: attempt.id }, "comment qzone sync child scheduling failed after finalization");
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
