import type { FastifyBaseLogger } from "fastify";
import type { CampuxConfig } from "@campux/config";
import { Prisma, JsonNull, supportsAdvisoryLock } from "@campux/db";
import type { PostStatus } from "@campux/db";
import {
  getStorageDriver,
  isAmbiguousQZonePublishTimeout,
  publishToQZone,
  QZonePublishError,
} from "@campux/integrations";
import { renderPostCard } from "@campux/render";
import { BotWorkflowError, qzoneCookieDomain } from "../lib/bot-workflows";
import { serializeAssignedPostTags } from "../lib/post-tags";
import { prisma } from "../lib/prisma";
import { decryptJson } from "../lib/secret-json";
import { checkAndUpdateQZoneSession } from "../lib/qzone-cookies";
import { isQZoneProtocolAutoRefreshCooldownError, isQZoneProtocolAutoRefreshTransientError } from "../lib/qzone-auto-refresh";
import { joinBatchCaptions } from "./publish-batching";
import { generatePublishSummary } from "./publish-summary";
import {
  listTenantSuccessfulPublishPostIds,
  readTenantPublishRateLimits,
  publishRateLimitWindowStart,
  nextPublishRateLimitWindowEnd,
  readTenantPublishLlmSummaryEnabled,
  readTenantOperateMode,
} from "../lib/tenant-metadata";
import { imageStorageHardMaxBytes } from "../lib/image-upload-policy";
import { readSvgAvatarDataUrl } from "../lib/svg-avatars";
import { createPersonalQqForumThread, PersonalQqPublishOutcomeUnknownError } from "./personal-qq";
import { buildPublicForumMediaUrl } from "../lib/public-forum-media";
import type { RuntimeJob, RuntimeQueue } from "./queue";
import { isTenantRuntimeActiveStatus, tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import { runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { readTenantPluginConfig, type TenantPluginConfig } from "../lib/tenant-plugin-config";

const emptyColorSelection: TenantPluginConfig["colorSelection"] = {
  enabled: false,
  backgroundColors: [],
  textColors: [],
};

/** 发布渲染时解析多彩投稿的颜色预设；读不到配置时回落旧版颜色映射。 */
async function readPublishColorSelection(tenantId: string): Promise<TenantPluginConfig["colorSelection"]> {
  try {
    return (await readTenantPluginConfig(prisma, tenantId)).colorSelection;
  } catch {
    return emptyColorSelection;
  }
}

const maxPublishAttempts = 3;
export const defaultPublishIntervalSeconds = 10;
export const republishFailureRetryDelayMs = 12 * 60 * 60 * 1000;
export const republishFailureSweepIntervalMs = 15 * 60 * 1000;
export const orphanPublishingPostRecoveryAgeMs = 10 * 60 * 1000;
export const interruptedPublishAttemptMessage = "发布进程中断，远端结果不确定；为避免重复发布，系统未自动重试";
/**
 * cookies 距上次协议刷新超过这个时长时，发布前主动刷新一次。
 * 心跳只验证访客接口，长时间不发稿后图片上传接口可能先失效，靠这个兜底避免第一单必踩 -100。
 */
export const qzoneCookiePreflightRefreshAgeMs = 6 * 60 * 60 * 1000;
const ambiguousPublishNoRetryMarker = "远端可能已接收，为避免重复发布未自动重试";
const batchFanoutAuditPrefix = "批量发布：已生成 ";
const incompleteBatchFanoutAuditComment = "历史批量发布任务落库不完整，系统已安全终止剩余任务；请人工核对后再决定是否重发";
const incompleteBatchFanoutAttemptMessage = `历史批量发布任务落库不完整；${ambiguousPublishNoRetryMarker}`;

export function readExpectedBatchFanoutCount(comments: string[]) {
  let expectedCount: number | null = null;
  for (const comment of comments) {
    const matched = comment.match(/批量发布：已生成\s+(\d+)\s+个发布任务/);
    if (!matched?.[1]) {
      continue;
    }
    const parsed = Number.parseInt(matched[1], 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      expectedCount = Math.max(expectedCount ?? 0, parsed);
    }
  }
  return expectedCount;
}

export function isIncompleteBatchFanout(input: {
  ownerStatus: string;
  flushedAt: Date | null;
  expectedCount: number | null;
  actualCount: number;
  hasIncompleteRecoveryAudit?: boolean;
}) {
  const eligibleOwner = input.ownerStatus === "publishing"
    || (input.hasIncompleteRecoveryAudit === true
      && (input.ownerStatus === "partially_failed" || input.ownerStatus === "failed"));
  return eligibleOwner
    && input.flushedAt !== null
    && input.expectedCount !== null
    && input.actualCount < input.expectedCount;
}

export function shouldAutomaticallyRequeueFailedAttempt(lastError: string | null) {
  return lastError !== interruptedPublishAttemptMessage
    && !lastError?.includes(ambiguousPublishNoRetryMarker);
}

export function interruptedPublishAttemptRecoveryData() {
  return {
    status: "failed" as const,
    lastError: interruptedPublishAttemptMessage,
    nextRunAt: null,
  };
}

const duplicateBlockingPublishAttemptStatuses = new Set(["queued", "running", "succeeded"]);

const publishSkipReasons = {
  postAlreadyPublished: "稿件已发布，跳过重复任务",
  targetAlreadySucceeded: "发布目标已有成功记录，跳过重复任务",
} as const;

type PublishScheduleClient = typeof prisma | Prisma.TransactionClient;

export function countDistinctQuotaManuscripts(logPostIds: string[], reservations: Array<{ postId: string; periodType: string; periodStart: Date; status: string }>, periodType: "hourly" | "daily", periodStart: Date, excludeIds: readonly string[] = []) {
  const excluded = new Set(excludeIds);
  const manuscripts = new Set(logPostIds.filter((id) => !excluded.has(id)));
  for (const row of reservations) {
    if ((row.status === "reserved" || row.status === "consumed")
      && row.periodType === periodType
      && row.periodStart.getTime() === periodStart.getTime()
      && !excluded.has(row.postId)) manuscripts.add(row.postId);
  }
  return manuscripts.size;
}

export function assignedQuotaAt(reservations: Array<{ periodType: string; periodStart: Date; status: string }>, limits: { hourly: number; daily: number }, now?: Date) {
  const required = (["hourly", "daily"] as const).filter((type) => limits[type] > 0);
  if (!required.length) return null;
  const active = reservations.filter((row) => row.status === "reserved");
  const assignedStarts = required.map((type) => {
    const windowStart = now
      ? publishRateLimitWindowStart(now, type === "hourly" ? "hour" : "day").getTime()
      : Number.NEGATIVE_INFINITY;
    const starts = active
      .filter((row) => row.periodType === type && row.periodStart.getTime() >= windowStart)
      .map((row) => row.periodStart.getTime());
    return starts.length ? Math.max(...starts) : null;
  });
  if (assignedStarts.some((start) => start === null)) return null;
  return new Date(Math.max(...assignedStarts as number[]));
}

type PublishingNotifier = {
  notifyPublishSucceeded(postId: string, targetId: string, externalId: string): Promise<void>;
  notifyPublishFailed(postId: string, targetId: string, message: string, options?: { needsLogin?: boolean; nextRunAt?: Date | null }): Promise<void>;
  notifyPublishRetryScheduled?(postId: string, targetId: string, message: string, options?: { nextRunAt?: Date | null }): Promise<void>;
  notifyPublishWaitingForCookies?(postId: string, targetId: string, message: string): Promise<void>;
  notifyQZoneCookiesInvalid?(botAccountId: string, message: string, options?: { autoRefreshError?: string | null }): Promise<void>;
  refreshQZoneCookiesByProtocol?(botAccountId: string, reason: "publish_login_required" | "publish_preflight_invalid" | "publish_preflight_stale"): Promise<{ cookieNames: string[] }>;
};

type ImagePayload = {
  key?: string;
  url?: string;
  fileName?: string;
};

function containsEncodedPublishCredential(value: string) {
  const credentialAssignment = /["']?\b(?:p_skey|skey|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password|passwd|authorization|cookie)\b["']?\s*[:=]/i;
  let decoded = value.replace(/\+/g, "%20");
  for (let depth = 0; depth < 2; depth += 1) {
    const unescaped = decoded.replace(/\\+(?=["'])/g, "");
    if (unescaped !== value && credentialAssignment.test(unescaped)) {
      return true;
    }
    let changed = false;
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (segment) => {
      try {
        const replacement = decodeURIComponent(segment);
        changed ||= replacement !== segment;
        return replacement;
      } catch {
        return segment;
      }
    });
    if (changed && credentialAssignment.test(next)) {
      return true;
    }
    if (!changed) {
      break;
    }
    decoded = next;
  }
  return false;
}

function redactPublishDiagnostic(value: string, maxLength = 2_000) {
  if (containsEncodedPublishCredential(value)) {
    return "[REDACTED encoded credential diagnostic]";
  }
  return value
    .replace(/(["']?\b(?:cookie|set-cookie)\b["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, "$1[REDACTED]")
    .replace(/(["']?\b(?:p_skey|skey|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password|passwd|token|authorization)\b["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic)\s+)?[^"'\s,;}&]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:g_tk|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|token|authorization)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maxLength);
}

function stringifyPublishDiagnostic(value: unknown) {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    return String(value);
  }
}

export function serializePublishErrorForLog(error: unknown) {
  const errorName = error instanceof Error ? error.name || "Error" : "UnknownError";
  const rawMessage = error instanceof Error ? error.message : String(error ?? "发布失败");
  const rawCause = error && typeof error === "object" && "cause" in error
    ? (error as { cause?: unknown }).cause
    : undefined;
  const causeText = rawCause instanceof Error
    ? [rawCause.name, rawCause.message, rawCause.stack].filter(Boolean).join("\n")
    : rawCause === undefined
      ? null
      : stringifyPublishDiagnostic(rawCause);
  return {
    errorName: redactPublishDiagnostic(errorName, 200),
    errorMessage: redactPublishDiagnostic(rawMessage),
    errorStack: error instanceof Error && error.stack
      ? redactPublishDiagnostic(error.stack, 8_000)
      : null,
    errorCause: causeText ? redactPublishDiagnostic(causeText, 4_000) : null,
  };
}

function summarizeQZonePlatformResponseForLog(error: QZonePublishError | null) {
  const exchanges = error?.verbose.http ?? [];
  let exchange: typeof exchanges[number] | undefined;
  for (let index = exchanges.length - 1; index >= 0; index -= 1) {
    const candidate = exchanges[index];
    if (candidate?.response || candidate?.error) {
      exchange = candidate;
      break;
    }
  }
  if (!exchange) {
    return null;
  }
  return {
    label: redactPublishDiagnostic(exchange.label, 300),
    durationMs: exchange.durationMs ?? null,
    status: exchange.response?.status ?? null,
    statusText: exchange.response ? redactPublishDiagnostic(exchange.response.statusText, 300) : null,
    responseBody: exchange.response?.body
      ? redactPublishDiagnostic(exchange.response.body, 2_000)
      : null,
    error: exchange.error ? redactPublishDiagnostic(exchange.error) : null,
  };
}

export function isRecoverableOrphanPublishingPost(input: {
  updatedAt: Date;
  publishAttemptCount: number;
  batchItemId: string | null;
}, now = Date.now()) {
  return input.publishAttemptCount === 0
    && input.batchItemId === null
    && now - input.updatedAt.getTime() >= orphanPublishingPostRecoveryAgeMs;
}

function hasActiveOrSucceededAttempts(attempts: Array<{ status: string }>) {
  return attempts.some((attempt) => duplicateBlockingPublishAttemptStatuses.has(attempt.status));
}

function shouldSkipPublishFanout(options: {
  ownerStatus: string;
  attempts: Array<{ status: string }>;
}) {
  if (options.ownerStatus === "published") {
    return true;
  }

  return hasActiveOrSucceededAttempts(options.attempts);
}

export function shouldSkipBatchPublishFanout(options: {
  ownerStatus: string;
  flushedAt: Date | null;
  attempts: Array<{ status: string }>;
}) {
  return options.ownerStatus === "published"
    || (options.flushedAt !== null && hasActiveOrSucceededAttempts(options.attempts));
}

async function markPublishAttemptSkipped(attemptId: string, attempt: { postId: string; batchId: string | null }, reason: string) {
  await prisma.publishAttempt.update({
    where: {
      id: attemptId,
    },
    data: {
      status: "skipped",
      lastError: reason,
    },
  });
  await refreshAttemptPostStatuses(attempt);
}

/**
 * 墙已切到无 Bot 模式时，把队列里残留的自动发布任务作废。
 *
 * 安全要点（评审指出过）：
 * 1. Prisma 的 `updateMany` **不支持**嵌套 `logs.create`，所以日志必须单独写；
 * 2. attempt 的更新必须带状态条件——快照到写入之间 worker 可能已把 `queued` 认领成 `running`，
 *    无条件覆盖会把正在发出的任务标成 skipped，随后照样发出去，运营者再手动发就重复了；
 * 3. 只有在「所有目标都确实没发出去」时才能把稿件退回 `approved`。若已有目标成功或在跑，
 *    保留原状态，否则稿件会从「已发布」和「待发布」里同时消失。
 */
/** 无 Bot 模式切换导致的中止标记：聚合状态推导不能把它当成“发布完成”。 */
export const manualModeHaltSkipPrefix = "manual_mode_halt:";
export const manualModeHaltSkipReason = `${manualModeHaltSkipPrefix} 校园墙已切换到无 Bot 模式，自动发布已停止`;

function isManualModeHaltSkip(attempt: { status: string; lastError?: string | null }) {
  return attempt.status === "skipped" && (attempt.lastError ?? "").startsWith(manualModeHaltSkipPrefix);
}

/**
 * halt 守卫发现「已有兄弟目标成功」时调用：
 * 这次 halt 让最后一个待发目标退出后，可能再没有任何 attempt 会去刷新聚合状态
 * （成功的那次早已刷新过、把稿件留在 publishing/partially_failed）。
 * 这里在 halt 事务内补一次对账：把“已结算且含成功”的稿件推进到它的终态；
 * 有成功目标时稿件保持 published/partially_failed，绝不退回待发布。
 */
async function reconcilePostsWithSuccessfulSibling(
  transaction: Prisma.TransactionClient,
  input: { tenantId: string; batchId: string | null; postId: string },
) {
  const { tenantId, batchId, postId } = input;
  const postIds = batchId
    ? (await transaction.publishBatchItem.findMany({ where: { batchId }, select: { postId: true } })).map((item) => item.postId)
    : [postId];
  if (postIds.length === 0) {
    return;
  }
  const attempts = await transaction.publishAttempt.findMany({
    where: batchId ? { batchId } : { postId },
    select: { postId: true, status: true, nextRunAt: true, lastError: true, publishTarget: { select: { required: true } } },
  });
  for (const id of postIds) {
    // 批量 attempt 都挂在锚点 postId 上、覆盖整批成员，直接用整批结果推导；
    // 单稿模式的查询已按 postId 过滤，无需再筛。
    const aggregate = deriveAggregateStatus(attempts);
    if (!aggregate) {
      continue;
    }
    // 只推进“已结算且成功”的终态；never 把稿件退回待发布。
    if (aggregate.status !== "published" && aggregate.status !== "partially_failed") {
      continue;
    }
    const post = await transaction.post.findUnique({ where: { id }, select: { status: true } });
    if (!post || (post.status !== "publishing" && post.status !== "partially_failed")) {
      continue;
    }
    await transaction.post.update({
      where: { id },
      data: {
        status: aggregate.status,
        logs: {
          create: {
            tenantId,
            // 嵌套 create 由父级 post.update 提供 postId，不能再显式传入（Prisma 类型不允许）。
            oldStatus: post.status,
            newStatus: aggregate.status,
            comment: "切到无 Bot 模式，其余发布目标已停止；按已完成的目标对账稿件状态",
          },
        },
      },
    });
    if (batchId) {
      const batchStatus = batchStatusFromPostStatus[aggregate.status];
      if (batchStatus) {
        await transaction.publishBatch.updateMany({
          where: { id: batchId, status: { in: ["publishing", "partially_failed", "failed"] } },
          data: { status: batchStatus },
        });
      }
    }
  }
}

/**
 * 在“作废 attempt”的同一事务里完成切到无 Bot 模式的收尾，避免第二步失败后稿件永远停在发布中：
 * - 已有目标成功或在跑：保留现状，交给它刷新聚合状态；
 * - 还有目标待发：等它自己收尾，避免抢先退回后又被改回；
 * - 全部结束且没有成功：稿件退回待发布；批次置失败终态，
 *   避免重启恢复时把全部 skipped 的批次误判成已发布。
 */
async function finalizeManualModeHalt(
  transaction: Prisma.TransactionClient,
  input: { attemptId: string; tenantId: string; postId: string; batchId: string | null },
) {
  const { attemptId, tenantId, postId, batchId } = input;
  // 批量发布的所有目标 attempt 共用 anchor postId，必须按 batchId 查兄弟目标，
  // 否则非 anchor 稿件会漏掉“已有目标成功/在跑”的保护，被退回后重复发布。
  const siblings = await transaction.publishAttempt.findMany({
    where: batchId ? { batchId, id: { not: attemptId } } : { postId, id: { not: attemptId } },
    select: { status: true, nextRunAt: true, lastError: true },
  });
  const hasLiveOrDoneSibling = siblings.some((sibling) => sibling.status === "running" || sibling.status === "succeeded");
  if (hasLiveOrDoneSibling) {
    // 有目标成功或在跑：稿件不能退回待发布（可能已发出去了）。
    // 但聚合状态也要同步对账——见下方“已结算集合含成功”的说明，避免稿件永久卡在发布中。
    await reconcilePostsWithSuccessfulSibling(transaction, { tenantId, batchId, postId });
    return;
  }
  const stillPending = siblings.some((sibling) =>
    sibling.status === "queued"
    || sibling.status === "running"
    || sibling.status === "waiting_cookies"
    || (sibling.status === "failed" && sibling.nextRunAt !== null));
  if (stillPending) {
    return;
  }
  // 模糊失败（远端可能已接收但结果未知）不能当成普通失败：
  // 把稿件退回 approved 会让运营者手动重发，造成重复的公开说说。
  // 保留 publishing/partially_failed，由运营者在管理页按详情决定。
  const hasAmbiguousSibling = siblings.some((sibling) =>
    sibling.status === "failed" && (sibling.lastError ?? "").includes(ambiguousPublishNoRetryMarker));
  if (hasAmbiguousSibling) {
    return;
  }

  const postIds = batchId
    ? (await transaction.publishBatchItem.findMany({ where: { batchId }, select: { postId: true } })).map((item) => item.postId)
    : [postId];
  for (const id of postIds) {
    const updated = await transaction.post.updateMany({
      where: { id, tenantId, status: { in: ["publishing", "partially_failed", "failed"] } },
      data: { status: "approved" },
    });
    if (updated.count === 0) {
      continue;
    }
    // 待发布队列按 batchItem: {is: null} 过滤：退回稿件时必须把批次条目一起摘除，
    // 否则这条稿件在待发布面板里找不到，滞留计数也不含它。
    await transaction.publishBatchItem.deleteMany({ where: { postId: id } });
    // 日志单独写：updateMany 不支持嵌套关系写入。
    await transaction.postLog.create({
      data: {
        tenantId,
        postId: id,
        oldStatus: "publishing",
        newStatus: "approved",
        comment: "校园墙已切换到无 Bot 模式，自动发布已停止，稿件退回待发布",
      },
    });
  }
  if (batchId) {
    await transaction.publishBatch.updateMany({
      where: { id: batchId, status: { in: ["publishing", "partially_failed", "failed"] } },
      data: { status: "failed" },
    });
  }
}

async function haltAttemptForManualMode(
  logger: FastifyBaseLogger,
  attemptId: string,
  tenantId: string,
  postId: string,
  batchId: string | null,
): Promise<boolean> {
  try {
    await prisma.$transaction(async (transaction) => {
      // 条件更新：只有仍未被认领的任务才作废。
      const updated = await transaction.publishAttempt.updateMany({
        where: { id: attemptId, status: { in: ["queued", "failed", "waiting_cookies"] } },
        data: { status: "skipped", lastError: manualModeHaltSkipReason, nextRunAt: null },
      });
      if (updated.count === 0) {
        // 已被 worker 认领或已结束：不改任何状态，交给它自己按新模式复查。
        return;
      }
      await finalizeManualModeHalt(transaction, { attemptId, tenantId, postId, batchId });
    });
    logger.info({ attemptId, tenantId, postId }, "publish attempt halted because tenant switched to manual mode");
    return true;
  } catch (error) {
    logger.warn({ error, attemptId, tenantId }, "failed to halt publish attempt for manual mode");
    // 交给调用方重新入队：纯日志会丢掉当前 job，attempt 永远停在 queued。
    return false;
  }
}

export function registerPublishingWorker(queue: RuntimeQueue, logger: FastifyBaseLogger, config: CampuxConfig, notifier?: PublishingNotifier) {
  queue.registerHandler("publishPost", async (job) => {
    await handlePublishAttempt(queue, logger, config, job, notifier);
  });
}

async function reconcileIncompleteLegacyBatchFanouts(logger: FastifyBaseLogger) {
  const candidates = await prisma.publishBatch.findMany({
    where: {
      status: "publishing",
      flushedAt: { not: null },
      tenant: tenantRuntimeRelationFilter,
    },
    select: {
      id: true,
      tenantId: true,
      status: true,
      flushedAt: true,
      attempts: { select: { id: true, status: true, lastError: true } },
      items: {
        select: {
          post: {
            select: {
              id: true,
              status: true,
              tenantId: true,
              logs: {
                where: {
                  OR: [
                    { comment: { startsWith: batchFanoutAuditPrefix } },
                    { comment: incompleteBatchFanoutAuditComment },
                  ],
                },
                select: { comment: true },
              },
            },
          },
        },
      },
    },
  });

  let reconciledCount = 0;
  for (const candidate of candidates) {
    const comments = candidate.items.flatMap((item) => item.post.logs.map((log) => log.comment));
    const expectedCount = readExpectedBatchFanoutCount(comments);
    if (!isIncompleteBatchFanout({
      ownerStatus: candidate.status,
      flushedAt: candidate.flushedAt,
      expectedCount,
      actualCount: candidate.attempts.length,
    })) {
      continue;
    }

    const reconciled = await prisma.$transaction(async (transaction) => {
      await lockPublishFanout(transaction, candidate.tenantId, `batch:${candidate.id}`);
      const batch = await transaction.publishBatch.findUnique({
        where: { id: candidate.id },
        select: {
          id: true,
          tenantId: true,
          status: true,
          flushedAt: true,
          attempts: { select: { id: true, status: true, lastError: true } },
          items: {
            select: {
              post: {
                select: {
                  id: true,
                  status: true,
                  tenantId: true,
                  logs: {
                    where: {
                      OR: [
                        { comment: { startsWith: batchFanoutAuditPrefix } },
                        { comment: incompleteBatchFanoutAuditComment },
                      ],
                    },
                    select: { comment: true },
                  },
                },
              },
            },
          },
        },
      });
      if (!batch) {
        return false;
      }

      const freshComments = batch.items.flatMap((item) => item.post.logs.map((log) => log.comment));
      const freshExpectedCount = readExpectedBatchFanoutCount(freshComments);
      if (!isIncompleteBatchFanout({
        ownerStatus: batch.status,
        flushedAt: batch.flushedAt,
        expectedCount: freshExpectedCount,
        actualCount: batch.attempts.length,
      })) {
        return false;
      }

      for (const attempt of batch.attempts) {
        if (attempt.status === "succeeded" || attempt.status === "skipped") {
          continue;
        }
        const lastError = attempt.lastError?.includes(incompleteBatchFanoutAttemptMessage)
          ? attempt.lastError
          : [attempt.lastError, incompleteBatchFanoutAttemptMessage].filter(Boolean).join("\n");
        await transaction.publishAttempt.update({
          where: { id: attempt.id },
          data: { status: "failed", nextRunAt: null, lastError },
        });
      }

      const nextStatus = batch.attempts.some((attempt) => attempt.status === "succeeded")
        ? "partially_failed" as const
        : "failed" as const;
      if (batch.status !== nextStatus) {
        await transaction.publishBatch.update({
          where: { id: batch.id },
          data: { status: nextStatus },
        });
      }

      for (const item of batch.items) {
        const alreadyAudited = item.post.logs.some((log) => log.comment === incompleteBatchFanoutAuditComment);
        if (item.post.status === nextStatus && alreadyAudited) {
          continue;
        }
        await transaction.post.update({
          where: { id: item.post.id },
          data: {
            status: nextStatus,
            ...(alreadyAudited ? {} : {
              logs: {
                create: {
                  tenantId: item.post.tenantId,
                  oldStatus: item.post.status,
                  newStatus: nextStatus,
                  comment: incompleteBatchFanoutAuditComment,
                },
              },
            }),
          },
        });
      }
      return true;
    }, {
      maxWait: 5_000,
      timeout: 30_000,
    });

    if (reconciled) {
      reconciledCount += 1;
      logger.warn(
        {
          batchId: candidate.id,
          tenantId: candidate.tenantId,
          expectedCount,
          actualCount: candidate.attempts.length,
        },
        "incomplete legacy batch fanout safely reconciled",
      );
    }
  }
  return reconciledCount;
}

export async function recoverPublishAttempts(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  const incompleteLegacyBatchesRecovered = await reconcileIncompleteLegacyBatchFanouts(logger);
  const interruptedAttempts = await prisma.publishAttempt.findMany({
    where: {
      OR: [
        { status: "running" },
        { status: "failed", lastError: interruptedPublishAttemptMessage, nextRunAt: null },
      ],
      post: { tenant: tenantRuntimeRelationFilter },
    },
    select: { id: true, status: true, postId: true, batchId: true },
  });
  let interruptedAttemptsRecovered = 0;
  for (const attempt of interruptedAttempts) {
    if (attempt.status === "running") {
      const updated = await prisma.publishAttempt.updateMany({
        where: { id: attempt.id, status: "running" },
        data: interruptedPublishAttemptRecoveryData(),
      });
      if (updated.count === 0) {
        continue;
      }
      interruptedAttemptsRecovered += 1;
    }
    await refreshAttemptPostStatuses(attempt);
  }

  const attempts = await prisma.publishAttempt.findMany({
    where: {
      OR: [
        {
          status: "queued",
        },
        {
          status: "failed",
          nextRunAt: {
            not: null,
          },
        },
      ],
      post: {
        status: {
          in: ["publishing", "partially_failed", "failed"],
        },
        tenant: tenantRuntimeRelationFilter,
      },
    },
  });

  for (const attempt of attempts) {
    enqueueAttempt(queue, attempt.tenantId, attempt.id, attempt.nextRunAt ?? new Date());
  }

  const orphanRecoveryNow = Date.now();
  const orphanRecoveryCutoff = new Date(orphanRecoveryNow - orphanPublishingPostRecoveryAgeMs);
  const orphanCandidates = await prisma.post.findMany({
    where: {
      status: "publishing",
      updatedAt: {
        lte: orphanRecoveryCutoff,
      },
      publishAttempts: {
        none: {},
      },
      batchItem: {
        is: null,
      },
      tenant: tenantRuntimeRelationFilter,
    },
    select: {
      id: true,
      tenantId: true,
      updatedAt: true,
      _count: {
        select: {
          publishAttempts: true,
        },
      },
      batchItem: {
        select: {
          id: true,
        },
      },
    },
  });

  let orphanPostsRecovered = 0;
  for (const post of orphanCandidates) {
    if (!isRecoverableOrphanPublishingPost({
      updatedAt: post.updatedAt,
      publishAttemptCount: post._count.publishAttempts,
      batchItemId: post.batchItem?.id ?? null,
    }, orphanRecoveryNow)) {
      continue;
    }
    const recovered = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.post.updateMany({
        where: {
          id: post.id,
          status: "publishing",
          updatedAt: {
            equals: post.updatedAt,
            lte: orphanRecoveryCutoff,
          },
          publishAttempts: { none: {} },
          batchItem: { is: null },
        },
        data: { status: "failed" },
      });
      if (updated.count === 0) {
        return false;
      }
      await transaction.postLog.create({
        data: {
          tenantId: post.tenantId,
          postId: post.id,
          oldStatus: "publishing",
          newStatus: "failed",
          comment: "发布流程异常中断且不存在可恢复的发布任务，系统已收敛为失败状态",
        },
      });
      return true;
    });
    if (!recovered) {
      continue;
    }
    orphanPostsRecovered += 1;
  }

  const posts = await prisma.post.findMany({
    where: {
      status: {
        in: ["publishing", "partially_failed", "failed"],
      },
      tenant: tenantRuntimeRelationFilter,
    },
    select: {
      id: true,
    },
  });

  for (const post of posts) {
    await refreshAggregatePostStatus(post.id);
  }

  const batches = await prisma.publishBatch.findMany({
    where: {
      status: {
        in: ["publishing", "partially_failed", "failed"],
      },
      tenant: tenantRuntimeRelationFilter,
    },
    select: { id: true },
  });
  for (const batch of batches) {
    await refreshBatchPostStatuses(batch.id);
  }

  logger.info(
    {
      count: attempts.length,
      interruptedAttemptsRecovered,
      incompleteLegacyBatchesRecovered,
      postsChecked: posts.length,
      batchesChecked: batches.length,
      orphanPostsRecovered,
    },
    "publish attempts recovered",
  );
}

export async function requeueExpiredFailedPublishAttempts(queue: RuntimeQueue, logger: FastifyBaseLogger, now = new Date()) {
  const candidates = await prisma.publishAttempt.findMany({
    where: {
      status: "failed",
      nextRunAt: null,
      updatedAt: {
        lte: new Date(now.getTime() - republishFailureRetryDelayMs),
      },
      post: {
        status: {
          in: ["partially_failed", "failed"],
        },
        tenant: tenantRuntimeRelationFilter,
      },
      publishTarget: {
        enabled: true,
        botAccount: {
          enabled: true,
        },
      },
    },
    include: {
      publishTarget: true,
    },
    orderBy: {
      updatedAt: "asc",
    },
  });
  const attempts = candidates.filter((attempt) => shouldAutomaticallyRequeueFailedAttempt(attempt.lastError));

  for (const attempt of attempts) {
    const { attempt: updated, nextRunAt } = await prisma.$transaction(async (tx) => {
      await lockPublishQuota(tx, attempt.tenantId);
      const quotaPostIds = await quotaReservationPostIdsForAttempt(tx, attempt);
      const quotaAtValues = await reserveTenantPublishQuota(tx, attempt.tenantId, quotaPostIds);
      const quotaAt = quotaAtValues.reduce<Date | null>((latest, value) => !latest || value > latest ? value : latest, null);
      return schedulePublishAttemptInTransaction(tx, {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        publishTargetId: attempt.publishTargetId,
        botAccountId: attempt.publishTarget.botAccountId,
        batchId: attempt.batchId,
        intervalSeconds: attempt.publishTarget.publishDelaySeconds,
        excludeAttemptId: attempt.id,
        resetAttempt: true,
        quotaAt: quotaAt ?? null,
      });
    });
    enqueueAttempt(queue, updated.tenantId, updated.id, nextRunAt);
    await prisma.postLog.create({
      data: {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        newStatus: "publishing",
        comment: `${attempt.publishTarget.displayName} 发表失败超过 12 小时未手动重发，系统已自动重新排队`,
      },
    });
    await refreshAttemptPostStatuses(attempt);
  }

  if (attempts.length > 0) {
    logger.info({ count: attempts.length }, "failed publish attempts requeued after 12 hour timeout");
  }

  return attempts.length;
}

export function registerFailedPublishAttemptRepublisher(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  let running = false;

  const run = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      await requeueExpiredFailedPublishAttempts(queue, logger);
    } catch (error) {
      logger.warn({ error }, "failed publish attempt republisher sweep failed");
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(() => {
    void run();
  }, republishFailureSweepIntervalMs);

  return () => clearInterval(timer);
}

export function publishTargetIntervalSeconds(target: { publishDelaySeconds: number | null | undefined }) {
  return target.publishDelaySeconds ?? null;
}

export async function enqueuePublishFanout(queue: RuntimeQueue, tenantId: string, postId: string, actorId?: string | null) {
  const post = await prisma.post.findUnique({
    where: {
      id: postId,
    },
    select: {
      id: true,
      status: true,
      publishAttempts: {
        select: {
          id: true,
          status: true,
        },
      },
    },
  });

  if (!post) {
    return [];
  }

  if (
    shouldSkipPublishFanout({
      ownerStatus: post.status,
      attempts: post.publishAttempts,
    })
  ) {
    return [];
  }

  const targets = await prisma.publishTarget.findMany({
    where: {
      tenantId,
      enabled: true,
      botAccount: {
        enabled: true,
      },
    },
    include: {
      botAccount: true,
    },
    orderBy: {
      displayName: "asc",
    },
  });

  // 锁内完成状态变更与 attempt 落库；锁释放后才 enqueue。
  // 与 enqueueBatchPublishFanout 一致：并发方等锁后重读，会看到 active/succeeded attempts 并 skip。
  const scheduledAttempts = await prisma.$transaction(async (tx) => {
    await lockPublishFanout(tx, tenantId, `post:${postId}`);
    const currentPost = await tx.post.findUnique({
      where: { id: postId },
      select: { status: true, publishAttempts: { select: { id: true, status: true } } },
    });
    if (!currentPost || shouldSkipPublishFanout({ ownerStatus: currentPost.status, attempts: currentPost.publishAttempts })) return [];
    const quotaSlots = await reserveTenantPublishQuota(tx, tenantId, [postId]);
    const quotaAt = quotaSlots[0] ?? null;
    if (targets.length === 0) {
      await tx.tenantPublishQuotaReservation.updateMany({ where: { tenantId, postId, status: "reserved" }, data: { status: "consumed" } });
      await tx.post.update({
        where: { id: postId },
        data: {
          status: "published",
          logs: {
            create: {
              tenantId,
              actorId: actorId ?? null,
              oldStatus: currentPost.status,
              newStatus: "published",
              comment: "没有启用发布目标，自动完成发布",
            },
          },
        },
      });
      return [];
    }

    await tx.post.update({
      where: { id: postId },
      data: {
        status: "publishing",
        logs: {
          create: {
            tenantId,
            actorId: actorId ?? null,
            oldStatus: currentPost.status,
            newStatus: "publishing",
            comment: `已生成 ${targets.length} 个发布任务`,
          },
        },
      },
    });

    const results = [];
    for (const target of targets) {
      const scheduled = await schedulePublishAttemptInTransaction(tx, {
        tenantId,
        postId,
        publishTargetId: target.id,
        botAccountId: target.botAccountId,
        intervalSeconds: publishTargetIntervalSeconds(target),
        quotaAt: quotaAt,
      });
      results.push(scheduled);
    }
    return results;
  }, {
    maxWait: 5_000,
    timeout: 30_000,
  });

  if (scheduledAttempts.length === 0) {
    return [];
  }

  // attempt 已在同一把锁事务内落库；锁外只负责入队。
  for (const scheduled of scheduledAttempts) {
    const dedupeKey = `publish:${postId}:${scheduled.attempt.publishTargetId}`;
    enqueueAttemptUnique(queue, tenantId, scheduled.attempt.id, dedupeKey, scheduled.nextRunAt);
  }

  return scheduledAttempts.map(({ attempt }) => attempt);
}

export async function requeuePublishFanout(queue: RuntimeQueue, tenantId: string, postId: string, actorId?: string | null) {
  const post = await prisma.post.findFirst({
    where: {
      id: postId,
      tenantId,
    },
    select: {
      id: true,
    },
  });

  if (!post) {
    return [];
  }

  const targets = await prisma.publishTarget.findMany({
    where: {
      tenantId,
      enabled: true,
      botAccount: {
        enabled: true,
      },
    },
    include: {
      botAccount: true,
    },
    orderBy: {
      displayName: "asc",
    },
  });

  if (targets.length === 0) {
    return [];
  }

  // 锁内完成状态变更与 attempt 落库；锁释放后才 enqueue。
  // 与 enqueuePublishFanout / enqueueBatchPublishFanout 一致，避免并发 requeue 双入队。
  const scheduledAttempts = await prisma.$transaction(async (tx) => {
    await lockPublishFanout(tx, tenantId, `requeue:${postId}`);
    await lockPublishQuota(tx, tenantId);
    const currentPost = await tx.post.findUnique({
      where: { id: postId },
      select: { id: true, status: true },
    });
    if (!currentPost) {
      return [];
    }
    const [quotaAt] = await reserveTenantPublishQuota(tx, tenantId, [postId]);

    await tx.post.update({
      where: {
        id: postId,
      },
      data: {
        status: "publishing",
        logs: {
          create: {
            tenantId,
            actorId: actorId ?? null,
            newStatus: "publishing",
            comment: `手动重发，已重置 ${targets.length} 个发布任务并重新排队`,
          },
        },
      },
    });

    const results = [];
    for (const target of targets) {
      const scheduled = await schedulePublishAttemptInTransaction(tx, {
        tenantId,
        postId,
        publishTargetId: target.id,
        botAccountId: target.botAccountId,
        intervalSeconds: publishTargetIntervalSeconds(target),
        quotaAt: quotaAt ?? null,
        resetAttempt: true,
      });
      results.push(scheduled);
    }
    return results;
  }, {
    maxWait: 5_000,
    timeout: 30_000,
  });

  if (scheduledAttempts.length === 0) {
    return [];
  }

  for (const scheduled of scheduledAttempts) {
    const dedupeKey = `publish:${postId}:${scheduled.attempt.publishTargetId}`;
    enqueueAttemptUnique(queue, tenantId, scheduled.attempt.id, dedupeKey, scheduled.nextRunAt);
  }

  return scheduledAttempts.map(({ attempt }) => attempt);
}

/**
 * 批量模式：把一个已凑齐的批次 fan out 到每个启用的发布目标。
 * 每个 target 一个 batch attempt（渲染批次内全部稿件的卡片，合成一条说说）。
 */
export async function enqueueBatchPublishFanout(queue: RuntimeQueue, tenantId: string, batchId: string, actorId?: string | null) {
  const batch = await prisma.publishBatch.findUnique({
    where: { id: batchId },
    include: {
      attempts: {
        select: {
          id: true,
          status: true,
        },
      },
      items: {
        orderBy: { position: "asc" },
        select: { postId: true },
      },
    },
  });

  if (!batch || batch.items.length === 0) {
    return [];
  }

  if (
    shouldSkipBatchPublishFanout({
      ownerStatus: batch.status,
      flushedAt: batch.flushedAt,
      attempts: batch.attempts,
    })
  ) {
    return [];
  }

  const anchorItem = batch.items[0];
  if (!anchorItem) {
    return [];
  }
  const anchorPostId = anchorItem.postId;
  const postIds = batch.items.map((item) => item.postId);

  const targets = await prisma.publishTarget.findMany({
    where: {
      tenantId,
      enabled: true,
      botAccount: {
        enabled: true,
      },
    },
    include: {
      botAccount: true,
    },
    orderBy: {
      displayName: "asc",
    },
  });

  const attempts = await prisma.$transaction(async (tx) => {
    await lockPublishFanout(tx, tenantId, `batch:${batch.id}`);
    const currentBatch = await tx.publishBatch.findUnique({
      where: { id: batch.id },
      select: {
        status: true,
        flushedAt: true,
        attempts: {
          select: { id: true, status: true },
        },
      },
    });
    if (
      !currentBatch
      || shouldSkipBatchPublishFanout({
        ownerStatus: currentBatch.status,
        flushedAt: currentBatch.flushedAt,
        attempts: currentBatch.attempts,
      })
    ) {
      return [];
    }

    // Each manuscript in the batch consumes one quota unit.
    await lockPublishQuota(tx, tenantId);
    const quotaSlots = await reserveTenantPublishQuota(tx, tenantId, postIds);

    await tx.publishBatch.update({
      where: { id: batch.id },
      data: { status: "publishing" },
    });

    if (targets.length === 0) {
      for (const postId of postIds) {
        await tx.tenantPublishQuotaReservation.updateMany({ where: { tenantId, postId, status: "reserved" }, data: { status: "consumed" } });
        await tx.post.update({
          where: { id: postId },
          data: {
            status: "published",
            logs: {
              create: {
                tenantId,
                actorId: actorId ?? null,
                oldStatus: "publishing",
                newStatus: "published",
                comment: "没有启用发布目标，批量稿件自动完成发布",
              },
            },
          },
        });
      }
      await tx.publishBatch.update({
        where: { id: batch.id },
        data: { status: "published", flushedAt: new Date() },
      });
      return [];
    }

    for (const postId of postIds) {
      await tx.post.update({
        where: { id: postId },
        data: {
          status: "publishing",
          logs: {
            create: {
              tenantId,
              actorId: actorId ?? null,
              oldStatus: "publishing",
              newStatus: "publishing",
              comment: `批量发布：已生成 ${targets.length} 个发布任务（与其他 ${postIds.length - 1} 条稿件合并为一条说说）`,
            },
          },
        },
      });
    }

    const batchQuotaAt = quotaSlots.length ? new Date(Math.max(...quotaSlots.map((slot) => slot.getTime()))) : null;
    const scheduledAttempts = [];
    for (const target of targets) {
      const scheduled = await schedulePublishAttemptInTransaction(tx, {
        tenantId,
        postId: anchorPostId,
        publishTargetId: target.id,
        botAccountId: target.botAccountId,
        batchId: batch.id,
        intervalSeconds: publishTargetIntervalSeconds(target),
        quotaAt: batchQuotaAt,
      });
      scheduledAttempts.push(scheduled);
    }
    await tx.publishBatch.update({
      where: { id: batch.id },
      data: { flushedAt: new Date() },
    });
    return scheduledAttempts;
  }, {
    maxWait: 5_000,
    timeout: 30_000,
  });
  if (attempts.length === 0) {
    return [];
  }
  // 全部目标 attempt 与 durable marker 同事务提交后才开始消费。
  // 使用 enqueueUnique ��止同一 (batchId, publishTargetId) 产生重复作业。
  for (const scheduled of attempts) {
    const dedupeKey = `publish:${batch.id}:${scheduled.attempt.publishTargetId}`;
    enqueueAttemptUnique(queue, tenantId, scheduled.attempt.id, dedupeKey, scheduled.nextRunAt);
  }

  return attempts.map(({ attempt }) => attempt);
}

/**
 * 取得一条稿件用于说说的 LLM 极短提要，保证「一稿一份、多墙复用」：
 * - 若该稿件已落库 publishSummary，直接返回（其他墙/重试不再重复调用 LLM）；
 * - 否则生成一次并落库（仅当当前为空时写入，避免并发下覆盖出第二份不同文案）。
 * 生成失败返回 null，调用方静默跳过、绝不阻塞发布。
 */
async function ensurePostPublishSummary(
  tenantId: string,
  postId: string,
  text: string,
  existing: string | null | undefined,
  logger: FastifyBaseLogger,
): Promise<string | null> {
  const cached = existing?.trim();
  if (cached) {
    return cached;
  }
  const leased = await runWithActiveTenantLease(prisma, tenantId, async (transaction) => {
    const summary = await generatePublishSummary({ tenantId, text, logger, transaction });
    if (!summary) {
      return null;
    }
    // 仅当仍为空时写入：若另一墙的 attempt 已抢先生成并落库，沿用它那一份以保持各墙一致。
    await transaction.post
      .updateMany({ where: { id: postId, publishSummary: null }, data: { publishSummary: summary } })
      .catch((error: unknown) => {
        logger.warn({ error, postId }, "publish summary: failed to persist generated summary");
      });
    const persisted = await transaction.post
      .findUnique({ where: { id: postId }, select: { publishSummary: true } })
      .catch(() => null);
    return persisted?.publishSummary?.trim() || summary;
  });
  return leased.active ? leased.value : null;
}

export function effectivePublishIntervalSeconds(value: number | null | undefined) {
  return Math.max(value ?? defaultPublishIntervalSeconds, 0);
}

export function resolveEarliestPublishDispatchAt(options: {
  now: Date;
  intervalSeconds: number | null | undefined;
  latestActivityAt?: Date | null;
}) {
  const intervalMs = effectivePublishIntervalSeconds(options.intervalSeconds) * 1_000;
  const latestActivityAtMs = options.latestActivityAt?.getTime() ?? 0;
  return new Date(Math.max(options.now.getTime(), latestActivityAtMs + intervalMs));
}

export async function resolveTenantPublishQuotaDeferral(tenantId: string, now: Date, client: PublishScheduleClient = prisma, excludePostId?: string, excludePostIds: string[] = []): Promise<Date | null> {
  const limits = await readTenantPublishRateLimits(client, tenantId);
  const hourStart = publishRateLimitWindowStart(now, "hour");
  const dayStart = publishRateLimitWindowStart(now, "day");
  const excludedPostIds = new Set([...(excludePostId ? [excludePostId] : []), ...excludePostIds]);
  const reservationWhere = { tenantId, status: { in: ["reserved", "consumed"] }, periodStart: { gte: dayStart, lt: nextPublishRateLimitWindowEnd(now, "day") }, ...(excludedPostIds.size ? { postId: { notIn: [...excludedPostIds] } } : {}) };
  const reservationRows = await Promise.all([
    limits.hourly > 0 ? client.tenantPublishQuotaReservation.findMany({ where: { ...reservationWhere, periodType: "hourly", periodStart: hourStart }, select: { postId: true, periodType: true, periodStart: true, status: true } }) : [],
    limits.daily > 0 ? client.tenantPublishQuotaReservation.findMany({ where: { ...reservationWhere, periodType: "daily", periodStart: dayStart }, select: { postId: true, periodType: true, periodStart: true, status: true } }) : [],
  ]);
  const [hourLogs, dayLogs, hourReservations, dayReservations] = await Promise.all([
    limits.hourly > 0 ? listTenantSuccessfulPublishPostIds(client, tenantId, hourStart, nextPublishRateLimitWindowEnd(now, "hour")) : [],
    limits.daily > 0 ? listTenantSuccessfulPublishPostIds(client, tenantId, dayStart, nextPublishRateLimitWindowEnd(now, "day")) : [],
    reservationRows[0], reservationRows[1],
  ]);
  const excluded = [...excludedPostIds];
  const hourlyCount = countDistinctQuotaManuscripts(hourLogs, hourReservations, "hourly", hourStart, excluded);
  const dailyCount = countDistinctQuotaManuscripts(dayLogs, dayReservations, "daily", dayStart, excluded);
  if (limits.hourly > 0 && hourlyCount >= limits.hourly) return nextPublishRateLimitWindowEnd(now, "hour");
  if (limits.daily > 0 && dailyCount >= limits.daily) return nextPublishRateLimitWindowEnd(now, "day");
  return null;
}

export async function resolveNextPublishRunAt(options: {
  tenantId: string;
  botAccountId: string;
  intervalSeconds?: number | null;
  excludeAttemptId?: string;
}, client: PublishScheduleClient = prisma) {
  const intervalMs = effectivePublishIntervalSeconds(options.intervalSeconds) * 1_000;
  const now = Date.now();
  const recentAttempts = await client.publishAttempt.findMany({
    where: {
      tenantId: options.tenantId,
      ...(options.excludeAttemptId ? { id: { not: options.excludeAttemptId } } : {}),
      publishTarget: {
        botAccountId: options.botAccountId,
      },
      OR: [
        {
          status: {
            in: ["queued", "running"],
          },
        },
        {
          updatedAt: {
            gte: new Date(now - intervalMs),
          },
        },
      ],
    },
    select: {
      nextRunAt: true,
      updatedAt: true,
    },
    orderBy: {
      updatedAt: "desc",
    },
    take: 50,
  });

  const latestAnchor = recentAttempts.reduce((latest, attempt) => {
    const anchor = attempt.nextRunAt?.getTime() ?? attempt.updatedAt.getTime();
    return Math.max(latest, anchor);
  }, 0);

  return new Date(Math.max(now + intervalMs, latestAnchor + intervalMs));
}

type SchedulePublishAttemptOptions = {
  tenantId: string;
  postId: string;
  publishTargetId: string;
  botAccountId: string;
  batchId?: string | null;
  intervalSeconds?: number | null;
  excludeAttemptId?: string;
  resetAttempt?: boolean;
  quotaAt?: Date | null;
};

export async function schedulePublishAttemptInTransaction(
  tx: Prisma.TransactionClient,
  options: SchedulePublishAttemptOptions,
) {
  await lockPublishSchedule(tx, options.tenantId, options.botAccountId);
  const resolvedRunAt = await resolveNextPublishRunAt(
    {
      tenantId: options.tenantId,
      botAccountId: options.botAccountId,
      ...(options.intervalSeconds === undefined ? {} : { intervalSeconds: options.intervalSeconds }),
      ...(options.excludeAttemptId === undefined ? {} : { excludeAttemptId: options.excludeAttemptId }),
    },
    tx,
  );
  const nextRunAt = options.quotaAt && options.quotaAt > resolvedRunAt ? options.quotaAt : resolvedRunAt;
  const whereUnique = options.batchId
    ? { batchId_publishTargetId: { batchId: options.batchId, publishTargetId: options.publishTargetId } }
    : { postId_publishTargetId: { postId: options.postId, publishTargetId: options.publishTargetId } };
  const attempt = await tx.publishAttempt.upsert({
    where: whereUnique,
    update: {
      status: "queued",
      ...(options.resetAttempt ? { attempt: 0 } : {}),
      lastError: null,
      externalId: null,
      qzoneTid: null,
      verbose: JsonNull,
      nextRunAt,
    },
    create: {
      tenantId: options.tenantId,
      postId: options.postId,
      publishTargetId: options.publishTargetId,
      batchId: options.batchId ?? null,
      status: "queued",
      nextRunAt,
    },
  });

  // 重试/重新发布时清空旧线程指标的新鲜度检查点，让新说说发布成功后立即可被刷新任务领取；
  // 旧快照内容保持不变，发布成功前的 tid/状态不匹配会让读取侧忽略它。
  await tx.qZonePostMetric.updateMany({
    where: { publishAttemptId: attempt.id },
    data: { checkedAt: null },
  });

  return { attempt, nextRunAt };
}

export async function schedulePublishAttempt(options: SchedulePublishAttemptOptions) {
  // campux:publish 建议锁可能被 fanout 事务（最长 30s）持有，默认 5s 超时会直接过期。
  return prisma.$transaction((tx) => schedulePublishAttemptInTransaction(tx, options), {
    maxWait: 15_000,
    timeout: 60_000,
  });
}

export async function lockPublishQuota(tx: Prisma.TransactionClient, tenantId: string) {
  if (supportsAdvisoryLock) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campux:publish-quota:${tenantId}`})::bigint)`;
    return;
  }
  // SQLite has no advisory transaction locks. A no-op UPDATE takes the database
  // write lock before reading quota state, serializing allocators across workers.
  await tx.$executeRaw`UPDATE "Tenant" SET "updatedAt" = "updatedAt" WHERE "id" = ${tenantId}`;
}

export async function reserveTenantPublishQuota(tx: Prisma.TransactionClient, tenantId: string, postIds: string[], now = new Date()): Promise<Date[]> {
  await lockPublishQuota(tx, tenantId);
  const limits = await readTenantPublishRateLimits(tx, tenantId);
  const hourStart = publishRateLimitWindowStart(now, "hour");
  const dayStart = publishRateLimitWindowStart(now, "day");
  const [hourLogIds, dayLogIds] = await Promise.all([
    limits.hourly > 0 ? listTenantSuccessfulPublishPostIds(tx, tenantId, hourStart, nextPublishRateLimitWindowEnd(now, "hour")) : [],
    limits.daily > 0 ? listTenantSuccessfulPublishPostIds(tx, tenantId, dayStart, nextPublishRateLimitWindowEnd(now, "day")) : [],
  ]);
  const reservations = await tx.tenantPublishQuotaReservation.findMany({ where: { tenantId, status: { in: ["reserved", "consumed"] }, periodStart: { gte: dayStart, lt: nextPublishRateLimitWindowEnd(now, "day") } }, select: { postId: true, periodType: true, periodStart: true, status: true } });
  const allocationPostIds = [...new Set(postIds)];
  const allocations: Date[] = [];
  for (const postId of allocationPostIds) {
    const excludedAllocationPostIds = new Set<string>();
    const existing = reservations.filter((row) => row.postId === postId && row.status === "reserved");
    const currentHourStart = publishRateLimitWindowStart(now, "hour");
    const currentDayStart = publishRateLimitWindowStart(now, "day");
    const dayRow = existing.find((row) => row.periodType === "daily" && row.periodStart.getTime() === currentDayStart.getTime());
    const hourRow = existing.find((row) => row.periodType === "hourly" && row.periodStart.getTime() === currentHourStart.getTime());
    if ((!limits.daily || dayRow) && (!limits.hourly || hourRow) && (limits.daily || limits.hourly)) {
      allocations.push(new Date(Math.max(dayRow?.periodStart.getTime() ?? 0, hourRow?.periodStart.getTime() ?? 0)));
      continue;
    }
    // Do not let yesterday's/different-hour reservation masquerade as a current slot.
    // Retire stale active rows before allocating replacements for the current window.
    const staleStarts = existing.filter((row) =>
      (row.periodType === "daily" && row.periodStart.getTime() !== currentDayStart.getTime())
      || (row.periodType === "hourly" && row.periodStart.getTime() !== currentHourStart.getTime()));
    for (const stale of staleStarts) {
      await tx.tenantPublishQuotaReservation.updateMany({
        where: { tenantId, postId, periodType: stale.periodType, periodStart: stale.periodStart, status: "reserved" },
        data: { status: "released" },
      });
      stale.status = "released";
    }
    let cursor = new Date(now);
    // Bound allocator work even if metadata or window math is corrupt. At most
    // one year's worth of hourly windows are considered before failing closed.
    let windowsScanned = 0;
    while (windowsScanned < 24 * 366) {
      windowsScanned += 1;
      const hs = publishRateLimitWindowStart(cursor, "hour");
      const ds = publishRateLimitWindowStart(cursor, "day");
      const he = nextPublishRateLimitWindowEnd(cursor, "hour");
      const de = nextPublishRateLimitWindowEnd(cursor, "day");
      const [hourLogIds, dayLogIds] = await Promise.all([
        limits.hourly ? listTenantSuccessfulPublishPostIds(tx, tenantId, hs, he) : [],
        limits.daily ? listTenantSuccessfulPublishPostIds(tx, tenantId, ds, de) : [],
      ]);
      const hc = countDistinctQuotaManuscripts(hourLogIds, reservations, "hourly", hs, [...excludedAllocationPostIds]);
      const dc = countDistinctQuotaManuscripts(dayLogIds, reservations, "daily", ds, [...excludedAllocationPostIds]);
      if ((!limits.hourly || hc < limits.hourly) && (!limits.daily || dc < limits.daily)) {
        const quotaAt = new Date(Math.max(now.getTime(), cursor.getTime()));
        for (const [type, periodStart] of [["hourly", publishRateLimitWindowStart(quotaAt, "hour")], ["daily", publishRateLimitWindowStart(quotaAt, "day")]] as const) {
          if ((type === "hourly" && !limits.hourly) || (type === "daily" && !limits.daily)) continue;
          await tx.tenantPublishQuotaReservation.updateMany({ where: { tenantId, postId, periodType: type, periodStart }, data: { status: "reserved" } });
          await tx.tenantPublishQuotaReservation.createMany({ data: [{ tenantId, postId, periodType: type, periodStart, status: "reserved" }], skipDuplicates: true });
          reservations.push({ postId, periodType: type, periodStart, status: "reserved" });
        }
        allocations.push(quotaAt);
        break;
      }
      const nextCursorMs = Math.max(
        limits.hourly && hc >= limits.hourly ? he.getTime() : cursor.getTime(),
        limits.daily && dc >= limits.daily ? de.getTime() : cursor.getTime(),
      );
      if (!Number.isFinite(nextCursorMs) || nextCursorMs <= cursor.getTime()) {
        throw new Error("Unable to allocate tenant publish quota slot safely");
      }
      cursor = new Date(nextCursorMs);
    }
    if (windowsScanned >= 24 * 366) {
      throw new Error("Tenant publish quota slot search exceeded its bounded window");
    }
  }
  return allocations;
}

export function quotaReservationPostIdsForPublication(input: { batchId: string | null; postId: string }, batchPostIds: string[] = []) {
  return input.batchId ? [...new Set(batchPostIds.length ? batchPostIds : [input.postId])] : [input.postId];
}

export function queuedAttemptDeferral(status: string, nextRunAt: Date | null, now: Date) {
  return status === "queued" && nextRunAt && nextRunAt > now ? nextRunAt : null;
}

export function shouldReleasePublishQuotaReservation(input: { terminal: boolean; ambiguous: boolean }) {
  return input.terminal && !input.ambiguous;
}

export async function quotaReservationPostIdsForAttempt(tx: Prisma.TransactionClient, attempt: { batchId: string | null; postId: string }) {
  if (!attempt.batchId) return [attempt.postId];
  const items = await tx.publishBatchItem.findMany({ where: { batchId: attempt.batchId }, select: { postId: true } });
  return quotaReservationPostIdsForPublication(attempt, items.map((item) => item.postId));
}

async function consumeTenantPublishQuota(tx: Prisma.TransactionClient, tenantId: string, postIds: string[]) {
  await tx.tenantPublishQuotaReservation.updateMany({ where: { tenantId, postId: { in: postIds }, status: "reserved" }, data: { status: "consumed" } });
}

export async function releaseTenantPublishQuota(tx: Prisma.TransactionClient, tenantId: string, postIds: string[]) {
  await tx.tenantPublishQuotaReservation.updateMany({ where: { tenantId, postId: { in: postIds }, status: "reserved" }, data: { status: "released" } });
}

async function tryLockPublishQuota(tx: Prisma.TransactionClient, tenantId: string) {
  if (!supportsAdvisoryLock) {
    await lockPublishQuota(tx, tenantId);
    return true;
  }
  const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtext(${`campux:publish-quota:${tenantId}`})::bigint) AS "locked"
  `;
  return rows[0]?.locked === true;
}

async function lockPublishFanout(tx: Prisma.TransactionClient, tenantId: string, ownerKey: string) {
  if (supportsAdvisoryLock) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campux:fanout:${tenantId}:${ownerKey}`})::bigint)`;
  }
}

async function lockPublishSchedule(tx: Prisma.TransactionClient, tenantId: string, botAccountId: string) {
  // PG 用会话级建议锁串行化每个 (tenant,bot) 的发布调度；SQLite 单写者天然串行，跳过。
  if (supportsAdvisoryLock) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campux:publish:${tenantId}:${botAccountId}`})::bigint)`;
  }
}

async function tryLockPublishSchedule(tx: Prisma.TransactionClient, tenantId: string, botAccountId: string) {
  // try a per-bot lock without blocking other tenant workers
  if (!supportsAdvisoryLock) return true;
  const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtext(${`campux:publish:${tenantId}:${botAccountId}`})::bigint) AS "locked"
  `;
  return rows[0]?.locked === true;
}

