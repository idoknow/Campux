import type { FastifyBaseLogger } from "fastify";
import { getQZoneEmotionComments, getQZoneEmotionMetrics, QZoneEmotionMetricsError } from "@campux/integrations";
import type { QZoneComment } from "@campux/integrations";
import { Prisma, JsonNull, supportsAdvisoryLock } from "@campux/db";
import { qzoneCookieDomain } from "../lib/bot-workflows";
import { prisma } from "../lib/prisma";
import { decryptJson } from "../lib/secret-json";
import type { RuntimeJob, RuntimeQueue } from "./queue";
import { isTenantRuntimeActive, tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import { runWithActiveTenantLease } from "../lib/tenant-runtime-lease";

const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
const refreshIntervalMs = 60 * 60 * 1000;
const refreshFreshnessMs = 55 * 60 * 1000;
// 强制刷新绕过新鲜度时效，但仍需原子 claim 防并发重叠（慢响应覆盖新快照）；
// 该窗口仅表示"一次刷新可能在途"的最长时间，也顺带构成手动刷新的频率下限。
const forceRefreshLockMs = 3 * 60 * 1000;
const perBotRequestSpacingMs = 45 * 1000;
const metricRequestReservationPayloadKey = "qzoneMetricRequestReservedAt";

type BotMetricDispatchState = {
  lastStartedAt: number | null;
  nextReservationAt: number;
  nextReflowAt: number;
};

export function registerQZonePostMetricWorker(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  const dispatchStateByBot = new Map<string, BotMetricDispatchState>();
  queue.registerHandler("refreshQZonePostMetric", async (job) => {
    await handleQZonePostMetricRefresh(job, queue, dispatchStateByBot, logger);
  });
}

export function registerQZonePostMetricScheduler({ queue, logger }: { queue: RuntimeQueue; logger: FastifyBaseLogger }) {
  async function scan() {
    const enqueued = await enqueueRecentQZonePostMetricRefreshes(queue, logger);
    logger.info({ count: enqueued }, "qzone post metric refresh scan completed");
  }

  const timer = setInterval(() => {
    void scan().catch((error) => logger.warn({ error }, "qzone post metric refresh scan failed"));
  }, refreshIntervalMs);
  void scan().catch((error) => logger.warn({ error }, "qzone post metric refresh scan failed"));
  return () => clearInterval(timer);
}

async function enqueueRecentQZonePostMetricRefreshes(queue: RuntimeQueue, logger: FastifyBaseLogger) {
  const now = new Date();
  const since = new Date(now.getTime() - sevenDaysMs);
  const freshAfter = new Date(now.getTime() - refreshFreshnessMs);
  const attempts = await prisma.publishAttempt.findMany({
    where: {
      status: "succeeded",
      qzoneTid: {
        not: null,
      },
      updatedAt: {
        gte: since,
      },
      publishTarget: {
        type: "qzone",
        enabled: true,
        botAccount: {
          enabled: true,
        },
      },
      post: {
        status: {
          in: ["published", "pending_recall"],
        },
        tenant: tenantRuntimeRelationFilter,
      },
    },
    include: {
      qzonePostMetrics: true,
      publishTarget: {
        select: {
          botAccountId: true,
        },
      },
    },
    orderBy: {
      updatedAt: "asc",
    },
  });

  const dueAttempts = attempts.filter((attempt) => {
    const metric = attempt.qzonePostMetrics[0] ?? null;
    return !metric?.checkedAt || metric.checkedAt < freshAfter;
  });
  const nextRunByBot = new Map<string, number>();
  let enqueued = 0;
  for (const attempt of dueAttempts) {
    const botAccountId = attempt.publishTarget.botAccountId;
    const nextRun = Math.max(nextRunByBot.get(botAccountId) ?? now.getTime(), now.getTime());
    const queuedJob = queue.enqueueUnique({
      name: "refreshQZonePostMetric",
      tenantId: attempt.tenantId,
      payload: {
        attemptId: attempt.id,
      },
      runAt: new Date(nextRun),
    }, `refreshQZonePostMetric:${attempt.id}`);
    if (queuedJob) {
      nextRunByBot.set(botAccountId, nextRun + perBotRequestSpacingMs);
      enqueued += 1;
    }
  }
  logger.info(
    { candidates: attempts.length, due: dueAttempts.length, enqueued, deduplicated: dueAttempts.length - enqueued },
    "qzone post metric refresh jobs enqueued",
  );
  return enqueued;
}

async function handleQZonePostMetricRefresh(
  job: RuntimeJob,
  queue: RuntimeQueue,
  dispatchStateByBot: Map<string, BotMetricDispatchState>,
  logger: FastifyBaseLogger,
) {
  const attemptId = typeof job.payload.attemptId === "string" ? job.payload.attemptId : "";
  if (!attemptId) {
    throw new Error("qzone metric refresh attempt id missing");
  }

  const attempt = await prisma.publishAttempt.findUnique({
    where: {
      id: attemptId,
    },
    include: {
      qzonePostMetrics: {
        select: { id: true, checkedAt: true },
        take: 1,
      },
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
      post: { select: { tenant: { select: { status: true } } } },
    },
  });

  if (!attempt || attempt.status !== "succeeded" || !attempt.qzoneTid || attempt.post.tenant.status !== "active") {
    logger.info({ attemptId }, "qzone post metric refresh skipped");
    return;
  }

  const qzoneTid = attempt.qzoneTid;
  const botAccountId = attempt.publishTarget.botAccountId;
  const botQqUin = attempt.publishTarget.botAccount.qqUin.toString();
  const session = attempt.publishTarget.botAccount.sessions[0] ?? null;
  if (!session) {
    const failure = await runWithActiveTenantLease(
      prisma,
      attempt.tenantId,
      (transaction) => upsertMetricFailure(
        attempt,
        qzoneTid,
        "没有可用的 QZone 登录态，无法获取单条数据",
        undefined,
        transaction,
      ),
    );
    if (!failure.active) {
      logger.info({ attemptId, botAccountId }, "qzone post metric refresh missing session skipped for inactive tenant");
      return;
    }
    logger.warn({ attemptId, botAccountId }, "qzone post metric refresh missing session");
    return;
  }

  const now = Date.now();
  const dispatchState = dispatchStateByBot.get(botAccountId) ?? {
    lastStartedAt: null,
    nextReservationAt: now,
    nextReflowAt: now,
  };
  dispatchStateByBot.set(botAccountId, dispatchState);
  const payloadReservation = job.payload[metricRequestReservationPayloadKey];
  const reservedAt = typeof payloadReservation === "number" && Number.isFinite(payloadReservation)
    ? payloadReservation
    : null;
  const earliestFromLastRequest = dispatchState.lastStartedAt === null
    ? now
    : dispatchState.lastStartedAt + perBotRequestSpacingMs;

  let nextRequestAt: number | null = null;
  if (reservedAt === null) {
    nextRequestAt = Math.max(now, earliestFromLastRequest, dispatchState.nextReservationAt, dispatchState.nextReflowAt);
    dispatchState.nextReservationAt = nextRequestAt + perBotRequestSpacingMs;
  } else if (reservedAt > now) {
    nextRequestAt = reservedAt;
  } else if (earliestFromLastRequest > now) {
    nextRequestAt = Math.max(earliestFromLastRequest, dispatchState.nextReflowAt);
    dispatchState.nextReflowAt = nextRequestAt + perBotRequestSpacingMs;
    dispatchState.nextReservationAt = Math.max(dispatchState.nextReservationAt, dispatchState.nextReflowAt);
  }

  if (nextRequestAt !== null && nextRequestAt > now) {
    job.payload[metricRequestReservationPayloadKey] = nextRequestAt;
    queue.rescheduleCurrent(job, new Date(nextRequestAt));
    logger.debug({ attemptId, botAccountId, nextRequestAt: new Date(nextRequestAt) }, "qzone post metric refresh deferred for per-bot spacing");
    return;
  }
  delete job.payload[metricRequestReservationPayloadKey];
  // 管理员手动刷新（payload.force）绕过 55 分钟新鲜度时效，但仍走原子 claim：
  // 同一 attempt 的定时刷新/多次强刷可能并发，若不加锁，较慢的响应会用旧数据覆盖新快照。
  // 强刷的 claim 窗口缩短为 forceRefreshLockMs，只用于串行化在途请求。
  const forceRefresh = job.payload.force === true;
  // 认领时刻作为乐观锁基线：刷新成功/失败的最终写入只在 checkedAt 仍是该值时生效。
  const claimedAt = new Date(now);
  const claim = await runWithActiveTenantLease(
    prisma,
    attempt.tenantId,
    (transaction) => claimQZonePostMetricRefresh(
      attempt,
      qzoneTid,
      claimedAt,
      transaction,
      forceRefresh ? forceRefreshLockMs : refreshFreshnessMs,
    ),
  );
  if (!claim.active) {
    logger.info({ attemptId, botAccountId, forceRefresh }, "qzone post metric refresh skipped for inactive tenant");
    return;
  }
  if (!claim.value) {
    if (forceRefresh) {
      const existingCheckedAt = attempt.qzonePostMetrics[0]?.checkedAt ?? null;
      const nextAttemptAt = existingCheckedAt
        ? Math.max(now + 1000, existingCheckedAt.getTime() + forceRefreshLockMs + 1000)
        : now + 5_000;
      queue.rescheduleCurrent(job, new Date(nextAttemptAt));
      logger.info({ attemptId, botAccountId, forceRefresh, nextAttemptAt: new Date(nextAttemptAt) }, "qzone post metric force refresh deferred after refresh claim lost");
      return;
    }
    logger.info({ attemptId, botAccountId, forceRefresh }, "qzone post metric refresh skipped after refresh claim lost");
    return;
  }
  dispatchState.lastStartedAt = now;
  dispatchState.nextReservationAt = Math.max(dispatchState.nextReservationAt, now + perBotRequestSpacingMs);

  try {
    const leased = await runWithActiveTenantLease(prisma, attempt.tenantId, async (transaction) => {
    if (!await isTenantRuntimeActive(transaction, attempt.tenantId)) {
      return;
    }
    const cookies = toCookieRecord(decryptJson(session.cookies));
    const result = await getQZoneEmotionMetrics({
      uin: botQqUin,
      tid: qzoneTid,
      cookies,
      timeoutMs: 10_000,
    });

    // 仅当有评论时再拉评论列表，避免对无评论稿件浪费一次请求（风控）。
    let comments: QZoneComment[] = [];
    if (result.commentCount > 0) {
      await sleep(400 + Math.floor(Math.random() * 600));
      if (!await isTenantRuntimeActive(transaction, attempt.tenantId)) {
        return;
      }
      try {
        const commentResult = await getQZoneEmotionComments({
          uin: botQqUin,
          tid: qzoneTid,
          cookies,
          num: 50,
          timeoutMs: 10_000,
        });
        comments = commentResult.comments;
      } catch (commentError) {
        logger.warn({ commentError, attemptId, qzoneTid }, "qzone post comment fetch failed");
      }
    }
    // 合并本地"已删除"的评论标记：QZone 侧已删的评论不会再出现在新列表里，
    // 但管理员/审核员需要在网页端看到删除痕迹。
    // QZone 删除传播有延迟，新列表可能仍带回同 id 评论：把存储的删除元数据
    // （deleted/deletedAt/deletedBy）叠加到新评论上，不允许新数据抹掉删除痕迹；
    // 未再出现的已删评论原样保留在末尾，且不产生重复条目。
    const previousMetric = await transaction.qZonePostMetric.findUnique({
      where: { publishAttemptId: attempt.id },
      select: { comments: true, qzoneTid: true },
    });
    // 仅同一 QZone 线程才继承已删除标记；重发后的新线程不得带入旧线程的删除留痕。
    const previousComments = previousMetric?.qzoneTid === qzoneTid && Array.isArray(previousMetric.comments)
      ? (previousMetric.comments as Array<Record<string, unknown>>)
      : [];
    const previousDeletedById = new Map(
      previousComments
        .filter((comment) => comment?.deleted === true)
        .map((comment) => [String(comment?.id ?? ""), comment]),
    );
    const commentsJson = toInputJson([
      ...comments.map((fresh) => {
        const storedDeleted = previousDeletedById.get(String(fresh.id));
        if (!storedDeleted) {
          return fresh;
        }
        // JSON 序列化会自动丢弃 undefined，历史数据缺 deletedAt/deletedBy 时保留 deleted 即可。
        return { ...fresh, deleted: true, deletedAt: storedDeleted.deletedAt, deletedBy: storedDeleted.deletedBy };
      }),
      ...previousComments.filter(
        (comment) => comment?.deleted === true && !comments.some((fresh) => String(fresh.id) === String(comment.id)),
      ),
    ]);
    if (!await isTenantRuntimeActive(transaction, attempt.tenantId)) {
      return;
    }

    // 最终写入以认领时的 checkedAt 作为乐观锁（在同一条 UPDATE 的 where 里判断，不能先读后写）：
    // 认领后若该 attempt 被重发，schedulePublishAttemptInTransaction 会把 checkedAt 重置为 null
    // 让新线程立即可刷；此时在途旧线程刷新必须放弃写入，否则旧 qzoneTid 和新 checkedAt 会把
    // 重置覆盖回去，令新线程的刷新被 55 分钟新鲜度窗口推迟。
    const checkedAtValue = new Date(result.verbose.checkedAt ?? new Date().toISOString());
    await writeRefreshedMetric(transaction, attempt, qzoneTid, claimedAt, {
      visitorCount: result.visitorCount,
      likeCount: result.likeCount,
      commentCount: result.commentCount,
      forwardCount: result.forwardCount,
      comments: commentsJson,
      checkedAt: checkedAtValue,
    });
    logger.info({ attemptId, qzoneTid, visitorCount: result.visitorCount, likeCount: result.likeCount, commentCount: result.commentCount }, "qzone post metric refreshed");
    });
    if (!leased.active) {
      return;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "QZone 单条数据获取失败";
    const failure = await runWithActiveTenantLease(prisma, attempt.tenantId, (transaction) => upsertMetricFailure(
      attempt,
      qzoneTid,
      message,
      error instanceof QZoneEmotionMetricsError ? toInputJson(error.verbose) : undefined,
      transaction,
      claimedAt,
    ));
    if (!failure.active) {
      return;
    }
    logger.warn({ error, attemptId, qzoneTid }, "qzone post metric refresh failed");
  }
}

// 在认领/失败写入事务内锁定并校验 attempt 最新状态：重发事务会清空 attempt.qzoneTid 并重置指标
// checkedAt，时序上「重发先于认领」时，仅看 checkedAt 的认领条件（null/过期）会被重置本身满足，
// 旧线程刷新仍能认领走并把旧 tid 写回。谁先提交谁赢：
// - 认领/失败写入先拿到行锁：重发等锁；提交后重置仍会把 checkedAt 置 null，最终写入被 checkedAt
//   乐观锁（见刷新成功/失败写入处）拦下；
// - 重发先提交：这里读到的 qzoneTid 已被清空/不一致，直接放弃。
// SQLite 没有行锁：单写者保证事务串行，事务内读到的即最新状态，跳过 FOR UPDATE。
async function lockAndValidateAttemptForRefresh(
  client: Prisma.TransactionClient | typeof prisma,
  attemptId: string,
  qzoneTid: string,
): Promise<boolean> {
  let current: { qzoneTid: string | null; status: string } | null = null;
  if (supportsAdvisoryLock) {
    const locked = await client.$queryRaw<Array<{ qzoneTid: string | null; status: string }>>`
      SELECT "qzoneTid", "status" FROM "PublishAttempt" WHERE "id" = ${attemptId} FOR UPDATE`;
    current = locked[0] ?? null;
  } else {
    const row = await client.publishAttempt.findUnique({
      where: { id: attemptId },
      select: { qzoneTid: true, status: true },
    });
    current = row ? { qzoneTid: row.qzoneTid, status: row.status } : null;
  }
  return Boolean(current) && current!.status === "succeeded" && current!.qzoneTid === qzoneTid;
}

// 导出供并发时序单测直接驱动（成功写入与重发的串行化契约）。
export async function writeRefreshedMetric(
  client: Prisma.TransactionClient | typeof prisma,
  attempt: {
    id: string;
    tenantId: string;
    postId: string;
    publishTargetId: string;
    publishTarget: { botAccountId: string };
  },
  qzoneTid: string,
  claimedAt: Date,
  data: {
    visitorCount: number | null;
    likeCount: number | null;
    commentCount: number | null;
    forwardCount: number | null;
    comments: Prisma.InputJsonValue;
    checkedAt: Date;
  },
): Promise<boolean> {
  const metricWrite = {
    publishTargetId: attempt.publishTargetId,
    botAccountId: attempt.publishTarget.botAccountId,
    qzoneTid,
    visitorCount: data.visitorCount,
    likeCount: data.likeCount,
    commentCount: data.commentCount,
    forwardCount: data.forwardCount,
    comments: data.comments,
    lastError: null,
    lastVerbose: JsonNull,
  };
  const claimedWrite = await client.qZonePostMetric.updateMany({
    where: { publishAttemptId: attempt.id, checkedAt: claimedAt },
    data: { ...metricWrite, checkedAt: data.checkedAt },
  });
  if (claimedWrite.count === 0) {
    // 行已不存在（认领后又被清理）时按原语义重建；被重置/被并发认领覆盖时放弃写入。
    const stillExisting = await client.qZonePostMetric.findUnique({
      where: { publishAttemptId: attempt.id },
      select: { id: true },
    });
    if (!stillExisting) {
      // 行被清理且重发已完成重置时，不得重建旧线程的指标行：重建会带回旧 tid 和新 checkedAt，
      // 再次推迟新线程刷新。重建前与重发串行化校验 attempt 最新状态。
      if (!(await lockAndValidateAttemptForRefresh(client, attempt.id, qzoneTid))) {
        return false;
      }
      await client.qZonePostMetric.create({
        data: {
          tenantId: attempt.tenantId,
          postId: attempt.postId,
          publishAttemptId: attempt.id,
          ...metricWrite,
          checkedAt: data.checkedAt,
        },
      });
    }
  }
  return true;
}

// 导出供并发时序单测直接驱动（认领与重发的串行化契约）。
export async function claimQZonePostMetricRefresh(
  attempt: {
    id: string;
    tenantId: string;
    postId: string;
    publishTargetId: string;
    publishTarget: { botAccountId: string };
    qzonePostMetrics: Array<{ id: string; checkedAt: Date | null }>;
  },
  qzoneTid: string,
  claimedAt: Date,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  staleWindowMs: number = refreshFreshnessMs,
) {
  const staleBefore = new Date(claimedAt.getTime() - staleWindowMs);
  if (!(await lockAndValidateAttemptForRefresh(client, attempt.id, qzoneTid))) {
    return false;
  }
  const existing = attempt.qzonePostMetrics[0] ?? null;
  if (existing) {
    const claimed = await client.qZonePostMetric.updateMany({
      where: {
        id: existing.id,
        OR: [
          { checkedAt: null },
          { checkedAt: { lt: staleBefore } },
        ],
      },
      data: { checkedAt: claimedAt },
    });
    return claimed.count === 1;
  }

  try {
    await client.qZonePostMetric.create({
      data: {
        tenantId: attempt.tenantId,
        postId: attempt.postId,
        publishAttemptId: attempt.id,
        publishTargetId: attempt.publishTargetId,
        botAccountId: attempt.publishTarget.botAccountId,
        qzoneTid,
        checkedAt: claimedAt,
      },
    });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return false;
    }
    throw error;
  }
}

// 导出供并发时序单测直接驱动（失败写入与重发的串行化契约）。
export async function upsertMetricFailure(
  attempt: {
    id: string;
    tenantId: string;
    postId: string;
    publishTargetId: string;
    publishTarget: { botAccountId: string };
  },
  qzoneTid: string,
  lastError: string,
  verbose?: Prisma.InputJsonValue,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  claimedAt?: Date,
) {
  // 与重发串行化（无登录态路径没有认领基线，必须在写入前校验 attempt 最新状态，
  // 否则重发重置 checkedAt 后这里的失败写入会把 checkedAt 覆盖回去，推迟新线程刷新）。
  if (!(await lockAndValidateAttemptForRefresh(client, attempt.id, qzoneTid))) {
    return;
  }
  const existingMetric = await client.qZonePostMetric.findUnique({
    where: { publishAttemptId: attempt.id },
    select: { qzoneTid: true },
  });
  // 重新发布后 refresh 失败时保留旧线程的快照（旧 tid 仍与当前 attempt 不一致，读取侧会把它过滤掉），
  // 不能把旧线程的计数/评论改挂到新 tid 上，也不在失败时抹掉旧线程的删除留痕。
  if (existingMetric && existingMetric.qzoneTid !== qzoneTid) {
    return;
  }
  // 认领后的失败写入同样以认领时的 checkedAt 作为乐观锁：认领与失败写入之间若发生重发重置，
  // 放弃写入，否则 checkedAt/lastError 同样会把重置覆盖回去，推迟新线程刷新的认领。
  if (existingMetric && claimedAt) {
    await client.qZonePostMetric.updateMany({
      where: { publishAttemptId: attempt.id, checkedAt: claimedAt },
      data: {
        publishTargetId: attempt.publishTargetId,
        botAccountId: attempt.publishTarget.botAccountId,
        qzoneTid,
        lastError,
        lastVerbose: verbose ?? JsonNull,
        checkedAt: new Date(),
      },
    });
    return;
  }
  await client.qZonePostMetric.upsert({
    where: {
      publishAttemptId: attempt.id,
    },
    create: {
      tenantId: attempt.tenantId,
      postId: attempt.postId,
      publishAttemptId: attempt.id,
      publishTargetId: attempt.publishTargetId,
      botAccountId: attempt.publishTarget.botAccountId,
      qzoneTid,
      lastError,
      lastVerbose: verbose ?? JsonNull,
      checkedAt: new Date(),
    },
    update: {
      publishTargetId: attempt.publishTargetId,
      botAccountId: attempt.publishTarget.botAccountId,
      qzoneTid,
      lastError,
      lastVerbose: verbose ?? JsonNull,
      checkedAt: new Date(),
    },
  });
}

function toCookieRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, cookieValue]) => (typeof cookieValue === "string" ? [[name, cookieValue]] : [])),
  );
}

function toInputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