export function enqueueAttempt(queue: RuntimeQueue, tenantId: string, attemptId: string, runAt = new Date()) {
  return queue.enqueue({
    name: "publishPost",
    tenantId,
    payload: {
      attemptId,
    },
    runAt,
  });
}

export function enqueueAttemptUnique(
  queue: RuntimeQueue,
  tenantId: string,
  attemptId: string,
  dedupeKey: string,
  runAt = new Date(),
): RuntimeJob | null {
  return queue.enqueueUnique(
    {
      name: "publishPost",
      tenantId,
      payload: { attemptId },
      runAt,
    },
    dedupeKey,
  );
}

export async function resumePublishAttemptsWaitingForCookies(queue: RuntimeQueue, botAccountId: string, logger?: FastifyBaseLogger) {
  const attempts = await prisma.publishAttempt.findMany({
    where: {
      status: "waiting_cookies",
      publishTarget: {
        botAccountId,
        enabled: true,
        botAccount: {
          enabled: true,
        },
      },
      post: {
        status: {
          in: ["publishing", "partially_failed", "failed"],
        },
        tenant: tenantRuntimeRelationFilter,
      },
    },
    include: {
      publishTarget: true,
    },
    orderBy: {
      updatedAt: "asc",
    },
  });

  for (const attempt of attempts) {
    const { attempt: updated, nextRunAt } = await prisma.$transaction(async (tx) => {
      await lockPublishQuota(tx, attempt.tenantId);
      const quotaPostIds = await quotaReservationPostIdsForAttempt(tx, attempt);
      const quotaAt = (await reserveTenantPublishQuota(tx, attempt.tenantId, quotaPostIds)).reduce<Date | null>((latest, slot) => slot && (!latest || slot > latest) ? slot : latest, null);
      return schedulePublishAttemptInTransaction(tx, {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        publishTargetId: attempt.publishTargetId,
        botAccountId: attempt.publishTarget.botAccountId,
        intervalSeconds: attempt.publishTarget.publishDelaySeconds,
        excludeAttemptId: attempt.id,
        quotaAt: quotaAt ?? null,
      });
    });
    await prisma.postLog.create({
      data: {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        newStatus: "publishing",
        comment: `${attempt.publishTarget.displayName} QZone cookies 已恢复，发布任务重新排队`,
      },
    });
    enqueueAttempt(queue, updated.tenantId, updated.id, nextRunAt);
    await refreshAttemptPostStatuses(attempt);
  }

  logger?.info({ botAccountId, count: attempts.length }, "waiting publish attempts resumed after qzone cookies became available");
  return attempts.length;
}

async function runPublishSideEffectWithActiveTenantLease<Result>(
  queue: RuntimeQueue,
  job: RuntimeJob,
  attemptId: string,
  tenantId: string,
  logger: FastifyBaseLogger,
  operation: (transaction: Prisma.TransactionClient) => Promise<Result>,
) {
  const lease = await runWithActiveTenantLease(prisma, tenantId, operation);
  if (lease.active) {
    return lease;
  }
  const nextRunAt = new Date(Date.now() + 60_000);
  await prisma.publishAttempt.updateMany({
    where: { id: attemptId, status: "running" },
    data: { status: "queued", nextRunAt },
  });
  queue.rescheduleCurrent(job, nextRunAt);
  logger.info({ attemptId, tenantId }, "publish attempt deferred before external side effect for inactive tenant");
  return lease;
}

async function handlePublishAttempt(queue: RuntimeQueue, logger: FastifyBaseLogger, config: CampuxConfig, job: RuntimeJob, notifier?: PublishingNotifier) {
  const attemptId = typeof job.payload.attemptId === "string" ? job.payload.attemptId : "";
  if (!attemptId) {
    throw new Error("publish attempt id missing");
  }

  const dispatchTarget = await prisma.publishAttempt.findUnique({
    where: { id: attemptId },
    select: {
      tenantId: true,
      postId: true,
      batchId: true,
      post: { select: { tenant: { select: { status: true } } } },
      publishTarget: {
        select: {
          botAccountId: true,
          publishDelaySeconds: true,
        },
      },
    },
  });
  if (!dispatchTarget) {
    return;
  }
  if (!isTenantRuntimeActiveStatus(dispatchTarget.post.tenant.status)) {
    queue.rescheduleCurrent(job, new Date(Date.now() + 60_000));
    logger.info({ attemptId, tenantId: dispatchTarget.tenantId }, "publish attempt dormant for inactive tenant");
    return;
  }

  // 运营模式守卫：墙已切到无 Bot 模式（operate_mode=manual）后，队列里残留的自动发布任务
  // 不能再发出去，否则管理员会在不知情的情况下和手动发布重复发说说。这里把它们标成 skipped，
  // 稿件退回「待发布」交给管理员处理。
  if ((await readTenantOperateMode(prisma, dispatchTarget.tenantId)) === "manual") {
    const halted = await haltAttemptForManualMode(logger, attemptId, dispatchTarget.tenantId, dispatchTarget.postId, dispatchTarget.batchId);
    if (!halted) {
      // 作废事务失败时重新入队，避免当前 job 直接丢失、attempt 永远停在 queued。
      queue.rescheduleCurrent(job, new Date(Date.now() + 60_000));
    }
    return;
  }

  const now = new Date();
  let claimResult:
    | { lockBusy: true }
    | { lockBusy: false; claimed: boolean; deferredUntil: Date | null };
  try {
    claimResult = await prisma.$transaction(async (tx) => {
      if (!await tryLockPublishQuota(tx, dispatchTarget.tenantId)) {
        return { lockBusy: true } as const;
      }
      if (!await tryLockPublishSchedule(tx, dispatchTarget.tenantId, dispatchTarget.publishTarget.botAccountId)) {
        return { lockBusy: true } as const;
      }
      const latestAttempt = await tx.publishAttempt.findUnique({
        where: { id: attemptId },
        select: { status: true, nextRunAt: true },
      });
      if (!latestAttempt || (latestAttempt.status !== "queued" && latestAttempt.status !== "failed")) {
        return { lockBusy: false as const, claimed: false, deferredUntil: null };
      }
      // The queue job may arrive before a persisted quota/interval slot; retain it at that durable time.
      if (queuedAttemptDeferral(latestAttempt.status, latestAttempt.nextRunAt, now)) {
        return { lockBusy: false as const, claimed: false, deferredUntil: queuedAttemptDeferral(latestAttempt.status, latestAttempt.nextRunAt, now) };
      }
      const limits = await readTenantPublishRateLimits(tx, dispatchTarget.tenantId);
      const assignedReservations = await tx.tenantPublishQuotaReservation.findMany({
        where: { tenantId: dispatchTarget.tenantId, postId: { in: dispatchTarget.batchId
          ? [...new Set([dispatchTarget.postId, ...(await tx.publishBatchItem.findMany({ where: { batchId: dispatchTarget.batchId }, select: { postId: true } })).map((item) => item.postId)])]
          : [dispatchTarget.postId] }, status: "reserved" },
        select: { periodType: true, periodStart: true, status: true },
      });
      const assignedAt = assignedQuotaAt(assignedReservations, limits, now);
      if (assignedAt && assignedAt > now) {
        const existing = await tx.publishAttempt.findUnique({ where: { id: attemptId }, select: { nextRunAt: true } });
        const deferredUntil = existing?.nextRunAt && existing.nextRunAt > assignedAt ? existing.nextRunAt : assignedAt;
        const deferred = await tx.publishAttempt.updateMany({
          where: { id: attemptId, status: { in: ["queued", "failed"] } },
          data: { status: "queued", nextRunAt: deferredUntil, lastError: null },
        });
        return { lockBusy: false as const, claimed: false, deferredUntil: deferred.count > 0 ? deferredUntil : null };
      }
      const quotaDeferredUntil = await resolveTenantPublishQuotaDeferral(
        dispatchTarget.tenantId,
        now,
        tx,
        undefined,
        dispatchTarget.batchId
          ? [...new Set([dispatchTarget.postId, ...(await tx.publishBatchItem.findMany({ where: { batchId: dispatchTarget.batchId }, select: { postId: true } })).map((item) => item.postId)])]
          : [dispatchTarget.postId],
      );
      if (quotaDeferredUntil) {
        const deferred = await tx.publishAttempt.updateMany({
          where: { id: attemptId, status: { in: ["queued", "failed"] } },
          data: { status: "queued", nextRunAt: quotaDeferredUntil, lastError: null },
        });
        return { lockBusy: false as const, claimed: false, deferredUntil: deferred.count > 0 ? quotaDeferredUntil : null };
      }
      const botAccount = await tx.botAccount.findUnique({
        where: { id: dispatchTarget.publishTarget.botAccountId },
        select: { lastPublishStartedAt: true },
      });
      const earliestDispatchAt = resolveEarliestPublishDispatchAt({
        now,
        intervalSeconds: dispatchTarget.publishTarget.publishDelaySeconds,
        latestActivityAt: botAccount?.lastPublishStartedAt ?? null,
      });
      const claimWhere: Prisma.PublishAttemptWhereInput = {
        id: attemptId,
        OR: [
          {
            status: "queued",
            OR: [
              { nextRunAt: null },
              { nextRunAt: { lte: now } },
            ],
          },
          {
            status: "failed",
            nextRunAt: { lte: now },
          },
        ],
      };

      if (earliestDispatchAt.getTime() > now.getTime()) {
        const deferred = await tx.publishAttempt.updateMany({
          where: claimWhere,
          data: { nextRunAt: earliestDispatchAt },
        });
        return { lockBusy: false as const, claimed: false, deferredUntil: deferred.count > 0 ? earliestDispatchAt : null };
      }

      const claimed = await tx.publishAttempt.updateMany({
        where: claimWhere,
        data: {
          status: "running",
          lastError: null,
          verbose: JsonNull,
          nextRunAt: null,
        },
      });
      if (claimed.count > 0) {
        await tx.botAccount.update({
          where: { id: dispatchTarget.publishTarget.botAccountId },
          data: { lastPublishStartedAt: now },
        });
      }
      return { lockBusy: false as const, claimed: claimed.count > 0, deferredUntil: null };
    }, { maxWait: 15_000, timeout: 60_000 });
  } catch (error) {
    // 认领失败（数据库不可用、事务过期等）时任务不能被队列丢弃，否则发布尝试
    // 会停留在 queued 状态且没有任何任务处理它；推迟后整体重走认领流程。
    queue.rescheduleCurrent(job, new Date(Date.now() + 60_000));
    logger.warn({ error, attemptId }, "publish attempt claim failed; job rescheduled");
    return;
  }
  if (!claimResult.lockBusy && claimResult.deferredUntil) {
    queue.rescheduleCurrent(job, claimResult.deferredUntil);
    logger.info({ attemptId, nextRunAt: claimResult.deferredUntil }, "publish attempt deferred by tenant hourly/daily rate limit");
    return;
  }
  if (claimResult.lockBusy) {
    // 计划锁正被 fanout 等长事务持有：推迟认领，避免事务内阻塞等待拖住整个队列。
    queue.rescheduleCurrent(job, new Date(Date.now() + 5_000));
    logger.info({ attemptId, tenantId: dispatchTarget.tenantId }, "publish attempt claim deferred: schedule lock busy");
    return;
  }
  if (claimResult.deferredUntil) {
    queue.rescheduleCurrent(job, claimResult.deferredUntil);
    logger.info({ attemptId, nextRunAt: claimResult.deferredUntil }, "publish attempt deferred to enforce per-bot interval");
    return;
  }
  if (!claimResult.claimed) {
    logger.info({ attemptId }, "publish attempt claim skipped");
    return;
  }

  const attempt = await prisma.publishAttempt.findUnique({
    where: {
      id: attemptId,
    },
    include: {
      publishTarget: {
        include: {
          botAccount: {
            include: {
              sessions: {
                where: {
                  type: "qzone",
                  domain: qzoneCookieDomain,
                },
                orderBy: {
                  refreshedAt: "desc",
                },
                take: 1,
              },
            },
          },
        },
      },
      post: {
        include: {
          tenant: true,
          author: true,
          tagAssignments: {
            include: { tag: true },
            orderBy: { createdAt: "asc" },
          },
        },
      },
      batch: {
        include: {
          items: {
            orderBy: { position: "asc" },
            include: {
              post: {
                include: {
                  tenant: true,
                  author: true,
                  tagAssignments: {
                    include: { tag: true },
                    orderBy: { createdAt: "asc" },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!attempt) {
    return;
  }

  const attemptStartedAt = Date.now();
  const attemptLogContext = {
    attemptId: attempt.id,
    tenantId: attempt.tenantId,
    postId: attempt.postId,
    batchId: attempt.batchId,
    publishTargetId: attempt.publishTargetId,
    botAccountId: attempt.publishTarget.botAccountId,
  };
  logger.info(attemptLogContext, "publish attempt started");

  if (!attempt.publishTarget.enabled || !attempt.publishTarget.botAccount.enabled) {
    await markPublishAttemptSkipped(attempt.id, attempt, "发布目标已停用");
    return;
  }

  if (!attempt.batch) {
    if (attempt.post.status === "published") {
      await markPublishAttemptSkipped(attempt.id, attempt, publishSkipReasons.postAlreadyPublished);
      return;
    }

    const hasSucceededSibling = await prisma.publishAttempt.findFirst({
      where: {
        postId: attempt.postId,
        publishTargetId: attempt.publishTargetId,
        status: "succeeded",
        id: {
          not: attempt.id,
        },
      },
      select: {
        id: true,
      },
    });
    if (hasSucceededSibling) {
      await markPublishAttemptSkipped(attempt.id, attempt, publishSkipReasons.targetAlreadySucceeded);
      return;
    }
  }

  try {
    if (attempt.publishTarget.botAccount.platform === "personal_qq") {
      // QQ 频道机器人（个人 QQ 授权，connect.qq.com MCP 直连）发帖。完整流程：渲染卡片、批次、摘要、QZone 联动。
      const postsToPublish = attempt.batch
        ? attempt.batch.items.map((item) => item.post)
        : [attempt.post];
      const qzoneLinkBotAccountId = getQqForumQZoneLinkBotAccountId(attempt.publishTarget.botAccount.publishTextTemplate);
      const qzonePublication = shouldAppendQqForumQZoneLink(attempt.publishTarget.botAccount.publishTextTemplate)
        ? await resolveQZonePublicationForQqForum({
          postId: attempt.postId,
          batchId: attempt.batchId,
          botAccountId: qzoneLinkBotAccountId,
        })
        : { pending: false, urls: [] };
      if (qzonePublication.pending) {
        const nextRunAt = new Date(Date.now() + 30_000);
        await prisma.publishAttempt.update({
          where: { id: attempt.id },
          data: {
            status: "queued",
            nextRunAt,
          },
        });
        enqueueAttempt(queue, attempt.tenantId, attempt.id, nextRunAt);
        logger.info({ attemptId: attempt.id, nextRunAt }, "personal QQ forum publication waiting for QZone tid");
        return;
      }

      await prisma.publishAttempt.update({
        where: {
          id: attempt.id,
        },
        data: {
          attempt: {
            increment: 1,
          },
        },
      });

      const forumBodyParts = [];
      const isForumBatch = Boolean(attempt.batch);
      const forumTitles: Array<{ postId: number; anonymous: boolean; authorQq: string }> = [];
      const forumImageUrls: string[] = [];
      const storage = getStorageDriver(config);
      await storage.ensureReady();
      // 配置了 LLM 且开启开关时，给每条稿件追加一句极短总结（≤16 字）。失败静默跳过，不阻塞发布。
      const summaryEnabled = await readTenantPublishLlmSummaryEnabled(prisma, attempt.tenantId);
      const colorSelection = await readPublishColorSelection(attempt.tenantId);
      for (const target of postsToPublish) {
        const authorQq = target.author.qqUin.toString();
        forumTitles.push({ postId: target.displayId, anonymous: target.anonymous, authorQq });
        // 同一稿件发往多个墙时复用同一份提要：首个 attempt 生成并落库，其余墙直接读，
        // 避免 LLM temperature 造成各墙文字分叉，也省去重复调用。
        const summary = summaryEnabled
          ? await ensurePostPublishSummary(attempt.tenantId, target.id, target.text, target.publishSummary, logger)
          : null;
        forumBodyParts.push(renderQqForumCaption(attempt.publishTarget.botAccount.publishTextTemplate, {
          postId: target.displayId,
          text: target.text,
          anonymous: target.anonymous,
          authorQq,
          omitFixedText: isForumBatch,
          summary,
        }));

        const avatarFilename = target.anonymous
          ? (target as Record<string, unknown>).anonymousAvatar as string | null | undefined
          : undefined;
        const anonymousAvatar = avatarFilename ? readSvgAvatarDataUrl(avatarFilename) : undefined;
        const renderedCard = await renderPostCard({
          tenantName: target.tenant.name,
          displayHost: target.tenant.host,
          displayId: target.displayId,
          authorName: target.author.displayName ?? authorQq,
          authorQq,
          cornerQq: attempt.publishTarget.botAccount.qqUin.toString(),
          text: target.text,
          createdAt: target.createdAt,
          anonymous: target.anonymous,
          anonymousAvatar: anonymousAvatar ?? undefined,
          bgColor: (target as { bgColor?: string | null }).bgColor ?? null,
          textColor: (target as { textColor?: string | null }).textColor ?? null,
          bgColorPresets: colorSelection.backgroundColors,
          textColorPresets: colorSelection.textColors,
          font: (target as { font?: string | null }).font ?? null,
          tags: serializeAssignedPostTags((target as { tagAssignments?: Parameters<typeof serializeAssignedPostTags>[0] }).tagAssignments).map((tag) => ({
            name: tag.name,
            color: tag.color,
          })),
        });
        const cardKey = `tenants/${attempt.tenantId}/published/qq-forum/${attempt.publishTargetId}/${target.id}.png`;
        const storedCard = await runPublishSideEffectWithActiveTenantLease(
          queue,
          job,
          attempt.id,
          attempt.tenantId,
          logger,
          () => storage.put(cardKey, renderedCard, "image/png"),
        );
        if (!storedCard.active) {
          return;
        }
        forumImageUrls.push(buildPublicForumMediaUrl(config, cardKey, Date.now(), config.internalWebOrigin));
        for (const attachment of await readPostImageKeys(config, attempt.tenantId, target.attachments)) {
          forumImageUrls.push(buildPublicForumMediaUrl(config, attachment, Date.now(), config.internalWebOrigin));
        }
      }
      const forumCaption = forumBodyParts.filter(Boolean).join("\n\n---\n\n").trim();
      const forumContent = [
        isForumBatch
          ? wrapBatchCaptionWithFixedText(attempt.publishTarget.botAccount.publishTextTemplate, forumCaption)
          : forumCaption,
        ...qzonePublication.urls,
      ].filter(Boolean).join("\n").trim();
      const publication = await runPublishSideEffectWithActiveTenantLease(
        queue,
        job,
        attempt.id,
        attempt.tenantId,
        logger,
        async (transaction) => {
          // 同 QZone 分支：对外发帖前在租约内再确认一次运营模式。
          if ((await readTenantOperateMode(transaction, attempt.tenantId)) === "manual") {
            await transaction.publishAttempt.updateMany({
              where: { id: attempt.id, status: "running" },
              data: { status: "skipped", lastError: manualModeHaltSkipReason, nextRunAt: null },
            });
            // 与作废 attempt 同事务收尾，避免第二步失败后稿件永远停在“发布中”。
            await finalizeManualModeHalt(transaction, {
              attemptId: attempt.id,
              tenantId: attempt.tenantId,
              postId: attempt.postId,
              batchId: attempt.batchId,
            });
            return null;
          }
          const result = await createPersonalQqForumThread(
            config,
            {
              id: attempt.publishTarget.botAccount.id,
              qqUin: attempt.publishTarget.botAccount.qqUin,
              personalQqToken: attempt.publishTarget.botAccount.personalQqToken,
              reviewGroupId: attempt.publishTarget.botAccount.reviewGroupId,
            },
            attempt.publishTarget.botAccount.reviewGroupId ?? "",
            {
              title: renderQqForumThreadTitle(forumTitles),
              content: forumContent,
              imageUrls: forumImageUrls,
            },
          );
          await transaction.publishAttempt.update({
            where: { id: attempt.id },
            data: {
              status: "succeeded",
              externalId: result.externalId,
              qzoneTid: result.feedId,
              verbose: toInputJson(result.verbose),
              lastError: null,
              nextRunAt: null,
            },
          });
          await consumeTenantPublishQuota(transaction, attempt.tenantId, await quotaReservationPostIdsForAttempt(transaction, attempt));
          for (const target of postsToPublish) {
            await transaction.postLog.create({
              data: {
                tenantId: attempt.tenantId,
                postId: target.id,
                newStatus: "published",
                comment: `${attempt.publishTarget.displayName} QQ 频道帖子发表成功：${result.externalId}`,
              },
            });
          }
          return result;
        },
      );
      if (!publication.active) {
        return;
      }
      const result = publication.value;
      if (result === null) {
        // 租约内复查发现已切到无 Bot 模式：本次不发布，也不通知成功；
        // 稿件已在同一事务里退回待发布。
        logger.info(attemptLogContext, "personal QQ publish halted inside lease: tenant switched to manual mode");
        return;
      }

      for (const target of postsToPublish) {
        await notifier?.notifyPublishSucceeded(target.id, attempt.publishTargetId, result.externalId).catch((error) => {
          logger.warn({ error, postId: target.id, publishTargetId: attempt.publishTargetId }, "failed to notify publish success");
        });
      }
      await refreshAttemptPostStatuses(attempt);
      logger.info({ ...attemptLogContext, durationMs: Date.now() - attemptStartedAt }, "publish attempt succeeded");
      return;
    }

    const cookies = await resolveCookiesForPublish({
      attemptId: attempt.id,
      tenantId: attempt.tenantId,
      postId: attempt.postId,
      batchId: attempt.batchId,
      publishTargetId: attempt.publishTargetId,
      publishTargetName: attempt.publishTarget.displayName,
      botAccountId: attempt.publishTarget.botAccountId,
      botQqUin: attempt.publishTarget.botAccount.qqUin.toString(),
      qzoneRefreshMode: attempt.publishTarget.qzoneRefreshMode,
      session: attempt.publishTarget.botAccount.sessions[0] ?? null,
      logger,
      notifier,
    });
    if (!cookies) {
      await refreshAttemptPostStatuses(attempt);
      return;
    }
    await prisma.publishAttempt.update({
      where: {
        id: attempt.id,
      },
      data: {
        attempt: {
          increment: 1,
        },
      },
    });

    // 批量 attempt：渲染批次内每条稿件的卡片，拼接配文，合成一条说说；
    // 单稿 attempt：渲染单条稿件的卡片。
    const postsToPublish = attempt.batch
      ? attempt.batch.items.map((item) => item.post)
      : [attempt.post];

    const imageGroups: Array<{ renderedCard?: Uint8Array | undefined; images?: Array<{ name: string; bytes: Uint8Array }> | undefined }> = [];
    const aggregatedImageUrls: string[] = [];
    const captionParts: string[] = [];
    const isBatch = Boolean(attempt.batch);
    // 配置了 LLM 且开启开关时，给每条稿件文字追加一句极短总结（≤16 字）。失败静默跳过，不阻塞发布。
    const summaryEnabled = await readTenantPublishLlmSummaryEnabled(prisma, attempt.tenantId);
    const colorSelection = await readPublishColorSelection(attempt.tenantId);
    for (const target of postsToPublish) {
      // 同一稿件发往多个墙时复用同一份提要：首个 attempt 生成并落库，其余墙直接读，
      // 避免 LLM temperature 造成各墙文字分叉，也省去重复调用。
      const summary = summaryEnabled
        ? await ensurePostPublishSummary(attempt.tenantId, target.id, target.text, target.publishSummary, logger)
        : null;
      const avatarFilename = target.anonymous
        ? (target as Record<string, unknown>).anonymousAvatar as string | null | undefined
        : undefined;
      const anonymousAvatar = avatarFilename ? readSvgAvatarDataUrl(avatarFilename) : undefined;

      const renderedCard = await renderPostCard({
        tenantName: target.tenant.name,
        displayHost: target.tenant.host,
        displayId: target.displayId,
        authorName: target.author.displayName ?? target.author.qqUin.toString(),
        authorQq: target.author.qqUin.toString(),
        cornerQq: attempt.publishTarget.botAccount.qqUin.toString(),
        text: target.text,
        createdAt: target.createdAt,
        anonymous: target.anonymous,
        anonymousAvatar: anonymousAvatar ?? undefined,
        bgColor: (target as { bgColor?: string | null }).bgColor ?? null,
        textColor: (target as { textColor?: string | null }).textColor ?? null,
        bgColorPresets: colorSelection.backgroundColors,
        textColorPresets: colorSelection.textColors,
        font: (target as { font?: string | null }).font ?? null,
        tags: serializeAssignedPostTags((target as { tagAssignments?: Parameters<typeof serializeAssignedPostTags>[0] }).tagAssignments).map((tag) => ({
          name: tag.name,
          color: tag.color,
        })),
      });
      captionParts.push(
        renderPublishCaption(attempt.publishTarget.botAccount.publishTextTemplate, {
          postId: target.displayId,
          text: target.text,
          anonymous: target.anonymous,
          authorQq: target.author.qqUin.toString(),
          // 批量时省略固定前/后缀，整条说说只在外层各加一次。
          omitFixedText: isBatch,
          summary,
        }),
      );
      // 每条稿件成一组：渲染卡片 + 该稿件配图，保证上传顺序为「稿件1渲染图、稿件1配图…、稿件2渲染图、稿件2配图…」。
      imageGroups.push({
        renderedCard,
        images: await loadPostImages(config, attempt.tenantId, target.attachments),
      });
      aggregatedImageUrls.push(...getImageUrls(target.attachments));
    }
    // 单稿：renderPublishCaption 已含固定前后缀，直接拼接。
    // 批量：每条只保留可变部分（#号/@作者/链接），固定前缀与后缀在整条说说级别各加一次。
    const captionText = isBatch
      ? wrapBatchCaptionWithFixedText(attempt.publishTarget.botAccount.publishTextTemplate, joinBatchCaptions(captionParts))
      : joinBatchCaptions(captionParts);
    const publication = await runPublishSideEffectWithActiveTenantLease(
      queue,
      job,
      attempt.id,
      attempt.tenantId,
      logger,
      async (transaction) => {
        // 渲染 / 取图 / 拼配文可能耗时很久，期间运营者可能已切到无 Bot 模式。
        // 这里在真正对外发帖前、且已持有租约的情况下再确认一次，避免"已经停了却还在发"。
        if ((await readTenantOperateMode(transaction, attempt.tenantId)) === "manual") {
          await transaction.publishAttempt.updateMany({
            where: { id: attempt.id, status: "running" },
            data: { status: "skipped", lastError: manualModeHaltSkipReason, nextRunAt: null },
          });
          // 与作废 attempt 同事务收尾，避免第二步失败后稿件永远停在“发布中”。
          await finalizeManualModeHalt(transaction, {
            attemptId: attempt.id,
            tenantId: attempt.tenantId,
            postId: attempt.postId,
            batchId: attempt.batchId,
          });
          return null;
        }
        const result = await publishToQZone({
          tenantId: attempt.tenantId,
          postId: attempt.postId,
          targetId: attempt.publishTargetId,
          targetName: attempt.publishTarget.displayName,
          text: captionText,
          imageGroups,
          imageUrls: aggregatedImageUrls,
          cookies,
        });
        await transaction.publishAttempt.update({
          where: { id: attempt.id },
          data: {
            status: "succeeded",
            externalId: result.externalId,
            qzoneTid: result.qzoneTid,
            verbose: toInputJson(result.verbose),
            lastError: null,
            nextRunAt: null,
          },
        });
        await consumeTenantPublishQuota(transaction, attempt.tenantId, await quotaReservationPostIdsForAttempt(transaction, attempt));
        for (const target of postsToPublish) {
          await transaction.postLog.create({
            data: {
              tenantId: attempt.tenantId,
              postId: target.id,
              newStatus: "published",
              comment: `${attempt.publishTarget.displayName} 发布成功：${result.externalId}`,
            },
          });
        }
        return result;
      },
    );
    if (!publication.active) {
      return;
    }
    const result = publication.value;
    if (result === null) {
      // 租约内复查发现已切到无 Bot 模式：本次不发布，也不通知成功；
      // 稿件已在同一事务里退回待发布。
      logger.info(attemptLogContext, "publish attempt halted inside lease: tenant switched to manual mode");
      return;
    }

    for (const target of postsToPublish) {
      await notifier?.notifyPublishSucceeded(target.id, attempt.publishTargetId, result.externalId).catch((error) => {
        logger.warn({ error, postId: target.id, publishTargetId: attempt.publishTargetId }, "failed to notify publish success");
      });
    }
    logger.info({ ...attemptLogContext, durationMs: Date.now() - attemptStartedAt }, "publish attempt succeeded");
  } catch (caught) {
    const currentAttempt = await prisma.publishAttempt.findUniqueOrThrow({
      where: {
        id: attempt.id,
      },
    });
    const rawErrorMessage = caught instanceof Error ? caught.message : String(caught ?? "发布失败");
    const serializedError = serializePublishErrorForLog(caught);
    const message = serializedError.errorMessage || "发布失败";
    const qzoneError = caught && typeof caught === "object" && "verbose" in caught
      ? caught as QZonePublishError
      : null;
    const ambiguousPublishOutcome = caught instanceof PersonalQqPublishOutcomeUnknownError
      || isAmbiguousQZonePublishTimeout(qzoneError?.verbose.http ?? []);
    const nonRetryableClientError = caught instanceof BotWorkflowError && caught.statusCode < 500;
    const operatorMessage = ambiguousPublishOutcome
      ? `${message}（远端可能已接收，为避免重复发布未自动重试）`
      : message;
    logger.error(
      {
        ...attemptLogContext,
        ...serializedError,
        platformResponse: summarizeQZonePlatformResponseForLog(qzoneError),
        ambiguousPublishOutcome,
        nonRetryableClientError,
        durationMs: Date.now() - attemptStartedAt,
        attemptNumber: currentAttempt.attempt,
      },
      "publish attempt failed",
    );
    const previousVerbose = qzoneError?.verbose ?? null;
    const verbose = qzoneError ? toInputJson(qzoneError.verbose) : JsonNull;
    let needsLogin = isQZoneLoginRequiredError(rawErrorMessage);
    if (needsLogin && attempt.publishTarget.qzoneRefreshMode === "protocol" && notifier?.refreshQZoneCookiesByProtocol && currentAttempt.attempt < maxPublishAttempts) {
      try {
        const refreshResult = await notifier.refreshQZoneCookiesByProtocol(attempt.publishTarget.botAccountId, "publish_login_required");
        const nextRunAt = await resolveNextPublishRunAt({
          tenantId: attempt.tenantId,
          botAccountId: attempt.publishTarget.botAccountId,
          intervalSeconds: attempt.publishTarget.publishDelaySeconds,
          excludeAttemptId: attempt.id,
        });
        await prisma.publishAttempt.update({
          where: {
            id: attempt.id,
          },
          data: {
            status: "queued",
            lastError: `QZone cookies 已通过协议自动刷新，等待重新发布。原始错误：${message}`,
            verbose: toInputJson({
              autoRefresh: {
                mode: "protocol",
                reason: "publish_login_required",
                cookieCount: refreshResult.cookieNames.length,
              },
              previousError: previousVerbose,
            }),
            nextRunAt,
          },
        });
        await prisma.postLog.create({
          data: {
            tenantId: attempt.tenantId,
            postId: attempt.postId,
            newStatus: "publishing",
            comment: `${attempt.publishTarget.displayName} 发布时检测到 cookies 失效，已协议自动刷新（${refreshResult.cookieNames.length} 项）并重新排队`,
          },
        });
        enqueueAttempt(queue, attempt.tenantId, attempt.id, nextRunAt);
        // 这里是“已自动刷新、稍后重试”，不是终态失败：用重试通知而不是失败通知，
        // 否则群里会先看到“后台一切正常”，紧接着又看到“稿件发表失败”。
        const retryNotification = notifier.notifyPublishRetryScheduled
          ? notifier.notifyPublishRetryScheduled(attempt.postId, attempt.publishTargetId, message, { nextRunAt })
          : notifier.notifyPublishFailed(attempt.postId, attempt.publishTargetId, `QZone cookies 已通过协议自动刷新，将自动重试发布。原始错误：${message}`, { nextRunAt });
        await retryNotification.catch((error) => {
          logger.warn({ error, postId: attempt.postId, publishTargetId: attempt.publishTargetId }, "failed to notify publish auto refresh retry");
        });
        await refreshAttemptPostStatuses(attempt);
        return;
      } catch (refreshError) {
        if (isQZoneProtocolAutoRefreshCooldownError(refreshError)) {
          logger.debug(
            { botAccountId: attempt.publishTarget.botAccountId, postId: attempt.postId, publishTargetId: attempt.publishTargetId, remainingMs: refreshError.remainingMs },
            "qzone cookies protocol auto refresh skipped during cooldown after publish login error",
          );
        } else if (isQZoneProtocolAutoRefreshTransientError(refreshError)) {
          // OneBot 连接瞬时不可用（如 NapCat 重连窗口）：bot 实际仍在线，不发失效通知；
          // 按普通失败走自动重试，连接恢复后重试即可成功
          logger.info(
            { botAccountId: attempt.publishTarget.botAccountId, postId: attempt.postId, publishTargetId: attempt.publishTargetId, error: refreshError.message },
            "qzone cookies protocol auto refresh skipped after publish login error: onebot connection transiently unavailable",
          );
          needsLogin = false;
        } else {
          const refreshMessage = refreshError instanceof Error ? refreshError.message : "协议自动刷新失败";
          await notifier.notifyQZoneCookiesInvalid?.(attempt.publishTarget.botAccountId, message, { autoRefreshError: refreshMessage }).catch((error) => {
            logger.warn({ error, botAccountId: attempt.publishTarget.botAccountId }, "failed to notify qzone cookies auto refresh failure");
          });
        }
      }
    }
    const shouldRetry = !needsLogin
      && !ambiguousPublishOutcome
      && !nonRetryableClientError
      && currentAttempt.attempt < maxPublishAttempts;
    const nextRunAt = shouldRetry
      ? await resolveNextPublishRunAt({
          tenantId: attempt.tenantId,
          botAccountId: attempt.publishTarget.botAccountId,
          intervalSeconds: attempt.publishTarget.publishDelaySeconds,
          excludeAttemptId: attempt.id,
        })
      : null;
    await prisma.publishAttempt.update({
      where: {
        id: attempt.id,
      },
      data: {
        status: "failed",
        lastError: operatorMessage,
        verbose,
        nextRunAt,
      },
    });

    if (!nextRunAt && shouldReleasePublishQuotaReservation({ terminal: true, ambiguous: ambiguousPublishOutcome || needsLogin })) {
      await prisma.$transaction(async (transaction) => {
        await lockPublishQuota(transaction, attempt.tenantId);
        await releaseTenantPublishQuota(transaction, attempt.tenantId, await quotaReservationPostIdsForAttempt(transaction, attempt));
      });
    }
    await prisma.postLog.create({
      data: {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        newStatus: shouldRetry ? "publishing" : "failed",
        comment: `${attempt.publishTarget.displayName} 发布失败：${operatorMessage}`,
      },
    });

    if (nextRunAt) {
      enqueueAttempt(queue, attempt.tenantId, attempt.id, nextRunAt);
    }
    if (needsLogin || !nextRunAt) {
      await notifier?.notifyPublishFailed(attempt.postId, attempt.publishTargetId, operatorMessage, { needsLogin, nextRunAt }).catch((error) => {
        logger.warn({ error, postId: attempt.postId, publishTargetId: attempt.publishTargetId }, "failed to notify publish failure");
      });
    }
  }

  await runWithActiveTenantLease(prisma, attempt.tenantId, (transaction) => refreshAttemptPostStatuses(attempt, transaction));
}

async function resolveCookiesForPublish({
  attemptId,
  tenantId,
  postId,
  batchId,
  publishTargetId,
  publishTargetName,
  botAccountId,
  botQqUin,
  qzoneRefreshMode,
  session,
  logger,
  notifier,
}: {
  attemptId: string;
  tenantId: string;
  postId: string;
  batchId: string | null;
  publishTargetId: string;
  publishTargetName: string;
  botAccountId: string;
  botQqUin: string;
  qzoneRefreshMode: string;
  session: {
    id: string;
    cookies: Prisma.JsonValue;
    healthStatus: string;
    healthMessage: string | null;
    refreshedAt: Date;
  } | null;
  logger: FastifyBaseLogger;
  notifier: PublishingNotifier | undefined;
}) {
  const checkedSession = await ensureSessionChecked(session);
  const checkedCookies = getAvailableCookies(checkedSession);
  // 心跳依赖的访客接口会把“图片上传已失效”的 cookies 仍判为可用。发布前若 cookies
  // 距上次刷新过久，主动刷新一次，避免长时间不发稿后第一单必然踩到上传 -100。
  const shouldRefreshStaleCookies = Boolean(
    checkedCookies
    && qzoneRefreshMode === "protocol"
    && notifier?.refreshQZoneCookiesByProtocol
    && shouldRefreshQZoneCookiesBeforePublish(checkedSession),
  );
  if (checkedCookies && !shouldRefreshStaleCookies) {
    return checkedCookies;
  }

  let autoRefreshError: string | null = null;
  if (qzoneRefreshMode === "protocol" && notifier?.refreshQZoneCookiesByProtocol) {
    try {
      await notifier.refreshQZoneCookiesByProtocol(
        botAccountId,
        shouldRefreshStaleCookies ? "publish_preflight_stale" : "publish_preflight_invalid",
      );
      const refreshedSession = await findLatestQZoneSession(botAccountId);
      const refreshedCookies = getAvailableCookies(refreshedSession);
      if (refreshedCookies) {
        return refreshedCookies;
      }
      if (checkedCookies) {
        // 主动刷新拿到的 cookies 没通过检测，但旧 cookies 仍被判定可用：继续用它发布，
        // 不要把本来可发的任务挂起；真实失效会在发布结果里再暴露一次。
        logger.warn({ botAccountId, postId, publishTargetId }, "qzone cookies refresh produced unusable session before publish; falling back to existing available cookies");
        return checkedCookies;
      }
      autoRefreshError = refreshedSession?.healthMessage ? `协议自动刷新后 cookies 仍不可用：${refreshedSession.healthMessage}` : "协议自动刷新后没有拿到可用 cookies";
    } catch (error) {
      if (isQZoneProtocolAutoRefreshCooldownError(error)) {
        autoRefreshError = error.message;
        logger.debug({ botAccountId, postId, publishTargetId, remainingMs: error.remainingMs }, "qzone cookies protocol auto refresh skipped during cooldown before publish");
      } else if (isQZoneProtocolAutoRefreshTransientError(error)) {
        // OneBot 连接瞬时不可用（如 NapCat 重连窗口）：bot 实际仍在线，不发失效通知、不写入误导性的
        // 刷新失败信息；attempt 保持等待 cookies，心跳恢复连接并成功刷新后会自动 resume 续发
        // （此时 cookies 已明确失效，不强行重试，避免烧尝试次数并触发 QZone 风控）。
        logger.info({ botAccountId, postId, publishTargetId, error: error instanceof Error ? error.message : String(error) }, "qzone cookies protocol auto refresh skipped before publish: onebot connection transiently unavailable");
      } else {
        autoRefreshError = error instanceof Error ? error.message : "协议自动刷新失败";
        // 只有“确实没有可用 cookies、发布被阻断”才发失效告警；
        // 预防性刷新失败但旧 cookies 仍可用时，最多记日志，不制造告警。
        if (!checkedCookies) {
          await notifier.notifyQZoneCookiesInvalid?.(botAccountId, checkedSession?.healthMessage ?? "QZone cookies 不可用", { autoRefreshError }).catch((notifyError) => {
            logger.warn({ error: notifyError, botAccountId }, "failed to notify qzone cookies auto refresh failure before publish");
          });
        }
      }
      if (checkedCookies) {
        // 只是“预防性刷新”失败，旧 cookies 仍判定可用：照常发布，不把任务挂起。
        logger.warn({ botAccountId, postId, publishTargetId }, "qzone cookies refresh failed before publish; falling back to existing available cookies");
        return checkedCookies;
      }
    }
  }

  const message = checkedSession?.healthMessage ?? "这个发布目标还没有可用的 QZone cookies";
  await markAttemptWaitingForCookies({
    attemptId,
    tenantId,
    postId,
    batchId,
    publishTargetId,
    publishTargetName,
    message,
    autoRefreshError,
    notifier,
    logger,
  });
  return null;
}

async function ensureSessionChecked(
  session: {
    id: string;
    cookies: Prisma.JsonValue;
    healthStatus: string;
    healthMessage: string | null;
    refreshedAt: Date;
  } | null,
) {
  if (!session) {
    return null;
  }
  if (session.healthStatus === "available") {
    return session;
  }
  return checkAndUpdateQZoneSession(session.id);
}

/** 发布前是否需要为一个“看起来可用但很久没刷新”的 cookies 做预防性刷新。 */
export function shouldRefreshQZoneCookiesBeforePublish(
  session: { healthStatus: string; refreshedAt: Date } | null,
  now = Date.now(),
) {
  if (!session || session.healthStatus !== "available") {
    return false;
  }
  return now - session.refreshedAt.getTime() >= qzoneCookiePreflightRefreshAgeMs;
}

function getAvailableCookies(session: { cookies: Prisma.JsonValue; healthStatus: string } | null) {
  // 只有明确判定失效（invalid）才阻断发布；unchecked（尚未验证）的 cookies
  // 允许直接尝试发布——发布结果本身就是更可靠的登录态检测。
  // 这样检测接口抖动/限流不会把可用 cookies 误判为失效而把发布任务挂起（网站一直“发布中”）。
  if (!session || session.healthStatus === "invalid") {
    return null;
  }
  return toCookieRecord(session.cookies);
}

async function findLatestQZoneSession(botAccountId: string) {
  const session = await prisma.botSession.findFirst({
    where: {
      botAccountId,
      type: "qzone",
      domain: qzoneCookieDomain,
    },
    orderBy: {
      refreshedAt: "desc",
    },
  });
  return ensureSessionChecked(session);
}

async function markAttemptWaitingForCookies({
  attemptId,
  tenantId,
  postId,
  batchId,
  publishTargetId,
  publishTargetName,
  message,
  autoRefreshError,
  notifier,
  logger,
}: {
  attemptId: string;
  tenantId: string;
  postId: string;
  batchId: string | null;
  publishTargetId: string;
  publishTargetName: string;
  message: string;
  autoRefreshError: string | null;
  notifier: PublishingNotifier | undefined;
  logger: FastifyBaseLogger;
}) {
  // 墙已切到无 Bot 模式时不再进入等待态：waiting_cookies 会把稿件挡在待发布队列外，
  // 而 halt 守卫只处理 queued/failed/waiting_cookies 的 attempt——
  // 留在等待态的稿件要等 cookies 恢复才有机会被作废。这里先按当前模式拦下。
  if ((await readTenantOperateMode(prisma, tenantId)) === "manual") {
    await prisma.$transaction(async (transaction) => {
      // 先把当前 attempt 置为终态再收尾：finalize 统计兄弟时排除 attemptId，
      // 若 attempt 仍是 running，稿件会被退回 approved，但调用方随后的
      // refreshAttemptPostStatuses 仍看到 running，推导出 publishing 写回——
      // 稿件从此卡死（队列排除 running、孤儿回收只管零尝试、halt-in-flight 又拒绝 running）。
      const skipped = await transaction.publishAttempt.updateMany({
        where: { id: attemptId, status: { in: ["queued", "running", "waiting_cookies"] } },
        data: { status: "skipped", lastError: manualModeHaltSkipReason, nextRunAt: null },
      });
      if (skipped.count === 0) {
        // 已被并发处理（完成/已作废）：不改任何状态，交给既有流程。
        return;
      }
      await finalizeManualModeHalt(transaction, {
        attemptId,
        tenantId,
        postId,
        batchId,
      });
    });
    return;
  }
  await prisma.publishAttempt.update({
    where: {
      id: attemptId,
    },
    data: {
      status: "waiting_cookies",
      lastError: autoRefreshError ? `${message}；协议自动刷新失败：${autoRefreshError}` : message,
      verbose: toInputJson({
        waitingFor: "qzone_cookies",
        message,
        autoRefreshError,
      }),
      nextRunAt: null,
    },
  });
  await prisma.postLog.create({
    data: {
      tenantId,
      postId,
      newStatus: "publishing",
      comment: `${publishTargetName} 等待可用 QZone cookies：${autoRefreshError ?? message}`,
    },
  });
  const safeReason = serializePublishErrorForLog(autoRefreshError ?? message).errorMessage;
  logger.warn({ attemptId, tenantId, postId, publishTargetId, reason: safeReason }, "publish attempt waiting for qzone cookies");
  await notifier?.notifyPublishWaitingForCookies?.(postId, publishTargetId, autoRefreshError ?? message).catch((error) => {
    logger.warn({ error, postId, publishTargetId }, "failed to notify publish waiting for cookies");
  });
}

function isQZoneLoginRequiredError(message: string) {
  const normalized = message.toLowerCase();
  // 注意不要加入过于宽泛的关键字（比如 "uin"）：QZone 的错误信息/字段名里几乎必然出现 uin，
  // 误判成登录态失效会跳过自动重试、触发协议刷新，刷新失败还会发出虚假的 bot 异常告警。
  return (
    normalized.includes("cookie") ||
    message.includes("登录") ||
    message.includes("p_skey") ||
    message.includes("skey") ||
    message.includes("g_tk")
  );
}

type AggregateAttempt = {
  status: string;
  lastError?: string | null;
  nextRunAt: Date | null;
  publishTarget: { required: boolean };
};

/**
 * 纯逻辑：根据一组发布 attempt 推导稿件/批次的聚合状态。
 * 单稿模式 attempts = 该 post 的 attempts；批量模式 attempts = 该 batch 的 attempts。
 */
export function deriveAggregateStatus(rawAttempts: AggregateAttempt[]): { status: PostStatus; comment: string } | null {
  // “切到无 Bot 模式”造成的中止不算发布完成：
  // 否则重启恢复/后续刷新会把没发出去的稿件或批次标记成已发布。
  const attempts = rawAttempts.filter((attempt) => !isManualModeHaltSkip(attempt));
  if (attempts.length === 0) {
    return null;
  }

  // 原始集合里的必需目标数（含被 halt 的）：用于识别「必需目标全被 halt」的空集场景。
  const rawRequiredCount = rawAttempts.filter((attempt) => attempt.publishTarget.required).length;
  // 被本次 halt 中止的必需目标：它从未发布成功，不能让其余目标把它抵消成“完成”。
  const haltedRequiredCount = rawAttempts.filter(
    (attempt) => isManualModeHaltSkip(attempt) && attempt.publishTarget.required,
  ).length;
  const requiredAttempts = attempts.filter((attempt) => attempt.publishTarget.required);
  const optionalAttempts = attempts.filter((attempt) => !attempt.publishTarget.required);
  const completedRequiredAttempts = requiredAttempts.filter((attempt) => attempt.status === "succeeded" || attempt.status === "skipped");
  const completedOptionalAttempts = optionalAttempts.filter((attempt) => attempt.status === "succeeded" || attempt.status === "skipped");
  const completedAttempts = [...completedRequiredAttempts, ...completedOptionalAttempts];
  const allRequiredAttemptsCompleted = completedRequiredAttempts.length === requiredAttempts.length;
  const allAttemptsCompleted = completedAttempts.length === attempts.length;
  if (allRequiredAttemptsCompleted && (allAttemptsCompleted || completedRequiredAttempts.length > 0)) {
    // 关键防护：必需目标全部被本次 halt 拦下时，`requiredAttempts` 会是空列表，
    // 上面的完成校验会“空集恒真”地通过——只要还剩一个成功的可选目标就误判 published。
    // 必需目标一个都没参与发布时，不允许把稿件/批次判成已发布。
    if (requiredAttempts.length === 0 && rawRequiredCount > 0) {
      return null;
    }
    // 仍有必需目标被 halt 时不能判完成：该目标没有发布过，其余必需目标成功也不等于全部完成。
    if (haltedRequiredCount === 0) {
      return { status: "published", comment: allAttemptsCompleted ? "所有发布目标已完成" : "必需发布目标已完成" };
    }
  }

  const hasPendingAttempt = requiredAttempts.some(
    (attempt) => attempt.status === "queued" || attempt.status === "running" || attempt.status === "waiting_cookies" || (attempt.status === "failed" && attempt.nextRunAt !== null),
  );
  if (hasPendingAttempt) {
    return { status: "publishing", comment: "发布任务仍在进行" };
  }

  const terminalFailures = requiredAttempts.filter((attempt) => attempt.status === "failed" && attempt.nextRunAt === null);
  if (terminalFailures.length > 0) {
    const hasCompletedAttempt = completedAttempts.length > 0;
    return {
      status: hasCompletedAttempt ? "partially_failed" : "failed",
      comment: "发布目标失败，请在管理页查看详情",
    };
  }

  if (haltedRequiredCount > 0) {
    // 必需目标被 halt、其余目标都已结束：有成功发布就不能退回待发布（会重复发布），
    // 判 partially_failed 留在管理页，避免误算成 published。
    return completedAttempts.length > 0
      ? { status: "partially_failed", comment: "部分必需发布目标因切换到无 Bot 模式中止，请在管理页查看详情" }
      : null;
  }

  // 剩余只有可选目标（必需目标全被 halt）：既不能判 published，也不能判 publishing；
  // 返回 null 让上层保留现状，等待运营者手动处理。
  return null;
}

async function refreshAggregatePostStatus(postId: string, client: Prisma.TransactionClient | typeof prisma = prisma) {
  const post = await client.post.findUnique({
    where: {
      id: postId,
    },
    include: {
      publishAttempts: {
        include: {
          publishTarget: {
            select: {
              required: true,
            },
          },
        },
      },
    },
  });

  if (!post) {
    return;
  }

  const derived = deriveAggregateStatus(post.publishAttempts);
  if (!derived) {
    return;
  }
  await updatePostAggregateStatus(post.id, post.tenantId, post.status, derived.status, derived.comment, client);
}

const batchStatusFromPostStatus: Record<string, "publishing" | "published" | "partially_failed" | "failed"> = {
  publishing: "publishing",
  published: "published",
  partially_failed: "partially_failed",
  failed: "failed",
};

/**
 * 批量模式：批次内每条稿件共享同一组 batch attempt 的结果。
 * 据 batch.attempts 推导聚合状态，应用到批次内每条 post，并同步推进 PublishBatch.status。
 */
async function refreshBatchPostStatuses(batchId: string, client: Prisma.TransactionClient | typeof prisma = prisma) {
  const batch = await client.publishBatch.findUnique({
    where: { id: batchId },
    include: {
      items: {
        include: {
          post: {
            select: {
              id: true,
              status: true,
              tenantId: true,
              logs: {
                where: { comment: { startsWith: batchFanoutAuditPrefix } },
                select: { comment: true },
              },
            },
          },
        },
      },
      attempts: {
        include: {
          publishTarget: { select: { required: true } },
        },
      },
    },
  });

  if (!batch) {
    return;
  }

  const fanoutAuditComments = batch.items.flatMap((item) => item.post.logs.map((log) => log.comment));
  const expectedFanoutCount = readExpectedBatchFanoutCount(fanoutAuditComments);
  const incompleteFanout = isIncompleteBatchFanout({
    ownerStatus: batch.status,
    flushedAt: batch.flushedAt,
    expectedCount: expectedFanoutCount,
    actualCount: batch.attempts.length,
    hasIncompleteRecoveryAudit: fanoutAuditComments.includes(incompleteBatchFanoutAuditComment),
  });
  const derived = incompleteFanout
    ? {
        status: batch.attempts.some((attempt) => attempt.status === "succeeded")
          ? "partially_failed" as const
          : "failed" as const,
        comment: incompleteBatchFanoutAuditComment,
      }
    : deriveAggregateStatus(batch.attempts);
  if (!derived) {
    return;
  }

  for (const item of batch.items) {
    await updatePostAggregateStatus(item.post.id, item.post.tenantId, item.post.status, derived.status, derived.comment, client);
  }

  const batchStatus = batchStatusFromPostStatus[derived.status];
  if (batchStatus && batchStatus !== batch.status) {
    await client.publishBatch.updateMany({
      where: { id: batch.id, status: batch.status },
      data: { status: batchStatus },
    });
  }
}

/**
 * 刷新一个 attempt 影响到的所有稿件状态：批量 attempt 刷新整批，单稿 attempt 刷新单稿。
 */
async function refreshAttemptPostStatuses(attempt: { postId: string; batchId: string | null }, client: Prisma.TransactionClient | typeof prisma = prisma) {
  if (attempt.batchId) {
    await refreshBatchPostStatuses(attempt.batchId, client);
    return;
  }
  await refreshAggregatePostStatus(attempt.postId, client);
}

async function updatePostAggregateStatus(postId: string, tenantId: string, oldStatus: PostStatus, newStatus: PostStatus, comment: string, client: Prisma.TransactionClient | typeof prisma = prisma) {
  if (oldStatus === newStatus) {
    return;
  }

  const result = await client.post.updateMany({
      where: {
        id: postId,
        status: oldStatus,
      },
      data: { status: newStatus },
    });
  if (result.count !== 1) {
    return;
  }
  if (newStatus === "published") {
    await client.postLog.create({
      data: { tenantId, postId, oldStatus, newStatus, comment },
    });
    await autoFollowOwnPostOnPublish(postId, tenantId, client).catch(() => undefined);
    return;
  }
  await client.postLog.create({
    data: {
      tenantId,
      postId,
      oldStatus,
      newStatus,
      comment,
    },
  });
}

/**
 * When a post first becomes published, auto-subscribe its author to comment
 * digests if the author has the "自动关注对我的稿件评论" preference enabled
 * (default true). Mirrors the manual follow endpoint: idempotent upsert keyed by
 * (postId, userId), seeding the baseline at the current comment count so the
 * first scheduled digest only reports comments arriving after publication.
 */
async function autoFollowOwnPostOnPublish(postId: string, tenantId: string, client: Prisma.TransactionClient | typeof prisma = prisma) {
  const post = await client.post.findUnique({
    where: { id: postId },
    select: {
      id: true,
      authorId: true,
      author: {
        select: {
          autoFollowOwnPosts: true,
        },
      },
      qzonePostMetrics: {
        select: {
          commentCount: true,
        },
      },
    },
  });
  if (!post || !post.author.autoFollowOwnPosts) {
    return;
  }
  const currentCommentCount = post.qzonePostMetrics.reduce((sum, metric) => sum + (metric.commentCount ?? 0), 0);
  await client.postFollow.upsert({
    where: {
      postId_userId: {
        postId: post.id,
        userId: post.authorId,
      },
    },
    create: {
      tenantId,
      postId: post.id,
      userId: post.authorId,
      lastPushedCommentCount: currentCommentCount,
    },
    update: {},
  });
}

function getImageUrls(attachments: unknown) {
  if (!Array.isArray(attachments)) {
    return [];
  }

  return attachments.flatMap((attachment) => {
    const candidate = attachment as any;
    return typeof candidate.url === "string" ? [candidate.url] : [];
  });
}

function assertValidImageKey(key: string, tenantId: string): void {
  const allowedPrefixes = [
    `tenants/${tenantId}/uploads/`,
    `tenants/${tenantId}/legacy/`,
  ];
  if (!allowedPrefixes.some((prefix) => key.startsWith(prefix))) {
    throw new Error(`图片 key 不属于当前校园墙：${key}`);
  }
}

async function loadPostImages(config: CampuxConfig, tenantId: string, attachments: unknown) {
  if (!Array.isArray(attachments)) {
    throw new Error("稿件图片数据格式错误：attachments 不是数组");
  }
  const storage = getStorageDriver(config);
  // Existing attachments keep the policy that accepted them. The global hard cap
  // prevents unbounded reads without retroactively applying a newly lowered tenant limit.
  const result = [];
  for (const attachment of attachments) {
    const candidate = attachment as any;
    if (!candidate.key) {
      throw new Error("稿件图片数据缺少 key 字段");
    }
    assertValidImageKey(candidate.key, tenantId);

    const head = await storage.head(candidate.key);
    if (head && head.size > imageStorageHardMaxBytes) {
      throw new Error(`图片 ${candidate.key} 超过 50MB 存储安全限制`);
    }

    const object = await storage.getBytes(candidate.key);
    if (!object) {
      throw new Error(`图片 ${candidate.key} 读取失败：对象不存在或不可读`);
    }
    const bytes = object.bytes;

    if (bytes.byteLength === 0) {
      throw new Error(`图片 ${candidate.key} 读取结果为空`);
    }
    if (bytes.byteLength > imageStorageHardMaxBytes) {
      throw new Error(`图片 ${candidate.key} 超过 50MB 存储安全限制`);
    }

    result.push({
      name: candidate.fileName ?? candidate.key.split("/").pop() ?? "post-image.jpg",
      bytes,
    });
  }
  return result;
}

function toCookieRecord(value: Prisma.JsonValue | undefined) {
  if (!value) {
    return null;
  }
  const decrypted = decryptJson(value);
  if (!decrypted || typeof decrypted !== "object" || Array.isArray(decrypted)) {
    return null;
  }

  return Object.fromEntries(
    Object.entries(decrypted).flatMap(([name, cookieValue]) => (typeof cookieValue === "string" ? [[name, cookieValue]] : [])),
  );
}

function toInputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

type PublishCaptionTemplate = {
  customText?: string;
  suffixText?: string;
  includePostId?: boolean;
  includeAuthorMention?: boolean;
  includeLinks?: boolean;
  includeQZoneLink?: boolean;
  qzoneLinkBotAccountId?: string;
};

/**
 * 从稿件正文中提取 @QQ号 格式的提及，转换为 QZone @mention 格式。
 * 匹配 @ 后跟至少 5 位数字的模式并去重。
 */
export function extractQZoneMentions(text: string): string[] {
  const mentionRegex = /@(\d{5,})/g;
  const seen = new Set<string>();
  const mentions: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = mentionRegex.exec(text)) !== null) {
    const qq = match[1];
    if (qq && !seen.has(qq)) {
      seen.add(qq);
      mentions.push(`@{uin:${qq},nick:,who:1}`);
    }
  }
  return mentions;
}

export function renderPublishCaption(
  value: Prisma.JsonValue | null | undefined,
  post: { postId: number; text: string; anonymous: boolean; authorQq: string; omitFixedText?: boolean; summary?: string | null },
) {
  const template = normalizePublishCaptionTemplate(value);
  const omitFixed = Boolean(post.omitFixedText);
  const parts = [];
  if (template.includePostId) {
    parts.push(`#${post.postId}`);
  }
  if (template.includeAuthorMention && !post.anonymous) {
    parts.push(`@{uin:${post.authorQq},nick:,who:1}`);
  }
  // LLM 极短总结：紧跟在 @原作者 之后、固定后缀之前。批量时每条子稿件各自携带。
  const summary = post.summary?.trim();
  if (summary) {
    parts.push(summary);
  }
  // 从稿件正文提取 @QQ 提及，转为 QZone @mention 格式（去重，且跳过已在 includeAuthorMention 中的 QQ）。
  const authorQq = post.anonymous ? null : post.authorQq;
  const qqMentions = extractQZoneMentions(post.text).filter((m) => {
    if (!authorQq || !template.includeAuthorMention) return true;
    return !m.includes(`uin:${authorQq},`);
  });
  if (qqMentions.length > 0) {
    parts.push(...qqMentions);
  }
  // 批量时省略固定前缀 customText（整条说说只在外层加一次）；单稿保持原行为。
  const firstLineParts = omitFixed ? parts : [template.customText?.trim(), ...parts];
  const firstLine = firstLineParts.filter(Boolean).join(" ").trim();
  const lines = firstLine ? [firstLine] : [];
  if (template.includeLinks) {
    lines.push(...extractLinks(post.text));
  }
  // 批量时省略固定后缀 suffixText（整条说说只在外层加一次）。
  if (!omitFixed && template.suffixText?.trim()) {
    lines.push(template.suffixText.trim());
  }
  const body = lines.join("\n").trim();
  // 批量的每稿可变部分允许为空（外层会兜底固定文本/#号）；单稿保持「至少 #号」兜底。
  return omitFixed ? body : body || `#${post.postId}`;
}

/**
 * 批量整条说说级别加固定前缀与后缀（各一次）：
 *   [固定前缀]
 *   <各稿可变部分拼接>
 *   [固定后缀]
 * body 已是 joinBatchCaptions 拼好的各稿可变部分。任一段为空则跳过。
 */
export function wrapBatchCaptionWithFixedText(value: Prisma.JsonValue | null | undefined, body: string): string {
  const template = normalizePublishCaptionTemplate(value);
  const prefix = template.customText?.trim() ?? "";
  const suffix = template.suffixText?.trim() ?? "";
  const lines = [prefix, body.trim(), suffix].filter(Boolean);
  return lines.join("\n").trim();
}

export function buildQZonePostUrl(uin: string, tid: string) {
  return `https://user.qzone.qq.com/${encodeURIComponent(uin)}/mood/${encodeURIComponent(tid)}`;
}

export function renderQqForumThreadTitle(posts: Array<{ postId: number; anonymous?: boolean; authorQq?: string }>) {
  const firstPost = posts[0];
  if (!firstPost) {
    return "稿件";
  }
  if (posts.length > 1) {
    return `#${firstPost.postId} 等 ${posts.length} 条稿件`;
  }
  return [`#${firstPost.postId}`, firstPost.anonymous ? null : firstPost.authorQq?.trim()].filter(Boolean).join(" ");
}

export function renderQqForumCaption(value: Prisma.JsonValue | null | undefined, post: {
  postId: number;
  text: string;
  anonymous: boolean;
  authorQq: string;
  omitFixedText?: boolean;
  summary?: string | null;
}) {
  const template = normalizePublishCaptionTemplate(value);
  const omitFixedText = Boolean(post.omitFixedText);
  // LLM 极短总结：作为正文主体，置于固定文案之后、链接之前。批量时每条子稿件各自携带。
  const summary = post.summary?.trim();
  const lines = [
    omitFixedText ? null : template.customText?.trim(),
    summary ? summary : null,
    ...(template.includeLinks ? extractLinks(post.text) : []),
    omitFixedText ? null : template.suffixText?.trim(),
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n").trim();
}

export function shouldAppendQqForumQZoneLink(value: Prisma.JsonValue | null | undefined) {
  return normalizePublishCaptionTemplate(value).includeQZoneLink;
}

export function getQqForumQZoneLinkBotAccountId(value: Prisma.JsonValue | null | undefined) {
  return normalizePublishCaptionTemplate(value).qzoneLinkBotAccountId?.trim() || null;
}

async function readPostImageKeys(config: CampuxConfig, tenantId: string, attachments: unknown) {
  if (!Array.isArray(attachments)) {
    throw new Error("稿件图片数据格式错误：attachments 不是数组");
  }
  const storage = getStorageDriver(config);
  const keys = attachments.map((attachment) => {
    const key = (attachment as ImagePayload).key?.trim();
    if (!key) {
      throw new Error("稿件图片数据缺少 key 字段");
    }
    assertValidImageKey(key, tenantId);
    return key;
  });
  for (const key of keys) {
    const head = await storage.head(key);
    if (!head || head.size <= 0) {
      throw new Error(`图片 ${key} 不存在或内容为空`);
    }
  }
  return keys;
}

async function resolveQZonePublicationForQqForum(input: { postId: string; batchId: string | null; botAccountId?: string | null }) {
  const attempts = await prisma.publishAttempt.findMany({
    where: {
      ...(input.batchId ? { batchId: input.batchId } : { postId: input.postId, batchId: null }),
      publishTarget: {
        type: "qzone",
        ...(input.botAccountId ? { botAccountId: input.botAccountId } : {}),
      },
    },
    select: {
      status: true,
      nextRunAt: true,
      qzoneTid: true,
      publishTarget: {
        select: {
          id: true,
          botAccount: {
            select: {
              qqUin: true,
            },
          },
        },
      },
    },
    orderBy: {
      publishTargetId: "asc",
    },
  });

  return {
    pending: attempts.some(shouldWaitForQZoneAttempt),
    urls: attempts.flatMap((attempt) => {
      const tid = attempt.status === "succeeded" ? attempt.qzoneTid?.trim() : null;
      return tid ? [buildQZonePostUrl(attempt.publishTarget.botAccount.qqUin.toString(), tid)] : [];
    }),
  };
}

export function shouldWaitForQZoneAttempt(attempt: { status: string; nextRunAt?: Date | null }) {
  return attempt.status === "queued"
    || attempt.status === "running"
    || attempt.status === "waiting_cookies"
    || (attempt.status === "failed" && Boolean(attempt.nextRunAt));
}

function normalizePublishCaptionTemplate(value: Prisma.JsonValue | null | undefined): PublishCaptionTemplate {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return defaultPublishCaptionTemplate();
  }
  const record = value as Record<string, unknown>;
  return {
    customText: typeof record.customText === "string" ? record.customText : "",
    suffixText: typeof record.suffixText === "string" ? record.suffixText : "",
    includePostId: typeof record.includePostId === "boolean" ? record.includePostId : true,
    includeAuthorMention: typeof record.includeAuthorMention === "boolean" ? record.includeAuthorMention : false,
    includeLinks: typeof record.includeLinks === "boolean" ? record.includeLinks : false,
    includeQZoneLink: typeof record.includeQZoneLink === "boolean" ? record.includeQZoneLink : false,
    qzoneLinkBotAccountId: typeof record.qzoneLinkBotAccountId === "string" ? record.qzoneLinkBotAccountId : "",
  };
}

function defaultPublishCaptionTemplate(): Required<PublishCaptionTemplate> {
  return {
    customText: "",
    suffixText: "",
    includePostId: true,
    includeAuthorMention: false,
    includeLinks: false,
    includeQZoneLink: false,
    qzoneLinkBotAccountId: "",
  };
}

function extractLinks(text: string) {
  return text.match(/https?:\/\/[^\s]+/g) ?? [];
}
