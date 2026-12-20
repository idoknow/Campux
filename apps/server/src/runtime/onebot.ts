import { Buffer } from "node:buffer";
import type { FastifyBaseLogger } from "fastify";
import type { CampuxConfig } from "@campux/config";
import { AUTO_MODERATION_ACTION_LABELS, POST_REVIEW_ACTION_LABELS, POST_REVIEW_ANALYSIS_STATUS_LABELS, POST_REVIEW_RISK_LABELS, localizePostReviewTerm } from "@campux/domain";
import type { EventBus } from "@campux/plugin";
import { getStorageDriver, QZoneRecallError, setQZoneEmotionPrivate } from "@campux/integrations";
import { Prisma, TransactionIsolationLevel, hashPassword, isTransactionSerializationFailure } from "@campux/db";
import {
  BotWorkflowError,
  OneBotActionTimeoutError,
  OneBotConnectionUnavailableError,
  approveAllPendingPostsViaBot,
  findEnabledBot,
  generateBotPassword,
  qzoneCookieDomain,
  publishTextDirectViaBot,
  refreshQZoneCookiesForBot,
  refreshQZoneCookiesViaBot,
  registerUserViaBot,
  requireBotTenantRole,
  reviewCampaignViaBot,
  reviewGraduationViaBot,
  reviewPostViaBot,
  resetPasswordViaBot,
} from "../lib/bot-workflows";
import { parseFriendListCount } from "../lib/bot-friend-stats";
import { writeAuditLog } from "../lib/audit";
import { decryptJson } from "../lib/secret-json";
import { compressImageBuffer, deleteAttachmentObjects, uploadAttachmentBytes, type PostAttachment } from "../lib/attachments";
import { findActiveBan, hasTenantRole } from "../lib/auth";
import { buildCampuxLoginUrl } from "../lib/campux-login-url";
import { prisma } from "../lib/prisma";
import { extractOneBotImageSegments, extractOneBotMessageSegments, extractOneBotPlainText, findPrivatePostKeywordMatch, isPrivatePostCancelText, isPrivatePostFinishText, isPrivatePostUndoText, matchPrivatePostKeywords, normalizePrivatePostKeywords, parsePrivatePostConfirmText, parsePrivatePostModeText, parsePrivatePostStartText, parsePostRecallOrCancelCommand, type OneBotMessageSegment, type PrivatePostKeywordName } from "../lib/private-posting";
import { analyzePrivatePostSemantics, type PrivatePostSemanticResult } from "../lib/private-posting-ai";
import { assessPostForReview, parsePostReviewAnalysisRecord, type PostReviewAssessment } from "./post-review";
import { readTenantImageCompression, readTenantPendingPostLimit } from "../lib/tenant-metadata";
import { readTenantPluginConfig } from "../lib/tenant-plugin-config";
import { isTenantRuntimeActive, tenantRuntimeRelationFilter } from "../lib/tenant-runtime";
import {
  BOT_OFFLINE_ALERT_GRACE_MS,
  formatBotOfflineDuration,
  shouldCancelBotOfflineAlert,
  shouldSendBotOfflineAlert,
  type BotAlertRule,
} from "../lib/bot-alert-rules";
import { lockActiveTenantRuntime, runWithActiveTenantLease } from "../lib/tenant-runtime-lease";
import { extractDisplayIdFromReviewText, readQuotedReplyPayload, type QuotedReplyPayload } from "./review-reply-resolve";
import {
  findForwardMessageId,
  parsePrivateForwardHeader,
  readForwardNodeIdentity,
  readForwardNodes,
  readMessageSenderQq,
  readSegmentText,
} from "../lib/private-forward-resolve";
import {
  buildImageSourceSizeErrorMessage,
  imageStorageHardMaxBytes,
  imageUploadSourceHardMaxSizeMb,
  readResponseBufferWithLimit,
  resolveImageUploadLimits,
  ResponseBodyTooLargeError,
  validateProcessedImageSize,
} from "../lib/image-upload-policy";
import { detectPostInjection, createAutoBan } from "../lib/sanitize";
import { readTenantAiSettings } from "./ai-settings";
import type { RuntimeQueue } from "./queue";
import { checkAndUpdateQZoneSession } from "../lib/qzone-cookies";
import { executePostRecall, PostRecallExecutionError, PostRecallNoRecordError, PostRecallNotSupportedError } from "../lib/post-recall";
import { isQZoneProtocolAutoRefreshTransientError, QZoneProtocolAutoRefreshCooldownError, QZoneProtocolAutoRefreshTransientError, qzoneProtocolAutoRefreshFailureCooldownMs } from "../lib/qzone-auto-refresh";
import { pollQZoneQrLogin, startQZoneQrLogin } from "../lib/qzone-login";
import { enqueuePublishFanout, requeuePublishFanout, resumePublishAttemptsWaitingForCookies } from "./publishing";
import { addApprovedPostToBatch } from "./publish-batching";
import { readTenantPublishMode } from "../lib/tenant-metadata";
import { selectReviewNotificationBot } from "./notification-routing";
import {
  formatNewPostReviewNotification,
  formatPostCancelled,
  formatRecallRequestNotification,
  formatPostRecalledGroup,
  formatRecallSuccess,
  formatRecallRejectedNotification,
  formatRecallRejected,
  formatRecallFailedNotification,
  formatReviewApproved,
  formatReviewRejected,
  formatPublishSuccess,
  formatPublishSuccessWithTarget,
  formatPublishFailed,
  publishFailedLoginHint,
  formatPublishRetryScheduled,
  formatPublishWaiting,
  publishWaitingResumeHint,
  formatCookiesInvalid,
  formatCookiesAutoRefreshed,
  formatCookiesRefreshed,
  formatCookiesRefreshedInvalid,
  formatCookiesRefreshedUnverified,
  formatSubmissionSuccess,
  formatRegisterAlready,
  formatFirstPrivateMessageRegistrationNotice,
  formatResetPassword,
  formatUndoText,
  formatUndoImages,
  formatQrLoginSuccess,
  formatQrLoginTimeout,
  formatReviewApprovedGroup,
  formatReviewRejectedGroup,
  formatReviewQueueMessages,
  formatRequeue,
  formatPrivatePostModePrompt,
  formatPrivatePostDraftPrompt,
  formatPrivatePostContinuePrompt,
  formatPrivatePostBodyStart,
  formatPrivatePostDraftStarted,
  formatPrivatePostAppendAck,
  formatPrivatePostConfirmAppendAck,
  formatPrivatePostModeSelected,
  formatPrivatePostConfirmPrompt,
  formatPrivatePostCancelled,
  formatPrivateHelp,
  formatPrivateReplySent,
  formatPrivateReplyReceived,
  formatPrivateReplyNoTarget,
  formatFriendCount,
  formatBotPublishSuccess,
  formatBotPublishHelp,
  formatBotRecallSuccess,
  formatBotRecallFailed,
  formatUnbanSuccess,
  formatUnbanNotFound,
  formatBanNotify,
  formatUnbanNotify,
  escapeCqCode,
} from "../lib/bot-messages";
import { buildFriendRequestAutoApprovePlan, buildSetFriendAddRequestParams, type OneBotRequestEvent } from "./onebot-friend-requests";
import { collectOverdueReviewReminders, commitReviewQueueReminderSent, listPendingReviewQueue, releaseReviewQueueReminderClaim, reviewQueueReminderIntervalMs } from "./review-queue";
import { PrivateRegistrationCoordinator } from "./private-registration";
import {
  TenantInteractionGenerationFence,
  type TenantInteractionPermit,
} from "../lib/tenant-interaction-generation";

type OneBotConnection = {
  socket: WebSocketLike;
  botAccountId: string;
  tenantId: string;
  selfId: string | null;
  permit: TenantInteractionPermit;
};

type WebSocketLike = {
  readyState: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close?(code?: number, reason?: string): void;
  on(event: "message", listener: (data: { toString(): string }) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
};

type PendingAction = {
  tenantId: string;
  permit: TenantInteractionPermit;
  connection: OneBotConnection;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: Timer;
};

type QZoneProtocolAutoRefreshFailure = {
  failedAt: number;
  error: string;
};

type OneBotActionResponse = {
  echo?: string;
  status?: string;
  retcode?: number;
  data?: unknown;
  message?: string;
  wording?: string;
};

type PrivatePostHistoryEntry =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "images";
      attachmentCount: number;
      uploadedKeys: string[];
    };

type PrivatePostDraft = {
  tenantId: string;
  text: string;
  anonymous: boolean;
  attachments: PostAttachment[];
  uploadedKeys: string[];
  updatedAt: number;
  history: PrivatePostHistoryEntry[];
  aiIntakeEnabled: boolean;
};

type PrivatePostPendingMode = {
  tenantId: string;
  text: string;
  attachments: PostAttachment[];
  uploadedKeys: string[];
  updatedAt: number;
  history: PrivatePostHistoryEntry[];
  aiIntakeEnabled: boolean;
  submitAfterModeSelection?: boolean;
};

type PrivatePostPendingConfirm = PrivatePostDraft;
type ReviewPublishModeSelection = {
  tenantId: string;
  botQqUin: string;
  operatorQqUin: string;
  groupId: string;
  text: string;
  attachments: PostAttachment[];
  uploadedKeys: string[];
  stylishEnabled: boolean;
  createdAt: number;
};

type PrivateForwardEntry = {
  time: number;
  text: string;
  segments: OneBotMessageSegment[];
};

type PrivateForwardBuffer = {
  tenantId: string;
  botQqUin: string;
  userQqUin: string;
  userNickname: string;
  messages: PrivateForwardEntry[];
  timer: Timer | null;
  /** 转发失败后的重试次数，超过上限才放弃并记 error 日志。 */
  attempts?: number;
};

type PrivatePostAggregateBuffer = {
  tenantId: string;
  bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null; reviewGroupId: string | null; privateForwardGroupId?: string | null; userMessageReply: string | null; userMessageReplyCooldownSeconds: number };
  botQqUin: string;
  userQqUin: string;
  userNickname: string;
  events: OneBotMessageEvent[];
  messages: PrivateForwardEntry[];
  delayMs: number;
  timer: Timer | null;
  typingTimer: Timer | null;
  userTyping: boolean;
};

type OneBotMessageEvent = {
  post_type?: string;
  request_type?: string;
  notice_type?: string;
  sub_type?: string;
  status?: unknown;
  message_type?: "private" | "group";
  self_id?: number | string;
  user_id?: number | string;
  group_id?: number | string;
  flag?: string;
  comment?: string;
  message?: unknown;
  raw_message?: string;
  sender?: {
    nickname?: string;
    card?: string;
  };
  message_id?: number | string;
  // Some OneBot implementations include reply metadata in the message segments
  // but we treat them as part of `message` / `raw_message` as fallback.
};

const PERMANENT_BAN_ENDS_AT = new Date("9999-12-31T23:59:59.999Z");

/** 用户私聊消息的转发目标群；留空（NULL/空串）表示不转发。 */
export function resolvePrivateForwardGroupId(bot: { privateForwardGroupId?: string | null }): string | null {
  const target = bot.privateForwardGroupId?.trim();
  return target ? target : null;
}

export function buildAiReviewForwardNodes(displayId: number, review: NonNullable<ReturnType<typeof parsePostReviewAnalysisRecord>>): Array<{ type: "node"; data: { name: string; nickname: string; uin: string; user_id: string; qq: string; content: OneBotMessageSegment[] } }> {
  const statusLabel = POST_REVIEW_ANALYSIS_STATUS_LABELS[review.status];
  const lines = [`AI 辅助审核 #${displayId}（${review.mode === "assist" ? "仅供参考" : review.mode === "shadow" ? "影子模式 · 仅供对比" : "自动审核"}；不替代人工判断）`, `分析状态：${statusLabel}`];
  if (review.status === "completed" && review.assessment) {
    const a = review.assessment;
    lines.push(
      `风险：${POST_REVIEW_RISK_LABELS[a.riskLevel] ?? a.riskLevel}`,
      `建议：${POST_REVIEW_ACTION_LABELS[a.suggestedAction] ?? a.suggestedAction}`,
      `置信度：${Math.round(a.confidence * 100)}%`,
      `类别：${a.categories.map(localizePostReviewTerm).join("、") || "无"}`,
      `理由：${a.reasons.join("；")}`,
    );
    for (const finding of a.sensitiveFindings) lines.push(`发现：${localizePostReviewTerm(finding.type)} — 相关细节已隐藏，请在受控审核界面查看`);
    if (a.rejectionReason) lines.push(`拒绝理由建议：${a.rejectionReason}`);
  } else lines.push("AI 未能完成分析，请人工审核，不要据此推断稿件安全或违规。");
  if (review.mode === "auto") {
    const autoDecisionLabel = review.autoDecision && Object.hasOwn(AUTO_MODERATION_ACTION_LABELS, review.autoDecision)
      ? AUTO_MODERATION_ACTION_LABELS[review.autoDecision as keyof typeof AUTO_MODERATION_ACTION_LABELS]
      : "转人工审核";
    lines.push(`自动决定：${autoDecisionLabel}`, `决定说明：${review.autoDecisionReason ?? "请以人工审核为准"}`);
  }
  const text = lines.join("\n");
  return [{ type: "node", data: { name: "Campux AI 审核助手", nickname: "Campux AI 审核助手", uin: "0", user_id: "0", qq: "0", content: [{ type: "text", data: { text } }] } }];
}

/**
 * 构造合并转发的消息节点。发送者身份三套字段全带：NapCat/SnowLuma 读
 * user_id/qq/nickname，go-cqhttp/Lagrange 读 uin/name。只给 uin/name 时
 * 协议端取不到昵称，整条聊天记录会退化成墙号自己发的（用户看到的「转发给自己」）。
 */
export function buildForwardNodes(
  user: { qqUin: string; nickname: string },
  entries: PrivateForwardEntry[],
  options: { degradeUnsupported?: boolean } = {},
) {
  return entries.map((entry) => {
    const rawSegments = entry.segments.length > 0
      ? entry.segments
      : [{ type: "text", data: { text: entry.text } }];
    return {
      type: "node" as const,
      data: {
        name: user.nickname,
        nickname: user.nickname,
        uin: user.qqUin,
        user_id: user.qqUin,
        qq: user.qqUin,
        // time 在各端类型不一致（OneBot 规范是数字、NapCat 声明字符串），且都属可选，
        // 省略它避免个别实现因类型不符拒收整条合并转发。
        content: sanitizeForwardSegments(rawSegments, options),
      },
    };
  });
}

/**
 * 合并转发失败是否属于「确定没发出去」：只有协议端明确回错才算。
 * 超时 / 连接断开都是「可能已送达」，重发会让群里收到重复的聊天记录。
 */
export function isDefinitiveForwardRejection(error: unknown): boolean {
  if (!(error instanceof BotWorkflowError)) return false;
  if (error instanceof OneBotActionTimeoutError) return false;
  if (error instanceof OneBotConnectionUnavailableError) return false;
  return true;
}

/**
 * 降级成普通群消息时用的段净化：私聊里的 at / reply 在群聊里不能原样发
 * （at 会真的 @ 到群成员、reply 指向私聊和不存在的消息），统一换成文本。
 */
export function sanitizeSegmentsForGroupSend(segments: OneBotMessageSegment[]): OneBotMessageSegment[] {
  const normalized = segments.flatMap((segment): OneBotMessageSegment[] => {
    const data = segment.data ?? {};
    if (segment.type === "at") {
      const label = String(data.card ?? data.name ?? data.qq ?? "").trim();
      return [{ type: "text", data: { text: label ? `@${label}` : "@某人" } }];
    }
    if (segment.type === "reply") {
      return [{ type: "text", data: { text: "[引用消息]" } }];
    }
    if (segment.type === "node") {
      return [{ type: "text", data: { text: "[聊天记录]" } }];
    }
    return [segment];
  });
  return sanitizeForwardSegments(normalized);
}

/**
 * 清理合并转发节点里 QQ 显示不出来的段。
 * 默认只处理商城表情 / 超级表情 / markdown / 空图片，其余（图片、视频、分享卡片、名片、
 * 文件、语音、链接）原样透传，保证「原样转发」。
 * `degradeUnsupported` 用于协议端明确拒收后的第二次尝试：把语音/文件/嵌套聊天记录
 * 这类跨会话不支持的元素换成文本，尽量把整轮消息送出去。
 */
export function sanitizeForwardSegments(
  segments: OneBotMessageSegment[],
  options: { degradeUnsupported?: boolean } = {},
): OneBotMessageSegment[] {
  return segments.flatMap((segment): OneBotMessageSegment[] => {
    const type = segment.type ?? "";
    const data = segment.data ?? {};
    const asText = (text: string): OneBotMessageSegment[] => [{ type: "text", data: { text } }];
    switch (type) {
      case "mface":
        return asText(`[${String(data.summary ?? "超级表情")}]`);
      case "markdown":
        return asText("[Markdown消息]");
      case "image": {
        if (String(data.file ?? "") === "marketface") {
          return asText(`[${String(data.summary ?? "商城表情")}]`);
        }
        if (!data.file && !data.url && !data.path) {
          return asText("[图片]");
        }
        return [segment];
      }
      case "record":
      case "ptt":
        return options.degradeUnsupported ? asText("[语音]") : [segment];
      case "file":
        return options.degradeUnsupported
          ? asText(`[文件] ${String(data.name ?? data.file ?? "").trim()}`.replace(/\s+$/, ""))
          : [segment];
      case "forward":
        return options.degradeUnsupported ? asText("[聊天记录]") : [segment];
      default:
        return [segment];
    }
  });
}

/** 审核群指令依赖的租户插件开关。 */
export type ReviewPluginFlags = {
  graduation: boolean;
  campaigns: boolean;
};

type TenantPluginConfig = Awaited<ReturnType<typeof readTenantPluginConfig>>;

export function toReviewPluginFlags(config: Pick<TenantPluginConfig, "graduation" | "campaigns">): ReviewPluginFlags {
  return { graduation: config.graduation.enabled, campaigns: config.campaigns.enabled };
}

/**
 * Bot 多彩消息的租户配置快照：开关 + 按消息类型取管理员自定义语句。
 * 语句随快照一起传递，不再写模块级全局——同一进程里多个租户的消息并发格式化时，
 * 全局表会被相邻租户的读取覆盖，导致串用他人语句。
 */
export type BotStylishSection = {
  enabled: boolean;
  messages: (type: string) => string[] | undefined;
};

const disabledBotStylishSection: BotStylishSection = { enabled: false, messages: () => undefined };

/**
 * 从租户插件配置里取出多彩消息快照。
 * 同步调用，便于与 readTenantPluginConfig 共用同一次读取。
 */
function readBotStylishSection(config: TenantPluginConfig): BotStylishSection {
  const pool: Record<string, string[]> = {};
  for (const entry of config.botStylishMessages.messageTypes) {
    if (entry.enabled && entry.messages.length > 0) {
      pool[entry.type] = entry.messages;
    }
  }
  return {
    enabled: config.botStylishMessages.enabled,
    messages: (type) => pool[type],
  };
}

/**
 * 审核群帮助文本。核心指令恒定，插件指令只在对应插件启用时展示，
 * 避免墙里没开插件却把 #毕业通过 / #投票通过 列在帮助里。
 * `includePrivateReply`：只有当前群承担私聊转发（即转发的目标群就是本群）时才列出 #回复。
 */
export function buildReviewHelp(
  flags: ReviewPluginFlags | null,
  options: { includePrivateReply?: boolean } = {},
): string {
  return [
    "审核命令：",
    "#帮助 （查看这份说明，直接发「帮助」或 help 也行）",
    "#通过 <稿件id>",
    "#全部通过",
    "#审核队列",
    "#拒绝 <理由> <稿件id>",
    "#重发 <稿件id>",
    ...(options.includePrivateReply === false ? [] : ["#回复 <内容> （引用转发私信后使用）"]),
    "#发布 <内容> （可附带图片，选择直接发布或以墙的身份投稿发布）",
    "#撤回 [tid] （回复 #发布 成功消息可撤回刚发布的说说）",
    "#撤回通过 <稿件id> （同意作者的撤回申请）",
    "#撤回拒绝 <理由> <稿件id> （拒绝撤回申请）",
    "#封禁 <QQ号> <理由> 或 ban <QQ号> <理由>",
    "#解封 <QQ号> 或 unban <QQ号>",
    ...(flags?.graduation ? ["#毕业通过 <毕业去向编号>", "#毕业拒绝 <理由> <毕业去向编号>"] : []),
    ...(flags?.campaigns ? ["#投票通过 <竞选编号>", "#投票拒绝 <理由> <竞选编号>"] : []),
    "#好友数",
    "#登录 或 #刷新qzone cookies",
    "#扫码登录",
  ].join("\n");
}

/**
 * 审核群指令 → 所属预设插件。预设插件只在网页路由与前端做了开关检查，
 * 指令层必须同样拦截，否则插件关闭后仍能从群里处理对应记录（网页端同一操作是 403）。
 */
const reviewPluginCommandOwners = new Map<string, { plugin: keyof ReviewPluginFlags; label: string }>([
  ["毕业通过", { plugin: "graduation", label: "毕业去向" }],
  ["毕业拒绝", { plugin: "graduation", label: "毕业去向" }],
  ["投票通过", { plugin: "campaigns", label: "投票竞选" }],
  ["投票拒绝", { plugin: "campaigns", label: "投票竞选" }],
]);

/**
 * 插件未启用时返回给审核群的提示；核心指令返回 null。
 * flags 为 null 表示配置读取失败：保持失败关闭，但给出可区分的原因。
 */
export function resolveReviewPluginCommandBlock(commandName: string, flags: ReviewPluginFlags | null): string | null {
  const owner = reviewPluginCommandOwners.get(commandName);
  if (!owner) {
    return null;
  }
  if (!flags) {
    return `暂时无法读取本墙的插件配置，${commandName} 指令未执行，请稍后重试。`;
  }
  if (flags[owner.plugin]) {
    return null;
  }
  return `本墙未开启「${owner.label}」插件，${commandName} 指令暂不可用；请在 管理 → 插件 中启用后重试。`;
}

/** 去掉管理员自定义提示里已经不属于本群的 #回复 行。 */
export function stripPrivateReplyHelpLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#回复"))
    .join("\n")
    .trim();
}

/** 与 BotAccount.reviewGroupMessageReply 的数据库默认值一致，用于识别「管理员没有改过」的默认文本。 */
const defaultReviewGroupMessageReply = "审核命令：\n#通过 <稿件id>\n#拒绝 <理由> <稿件id>\n#重发 <稿件id>\n#登录 或 #刷新qzone cookies\n#扫码登录";

function readRecallReason(comment: string | undefined): string | null {
  const prefix = "用户申请撤回：";
  if (!comment?.startsWith(prefix)) {
    return null;
  }
  return comment.slice(prefix.length).trim() || null;
}

/**
 * 清洗「#撤回 <tid>」参数：接受完整裸 tid 或 `tid:`/`tid：` 前缀形式（容忍冒号后空白），
 * 首尾包裹的括号、标点会被剥除后再整体校验，其他输入返回 null。
 * 注意：字符类用 \uXXXX 转义而非字面 CJK 字符——bun(JSC) 对类内 `\】` 这类
 * identity escape 解析有误，实测双重失败：被转义字符本身不再匹配（首尾标点剥不干净、
 * 合法 tid 被拒），且会让无关字符（如数字）错误落入字符类。node(V8) 行为正常。
 */
export function sanitizeQZoneTid(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw
    .trim()
    .replace(/^[(\uFF08\[\{\u3010\u300C\u300E\u300A<\uFF1C]+/, "")
    .replace(/[)\uFF09\]\}\u3011\u300D\u300F\u300B>\uFF1E.,\uFF0C\u3001\u3002;\uFF1B!\uFF01?\uFF1F]+$/, "");
  const prefixed = trimmed.match(/^tid[:：]\s*([A-Za-z0-9_-]+)$/i);
  const bare = trimmed.match(/^([A-Za-z0-9_-]+)$/);
  const value = prefixed?.[1] ?? bare?.[1] ?? null;
  return value && !/^tid$/i.test(value) ? value : null;
}

/** 从 bot 消息文本中提取 `(tid:xxx)` 形式的 qzoneTid（发布成功消息），解析不出返回 null。 */
export function extractQZoneTidFromMessageText(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const match = text.match(/tid[:：]([A-Za-z0-9_-]+)/);
  return match ? (match[1] ?? null) : null;
}

/**
 * Classify a OneBot connection liveness probe.
 *
 * `stale` means the socket is no longer the registered connection: a reconnect
 * replaced it, or its own close handler already ran. That is a per-socket
 * condition and MUST NOT tear the tenant down — doing so also kills the fresh
 * connection and permanently deactivates the interaction fence, after which
 * every reconnect is rejected with `tenant inactive` until an operator pauses
 * and resumes the tenant.
 */
export type ConnectionLiveness = "ok" | "stale" | "tenant-gone";

export function classifyConnectionLiveness(input: {
  present: boolean;
  fenceCurrent: boolean;
  tenantActive: boolean;
}): ConnectionLiveness {
  if (!input.present) return "stale";
  if (!input.fenceCurrent || !input.tenantActive) return "tenant-gone";
  return "ok";
}

export class OneBotRuntime {
  private readonly interactionFence = new TenantInteractionGenerationFence();
  private readonly connections = new Set<OneBotConnection>();
  private readonly pendingActions = new Map<string, PendingAction>();
  private readonly privateAutoReplyAt = new Map<string, number>();
  private readonly privateForwardBuffers = new Map<string, PrivateForwardBuffer>();
  /** 正在发送中的转发任务，close() 时要等它们结束，否则缓冲已出队、消息会丢。 */
  private readonly privateForwardFlushes = new Map<string, Promise<void>>();
  private closing = false;
  private readonly privatePostAggregateBuffers = new Map<string, PrivatePostAggregateBuffer>();
  private readonly privatePostPendingModes = new Map<string, PrivatePostPendingMode>();
  private readonly privatePostPendingConfirms = new Map<string, PrivatePostPendingConfirm>();
  /** 确认阶段已合并的消息 id：OneBot 重投同一条消息时不重复追加正文/图片。 */
  private readonly privatePostAppendedMessageIds = new Map<string, Set<string>>();
  /** 同一份草稿的写操作（提交/追加/取消）串行执行，避免确认与补内容交错时互相覆盖。 */
  private readonly privatePostLocks = new Map<string, Promise<void>>();
  private readonly privatePostDrafts = new Map<string, PrivatePostDraft>();
  private readonly reviewPublishModeSelections = new Map<string, ReviewPublishModeSelection>();
  private readonly privateRegistrationCoordinator = new PrivateRegistrationCoordinator<{
    registration: Awaited<ReturnType<typeof registerUserViaBot>>;
    createdAccess: boolean;
    noticeSent: boolean;
  }>();
  private readonly privatePasswordResetCoordinator = new PrivateRegistrationCoordinator<Awaited<ReturnType<typeof resetPasswordViaBot>>>();
  private readonly pendingFriendRequestFlags = new Set<string>();
  private readonly pendingFriendRequestTimers = new Map<string, { tenantId: string; timer: Timer }>();
  private readonly privateForwardMsgIdMap = new Map<string, { tenantId: string; userQqUin: string; userNickname: string; botQqUin: string }>();
  private static readonly MAX_FORWARD_MSG_ID_MAP_SIZE = 500;
  private readonly qzoneProtocolAutoRefreshFailures = new Map<string, QZoneProtocolAutoRefreshFailure>();
  private readonly qzoneProtocolAutoRefreshInFlight = new Map<string, Promise<{ cookieNames: string[]; session: { id: string } }>>();
  /**
   * Bot 掉线通知：宽限期内重连就不发信，宽限到期仍离线才发（按 botAccountId 记）。
   * 前提是单实例部署——在线状态只在进程内，跨实例需要外部共享状态才有意义。
   */
  private readonly botOfflineAlertTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly botOfflineSince = new Map<string, number>();
  private readonly botOfflineAlertSentAt = new Map<string, number>();
  private readonly reviewQueueReminderTimer: Timer | null;
  private reviewQueueReminderRunning = false;

  constructor(
    private readonly queue: RuntimeQueue,
    private readonly logger: FastifyBaseLogger,
    private readonly config?: CampuxConfig,
    private readonly pluginEvents?: EventBus,
  ) {
    this.reviewQueueReminderTimer = process.env.NODE_ENV === "test"
      ? null
      : setInterval(() => {
          this.runReviewQueueReminderScan().catch((error) => {
            this.logger.warn({ error }, "review queue reminder scan failed");
          });
        }, reviewQueueReminderIntervalMs);
  }

  /**
   * 读取 tenant 的 Bot 多彩消息配置快照（开关 + 自定义语句）。
   * 读取失败按「关闭」处理。
   */
  private async resolveBotStylish(tenantId: string): Promise<BotStylishSection> {
    try {
      return readBotStylishSection(await readTenantPluginConfig(prisma, tenantId));
    } catch {
      return disabledBotStylishSection;
    }
  }

  /**
   * 多彩消息唯一开关 = 插件配置里的 enabled（插件配置页是唯一管理入口）。
   */
  private async resolveStylishEnabled(tenantId: string): Promise<boolean> {
    return (await this.resolveBotStylish(tenantId)).enabled;
  }

  /** 读取租户插件配置；失败时记录日志并返回 null（调用方据此失败关闭）。 */
  private async readPluginConfigSafe(tenantId: string): Promise<TenantPluginConfig | null> {
    try {
      return await readTenantPluginConfig(prisma, tenantId);
    } catch (error) {
      this.logger.warn({ error, tenantId }, "failed to read tenant plugin config for review commands");
      return null;
    }
  }

  /** 审核群指令依赖的插件开关；配置读取失败返回 null，与「插件关闭」区分开。 */
  private async resolveReviewPluginFlags(tenantId: string): Promise<ReviewPluginFlags | null> {
    const config = await this.readPluginConfigSafe(tenantId);
    return config ? toReviewPluginFlags(config) : null;
  }

  async close() {
    // 先把缓冲里的私聊尽量转出去，再停心跳/拒绝挂起动作（滚动重启不丢消息）
    this.closing = true;
    await this.drainPrivateForwardBuffers();
    for (const [key, buffer] of Array.from(this.privateForwardBuffers)) {
      if (buffer.timer) clearTimeout(buffer.timer);
      this.privateForwardBuffers.delete(key);
    }
    // 主动关停不是故障，清掉待发的掉线通知，避免重启时误发邮件。
    for (const timer of this.botOfflineAlertTimers.values()) {
      clearTimeout(timer);
    }
    this.botOfflineAlertTimers.clear();
    this.botOfflineSince.clear();
    if (this.reviewQueueReminderTimer) {
      clearInterval(this.reviewQueueReminderTimer);
    }
    for (const { timer } of this.pendingFriendRequestTimers.values()) clearTimeout(timer);
    this.pendingFriendRequestTimers.clear();
    for (const [echo, pending] of this.pendingActions) {
      clearTimeout(pending.timer);
      pending.reject(new BotWorkflowError("OneBot 运行时已关闭", 503));
      this.pendingActions.delete(echo);
    }
  }

  /**
   * 进程关闭前把缓冲里的私聊全部发一次；同时等待已经开始发送（已出队）的任务，
   * 否则 close() 之后这些消息会随挂起动作一起被拒绝。失败只记日志，不阻断关闭。
   */
  async drainPrivateForwardBuffers() {
    for (let round = 0; round < 3; round += 1) {
      const keys = Array.from(this.privateForwardBuffers.keys());
      const tasks = [
        ...keys.map((key) => this.flushPrivateForwardBuffer(key).catch(() => undefined)),
        ...Array.from(this.privateForwardFlushes.values()),
      ];
      if (tasks.length === 0) return;
      await Promise.allSettled(tasks);
      if (this.privateForwardBuffers.size === 0 && this.privateForwardFlushes.size === 0) return;
    }
  }

  async disconnectTenant(tenantId: string) {
    // 先把该墙还在缓冲里的私聊发出去，再退栅栏/关连接——断开之后 callAction 必然失败
    const pendingKeys = Array.from(this.privateForwardBuffers.entries())
      .filter(([, buffer]) => buffer.tenantId === tenantId)
      .map(([key]) => key);
    for (const key of pendingKeys) {
      const buffer = this.privateForwardBuffers.get(key);
      if (buffer?.timer) clearTimeout(buffer.timer);
    }
    if (pendingKeys.length > 0) {
      await Promise.all(pendingKeys.map((key) => this.flushPrivateForwardBuffer(key).catch(() => undefined)));
    }
    this.interactionFence.deactivate(tenantId);
    for (const connection of Array.from(this.connections)) {
      if (connection.tenantId !== tenantId) {
        continue;
      }
      connection.socket.close?.(1008, "tenant inactive");
      this.connections.delete(connection);
    }
    for (const [key, buffer] of Array.from(this.privateForwardBuffers)) {
      if (buffer.tenantId === tenantId) {
        if (buffer.timer) clearTimeout(buffer.timer);
        this.privateForwardBuffers.delete(key);
      }
    }
    for (const [key, mapping] of this.privateForwardMsgIdMap) {
      if (mapping.tenantId === tenantId) this.privateForwardMsgIdMap.delete(key);
    }
    for (const [key, buffer] of this.privatePostAggregateBuffers) {
      if (buffer.tenantId === tenantId) {
        if (buffer.timer) clearTimeout(buffer.timer);
        if (buffer.typingTimer) clearTimeout(buffer.typingTimer);
        this.privatePostAggregateBuffers.delete(key);
      }
    }
    const clearedPostKeys = new Set<string>();
    for (const stateMap of [this.privatePostPendingModes, this.privatePostPendingConfirms, this.privatePostDrafts]) {
      for (const [key, state] of stateMap) {
        if (state.tenantId === tenantId) {
          stateMap.delete(key);
          clearedPostKeys.add(key);
        }
      }
    }
    // 草稿键是 `botQqUin:userQqUin`，只能按被清掉的键回收去重表与写锁。
    for (const key of clearedPostKeys) {
      this.privatePostAppendedMessageIds.delete(key);
      this.privatePostLocks.delete(key);
    }
    for (const [flag, pending] of this.pendingFriendRequestTimers) {
      if (pending.tenantId === tenantId) {
        clearTimeout(pending.timer);
        this.pendingFriendRequestTimers.delete(flag);
        this.pendingFriendRequestFlags.delete(flag);
      }
    }
    for (const [echo, pending] of this.pendingActions) {
      if (pending.tenantId === tenantId) {
        clearTimeout(pending.timer);
        this.pendingActions.delete(echo);
        pending.reject(new BotWorkflowError("校园墙已暂停或归档", 409));
      }
    }
  }

  activateTenant(tenantId: string) {
    this.interactionFence.activate(tenantId);
  }

  async handleConnection(socket: WebSocketLike, request: { headers: Record<string, string | string[] | undefined>; url?: string }) {
    const auth = await this.authenticateConnection(request);
    if (!auth) {
      socket.close?.(1008, "invalid onebot token");
      this.logger.warn("onebot websocket rejected");
      return;
    }
    const permit = this.interactionFence.snapshot(auth.tenantId);
    if (!this.interactionFence.isCurrent(permit)) {
      socket.close?.(1008, "tenant inactive");
      return;
    }
    const connection: OneBotConnection = {
      socket,
      botAccountId: auth.id,
      tenantId: auth.tenantId,
      selfId: auth.qqUin.toString(),
      permit,
    };
    this.connections.add(connection);
    // 连接回来就撤销待发的掉线通知：宽限期内重连属于正常抖动。
    this.clearBotOfflineAlert(connection.botAccountId);
    this.markBotSeen(connection).catch((error) => this.logger.warn({ error, selfId: connection.selfId }, "failed to mark onebot bot seen"));

    socket.on("message", (data) => {
      this.handleSocketMessage(connection, data.toString()).catch((error) => {
        this.logger.error({ error }, "onebot message handling failed");
      });
    });
    socket.on("close", () => {
      this.connections.delete(connection);
      this.scheduleBotOfflineAlert(connection);
      for (const [echo, pending] of this.pendingActions) {
        if (pending.connection !== connection) continue;
        clearTimeout(pending.timer);
        this.pendingActions.delete(echo);
        pending.reject(new OneBotConnectionUnavailableError("OneBot 连接已断开"));
      }
    });
    socket.on("error", (error) => {
      this.logger.warn({ error }, "onebot websocket error");
    });

    this.logger.info({ botAccountId: connection.botAccountId, tenantId: connection.tenantId, selfId: connection.selfId }, "onebot websocket connected");
  }

  /** 连接恢复时撤销待发的掉线通知（宽限期内重连属于正常抖动）。 */
  private clearBotOfflineAlert(botAccountId: string) {
    const timer = this.botOfflineAlertTimers.get(botAccountId);
    if (timer) {
      clearTimeout(timer);
      this.botOfflineAlertTimers.delete(botAccountId);
    }
    this.botOfflineSince.delete(botAccountId);
  }

  /**
   * 连接断开后不立刻发信：NapCat 常规重连在秒级，直接发会变成抖动刷屏。
   * 宽限期到期仍没有该 bot 的新连接，才真正走通知判定。
   */
  /** 此刻是否仍处于「本轮离线」状态：进程未关停、没有任何活跃连接、离线起点没被刷新。 */
  private isBotOfflineAlertValid(botAccountId: string, offlineSince: number): boolean {
    return !shouldCancelBotOfflineAlert({
      closing: this.closing,
      activeConnections: Array.from(this.connections).filter((item) => item.botAccountId === botAccountId).length,
      currentOfflineSince: this.botOfflineSince.get(botAccountId),
      expectedOfflineSince: offlineSince,
    });
  }

  private scheduleBotOfflineAlert(connection: OneBotConnection) {
    if (this.closing) {
      return;
    }
    if (this.botOfflineAlertTimers.has(connection.botAccountId)) {
      return;
    }
    // 旧连接的 close 可能晚于新连接建立：此时 bot 其实在线，不该起计时。
    if (Array.from(this.connections).some((item) => item.botAccountId === connection.botAccountId)) {
      return;
    }
    const offlineSince = Date.now();
    this.botOfflineSince.set(connection.botAccountId, offlineSince);
    const timer = setTimeout(() => {
      this.botOfflineAlertTimers.delete(connection.botAccountId);
      void this.dispatchBotOfflineAlert({
        botAccountId: connection.botAccountId,
        tenantId: connection.tenantId,
        selfId: connection.selfId,
        offlineSince,
      }).catch((error) => {
        this.logger.warn({ error, botAccountId: connection.botAccountId }, "failed to dispatch bot offline alert");
      });
    }, BOT_OFFLINE_ALERT_GRACE_MS);
    // 常驻进程里这个定时器不该单独撑住事件循环。
    timer.unref?.();
    this.botOfflineAlertTimers.set(connection.botAccountId, timer);
  }

  private async dispatchBotOfflineAlert(input: {
    botAccountId: string;
    tenantId: string;
    selfId: string | null;
    offlineSince: number;
  }) {
    if (!this.isBotOfflineAlertValid(input.botAccountId, input.offlineSince)) {
      return;
    }
    const bot = await prisma.botAccount.findUnique({
      where: { id: input.botAccountId },
      select: { id: true, tenantId: true, displayName: true, qqUin: true, enabled: true },
    });
    // 绑定被删除或已被管理员停用的 bot，断开是预期状态，不该告警。
    if (!bot || !bot.enabled) {
      return;
    }
    // 暂停 / 归档的墙本来就不允许建立连接，断开同样属预期。
    if (!(await isTenantRuntimeActive(prisma, bot.tenantId))) {
      return;
    }
    const pluginConfig = await readTenantPluginConfig(prisma, bot.tenantId);
    const alertConfig = pluginConfig.botAlert;
    // 读库/读配置期间可能已重连，或进程开始关停：发信前再确认一次，别给已恢复的 bot 报警。
    if (!this.isBotOfflineAlertValid(input.botAccountId, input.offlineSince)) {
      return;
    }
    const now = Date.now();
    const shouldAlert = shouldSendBotOfflineAlert({
      pluginEnabled: alertConfig.enabled,
      notifyOnDisconnect: alertConfig.notifyOnDisconnect,
      hasRecipients: alertConfig.toEmails.length > 0,
      stillConnected: false,
      now,
      lastAlertAt: this.botOfflineAlertSentAt.get(bot.id) ?? null,
    });
    if (!shouldAlert) {
      return;
    }
    // 先占冷却再发信：否则并发派发（两条连接先后断开）会同时通过检查，各发一封。
    this.botOfflineAlertSentAt.set(bot.id, now);
    const offlineFor = formatBotOfflineDuration(now - input.offlineSince);
    const sent = await this.sendBotAlertEmail(
      bot,
      "Bot 连接断开",
      `已断开 ${offlineFor} 且没有重连（QQ ${bot.qqUin.toString()}，会话 ${input.selfId ?? "未知"}）`,
      "disconnect",
      "请检查该墙号的 NapCat / QQ 进程是否存活、能否访问 Campux 服务（反向 WS 出站），恢复后无需重新扫码。",
      // 最后一次复核放在真正发信前：sendBotAlertEmail 内部还有动态导入与配置读取。
      () => this.isBotOfflineAlertValid(input.botAccountId, input.offlineSince),
    );
    if (!sent) {
      // 发送失败不占冷却，下一次断开会重试。
      this.botOfflineAlertSentAt.delete(bot.id);
    }
  }

  async notifyNewPost(postId: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        author: true,
        tenant: true,
        logs: {
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { comment: true },
        },
      },
    });
    if (!post) {
      return;
    }

    const bot = await this.findTenantReviewNotificationBot(post.tenantId);
    if (!bot?.reviewGroupId) {
      return;
    }

    const attachments = Array.isArray(post.attachments) ? post.attachments : [];
    const imageCount = attachments.filter((a: any) => a.kind === "image").length;
    const channel = post.logs?.some((log) => log.comment.includes("私聊")) ? "private" : "web";
    const lines = formatNewPostReviewNotification(
      post.tenant.name,
      post.displayId,
      post.author.displayName ?? "未命名",
      post.anonymous,
      post.author.qqUin,
      post.text,
      imageCount,
      channel,
    );
    const attachmentSegments = await this.loadPostAttachmentSegments(post.attachments);
    const message =
      attachmentSegments.length > 0
        ? [
            {
              type: "text",
              data: {
                text: lines.join("\n"),
              },
            },
            ...attachmentSegments,
          ]
        : lines.join("\n");

    await this.sendBotReviewGroupMessage(bot, message, "failed to notify review group");
  }

  async notifyAiReviewAssistance(postId: string) {
    const post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true, tenantId: true, displayId: true } });
    if (!post) return;
    const bot = await this.findTenantReviewNotificationBot(post.tenantId);
    if (!bot?.reviewGroupId) return;
    void (async () => {
      try {
        const record = await prisma.postAiAnalysis.findFirst({
          where: { tenantId: post.tenantId, postId: post.id, mode: { in: ["assist", "auto"] } }, orderBy: [{ version: "desc" }],
          select: { id: true, mode: true, status: true, riskLevel: true, confidence: true, categories: true, sensitiveFindings: true, suggestedAction: true, reasons: true, maskedText: true, rewrittenText: true, rejectionReason: true, autoDecision: true, autoDecisionReason: true },
        });
        if (!record || (record.mode !== "assist" && record.mode !== "auto")) return;
        const review = parsePostReviewAnalysisRecord(record);
        if (!review) return;
        await this.callAction(bot.qqUin.toString(), "send_group_forward_msg", { group_id: Number(bot.reviewGroupId), messages: buildAiReviewForwardNodes(post.displayId, review) });
      } catch (error) {
        this.logger.warn({ error, postId, botQqUin: bot.qqUin.toString(), groupId: bot.reviewGroupId }, "failed to send AI review assistance forward");
      }
    })();
  }

  async notifyPostCancelled(postId: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        tenant: true,
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    await this.sendTenantReviewNotification(post.tenantId, formatPostCancelled(post.displayId, stylishEnabled));
  }

  async notifyPostRecallRequested(postId: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        author: true,
        logs: {
          where: {
            oldStatus: "published",
            newStatus: "pending_recall",
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 1,
        },
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    const message = formatRecallRequestNotification(
      post.displayId,
      post.author.displayName ?? "未命名用户",
      post.author.qqUin,
      readRecallReason(post.logs[0]?.comment) ?? "未填写",
      stylishEnabled,
    );
    await this.sendTenantReviewNotification(post.tenantId, message);
  }

  async notifyPostRecalled(postId: string, targetCount: number, opts?: { skipAuthor?: boolean; skipGroup?: boolean }) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        author: true,
      },
    });
    if (!post) {
      return;
    }
    const botStylish = await this.resolveBotStylish(post.tenantId);
    const stylishEnabled = botStylish.enabled;
    const groupSuffix = opts?.skipAuthor ? "\n（静默撤回，未通知作者）" : "";
    if (!opts?.skipGroup) {
      await this.sendTenantReviewNotification(post.tenantId, formatPostRecalledGroup(post.displayId, targetCount, stylishEnabled) + groupSuffix);
    }

    if (opts?.skipAuthor) {
      return;
    }

    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId: post.tenantId,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    for (const bot of bots) {
      await this.sendPrivateMessage(bot.qqUin.toString(), post.author.qqUin, formatRecallSuccess(post.displayId, stylishEnabled, botStylish.messages("recallSuccess"))).catch((error) => {
        this.logger.warn({ error, botQqUin: bot.qqUin.toString(), userQqUin: post.author.qqUin.toString(), postId }, "failed to notify post recalled");
      });
    }
  }

  async notifyPostRecallRejected(postId: string, reason: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        author: true,
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    await this.sendTenantReviewNotification(post.tenantId, formatRecallRejectedNotification(post.displayId, reason, stylishEnabled));

    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId: post.tenantId,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    for (const bot of bots) {
      await this.sendPrivateMessage(bot.qqUin.toString(), post.author.qqUin, formatRecallRejected(post.displayId, reason, stylishEnabled)).catch((error) => {
        this.logger.warn({ error, botQqUin: bot.qqUin.toString(), userQqUin: post.author.qqUin.toString(), postId }, "failed to notify post recall rejected");
      });
    }
  }

  async notifyPostRecallFailed(postId: string, results: Array<{ targetName: string; qzoneTid: string | null; ok: boolean; message: string }>) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
    });
    if (!post) {
      return;
    }
    const failed = results.filter((result) => !result.ok);
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    const message = formatRecallFailedNotification(post.displayId, failed.map((r) => ({
      targetName: r.targetName,
      qzoneTid: r.qzoneTid,
      message: r.message,
    })), stylishEnabled);
    await this.sendTenantReviewNotification(post.tenantId, message);
  }

  async notifyReviewResult(postId: string, status: "approved" | "rejected", comment?: string | null) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        author: true,
      },
    });
    if (!post) {
      return;
    }

    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId: post.tenantId,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    const botStylish = await this.resolveBotStylish(post.tenantId);
    const message = status === "approved"
      ? formatReviewApproved(post.displayId, botStylish.enabled, botStylish.messages("reviewApproved"))
      : formatReviewRejected(post.displayId, comment?.trim() || "审核拒绝", botStylish.enabled, botStylish.messages("reviewRejected"));

    for (const bot of bots) {
      await this.sendPrivateMessage(bot.qqUin.toString(), post.author.qqUin, message).catch((error) => {
        this.logger.warn({ error, botQqUin: bot.qqUin.toString(), userQqUin: post.author.qqUin.toString(), postId }, "failed to notify review result");
      });
    }
  }

  async notifyPublishSucceeded(postId: string, targetId: string, externalId: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        tenant: true,
      },
    });
    const target = await prisma.publishTarget.findUnique({
      where: {
        id: targetId,
      },
      include: {
        botAccount: true,
      },
    });
    if (!post) {
      return;
    }
    const botStylish = await this.resolveBotStylish(post.tenantId);
    if (!target) {
      await this.sendTenantReviewNotification(post.tenantId, formatPublishSuccess(post.displayId, externalId, botStylish.enabled, botStylish.messages("publishSuccess")));
      return;
    }
    await this.sendBotReviewGroupMessage(target.botAccount, formatPublishSuccessWithTarget(post.displayId, target.displayName, externalId, botStylish.enabled), "failed to notify publish succeeded");
  }

  async notifyPublishFailed(postId: string, targetId: string, message: string, options?: { needsLogin?: boolean; nextRunAt?: Date | null }) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        tenant: true,
      },
    });
    const target = await prisma.publishTarget.findUnique({
      where: {
        id: targetId,
      },
      include: {
        botAccount: true,
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    const lines = [
      formatPublishFailed(post.displayId, !!options?.needsLogin, stylishEnabled),
      target ? `目标：${target.displayName}（${target.botAccount.displayName} / QQ ${target.botAccount.qqUin.toString()}）` : null,
      `原因：${message}`,
      options?.needsLogin ? publishFailedLoginHint : null,
      options?.nextRunAt ? `下次重试：${formatDateTime(options.nextRunAt)}` : null,
    ].filter((line): line is string => Boolean(line));
    if (target) {
      await this.sendBotReviewGroupMessage(target.botAccount, lines.join("\n"), "failed to notify publish failed");
    } else {
      await this.sendTenantReviewNotification(post.tenantId, lines.join("\n"));
    }
  }

  async notifyPublishRetryScheduled(postId: string, targetId: string, message: string, options?: { nextRunAt?: Date | null }) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        tenant: true,
      },
    });
    const target = await prisma.publishTarget.findUnique({
      where: {
        id: targetId,
      },
      include: {
        botAccount: true,
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    const lines = [
      formatPublishRetryScheduled(post.displayId, stylishEnabled),
      target ? `目标：${target.displayName}（${target.botAccount.displayName} / QQ ${target.botAccount.qqUin.toString()}）` : null,
      `原因：${message}`,
      options?.nextRunAt ? `下次重试：${formatDateTime(options.nextRunAt)}` : null,
    ].filter((line): line is string => Boolean(line));
    if (target) {
      await this.sendBotReviewGroupMessage(target.botAccount, lines.join("\n"), "failed to notify publish retry scheduled");
    } else {
      await this.sendTenantReviewNotification(post.tenantId, lines.join("\n"));
    }
  }

  async notifyPublishWaitingForCookies(postId: string, targetId: string, message: string) {
    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: {
        tenant: true,
      },
    });
    const target = await prisma.publishTarget.findUnique({
      where: {
        id: targetId,
      },
      include: {
        botAccount: true,
      },
    });
    if (!post) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(post.tenantId);
    const lines = [
      formatPublishWaiting(post.displayId, stylishEnabled),
      target ? `目标：${target.displayName}（${target.botAccount.displayName} / QQ ${target.botAccount.qqUin.toString()}）` : null,
      `原因：${message}`,
      publishWaitingResumeHint,
    ].filter((line): line is string => Boolean(line));
    if (target) {
      await this.sendBotReviewGroupMessage(target.botAccount, lines.join("\n"), "failed to notify publish waiting for cookies");
    } else {
      await this.sendTenantReviewNotification(post.tenantId, lines.join("\n"));
    }
  }

  async notifyQZoneCookiesInvalid(botAccountId: string, message: string, options?: { autoRefreshError?: string | null }) {
    const bot = await prisma.botAccount.findUnique({
      where: {
        id: botAccountId,
      },
    });
    if (!bot || !bot.reviewGroupId) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    await this.sendGroupMessage(
      bot.qqUin.toString(),
      bot.reviewGroupId,
      [
        formatCookiesInvalid(options?.autoRefreshError, stylishEnabled),
        `墙号：${bot.displayName} / QQ ${bot.qqUin.toString()}`,
        `检测结果：${message}`,
        options?.autoRefreshError ? `自动刷新失败：${options.autoRefreshError}` : null,
      ].filter((line): line is string => Boolean(line)).join("\n"),
    ).catch((error) => {
      this.logger.warn({ error, botQqUin: bot.qqUin.toString(), groupId: bot.reviewGroupId }, "failed to notify qzone cookies invalid");
    });
  }

  async refreshQZoneCookiesByProtocol(botAccountId: string, reason: "heartbeat_invalid" | "publish_login_required" | "publish_preflight_invalid" | "publish_preflight_stale") {
    const cachedFailure = this.qzoneProtocolAutoRefreshFailures.get(botAccountId);
    if (cachedFailure) {
      const remainingMs = qzoneProtocolAutoRefreshFailureCooldownMs - (Date.now() - cachedFailure.failedAt);
      if (remainingMs > 0) {
        throw new QZoneProtocolAutoRefreshCooldownError(remainingMs, cachedFailure.error);
      }
      this.qzoneProtocolAutoRefreshFailures.delete(botAccountId);
    }

    const inFlight = this.qzoneProtocolAutoRefreshInFlight.get(botAccountId);
    if (inFlight) {
      return inFlight;
    }

    const refresh = this.doRefreshQZoneCookiesByProtocol(botAccountId, reason);
    this.qzoneProtocolAutoRefreshInFlight.set(botAccountId, refresh);
    try {
      return await refresh;
    } finally {
      this.qzoneProtocolAutoRefreshInFlight.delete(botAccountId);
    }
  }

  private async doRefreshQZoneCookiesByProtocol(botAccountId: string, reason: "heartbeat_invalid" | "publish_login_required" | "publish_preflight_invalid" | "publish_preflight_stale") {
    const bot = await prisma.botAccount.findUnique({
      where: {
        id: botAccountId,
      },
    });
    if (!bot || !bot.enabled) {
      throw new BotWorkflowError("Bot 未绑定校园墙", 404);
    }

    try {
      const rawCookies = await this.getQZoneCookiesFromProtocol(bot.qqUin.toString());
      const result = await refreshQZoneCookiesForBot({
        botQqUin: bot.qqUin.toString(),
        rawCookies,
        actorId: null,
        action: "bot.qzone.cookies.auto_refresh",
        detail: {
          reason,
          source: "protocol",
          reviewGroupId: bot.reviewGroupId,
        },
      });
      const checked = await checkAndUpdateQZoneSession(result.session.id);
      if (checked?.healthStatus === "invalid") {
        throw new BotWorkflowError(`协议自动刷新后 cookies 仍不可用：${checked.healthMessage ?? "未知错误"}`, 502);
      }
      this.qzoneProtocolAutoRefreshFailures.delete(bot.id);
      // 发布链路会自己发“已自动刷新并安排重试”的通知；这里只保留心跳触发的成功通知，
      // 避免同一件事在群里连发两条语义冲突的消息（“后台一切正常”紧接着“发表失败”）。
      if (reason === "heartbeat_invalid") {
        await this.notifyQZoneCookiesAutoRefreshed(bot.id, reason, result.cookieNames.length, checked?.healthMessage ?? null);
      }
      await this.resumeWaitingPublishAttemptsForBot(bot.id);
      return result;
    } catch (caught) {
      const errorMessage = caught instanceof Error ? caught.message : String(caught);
      // OneBot 连接瞬时不可用（如 NapCat 重连窗口）或动作响应超时：bot 实际仍然在线，
      // 这不是登录态失效也不是刷新能力损坏，不应发告警邮件、也不应进入失败冷却，
      // 否则每次 #发布 都可能误报“onebot 链接不在线”。等下一次心跳重试即可。
      const error = caught instanceof OneBotConnectionUnavailableError || caught instanceof OneBotActionTimeoutError
        ? new QZoneProtocolAutoRefreshTransientError(errorMessage)
        : caught;
      if (isQZoneProtocolAutoRefreshTransientError(error)) {
        await writeAuditLog({
          tenantId: bot.tenantId,
          actorId: null,
          action: "bot.qzone.cookies.auto_refresh_skipped_transient",
          targetType: "bot_account",
          targetId: bot.id,
          detail: {
            reason,
            source: "protocol",
            error: errorMessage,
          },
        }).catch(() => {});
        this.logger.warn({ botAccountId: bot.id, reason, error: errorMessage }, "qzone cookies protocol auto refresh skipped: onebot connection transiently unavailable");
        throw new QZoneProtocolAutoRefreshTransientError(errorMessage);
      }
      this.qzoneProtocolAutoRefreshFailures.set(bot.id, {
        failedAt: Date.now(),
        error: errorMessage,
      });
      await writeAuditLog({
        tenantId: bot.tenantId,
        actorId: null,
        action: "bot.qzone.cookies.auto_refresh_failed",
        targetType: "bot_account",
        targetId: bot.id,
        detail: {
          reason,
          source: "protocol",
          error: errorMessage,
          cooldownMs: qzoneProtocolAutoRefreshFailureCooldownMs,
        },
      });
      // Bot 异常通知：登录态失效且自动刷新失败时邮件通知管理员
      void this.sendBotAlertEmail(bot, reason, errorMessage).catch((dispatchError) => {
        this.logger.warn({ error: dispatchError, botId: bot.id }, "failed to dispatch bot alert email");
      });
      throw error;
    }
  }

  private async sendBotAlertEmail(
    bot: { id: string; tenantId: string; displayName: string | null; qqUin: bigint },
    reason: string,
    error: string,
    rule: BotAlertRule = "login",
    hint?: string,
    guard?: () => boolean,
  ): Promise<boolean> {
    const { readTenantPluginConfig } = await import("../lib/tenant-plugin-config");
    const { sendBotAlertEmail: sendEmail, formatBotAlertEmail } = await import("../lib/bot-alert-email");
    const pluginConfig = await readTenantPluginConfig(prisma, bot.tenantId);
    const alertConfig = pluginConfig.botAlert;
    if (!alertConfig.enabled || alertConfig.toEmails.length === 0) {
      return false;
    }
    // 掉线通知单独受开关控制：有的墙只关心登录态失效，不想收重连抖动。
    if (rule === "disconnect" && !alertConfig.notifyOnDisconnect) {
      return false;
    }
    const tenant = await prisma.tenant.findUnique({ where: { id: bot.tenantId }, select: { name: true } });
    const email = formatBotAlertEmail({
      tenantName: tenant?.name ?? "未知校园墙",
      botName: bot.displayName || `QQ ${bot.qqUin}`,
      botQqUin: bot.qqUin.toString(),
      reason,
      error,
      ...(hint ? { hint } : {}),
    });
    // 到这里所有 await 都结束了：此刻再复核一次运行态，状态已变就放弃，不占冷却。
    if (guard && !guard()) {
      return false;
    }
    const result = await sendEmail(alertConfig, email);
    if (!result.ok) {
      this.logger.warn({ error: result.error, botId: bot.id }, "failed to send bot alert email");
      return false;
    }
    return true;
  }

  private async notifyQZoneCookiesAutoRefreshed(botAccountId: string, reason: string, cookieCount: number, healthMessage: string | null) {
    const bot = await prisma.botAccount.findUnique({
      where: {
        id: botAccountId,
      },
    });
    if (!bot || !bot.reviewGroupId) {
      return;
    }
    const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    await this.sendGroupMessage(
      bot.qqUin.toString(),
      bot.reviewGroupId,
      [
        formatCookiesAutoRefreshed(stylishEnabled),
        `墙号：${bot.displayName} / QQ ${bot.qqUin.toString()}`,
        `触发原因：${formatQZoneAutoRefreshReason(reason)}`,
        `刷新结果：${cookieCount} 项 cookies`,
        healthMessage ? `检测结果：${healthMessage}` : null,
      ].filter((line): line is string => Boolean(line)).join("\n"),
    ).catch((error) => {
      this.logger.warn({ error, botQqUin: bot.qqUin.toString(), groupId: bot.reviewGroupId }, "failed to notify qzone cookies auto refresh");
    });
  }

  async resumeWaitingPublishAttemptsForBot(botAccountId: string) {
    const count = await resumePublishAttemptsWaitingForCookies(this.queue, botAccountId, this.logger);
    if (count <= 0) {
      return count;
    }
    const bot = await prisma.botAccount.findUnique({
      where: {
        id: botAccountId,
      },
    });
    if (bot?.reviewGroupId) {
      await this.sendGroupMessage(bot.qqUin.toString(), bot.reviewGroupId, `已恢复 ${count} 个因 QZone cookies 不可用而暂停的发布任务。`).catch((error) => {
        this.logger.warn({ error, botQqUin: bot.qqUin.toString(), groupId: bot.reviewGroupId }, "failed to notify waiting publish attempts resumed");
      });
    }
    return count;
  }

  getBotConnectionStatus(botQqUin: string) {
    const connections = Array.from(this.connections).filter((connection) => connection.selfId === botQqUin && connection.socket.readyState === 1);
    return {
      online: connections.length > 0,
      connectionCount: connections.length,
    };
  }

  async sendPrivateMessage(botQqUin: string, userQqUin: string | bigint, message: string) {
    await this.callAction(botQqUin, "send_private_msg", {
      user_id: Number(userQqUin),
      message,
    });
  }

  private resolveActionFailure(response: OneBotActionResponse, action: string): Error | null {
    if (response.status && response.status !== "ok") {
      return new BotWorkflowError(response.message || response.wording || `OneBot 动作 ${action} 执行失败`, 502);
    }
    if (typeof response.retcode === "number" && response.retcode !== 0) {
      return new BotWorkflowError(response.message || response.wording || `OneBot 动作 ${action} 返回 ${response.retcode}`, 502);
    }
    return null;
  }

  /**
   * 发送私聊消息到指定租户/墙号绑定的 OneBot socket。
   * 发送与 ACK 阶段独立于租约事务：事务失败不会把可能已送达的消息误报为 failed，
   * 避免调用方切换到其它 bot 重复发送。
   */
  private async sendPrivateMessageViaBoundBot(
    tenantId: string,
    botAccountId: string,
    botQqUin: string,
    userQqUin: string | bigint,
    message: string,
  ): Promise<"delivered" | "unknown" | "failed"> {
    const connection = this.findConnection(botQqUin, { tenantId, botAccountId });
    if (!connection) {
      return "failed";
    }
    let tenantActive = false;
    try {
      tenantActive = await this.ensureConnectionTenantActive(connection);
    } catch (error) {
      this.logger.warn({ error, botAccountId, botQqUin, tenantId }, "failed to verify tenant activity before sending private message");
      return "failed";
    }
    if (!tenantActive) {
      return "failed";
    }
    if (
      !this.connections.has(connection)
      || connection.socket.readyState !== 1
      || !this.interactionFence.isCurrent(connection.permit)
    ) {
      return "failed";
    }

    const action = "send_private_msg";
    const echo = `campux:${crypto.randomUUID()}`;
    const payload = {
      action,
      params: {
        user_id: Number(userQqUin),
        message,
      },
      echo,
    };
    let phase: "prepared" | "sent" | "acked" | "send_failed" = "prepared";
    let acknowledged: OneBotActionResponse | null = null;
    // 阶段在 Promise 回调中更新，使用函数读取避免 TS 控制流把闭包内赋值误判为未发生。
    const currentPhase = (): string => phase;

    try {
      const leased = await runWithActiveTenantLease(prisma, connection.tenantId, async () => {
        return new Promise<OneBotActionResponse>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingActions.delete(echo);
            reject(new OneBotActionTimeoutError(`OneBot 动作 ${action} 等待响应超时`));
          }, 8_000);
          this.pendingActions.set(echo, {
            tenantId: connection.tenantId,
            permit: connection.permit,
            connection,
            resolve: (value: unknown) => {
              acknowledged = value as OneBotActionResponse;
              phase = "acked";
              resolve(value as OneBotActionResponse);
            },
            reject,
            timer,
          });
          try {
            connection.socket.send(JSON.stringify(payload), (error) => {
              if (error) {
                phase = "send_failed";
                clearTimeout(timer);
                this.pendingActions.delete(echo);
                reject(error);
              }
            });
            if (phase !== "send_failed") {
              phase = "sent";
            }
          } catch (error) {
            phase = "send_failed";
            clearTimeout(timer);
            this.pendingActions.delete(echo);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
      if (!leased.active) {
        // 租约未执行回调，确认发送尚未开始。
        return "failed";
      }
      const response = acknowledged ?? leased.value;
      const failure = this.resolveActionFailure(response, action);
      if (failure) {
        this.logger.warn({ error: failure, botAccountId, botQqUin, tenantId }, "OneBot private message rejected");
        return "failed";
      }
      return "delivered";
    } catch (error) {
      if (acknowledged) {
        const failure = this.resolveActionFailure(acknowledged, action);
        if (failure) {
          this.logger.warn({ error: failure, botAccountId, botQqUin, tenantId }, "OneBot private message rejected");
          return "failed";
        }
        // 已收到 OneBot ACK，仅租约事务提交失败：消息已经送达。
        this.logger.warn({ error, botAccountId, botQqUin, tenantId }, "private message lease failed after acknowledgement");
        return "delivered";
      }
      if (currentPhase() === "sent") {
        const pending = this.pendingActions.get(echo);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingActions.delete(echo);
        }
        this.logger.warn({ error, botAccountId, botQqUin, tenantId }, "private message delivery uncertain after dispatch");
        return "unknown";
      }
      this.logger.warn({ error, botAccountId, botQqUin, tenantId }, "failed to send private message via tenant bot");
      return "failed";
    }
  }

  /**
   * Sends a private message via the first online, enabled bot of the tenant
   * (excluding an already-tried bot when requested). Returns delivery status:
   * `unknown` means the request may have reached the recipient (timeout/disconnect
   * after send) and callers must not retry through another bot.
   */
  async sendPrivateMessageViaTenantBots(
    tenantId: string,
    userQqUin: string | bigint,
    message: string,
    excludeBotAccountId?: string,
  ): Promise<"delivered" | "unknown" | "failed"> {
    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    for (const bot of bots) {
      if (excludeBotAccountId && bot.id === excludeBotAccountId) {
        continue;
      }
      const outcome = await this.sendPrivateMessageViaBoundBot(tenantId, bot.id, bot.qqUin.toString(), userQqUin, message);
      if (outcome === "delivered" || outcome === "unknown") {
        return outcome;
      }
    }
    return "failed";
  }

  /**
   * Sends a private message via a specific tenant bot account when it is online.
   * Does not scan other bots itself; callers own fallback so the already-tried
   * bot is not attempted twice.
   */
  async sendPrivateMessageViaTenantBotAccount(
    tenantId: string,
    botAccountId: string,
    userQqUin: string | bigint,
    message: string,
  ): Promise<"delivered" | "unknown" | "failed"> {
    let bot;
    try {
      bot = await prisma.botAccount.findFirst({
        where: {
          id: botAccountId,
          tenantId,
          enabled: true,
        },
      });
    } catch (error) {
      this.logger.warn({ error, botAccountId, tenantId }, "failed to look up preferred tenant bot for private message");
      return "failed";
    }
    if (!bot) {
      return "failed";
    }
    return this.sendPrivateMessageViaBoundBot(tenantId, bot.id, bot.qqUin.toString(), userQqUin, message);
  }

  async sendGroupMessage(botQqUin: string, groupId: string | bigint, message: unknown) {
    const data = await this.callAction(botQqUin, "send_group_msg", {
      group_id: Number(groupId),
      message,
    });
    return this.extractMessageId(data);
  }

  async sendTenantReviewNotification(tenantId: string, message: unknown): Promise<{ ok: boolean; messageId: string | null }> {
    try {
      const bot = await this.findTenantReviewNotificationBot(tenantId);
      if (!bot) {
        return { ok: false, messageId: null };
      }
      const messageId = await this.sendGroupMessage(bot.qqUin.toString(), bot.reviewGroupId!, message);
      return { ok: true, messageId };
    } catch (error) {
      this.logger.warn(
        { error, tenantId },
        "failed to send tenant review notification",
      );
      return { ok: false, messageId: null };
    }
  }

  private async findTenantReviewNotificationBot(tenantId: string) {
    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId,
        enabled: true,
        reviewGroupId: {
          not: null,
        },
        reviewNotificationEnabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    return selectReviewNotificationBot(bots);
  }

  private async sendBotReviewGroupMessage(
    bot: { platform?: string; qqUin: bigint; displayName?: string; reviewGroupId: string | null },
    message: unknown,
    logMessage: string,
  ) {
    if (!bot.reviewGroupId) {
      return;
    }
    await this.sendGroupMessage(bot.qqUin.toString(), bot.reviewGroupId, message).catch((error) => {
      this.logger.warn({ error, botQqUin: bot.qqUin.toString(), groupId: bot.reviewGroupId }, logMessage);
    });
  }

  private async runReviewQueueReminderScan() {
    if (this.reviewQueueReminderRunning) {
      return;
    }
    this.reviewQueueReminderRunning = true;
    try {
      // 收集阶段已完成原子认领；返回的每条 reminder 只含本扫描认领成功的稿件和唯一 claimToken。
      const reminders = await collectOverdueReviewReminders(prisma, new Date());
      for (const reminder of reminders) {
        if (!reminder.bot.reviewGroupId) {
          continue;
        }
        let delivered = false;
        try {
          for (const message of reminder.messageChunks) {
            await this.sendGroupMessage(reminder.bot.qqUin.toString(), reminder.bot.reviewGroupId, message);
          }
          delivered = true;
        } catch (error) {
          this.logger.warn(
            { error, tenantId: reminder.bot.tenantId, botQqUin: reminder.bot.qqUin.toString(), groupId: reminder.bot.reviewGroupId },
            "failed to send review queue reminder",
          );
        }
        // 逐条独立结算：某个租户的 commit/release 失败不影响其他条目的发送与释放。
        try {
          if (delivered) {
            // 以实际发送成功的时刻作为下一轮计时起点，避免慢扫描把时间提前。
            await commitReviewQueueReminderSent(prisma, reminder, new Date());
          } else {
            // 发送失败：只清自己 token 的认领，下一轮扫描会重试。
            await releaseReviewQueueReminderClaim(prisma, reminder);
          }
        } catch (error) {
          this.logger.warn(
            { error, tenantId: reminder.bot.tenantId, botQqUin: reminder.bot.qqUin.toString(), groupId: reminder.bot.reviewGroupId },
            delivered ? "failed to commit review queue reminder" : "failed to release review queue reminder claim",
          );
        }
      }
    } finally {
      this.reviewQueueReminderRunning = false;
    }
  }

  async callAction(botQqUin: string, action: string, params: Record<string, unknown>, timeoutMs = 8_000) {
    const connection = this.findConnection(botQqUin);
    if (!connection) {
      throw new OneBotConnectionUnavailableError(`Bot ${botQqUin} 的 OneBot 连接不在线`);
    }
    if (!await this.ensureConnectionTenantActive(connection)) {
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }
    if (
      !this.connections.has(connection)
      || connection.socket.readyState !== 1
      || !this.interactionFence.isCurrent(connection.permit)
    ) {
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }

    const echo = `campux:${crypto.randomUUID()}`;
    const payload = {
      action,
      params,
      echo,
    };

    const leased = await runWithActiveTenantLease(prisma, connection.tenantId, async () => {
      return new Promise<OneBotActionResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingActions.delete(echo);
        reject(new OneBotActionTimeoutError(`OneBot 动作 ${action} 等待响应超时`));
      }, timeoutMs);
      this.pendingActions.set(echo, {
        tenantId: connection.tenantId,
        permit: connection.permit,
        connection,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      connection.socket.send(JSON.stringify(payload), (error) => {
        if (error) {
          clearTimeout(timer);
          this.pendingActions.delete(echo);
          reject(error);
        }
      });
      });
    });
    if (!leased.active) {
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }
    const response = leased.value;
    const failure = this.resolveActionFailure(response, action);
    if (failure) {
      throw failure;
    }

    return response.data;
  }

  private async handleSocketMessage(connection: OneBotConnection, payload: string) {
    const event = JSON.parse(payload) as OneBotMessageEvent | OneBotActionResponse;
    if ("echo" in event && event.echo) {
      this.resolvePendingAction(event);
      return;
    }
    if (!await this.ensureConnectionTenantActive(connection)) {
      return;
    }

    const selfId = normalizeId((event as OneBotMessageEvent).self_id);
    if (selfId && connection.selfId !== selfId) {
      this.logger.warn({ expectedSelfId: connection.selfId, actualSelfId: selfId }, "onebot event self_id mismatch");
      connection.socket.close?.(1008, "self_id mismatch");
      this.connections.delete(connection);
      return;
    }

    if ((event as OneBotMessageEvent).post_type === "request") {
      await this.handleRequestEvent(connection, event as OneBotRequestEvent);
      return;
    }

    if ((event as OneBotMessageEvent).post_type === "notice") {
      this.handlePrivateInputStatusEvent(event as OneBotMessageEvent);
      return;
    }

    if ((event as OneBotMessageEvent).post_type !== "message") {
      return;
    }

    const messageEvent = event as OneBotMessageEvent;
    if (messageEvent.message_type === "private") {
      await this.handlePrivateMessage(messageEvent);
    }
    if (messageEvent.message_type === "group") {
      await this.handleGroupMessage(messageEvent);
    }
  }

  private handlePrivateInputStatusEvent(event: OneBotMessageEvent) {
    const inputStatus = readPrivateInputStatus(event);
    if (!inputStatus) {
      return;
    }
    const botQqUin = normalizeId(event.self_id);
    const userQqUin = normalizeId(event.user_id);
    if (!botQqUin || !userQqUin || botQqUin === userQqUin) {
      return;
    }
    const key = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const buffer = this.privatePostAggregateBuffers.get(key);
    if (!buffer) {
      return;
    }
    if (buffer.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    if (buffer.typingTimer) {
      clearTimeout(buffer.typingTimer);
      buffer.typingTimer = null;
    }
    buffer.userTyping = inputStatus.typing;
    if (inputStatus.typing) {
      buffer.typingTimer = setTimeout(() => {
        buffer.userTyping = false;
        buffer.typingTimer = null;
        this.schedulePrivatePostAggregateFlush(key, buffer);
      }, 15_000);
      return;
    }
    this.schedulePrivatePostAggregateFlush(key, buffer);
  }

  private async handleRequestEvent(connection: OneBotConnection, event: OneBotRequestEvent) {
    if (event.request_type !== "friend") {
      return;
    }

    const bot = await prisma.botAccount.findFirst({
      where: {
        id: connection.botAccountId,
        tenantId: connection.tenantId,
        tenant: tenantRuntimeRelationFilter,
      },
      select: {
        id: true,
        tenantId: true,
        qqUin: true,
        displayName: true,
        enabled: true,
        autoFriendRequestApprovalEnabled: true,
      },
    });
    if (!bot) {
      this.logger.warn({ botAccountId: connection.botAccountId, tenantId: connection.tenantId }, "onebot friend request ignored because bot account no longer exists");
      return;
    }

    const plan = buildFriendRequestAutoApprovePlan(event, bot);
    const userQqUin = normalizeId(event.user_id);
    const flag = typeof event.flag === "string" ? event.flag : null;
    if (!plan) {
      this.logger.info(
        {
          botAccountId: bot.id,
          tenantId: bot.tenantId,
          botQqUin: bot.qqUin.toString(),
          userQqUin,
          autoFriendRequestApprovalEnabled: bot.autoFriendRequestApprovalEnabled,
          botEnabled: bot.enabled,
          hasFlag: Boolean(flag),
        },
        "onebot friend request received but auto approval is not scheduled",
      );
      return;
    }

    if (this.pendingFriendRequestFlags.has(plan.flag)) {
      this.logger.info({ botAccountId: bot.id, botQqUin: bot.qqUin.toString(), userQqUin: plan.userQqUin }, "onebot friend request auto approval already scheduled");
      return;
    }

    this.pendingFriendRequestFlags.add(plan.flag);
    this.logger.info(
      {
        botAccountId: bot.id,
        tenantId: bot.tenantId,
        botQqUin: bot.qqUin.toString(),
        userQqUin: plan.userQqUin,
        delayMs: plan.delayMs,
        comment: plan.comment,
      },
      "onebot friend request auto approval scheduled",
    );

    const timer = setTimeout(() => {
      this.pendingFriendRequestTimers.delete(plan.flag);
      this.executeFriendRequestAutoApproval({
        botAccountId: bot.id,
        tenantId: bot.tenantId,
        botQqUin: bot.qqUin.toString(),
        userQqUin: plan.userQqUin,
        flag: plan.flag,
        delayMs: plan.delayMs,
      }).catch((error) => {
        this.logger.warn({ error, botAccountId: bot.id, botQqUin: bot.qqUin.toString(), userQqUin: plan.userQqUin }, "onebot friend request auto approval failed");
      });
    }, plan.delayMs);
    this.pendingFriendRequestTimers.set(plan.flag, { tenantId: bot.tenantId, timer });
  }

  private async executeFriendRequestAutoApproval(options: { botAccountId: string; tenantId: string; botQqUin: string; userQqUin: string; flag: string; delayMs: number }) {
    try {
      const bot = await prisma.botAccount.findFirst({
        where: {
          id: options.botAccountId,
          tenantId: options.tenantId,
          tenant: tenantRuntimeRelationFilter,
        },
        select: {
          enabled: true,
          autoFriendRequestApprovalEnabled: true,
        },
      });

      if (!bot?.enabled || !bot.autoFriendRequestApprovalEnabled) {
        this.logger.info(
          {
            botAccountId: options.botAccountId,
            tenantId: options.tenantId,
            botQqUin: options.botQqUin,
            userQqUin: options.userQqUin,
            botEnabled: bot?.enabled ?? false,
            autoFriendRequestApprovalEnabled: bot?.autoFriendRequestApprovalEnabled ?? false,
          },
          "onebot friend request auto approval skipped before execution",
        );
        return;
      }

      await this.callAction(options.botQqUin, "set_friend_add_request", buildSetFriendAddRequestParams(options.flag), 12_000);
      this.logger.info(
        {
          botAccountId: options.botAccountId,
          tenantId: options.tenantId,
          botQqUin: options.botQqUin,
          userQqUin: options.userQqUin,
          delayMs: options.delayMs,
        },
        "onebot friend request auto approved",
      );
      await writeAuditLog({
        tenantId: options.tenantId,
        actorId: null,
        action: "bot.friend_request.auto_approve",
        targetType: "bot_account",
        targetId: options.botAccountId,
        detail: {
          botQqUin: options.botQqUin,
          userQqUin: options.userQqUin,
          delayMs: options.delayMs,
        },
      });

    } finally {
      this.pendingFriendRequestFlags.delete(options.flag);
    }
  }

  private async handlePrivateMessage(event: OneBotMessageEvent) {
    const botQqUin = normalizeId(event.self_id);
    const userQqUin = normalizeId(event.user_id);
    if (!botQqUin || !userQqUin || botQqUin === userQqUin) {
      return;
    }

    try {
      const bot = await findEnabledBot(botQqUin);

      // 触发插件事件：Bot 收到私聊消息
      this.pluginEvents?.emit({
        type: "bot:message_received",
        tenantId: bot.tenantId,
        botAccountId: bot.id,
        rawMessage: event,
      });

      const plainText = extractOneBotPlainText(event.message, event.raw_message).trim();
      if (this.isSkippablePrivateMessage(plainText || event.raw_message || "")) {
        return;
      }
      const loginUrl = await this.resolveCampuxLoginUrl(bot.tenantId);
      const registrationExecution = await this.privateRegistrationCoordinator.run(
        `${bot.tenantId}:${userQqUin}`,
        async () => {
          const result = await registerUserViaBot({
            botQqUin,
            userQqUin,
            displayName: event.sender?.card || event.sender?.nickname || null,
          });
          const createdAccess = !result.alreadyHadTenantAccess;
          let noticeSent = false;
          if (createdAccess) {
            const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
            const message = formatFirstPrivateMessageRegistrationNotice(result, loginUrl, stylishEnabled);
            if (message) {
              await this.sendPrivateMessage(botQqUin, userQqUin, message);
              noticeSent = true;
            }
          }
          return { registration: result, createdAccess, noticeSent };
        },
      );
      const registration = registrationExecution.result.registration;
      const registrationCreatedAccess = registrationExecution.result.createdAccess;
      const registrationNoticeSent = registrationExecution.result.noticeSent;
      const registrationGuidanceHandled = registrationNoticeSent
        || registrationCreatedAccess
        || registrationExecution.lostDatabaseRace;

      // 读取租户 AI 规则：额外投稿关键词与私聊语义收稿开关。
      const aiSettings = await readTenantAiSettings(bot.tenantId);
      const privatePostAiConfigured = aiSettings.rules.privatePostAiEnabled === true;
      const privatePostAiEnabled = isPrivatePostAiIntakeActive(privatePostAiConfigured, aiSettings.mode === "llm" && aiSettings.apiKeyConfigured);
      const privatePostAggregateDelaySeconds = Math.max(0, Math.min(120, Math.trunc(aiSettings.rules.privatePostAggregateDelaySeconds ?? 8)));
      const extraKeywords = aiSettings.rules.postTriggerKeywords;
      const privatePostKeywords = normalizePrivatePostKeywords(aiSettings.rules.privatePostKeywords);
      const keywordMatches = matchPrivatePostKeywords(plainText, privatePostKeywords);
      const findKeyword = (...names: PrivatePostKeywordName[]) => findPrivatePostKeywordMatch(keywordMatches, ...names);

      // 帮助：发「帮助」「help」「指令」「菜单」或「？」都能看指令清单，带不带 # 都行。
      // 放在草稿/命令分发之前，保证收稿中发「帮助」不会被当成正文吞掉，也不受自动回复冷却限制。
      if (isHelpCommandText(plainText)) {
        const helpStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
        await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivateHelp(helpStylishEnabled, privatePostKeywords));
        return;
      }

      // 进行中的投稿状态：取消/撤回/结束/匿名等关键词只有在这个上下文里才有意义，
      // 否则普通闲聊里的「算了」「可以」会被当成投稿指令。
      const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
      const activeDraftState = this.privatePostPendingModes.get(draftKey)
        ?? this.privatePostPendingConfirms.get(draftKey)
        ?? this.privatePostDrafts.get(draftKey);

      const keywordStart = findKeyword("start");
      const explicitStartBody = parsePrivatePostStartText(plainText, {
        extraKeywords,
        aiIntakeEnabled: privatePostAiEnabled,
      });
      // 已有进行中的投稿时，裸关键词不再重开草稿（否则正文里一句「表白」就把稿子清了），
      // 只有显式带 # 前缀的命令才允许重开。
      const keywordMayRestart = !activeDraftState || /^[#＃]/.test(plainText.trim());
      const startBody = keywordStart?.name === "start" && keywordMayRestart ? keywordStart.body : explicitStartBody;
      if (startBody !== null) {
        this.clearPrivatePostAggregateBuffer(draftKey);
        await this.startPrivatePostDraft({
          bot,
          botQqUin,
          userQqUin,
          event,
          body: startBody,
          aiIntakeEnabled: privatePostAiEnabled,
        });
        return;
      }

      // 按编号取消/撤回已提交稿件（议题 #162）；AI 开启时同样生效
      const recallCommand = parsePostRecallOrCancelCommand(plainText);
      if (recallCommand) {
        this.clearPrivatePostAggregateBuffer(this.getPrivatePostDraftKey(botQqUin, userQqUin));
        await this.handlePrivatePostRecallOrCancel({
          bot,
          botQqUin,
          userQqUin,
          action: recallCommand.action,
          displayId: recallCommand.displayId,
          reason: recallCommand.reason,
        });
        return;
      }

      const existingPendingMode = this.privatePostPendingModes.get(draftKey);
      const existingPendingConfirm = this.privatePostPendingConfirms.get(draftKey);
      const existingDraft = this.privatePostDrafts.get(draftKey);
      const semanticForExistingFlow = privatePostAiEnabled && (existingPendingMode || existingPendingConfirm || existingDraft)
        ? await analyzePrivatePostSemantics({
            tenantId: bot.tenantId,
            messageText: plainText,
            currentDraftText: existingPendingMode?.text ?? existingPendingConfirm?.text ?? existingDraft?.text ?? "",
            hasCurrentDraft: true,
            imageCount: (existingPendingMode?.attachments.length ?? existingPendingConfirm?.attachments.length ?? existingDraft?.attachments.length ?? 0) + extractOneBotImageSegments(event.message).length,
            logger: this.logger,
          })
        : undefined;

      const semanticAction = resolvePrivatePostSemanticAction(semanticForExistingFlow);
      if (semanticAction === "cancel") {
        await this.withPrivatePostLock(draftKey, () => this.cancelPrivatePostDraft({
          bot,
          botQqUin,
          userQqUin,
        }));
        return;
      }

      if ((activeDraftState && findKeyword("cancel")) || (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) && isPrivatePostCancelText(plainText))) {
        await this.withPrivatePostLock(draftKey, () => this.cancelPrivatePostDraft({
          bot,
          botQqUin,
          userQqUin,
        }));
        return;
      }

      const pendingConfirm = existingPendingConfirm;
      if (pendingConfirm) {
        if (semanticAction === "undo") {
          await this.withPrivatePostLock(draftKey, () => this.undoPrivatePostDraftEntry({
            bot,
            botQqUin,
            userQqUin,
          }));
          return;
        }
        if (findKeyword("undo") || (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) && isPrivatePostUndoText(plainText))) {
          await this.withPrivatePostLock(draftKey, () => this.undoPrivatePostDraftEntry({
            bot,
            botQqUin,
            userQqUin,
          }));
          return;
        }

        // 确认阶段改匿名/实名：直接改待确认稿件并重发确认提示，避免用户为了换模式而从头重投。
        const confirmModeKeyword = findKeyword("anonymous", "realname");
        if (confirmModeKeyword) {
          const anonymous = confirmModeKeyword.name === "anonymous";
          pendingConfirm.anonymous = anonymous;
          await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostConfirmPrompt(
            pendingConfirm.text,
            pendingConfirm.attachments.length,
            privatePostAiEnabled,
            anonymous,
          ));
          return;
        }

        const semanticConfirm = privatePostAiEnabled ? shouldConfirmPrivatePostSubmissionFromSemantic(semanticForExistingFlow) : null;
        const keywordConfirm = findKeyword("confirm")
          ? { confirmed: true as const }
          : shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) ? parsePrivatePostConfirmText(plainText) : null;
        const confirmation = semanticConfirm ?? keywordConfirm;
        // 「确认 / 好的 / 发布」这类裸确认短语，在 AI 模式语义没识别出来时也要按确认处理，
        // 不能写进正文（那会让用户看到自己的「确认」变成稿件内容）。
        const bareConfirmWhilePending = isPrivatePostBareConfirmPhrase(plainText);
        if (confirmation?.confirmed === true || bareConfirmWhilePending) {
          // 确认消息里可能还带着正文/图片：先把它们补进稿件再提交，否则会被静默丢掉。
          const confirmStage = await this.stagePrivatePostAppendContent({
            bot,
            botQqUin,
            userQqUin,
            event,
            semantic: semanticForExistingFlow,
            stripCommandText: true,
          });
          if (confirmStage) {
            await this.withPrivatePostLock(draftKey, () => this.applyPrivatePostAppendContent({
              draftKey,
              bot,
              botQqUin,
              userQqUin,
              target: pendingConfirm,
              stage: confirmStage,
            }));
          }
          await this.withPrivatePostLock(draftKey, () => this.submitPrivatePostPendingConfirm({
            bot,
            botQqUin,
            userQqUin,
          }));
          return;
        }
        if (confirmation?.confirmed === false) {
          await this.cancelPrivatePostDraft({
            bot,
            botQqUin,
            userQqUin,
          });
          return;
        }

        // 确认阶段收到的正文/图片要真的补进稿件：旧实现只重发同一条确认提示，
        // 用户按提示补正文时会被反复要求「确认」，形成死循环。
        const imageSegmentsInMessage = extractOneBotImageSegments(event.message);
        const imageSegmentCount = imageSegmentsInMessage.length;
        // OneBot 会重投未确认的消息：同一 message_id（或同正文+同图）只合并一次，避免重复追加。
        const messageId = event.message_id === undefined || event.message_id === null
          ? this.buildPrivatePostAppendFingerprint(plainText, imageSegmentsInMessage)
          : String(event.message_id);
        if (shouldAppendPrivatePostContentWhileAwaitingConfirmation({
          text: plainText,
          imageCount: imageSegmentCount,
          aiIntakeEnabled: privatePostAiEnabled,
          semantic: semanticForExistingFlow,
        })) {
          // 附件上传在锁外完成（慢操作不阻塞 #确认/#取消），
          // 去重判定与写入再一起进临界区，避免并发重投同时通过检查。
          const stage = await this.stagePrivatePostAppendContent({
            bot,
            botQqUin,
            userQqUin,
            event,
            semantic: semanticForExistingFlow,
          });
          const appended = stage
            ? await this.withPrivatePostLock(draftKey, async () => {
              const appendedMessageIds = this.privatePostAppendedMessageIds.get(draftKey);
              if (messageId && appendedMessageIds?.has(messageId)) {
                if (stage.staged) await this.clearStagedPrivatePostAttachments(stage.staged.uploadedKeys);
                return "duplicate" as const;
              }
              const ok = await this.applyPrivatePostAppendContent({
                draftKey,
                bot,
                botQqUin,
                userQqUin,
                target: pendingConfirm,
                stage,
              });
              if (ok && messageId) {
                const ids = appendedMessageIds ?? new Set<string>();
                ids.add(messageId);
                this.privatePostAppendedMessageIds.set(draftKey, ids);
              }
              return ok;
            })
            : false;
          if (appended === "duplicate") {
            return;
          }
          // 追加失败（超长/上传失败）时 appendPrivatePostContent 已自行提示，不再重复确认提示。
          if (appended) {
            await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostConfirmAppendAck(
              pendingConfirm.text,
              pendingConfirm.attachments.length,
              privatePostAiEnabled,
            ));
          }
          return;
        }
        await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostConfirmPrompt(pendingConfirm.text, pendingConfirm.attachments.length, privatePostAiEnabled, pendingConfirm.anonymous));
        return;
      }

      if (semanticAction === "undo") {
        await this.withPrivatePostLock(draftKey, () => this.undoPrivatePostDraftEntry({
          bot,
          botQqUin,
          userQqUin,
        }));
        return;
      }

      if (findKeyword("undo") || (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) && isPrivatePostUndoText(plainText))) {
        await this.withPrivatePostLock(draftKey, () => this.undoPrivatePostDraftEntry({
          bot,
          botQqUin,
          userQqUin,
        }));
        return;
      }

      const pendingMode = existingPendingMode;
      if (pendingMode) {
        const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
        const semantic = semanticForExistingFlow;
        const semanticModeSelection = resolvePrivatePostModeSelectionFromSemantic(semantic);
        if (semanticModeSelection !== null) {
          await this.selectPrivatePostMode({
            bot,
            botQqUin,
            userQqUin,
            anonymous: semanticModeSelection.anonymous,
          });
          return;
        }

        if (semanticAction === "submit") {
          await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostModePrompt(privateStylishEnabled, pendingMode.aiIntakeEnabled === true));
          return;
        }
        // 关键词版匿名/实名：不带 # 也能选模式（设置里可改词）。
        const modeKeyword = findKeyword("anonymous", "realname");
        if (modeKeyword) {
          await this.selectPrivatePostMode({
            bot,
            botQqUin,
            userQqUin,
            anonymous: modeKeyword.name === "anonymous",
          });
          return;
        }

        if (findKeyword("finish") || (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) && isPrivatePostFinishText(plainText))) {
          await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostModePrompt(privateStylishEnabled, pendingMode.aiIntakeEnabled === true));
          return;
        }

        if (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled)) {
          const selection = parsePrivatePostModeText(plainText);
          if (selection) {
            await this.selectPrivatePostMode({
              bot,
              botQqUin,
              userQqUin,
              anonymous: selection.anonymous,
            });
            return;
          }
        }

        const shouldAppendContent = privatePostAiEnabled && shouldAppendPrivatePostContentForSemantic(semantic);
        if (shouldAppendContent) {
          const modeStage = await this.stagePrivatePostAppendContent({ bot, botQqUin, userQqUin, event, semantic });
          if (modeStage) {
            await this.withPrivatePostLock(draftKey, () => this.applyPrivatePostAppendContent({
              draftKey,
              bot,
              botQqUin,
              userQqUin,
              target: pendingMode,
              stage: modeStage,
            }));
          }
        }
        await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostModePrompt(privateStylishEnabled, pendingMode.aiIntakeEnabled === true));
        return;
      }

      if (findKeyword("finish", "confirm") || (shouldRunPrivatePostKeywordCommand(privatePostAiEnabled) && isPrivatePostFinishText(plainText))) {
        await this.requestPrivatePostSubmitConfirmation({
          bot,
          botQqUin,
          userQqUin,
        });
        return;
      }

      const draft = existingDraft;
      if (draft) {
        const semantic = semanticForExistingFlow;

        // 关键词版匿名/实名：写入草稿并回执，不打断正在编辑的正文。
        const draftModeKeyword = findKeyword("anonymous", "realname");
        if (draftModeKeyword) {
          const anonymous = draftModeKeyword.name === "anonymous";
          draft.anonymous = anonymous;
          draft.updatedAt = Date.now();
          const modeStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
          await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostModeSelected(anonymous, modeStylishEnabled));
          return;
        }

        if (semantic?.intent === "post" && semantic.anonymous !== null) {
          draft.anonymous = semantic.anonymous;
        }

        const shouldSubmitBySemantic = semanticAction === "submit" || (semantic?.intent === "post" && semantic.shouldSubmit);
        const semanticText = semantic?.text;
        if (shouldSubmitBySemantic && semanticText && shouldApplyPrivatePostSemanticText(semantic)) {
          draft.text = semanticText;
        }

        const shouldAppendContent = shouldAppendPrivatePostContentForSemantic(semantic);
        const draftStage = shouldAppendContent
          ? await this.stagePrivatePostAppendContent({ bot, botQqUin, userQqUin, event, semantic })
          : null;
        const appended = draftStage
          ? await this.withPrivatePostLock(draftKey, () => this.applyPrivatePostAppendContent({
            draftKey,
            bot,
            botQqUin,
            userQqUin,
            target: draft,
            stage: draftStage,
          }))
          : false;
        if (shouldSubmitBySemantic) {
          await this.requestPrivatePostSubmitConfirmation({
            bot,
            botQqUin,
            userQqUin,
          });
          return;
        }
        if (appended) {
          const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
          await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostAppendAck(privateStylishEnabled));
          return;
        }

        return;
      }

      const command = parsePrivateCommand(plainText);
      if (!command) {
        if (privatePostAiEnabled && privatePostAggregateDelaySeconds > 0) {
          this.bufferPrivatePostAggregateMessage({
            bot,
            botQqUin,
            userQqUin,
            userNickname: event.sender?.card || event.sender?.nickname || userQqUin,
            event,
            delaySeconds: privatePostAggregateDelaySeconds,
          });
          return;
        }

        if (privatePostAiEnabled) {
          const semantic = await analyzePrivatePostSemantics({
            tenantId: bot.tenantId,
            messageText: plainText,
            hasCurrentDraft: false,
            imageCount: extractOneBotImageSegments(event.message).length,
            logger: this.logger,
          });
          if (semantic.intent === "post" && semantic.confidence >= 0.55 && (semantic.text || extractOneBotImageSegments(event.message).length > 0)) {
            await this.startPrivatePostDraft({
              bot,
              botQqUin,
              userQqUin,
              event,
              body: semantic.text || plainText,
              semantic,
              aiIntakeEnabled: true,
            });
            return;
          }
        }

// 跳过好友请求等系统消息，不转发
        if (this.isSkippablePrivateMessage(plainText || event.raw_message || "")) {
          return;
        }

        // 跳过 "我是<昵称>" 的自我介绍消息
        const senderNickname = event.sender?.card || event.sender?.nickname;
        if (senderNickname && this.isSelfIntroMessage(plainText, senderNickname)) {
          return;
        }

        const isStickerOnly = this.isStickerOnlyMessage(event);

        // 非投稿、非命令消息：缓存到缓冲区，1 分钟无新消息后合并转发到配置的转发群
        if (resolvePrivateForwardGroupId(bot)) {
          this.bufferPrivateForwardMessage({
            bot,
            botQqUin,
            userQqUin,
            userNickname: event.sender?.card || event.sender?.nickname || userQqUin,
            text: plainText || event.raw_message || "（不支持的消息类型）",
            segments: extractOneBotMessageSegments(event.message),
          });
        }

        // 纯表情包消息不自动回复，避免骚扰用户
        if (isStickerOnly) {
          return;
        }

        // 保留原有自动回复
        if (!registrationGuidanceHandled && this.shouldSendPrivateAutoReply(bot.id, userQqUin, bot.userMessageReplyCooldownSeconds)) {
          const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
          await this.sendPrivateMessage(botQqUin, userQqUin, bot.userMessageReply || formatPrivateHelp(stylishEnabled, privatePostKeywords)).catch(() => undefined);
        }
        return;
      }

      if (command.name === "注册账号") {
        if (registrationGuidanceHandled) {
          return;
        }
        const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
        await this.sendPrivateMessage(botQqUin, userQqUin, formatRegisterAlready(loginUrl, stylishEnabled));
        return;
      }
      if (command.name === "重置密码") {
        if (registration.password || registrationExecution.lostDatabaseRace) {
          return;
        }
        const reset = await this.privatePasswordResetCoordinator.run(
          `${bot.tenantId}:${userQqUin}`,
          () => resetPasswordViaBot({ botQqUin, userQqUin }),
        );
        if (!reset.shouldAnnounce) {
          return;
        }
        const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
        await this.sendPrivateMessage(botQqUin, userQqUin, formatResetPassword(reset.result.password, stylishEnabled));
        return;
      }

      if (registrationGuidanceHandled) {
        return;
      }
      const generalStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
      await this.sendPrivateMessage(botQqUin, userQqUin, bot.userMessageReply || formatPrivateHelp(generalStylishEnabled, privatePostKeywords));
    } catch (error) {
      this.logger.warn({ error }, "private message handler failed");
      await this.sendPrivateMessage(botQqUin, userQqUin, toErrorMessage(error)).catch(() => undefined);
    }
  }

  private getPrivatePostDraftKey(botQqUin: string, userQqUin: string) {
    return `${botQqUin}:${userQqUin}`;
  }

  private async handlePrivatePostRecallOrCancel({
    bot,
    botQqUin,
    userQqUin,
    action,
    displayId,
    reason,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
    action: "cancel" | "recall";
    displayId: number;
    reason: string;
  }) {
    try {
      // 与其它私聊投稿操作一致：校验本墙成员、submitter 角色与封禁状态
      const { operator: user } = await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);
      const post = await prisma.post.findFirst({
        where: { tenantId: bot.tenantId, displayId, authorId: user.id },
      });
      if (!post) {
        await this.sendPrivateMessage(botQqUin, userQqUin, `未找到你名下的稿件 #${displayId}。`);
        return;
      }

      if (action === "cancel") {
        if (post.status !== "pending_approval") {
          await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 当前不是待审核状态，无法取消。`);
          return;
        }
        const result = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
          // 事务内按期望状态条件更新，避免与审核/发布并发时覆盖状态
          const updated = await transaction.post.updateMany({
            where: { id: post.id, status: "pending_approval" },
            data: { status: "cancelled" },
          });
          if (updated.count > 0) {
            await transaction.postLog.create({
              data: {
                tenantId: bot.tenantId,
                postId: post.id,
                actorId: user.id,
                oldStatus: "pending_approval",
                newStatus: "cancelled",
                comment: reason ? `用户取消：${clampReason(reason)}` : "用户取消",
              },
            });
          }
          return { id: post.id, count: updated.count };
        });
        if (!result.active) throw new BotWorkflowError("校园墙已暂停或归档", 409);
        if (result.value.count === 0) {
          await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 状态已变化，取消未生效。`);
          return;
        }
        this.notifyPostCancelled(result.value.id).catch((error) => {
          this.logger.warn({ error, displayId }, "notify post cancelled failed");
        });
        await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 已取消。`);
        return;
      }

      // recall
      if (post.status === "pending_recall") {
        await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 已在撤回审核中。`);
        return;
      }
      if (post.status !== "published") {
        await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 当前不是已发布状态，无法申请撤回。`);
        return;
      }
      const batchItem = await prisma.publishBatchItem.findUnique({ where: { postId: post.id }, select: { id: true } });
      if (batchItem) {
        await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 为批量发布，暂不支持程序撤回，请联系管理员。`);
        return;
      }
      const recallReason = reason ? clampReason(reason) : "对话指令申请";
      const result = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
        // 事务内按期望状态条件更新，避免与审核/撤回流程并发时覆盖状态
        const updated = await transaction.post.updateMany({
          where: { id: post.id, status: "published" },
          data: {
            status: "pending_recall",
            recallIgnored: false,
            recallIgnoredAt: null,
          },
        });
        if (updated.count > 0) {
          await transaction.postLog.create({
            data: {
              tenantId: bot.tenantId,
              postId: post.id,
              actorId: user.id,
              oldStatus: "published",
              newStatus: "pending_recall",
              comment: `用户申请撤回：${recallReason}`,
            },
          });
          // 审计与状态变更同事务提交，避免已改状态却缺 post.recall.request 记录
          await writeAuditLog({
            tenantId: bot.tenantId,
            actorId: user.id,
            action: "post.recall.request",
            targetType: "post",
            targetId: post.id,
            detail: {
              displayId: post.displayId,
              reason: recallReason,
            },
          }, transaction);
        }
        return { id: post.id, count: updated.count };
      });
      if (!result.active) throw new BotWorkflowError("校园墙已暂停或归档", 409);
      if (result.value.count === 0) {
        await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 状态已变化，撤回未生效。`);
        return;
      }
      // 已提交：通知/回执/插件副作用失败不得再向用户报“撤回失败”
      this.notifyPostRecallRequested(result.value.id).catch((error) => {
        this.logger.warn({ error, displayId }, "notify post recall requested failed");
      });
      await this.sendPrivateMessage(botQqUin, userQqUin, `稿件 #${displayId} 撤回申请已提交，等待审核。`).catch((error) => {
        this.logger.warn({ error, displayId }, "recall success message failed after commit");
      });
      try {
        this.pluginEvents?.emit({
          type: "post:recalled",
          tenantId: bot.tenantId,
          postId: post.id,
        });
      } catch (error) {
        this.logger.warn({ error, displayId }, "post:recalled plugin emit failed");
      }
      return;
    } catch (error) {
      // 只把 BotWorkflowError 的业务文案发给用户，其它错误走通用文案并记日志
      this.logger.warn({ error, displayId, action }, "private post recall/cancel failed");
      await this.sendPrivateMessage(botQqUin, userQqUin, toErrorMessage(error)).catch(() => undefined);
    }
  }

  private async resolveCampuxLoginUrl(tenantId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { host: true },
    });
    return buildCampuxLoginUrl(tenant?.host, this.config?.webOrigin ?? "http://localhost:5180");
  }

  private async startPrivatePostDraft({
    bot,
    botQqUin,
    userQqUin,
    event,
    body,
    semantic,
    aiIntakeEnabled = false,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
    event: OneBotMessageEvent;
    body: string;
    semantic?: PrivatePostSemanticResult | undefined;
    aiIntakeEnabled?: boolean;
  }) {
    await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);
    const permit = this.interactionFence.snapshot(bot.tenantId);
    if (!this.interactionFence.isCurrent(permit)) {
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }

    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const staged = await this.stagePrivatePostAttachments(bot, event, permit);
    if (staged.attachments.length > 9) {
      await this.clearStagedPrivatePostAttachments(staged.uploadedKeys);
      throw new BotWorkflowError("最多 9 张图片", 400);
    }

    await this.clearPrivatePostPending(draftKey);
    await this.clearPrivatePostDraft(draftKey);
    if (!this.interactionFence.isCurrent(permit)) {
      await this.clearStagedPrivatePostAttachments(staged.uploadedKeys);
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }
    const text = (semantic?.intent === "post" && semantic.text ? semantic.text : body).trim();
    const attachments = staged.attachments;
    const history: PrivatePostHistoryEntry[] = [];
    if (text) {
      history.push({ type: "text", text });
    }
    if (attachments.length > 0) {
      history.push({ type: "images", attachmentCount: attachments.length, uploadedKeys: staged.uploadedKeys });
    }

    // 触发投稿后直接开始收稿，不再先追问「匿名还是实名」：绝大多数人下一句就是正文，
    // 多一步选择只会把人拦下来。默认匿名，随时发「实名/匿名」都能改，确认提示里也会写明。
    const anonymous = semantic?.intent === "post" && semantic.anonymous !== null ? semantic.anonymous : true;
    this.privatePostDrafts.set(draftKey, {
      tenantId: bot.tenantId,
      text,
      anonymous,
      attachments,
      uploadedKeys: staged.uploadedKeys,
      updatedAt: Date.now(),
      history,
      aiIntakeEnabled,
    });
    if (semantic?.intent === "post" && semantic.shouldSubmit) {
      await this.requestPrivatePostSubmitConfirmation({ bot, botQqUin, userQqUin });
      return;
    }
    const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostDraftStarted(anonymous, privateStylishEnabled));
  }

  /** 暂存阶段：附件上传等慢操作不持锁，避免卡住 #确认 / #取消 / #撤回。 */
  private async stagePrivatePostAppendContent({
    bot,
    botQqUin,
    userQqUin,
    event,
    semantic,
    stripCommandText = false,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
    event: OneBotMessageEvent;
    semantic?: PrivatePostSemanticResult | undefined;
    stripCommandText?: boolean;
  }) {
    const permit = this.interactionFence.snapshot(bot.tenantId);
    if (!this.interactionFence.isCurrent(permit)) {
      return null;
    }

    const rawText = stripCommandText ? "" : extractOneBotPlainText(event.message, event.raw_message).trim();
    const imageSegments = extractOneBotImageSegments(event.message);

    let staged: { attachments: PostAttachment[]; uploadedKeys: string[] } | null = null;
    if (imageSegments.length > 0) {
      try {
        staged = await this.stagePrivatePostAttachments(bot, event, permit);
      } catch (error) {
        this.logger.warn({ error }, "stage private post attachments failed");
        await this.sendPrivateMessage(botQqUin, userQqUin, toErrorMessage(error)).catch(() => undefined);
        return null;
      }
      if (staged.attachments.length === 0) {
        staged = null;
      }
    }

    if (!rawText && !staged) {
      return null;
    }
    return {
      rawText,
      semanticText: semantic?.intent === "post" ? semantic.text : "",
      semanticIsPost: semantic?.intent === "post",
      staged,
    };
  }

  /**
   * 落盘阶段：必须在 withPrivatePostLock 内调用。
   * 追加的文本按「当前草稿正文」重新算增量，避免把分析快照里已有的内容再加一遍。
   */
  private async applyPrivatePostAppendContent({
    draftKey,
    bot,
    botQqUin,
    userQqUin,
    target,
    stage,
  }: {
    draftKey: string;
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
    target: PrivatePostDraft | PrivatePostPendingMode | PrivatePostPendingConfirm;
    stage: { rawText: string; semanticText: string; semanticIsPost: boolean; staged: { attachments: PostAttachment[]; uploadedKeys: string[] } | null };
  }) {
    const permit = this.interactionFence.snapshot(bot.tenantId);
    if (!this.interactionFence.isCurrent(permit)) {
      if (stage.staged) await this.clearStagedPrivatePostAttachments(stage.staged.uploadedKeys);
      return false;
    }

    if (!this.isPrivatePostContentTargetCurrent(draftKey, target)) {
      if (stage.staged) await this.clearStagedPrivatePostAttachments(stage.staged.uploadedKeys);
      await this.sendPrivateMessage(botQqUin, userQqUin, "这条补充没有生效：稿件已经提交或取消，请重新发送，或重新发「投稿」。").catch(() => undefined);
      return false;
    }

    const draftText = stage.semanticIsPost
      ? this.extractSemanticAppendText(target.text, stage.semanticText)
      : stage.rawText;

    if (draftText.length > 0) {
      const combined = (target.text ? `${target.text}\n${draftText}` : draftText).trim();
      if (combined.length > 1_000) {
        if (stage.staged) await this.clearStagedPrivatePostAttachments(stage.staged.uploadedKeys);
        await this.sendPrivateMessage(botQqUin, userQqUin, "正文太长了，合并后请控制在 1000 字以内。");
        return false;
      }
    }

    if (stage.staged && target.attachments.length + stage.staged.attachments.length > 9) {
      await this.clearStagedPrivatePostAttachments(stage.staged.uploadedKeys);
      await this.sendPrivateMessage(botQqUin, userQqUin, "图片最多 9 张，请删减后再继续发送。");
      return false;
    }

    if (draftText.length > 0) {
      target.text = (target.text ? `${target.text}\n${draftText}` : draftText).trim();
      target.history.push({ type: "text", text: draftText });
    }

    if (stage.staged) {
      target.attachments.push(...stage.staged.attachments);
      target.uploadedKeys.push(...stage.staged.uploadedKeys);
      target.history.push({ type: "images", attachmentCount: stage.staged.attachments.length, uploadedKeys: stage.staged.uploadedKeys });
    }

    const didAppend = draftText.length > 0 || stage.staged !== null;
    if (didAppend) {
      target.updatedAt = Date.now();
    }
    return didAppend;
  }

  private async cancelPrivatePostDraft({
    bot,
    botQqUin,
    userQqUin,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
  }) {
    await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);

    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    this.clearPrivatePostAggregateBuffer(draftKey);

    const pending = this.privatePostPendingModes.get(draftKey);
    if (pending) {
      await this.clearPrivatePostPending(draftKey);
      await this.clearPrivatePostPendingConfirm(draftKey);
      await this.clearPrivatePostDraft(draftKey);
      const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
      await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostCancelled(privateStylishEnabled));
      return;
    }

    const pendingConfirm = this.privatePostPendingConfirms.get(draftKey);
    if (pendingConfirm) {
      await this.clearPrivatePostPending(draftKey);
      await this.clearPrivatePostPendingConfirm(draftKey);
      await this.clearPrivatePostDraft(draftKey);
      const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
      await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostCancelled(privateStylishEnabled));
      return;
    }

    const draft = this.privatePostDrafts.get(draftKey);
    if (!draft) {
      await this.sendPrivateMessage(botQqUin, userQqUin, "还没有进行中的投稿。");
      return;
    }

    await this.clearPrivatePostDraft(draftKey);
    const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostCancelled(privateStylishEnabled));
  }

  /** 现读当前私聊语义收稿开关：草稿里的快照可能已过期（管理员中途切换模式）。 */
  private async readPrivatePostAiIntakeEnabled(tenantId: string) {
    const aiSettings = await readTenantAiSettings(tenantId);
    return isPrivatePostAiIntakeActive(
      aiSettings.rules.privatePostAiEnabled === true,
      aiSettings.mode === "llm" && aiSettings.apiKeyConfigured,
    );
  }

  private async requestPrivatePostSubmitConfirmation({
    bot,
    botQqUin,
    userQqUin,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
  }) {
    await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);

    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const draft = this.privatePostDrafts.get(draftKey);
    if (!draft) {
      await this.sendPrivateMessage(botQqUin, userQqUin, "还没有进行中的投稿，先发「投稿」再写正文吧。");
      return;
    }

    // 用当前模式生成提示与校验（草稿里的开关快照可能已过期）。
    const aiIntakeEnabled = await this.readPrivatePostAiIntakeEnabled(bot.tenantId);
    // 读设置的 await 期间草稿可能被取消或替换，也不能沿用 await 前读到的正文。
    const currentDraft = this.privatePostDrafts.get(draftKey);
    if (currentDraft !== draft) {
      return;
    }
    const text = currentDraft.text.trim();
    // 与最终提交共用同一套闸门：缺正文在这里就提示，不再等用户点了确认才报错。
    const blockReason = privatePostSubmitBlockReason(text, currentDraft.attachments.length, aiIntakeEnabled);
    if (blockReason) {
      await this.sendPrivateMessage(botQqUin, userQqUin, blockReason);
      return;
    }

    this.privatePostDrafts.delete(draftKey);
    this.privatePostPendingConfirms.set(draftKey, {
      ...currentDraft,
      text,
      aiIntakeEnabled,
      updatedAt: Date.now(),
    });
    await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostConfirmPrompt(text, currentDraft.attachments.length, aiIntakeEnabled, currentDraft.anonymous));
  }

  private async submitPrivatePostPendingConfirm({
    bot,
    botQqUin,
    userQqUin,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
  }) {
    // 账号校验交给 createPostFromPrivateDraft（它在错误分支里会把稿件退回草稿）。
    // 这里再查一遍会抛到 catch 之外，用户就永远停在确认态。
    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const pending = this.privatePostPendingConfirms.get(draftKey);
    if (!pending) {
      await this.sendPrivateMessage(botQqUin, userQqUin, "还没有等待确认的投稿。");
      return;
    }

    const result = await this.createPostFromPrivateDraft(bot, userQqUin, pending).catch(async (error) => {
      if (error instanceof BotWorkflowError) {
        // 校验失败（缺图片/超长/账号不可用）不能把用户卡在确认态：退回可编辑草稿，
        // 用户补齐后再 #结束。只有「同一份待确认稿件仍是当前状态」时才恢复，
        // 期间新建的投稿优先保留，旧稿的附件直接清理。
        const stillCurrent = this.privatePostPendingConfirms.get(draftKey) === pending;
        if (stillCurrent) {
          this.privatePostPendingConfirms.delete(draftKey);
          this.privatePostAppendedMessageIds.delete(draftKey);
        }
        const hasNewerState = this.privatePostDrafts.has(draftKey)
          || this.privatePostPendingModes.has(draftKey)
          || this.privatePostPendingConfirms.has(draftKey);
        if (stillCurrent && !hasNewerState) {
          this.privatePostDrafts.set(draftKey, { ...pending, updatedAt: Date.now() });
        } else {
          await this.clearStagedPrivatePostAttachments(pending.uploadedKeys);
        }
        await this.sendPrivateMessage(botQqUin, userQqUin, error.message).catch(() => undefined);
        return null;
      }
      throw error;
    });
    if (!result) {
      return;
    }

    const { post } = result;
    this.privatePostPendingConfirms.delete(draftKey);
    this.privatePostAppendedMessageIds.delete(draftKey);
    const botStylish = await this.resolveBotStylish(bot.tenantId);
    await this.sendPrivateMessage(botQqUin, userQqUin, formatSubmissionSuccess(post.displayId, botStylish.enabled, botStylish.messages("submissionSuccess")));
  }

  private async ensurePrivatePostingAllowed(tenantId: string, userQqUin: string) {
    const operator = await prisma.user.findUnique({
      where: {
        qqUin: BigInt(userQqUin),
      },
      include: {
        memberships: true,
      },
    });
    const membership = operator?.memberships.find((item) => item.tenantId === tenantId);
    if (!operator || !membership || !hasTenantRole(membership.role, "submitter")) {
      throw new BotWorkflowError("这个 QQ 还没有注册本校园墙，请先发 #注册账号。", 404);
    }

    const activeBan = await findActiveBan(tenantId, operator.id);
    if (activeBan) {
      throw new BotWorkflowError(`账号已被封禁：${activeBan.comment}`, 403);
    }

    return { operator, membership };
  }

  /** 没有 message_id 时的重投判据：同一段正文 + 同一组图片再发一次就忽略。 */
  private buildPrivatePostAppendFingerprint(text: string, imageSegments: unknown[]) {
    const trimmed = text.trim();
    const images = imageSegments
      .map((segment) => {
        const data = (segment as { data?: Record<string, unknown> } | null)?.data;
        return String(data?.file ?? data?.url ?? "");
      })
      .filter(Boolean);
    if (!trimmed && images.length === 0) {
      return "";
    }
    return `fp:${trimmed}|${images.join(",")}`;
  }

  /** 同一 draftKey 的写操作排队执行。 */
  private async withPrivatePostLock<T>(draftKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.privatePostLocks.get(draftKey) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    const settled = current.then(() => undefined, () => undefined);
    this.privatePostLocks.set(draftKey, settled);
    try {
      return await current;
    } finally {
      if (this.privatePostLocks.get(draftKey) === settled) {
        this.privatePostLocks.delete(draftKey);
      }
    }
  }

  /** 目标对象是否仍是该用户的当前草稿/待选模式/待确认稿件（防止await 期间被替换或提交）。 */
  private isPrivatePostContentTargetCurrent(
    draftKey: string,
    target: PrivatePostDraft | PrivatePostPendingMode | PrivatePostPendingConfirm,
  ) {
    return this.privatePostDrafts.get(draftKey) === target
      || this.privatePostPendingModes.get(draftKey) === target
      || this.privatePostPendingConfirms.get(draftKey) === target;
  }

  private async clearPrivatePostDraft(draftKey: string) {
    const existing = this.privatePostDrafts.get(draftKey);
    if (!existing) {
      return;
    }
    this.privatePostDrafts.delete(draftKey);
    if (this.config && existing.uploadedKeys.length > 0) {
      await deleteAttachmentObjects(this.config, existing.uploadedKeys).catch((error) => {
        this.logger.warn({ error, draftKey }, "failed to cleanup replaced private post draft attachments");
      });
    }
  }

  private async clearPrivatePostPending(draftKey: string) {
    const existing = this.privatePostPendingModes.get(draftKey);
    if (!existing) {
      return;
    }
    this.privatePostPendingModes.delete(draftKey);
    if (this.config && existing.uploadedKeys.length > 0) {
      await deleteAttachmentObjects(this.config, existing.uploadedKeys).catch((error) => {
        this.logger.warn({ error, draftKey }, "failed to cleanup pending private post attachments");
      });
    }
  }

  private async clearPrivatePostPendingConfirm(draftKey: string) {
    this.privatePostAppendedMessageIds.delete(draftKey);
    const existing = this.privatePostPendingConfirms.get(draftKey);
    if (!existing) {
      return;
    }
    this.privatePostPendingConfirms.delete(draftKey);
    if (this.config && existing.uploadedKeys.length > 0) {
      await deleteAttachmentObjects(this.config, existing.uploadedKeys).catch((error) => {
        this.logger.warn({ error, draftKey }, "failed to cleanup pending private post confirm attachments");
      });
    }
  }

  private async clearReviewPublishModeSelection(key: string) {
    const existing = this.reviewPublishModeSelections.get(key);
    if (!existing) {
      return;
    }
    this.reviewPublishModeSelections.delete(key);
    if (this.config && existing.uploadedKeys.length > 0) {
      await deleteAttachmentObjects(this.config, existing.uploadedKeys).catch((error) => {
        this.logger.warn({ error, key }, "failed to cleanup review publish mode selection attachments");
      });
    }
  }

  private getReviewPublishModeSelectionKey(botQqUin: string, operatorQqUin: string) {
    return `${botQqUin}:${operatorQqUin}`;
  }

  private async clearStagedPrivatePostAttachments(uploadedKeys: string[]) {
    if (!this.config || uploadedKeys.length === 0) {
      return;
    }

    await deleteAttachmentObjects(this.config, uploadedKeys).catch((error) => {
      this.logger.warn({ error }, "failed to cleanup staged private post attachments");
    });
  }

  private async stageReviewPublishAttachments(
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null },
    event: OneBotMessageEvent,
    permit: TenantInteractionPermit,
  ): Promise<{ attachments: PostAttachment[]; uploadedKeys: string[] }> {
    const imageSegments = extractOneBotImageSegments(event.message);
    if (imageSegments.length === 0) {
      return { attachments: [], uploadedKeys: [] };
    }
    if (imageSegments.length > 9) {
      throw new BotWorkflowError("最多 9 张图片", 400);
    }
    if (!this.config) {
      throw new BotWorkflowError("当前环境未配置附件存储，无法通过图片投稿", 503);
    }

    const compression = await readTenantImageCompression(prisma, bot.tenantId);
    const imageUploadLimits = resolveImageUploadLimits({
      maxSizeMb: compression.maxSizeMb,
      compressionEnabled: compression.enabled,
    });
    const sourceFetchLimits = {
      maxBytes: imageUploadLimits.sourceMaxBytes,
      sizeErrorMessage: buildImageSourceSizeErrorMessage({
        compressionEnabled: compression.enabled,
        maxSizeMb: compression.maxSizeMb,
      }),
    };
    const attachments: PostAttachment[] = [];
    const uploadedKeys: string[] = [];

    try {
      for (const segment of imageSegments) {
        if (!this.interactionFence.isCurrent(permit)) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const source = await this.resolvePrivatePostImageSource(
          bot.qqUin.toString(),
          bot.tenantId,
          permit,
          segment,
          sourceFetchLimits,
        );
        const fileName = source.fileName || normalizeImageFileName(source.url) || "attachment.jpg";
        const compressed = await compressImageBuffer(source.bytes, source.contentType, compression);
        const sizeValidation = validateProcessedImageSize(compressed.byteLength, compression.maxSizeMb);
        if (!sizeValidation.ok) {
          throw new BotWorkflowError(sizeValidation.message, sizeValidation.status);
        }
        const uploaded = await runWithActiveTenantLease(prisma, bot.tenantId, async () => {
          if (!this.interactionFence.isCurrent(permit)) {
            throw new BotWorkflowError("校园墙已暂停或归档", 409);
          }
          return uploadAttachmentBytes({
            config: this.config!,
            tenantId: bot.tenantId,
            kind: "image",
            contentType: source.contentType,
            fileName,
            body: compressed,
          });
        });
        if (!uploaded.active) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const attachment = uploaded.value;
        if (!this.interactionFence.isCurrent(permit)) {
          await deleteAttachmentObjects(this.config!, [attachment.key]).catch(() => undefined);
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        attachments.push(attachment);
        uploadedKeys.push(attachment.key);
      }
      return { attachments, uploadedKeys };
    } catch (error) {
      if (this.config && uploadedKeys.length > 0) {
        await deleteAttachmentObjects(this.config, uploadedKeys).catch((cleanupError) => {
          this.logger.warn({ error: cleanupError }, "failed to cleanup review publish attachment upload");
        });
      }
      throw error;
    }
  }

  private async findFirstWallAuthor(tenantId: string, botId?: string) {
    const bots = await prisma.botAccount.findMany({
      where: {
        tenantId,
        enabled: true,
        ...(botId ? { id: botId } : {}),
      },
      orderBy: { createdAt: "asc" },
      take: 1,
    });
    const firstBot = bots[0] ?? null;
    if (!firstBot) {
      throw new BotWorkflowError("当前校园墙没有可用墙号，无法以墙的身份发布", 409);
    }

    const existing = await prisma.user.findUnique({
      where: { qqUin: firstBot.qqUin },
    });
    if (existing) {
      return existing;
    }

    const passwordHash = await hashPassword(generateBotPassword());
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          qqUin: firstBot.qqUin,
          displayName: firstBot.displayName || `QQ ${firstBot.qqUin.toString()}`,
          passwordHash,
          passwordChangeRequired: true,
        },
      });
      const existingMembership = await tx.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId, userId: user.id } },
      });
      if (!existingMembership) {
        await tx.tenantMembership.create({
          data: {
            tenantId,
            userId: user.id,
            role: "reviewer",
          },
        });
      }
      return user;
    });
  }

  private async createApprovedPostFromReviewPublish({
    bot,
    operatorQqUin,
    text,
    attachments,
    uploadedKeys,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    operatorQqUin: string;
    text: string;
    attachments: PostAttachment[];
    uploadedKeys: string[];
  }) {
    const access = await this.ensurePrivatePostingAllowed(bot.tenantId, operatorQqUin);
    const wallAuthor = await this.findFirstWallAuthor(bot.tenantId, bot.id);
    const trimmedText = text.trim();
    if (!trimmedText) {
      await this.clearReviewPublishAttachments(uploadedKeys);
      throw new BotWorkflowError("发布内容不能为空", 400);
    }
    if (trimmedText.length > 1_000) {
      await this.clearReviewPublishAttachments(uploadedKeys);
      throw new BotWorkflowError("发布内容太长，请控制在 1000 字以内", 400);
    }

    const injectionResult = detectPostInjection({ text: trimmedText });
    if (injectionResult.detected) {
      await this.clearReviewPublishAttachments(uploadedKeys);
      throw new BotWorkflowError(`发布内容不安全：${injectionResult.reason}`, 400);
    }

    let post: Awaited<ReturnType<typeof prisma.post.create>> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        post = await prisma.$transaction(
          async (tx) => {
            if (!await lockActiveTenantRuntime(tx, bot.tenantId)) {
              throw new BotWorkflowError("校园墙已暂停或归档", 409);
            }

            const tenant = await tx.tenant.update({
              where: { id: bot.tenantId },
              data: { nextPostDisplayId: { increment: 1 } },
              select: { nextPostDisplayId: true },
            });
            const displayId = tenant.nextPostDisplayId - 1;

            return tx.post.create({
              data: {
                tenantId: bot.tenantId,
                authorId: wallAuthor.id,
                displayId,
                text: trimmedText,
                anonymous: false,
                attachments,
                status: "approved",
                logs: {
                  create: {
                    tenantId: bot.tenantId,
                    actorId: access.operator.id,
                    newStatus: "approved",
                    comment: "审核群发布命令创建，已进入发布队列",
                  },
                },
              },
            });
          },
          { isolationLevel: TransactionIsolationLevel.Serializable, maxWait: 15_000, timeout: 60_000 },
        );
        break;
      } catch (error) {
        if (error instanceof BotWorkflowError) {
          throw error;
        }
        if (isTransactionSerializationFailure(error) && attempt < 2) {
          continue;
        }
        throw error;
      }
    }

    if (!post) {
      await this.clearReviewPublishAttachments(uploadedKeys);
      throw new BotWorkflowError("发布失败，请稍后再试", 503);
    }

    await writeAuditLog({
      tenantId: bot.tenantId,
      actorId: access.operator.id,
      action: "bot.publish.create_post",
      targetType: "post",
      targetId: post.id,
      detail: {
        displayId: post.displayId,
        botQqUin: bot.qqUin.toString(),
        operatorQqUin,
        attachmentCount: attachments.length,
      },
    });

    const publishMode = await readTenantPublishMode(prisma, bot.tenantId);
    if (publishMode.mode === "accumulate") {
      await addApprovedPostToBatch(this.queue, bot.tenantId, post.id, access.operator.id, this.logger);
    } else {
      await enqueuePublishFanout(this.queue, bot.tenantId, post.id, access.operator.id);
    }

    return { post, publishMode };
  }

  private async clearReviewPublishAttachments(uploadedKeys: string[]) {
    if (!this.config || uploadedKeys.length === 0) {
      return;
    }
    await deleteAttachmentObjects(this.config, uploadedKeys).catch((error) => {
      this.logger.warn({ error }, "failed to cleanup review publish attachments");
    });
  }

  private async readReviewPublishAttachmentsAsImages(attachments: PostAttachment[]): Promise<Array<{ name: string; bytes: Uint8Array }>> {
    if (!this.config) {
      return [];
    }
    const storage = getStorageDriver(this.config);
    const results: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const attachment of attachments) {
      const object = await storage.getBytes(attachment.key);
      if (!object) {
        throw new BotWorkflowError("无法读取已选择的图片附件，请重新发布", 400);
      }
      results.push({ name: attachment.fileName || "image.jpg", bytes: object.bytes });
    }
    return results;
  }

  private async stagePrivatePostAttachments(
    bot: { qqUin: bigint; tenantId: string },
    event: OneBotMessageEvent,
    permit: TenantInteractionPermit,
  ): Promise<{ attachments: PostAttachment[]; uploadedKeys: string[] }> {
    const imageSegments = extractOneBotImageSegments(event.message);
    if (imageSegments.length === 0) {
      return { attachments: [], uploadedKeys: [] };
    }
    if (imageSegments.length > 9) {
      throw new BotWorkflowError("最多 9 张图片", 400);
    }
    if (!this.config) {
      throw new BotWorkflowError("当前环境未配置附件存储，无法通过图片投稿", 503);
    }

    const compression = await readTenantImageCompression(prisma, bot.tenantId);
    const imageUploadLimits = resolveImageUploadLimits({
      maxSizeMb: compression.maxSizeMb,
      compressionEnabled: compression.enabled,
    });
    const sourceFetchLimits = {
      maxBytes: imageUploadLimits.sourceMaxBytes,
      sizeErrorMessage: buildImageSourceSizeErrorMessage({
        compressionEnabled: compression.enabled,
        maxSizeMb: compression.maxSizeMb,
      }),
    };
    const attachments: PostAttachment[] = [];
    const uploadedKeys: string[] = [];

    try {
      for (const segment of imageSegments) {
        if (!this.interactionFence.isCurrent(permit)) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const source = await this.resolvePrivatePostImageSource(
          bot.qqUin.toString(),
          bot.tenantId,
          permit,
          segment,
          sourceFetchLimits,
        );
        const fileName = source.fileName || normalizeImageFileName(source.url) || "attachment.jpg";
        const compressed = await compressImageBuffer(source.bytes, source.contentType, compression);
        const sizeValidation = validateProcessedImageSize(compressed.byteLength, compression.maxSizeMb);
        if (!sizeValidation.ok) {
          throw new BotWorkflowError(sizeValidation.message, sizeValidation.status);
        }
        const uploaded = await runWithActiveTenantLease(prisma, bot.tenantId, async () => {
          if (!this.interactionFence.isCurrent(permit)) {
            throw new BotWorkflowError("校园墙已暂停或归档", 409);
          }
          return uploadAttachmentBytes({
            config: this.config!,
            tenantId: bot.tenantId,
            kind: "image",
            contentType: source.contentType,
            fileName,
            body: compressed,
          });
        });
        if (!uploaded.active) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const attachment = uploaded.value;
        if (!this.interactionFence.isCurrent(permit)) {
          await deleteAttachmentObjects(this.config!, [attachment.key]).catch(() => undefined);
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        attachments.push(attachment);
        uploadedKeys.push(attachment.key);
      }
      return { attachments, uploadedKeys };
    } catch (error) {
      if (this.config && uploadedKeys.length > 0) {
        await deleteAttachmentObjects(this.config, uploadedKeys).catch((cleanupError) => {
          this.logger.warn({ error: cleanupError }, "failed to cleanup private post attachment upload");
        });
      }
      throw error;
    }
  }

  private async resolvePrivatePostImageSource(
    botQqUin: string,
    tenantId: string,
    permit: TenantInteractionPermit,
    segment: { data?: Record<string, unknown> },
    limits: PrivatePostImageFetchLimits,
  ) {
    const data = segment.data ?? {};
    const fileName = normalizeImageFileName(data.file_name ?? data.filename ?? data.name ?? data.file ?? data.url);
    const directSource = typeof (data.url ?? data.file) === "string" ? String(data.url ?? data.file).trim() : null;
    if (directSource?.startsWith("base64://")) {
      return await this.fetchPrivatePostImageWithLease(tenantId, permit, directSource, fileName, limits);
    }

    const directUrl = readImageUrlCandidate(data.url ?? data.file);
    if (directUrl) {
      return await this.fetchPrivatePostImageWithLease(tenantId, permit, directUrl, fileName, limits);
    }

    const fileToken = readImageTokenCandidate(data.file);
    if (fileToken) {
      try {
        const response = await this.callAction(botQqUin, "get_image", { file: fileToken });
        if (!this.interactionFence.isCurrent(permit)) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const resolvedUrl = extractImageUrlFromOneBotResponse(response);
        if (resolvedUrl) {
          return await this.fetchPrivatePostImageWithLease(tenantId, permit, resolvedUrl, fileName, limits);
        }
      } catch (error) {
        if (error instanceof BotWorkflowError && [409, 413].includes(error.statusCode)) {
          throw error;
        }
        this.logger.debug({ error, botQqUin }, "onebot get_image fallback failed");
      }
    }

    throw new BotWorkflowError("无法读取图片附件，请重新发送图片", 400);
  }

  private async fetchPrivatePostImageWithLease(
    tenantId: string,
    permit: TenantInteractionPermit,
    source: string,
    fileName: string | undefined,
    limits: PrivatePostImageFetchLimits,
  ) {
    const fetched = await runWithActiveTenantLease(prisma, tenantId, async () => {
      if (!this.interactionFence.isCurrent(permit)) {
        throw new BotWorkflowError("校园墙已暂停或归档", 409);
      }
      return fetchPrivatePostImage(source, fileName, limits);
    });
    if (!fetched.active || !this.interactionFence.isCurrent(permit)) {
      throw new BotWorkflowError("校园墙已暂停或归档", 409);
    }
    return fetched.value;
  }

  private async resolveReviewGroupImageSource(
    botQqUin: string,
    tenantId: string,
    permit: TenantInteractionPermit,
    segment: { data?: Record<string, unknown> },
  ) {
    const data = segment.data ?? {};
    const fileName = normalizeImageFileName(data.file_name ?? data.filename ?? data.name ?? data.file ?? data.url);
    const directSource = typeof (data.url ?? data.file) === "string" ? String(data.url ?? data.file).trim() : null;
    if (directSource?.startsWith("base64://")) {
      return await this.fetchPrivatePostImageWithLease(tenantId, permit, directSource, fileName, defaultPrivatePostImageFetchLimits);
    }

    const directUrl = readImageUrlCandidate(data.url ?? data.file);
    if (directUrl) {
      return await this.fetchPrivatePostImageWithLease(tenantId, permit, directUrl, fileName, defaultPrivatePostImageFetchLimits);
    }

    const fileToken = readImageTokenCandidate(data.file);
    if (fileToken) {
      try {
        const response = await this.callAction(botQqUin, "get_image", { file: fileToken });
        if (!this.interactionFence.isCurrent(permit)) {
          throw new BotWorkflowError("校园墙已暂停或归档", 409);
        }
        const resolvedUrl = extractImageUrlFromOneBotResponse(response);
        if (resolvedUrl) {
          return await this.fetchPrivatePostImageWithLease(tenantId, permit, resolvedUrl, fileName, defaultPrivatePostImageFetchLimits);
        }
      } catch (error) {
        if (error instanceof BotWorkflowError && [409, 413].includes(error.statusCode)) {
          throw error;
        }
        this.logger.debug({ error, botQqUin }, "onebot get_image fallback failed");
      }
    }

    throw new BotWorkflowError("无法读取图片附件，请重新发送图片", 400);
  }

  private formatPrivatePostDraftSummary(text: string, attachmentCount: number, anonymous: boolean, stylishEnabled = false, aiIntakeEnabled = false) {
    void text;
    void attachmentCount;
    void anonymous;
    return formatPrivatePostDraftPrompt(stylishEnabled, aiIntakeEnabled);
  }

  private formatPrivatePostPendingSummary(text: string, attachmentCount: number, stylishEnabled = false, aiIntakeEnabled = false) {
    void text;
    void attachmentCount;
    return formatPrivatePostModePrompt(stylishEnabled, aiIntakeEnabled);
  }

  private async selectPrivatePostMode({
    bot,
    botQqUin,
    userQqUin,
    anonymous,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
    anonymous: boolean;
  }) {
    await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);

    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const pending = this.privatePostPendingModes.get(draftKey);
    if (!pending) {
      await this.sendPrivateMessage(botQqUin, userQqUin, "请先发「投稿」开始对话框投稿。");
      return;
    }

    this.privatePostPendingModes.delete(draftKey);
    this.privatePostDrafts.set(draftKey, {
      tenantId: pending.tenantId,
      text: pending.text,
      anonymous,
      attachments: pending.attachments,
      uploadedKeys: pending.uploadedKeys,
      updatedAt: Date.now(),
      history: pending.history,
      aiIntakeEnabled: pending.aiIntakeEnabled,
    });

    if (pending.submitAfterModeSelection) {
      await this.requestPrivatePostSubmitConfirmation({ bot, botQqUin, userQqUin });
      return;
    }

    const privateStylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostBodyStart(privateStylishEnabled, pending.aiIntakeEnabled === true));
  }

  private async undoPrivatePostDraftEntry({
    bot,
    botQqUin,
    userQqUin,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null };
    botQqUin: string;
    userQqUin: string;
  }) {
    await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);

    const draftKey = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    const pending = this.privatePostPendingModes.get(draftKey);
    if (pending) {
      const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
      const undone = await this.popPrivatePostHistoryEntry(draftKey, pending, stylishEnabled);
      if (!undone) {
        await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostModePrompt(stylishEnabled, pending.aiIntakeEnabled === true));
        return;
      }
      await this.sendPrivateMessage(botQqUin, userQqUin, this.formatPrivatePostPendingSummary(pending.text, pending.attachments.length, stylishEnabled, pending.aiIntakeEnabled === true));
      return;
    }

    const pendingConfirm = this.privatePostPendingConfirms.get(draftKey);
    if (pendingConfirm) {
      const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
      await this.popPrivatePostHistoryEntry(draftKey, pendingConfirm, stylishEnabled);
      await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostConfirmPrompt(pendingConfirm.text, pendingConfirm.attachments.length, pendingConfirm.aiIntakeEnabled, pendingConfirm.anonymous));
      return;
    }

    const draft = this.privatePostDrafts.get(draftKey);
    if (!draft) {
      await this.sendPrivateMessage(botQqUin, userQqUin, "请先发「投稿」开始对话框投稿。");
      return;
    }

    const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
    const undone = await this.popPrivatePostHistoryEntry(draftKey, draft, stylishEnabled);
    if (!undone) {
      await this.sendPrivateMessage(botQqUin, userQqUin, formatPrivatePostDraftPrompt(stylishEnabled, draft.aiIntakeEnabled === true));
      return;
    }
    await this.sendPrivateMessage(botQqUin, userQqUin, this.formatPrivatePostDraftSummary(draft.text, draft.attachments.length, draft.anonymous, stylishEnabled, draft.aiIntakeEnabled === true));
  }

  private async popPrivatePostHistoryEntry(draftKey: string, target: PrivatePostDraft | PrivatePostPendingMode, stylishEnabled = false) {
    const entry = target.history.pop();
    if (!entry) {
      return null;
    }

    // #撤回 只让被撤掉的那条能重新追加：文本条目按指纹精确删除，
    // 保留其它仍在草稿里的消息的重投保护。图片条目没有稳定指纹，只能整组放开。
    const appendedIds = this.privatePostAppendedMessageIds.get(draftKey);
    if (appendedIds) {
      if (entry.type === "text") {
        appendedIds.delete(`fp:${entry.text}|`);
      } else {
        appendedIds.clear();
      }
      if (appendedIds.size === 0) {
        this.privatePostAppendedMessageIds.delete(draftKey);
      }
    }

    if (entry.type === "text") {
      target.text = this.rebuildPrivatePostText(target.history);
      target.updatedAt = Date.now();
      return formatUndoText(stylishEnabled);
    }

    target.attachments.splice(-entry.attachmentCount, entry.attachmentCount);
    target.uploadedKeys = target.uploadedKeys.filter((key) => !entry.uploadedKeys.includes(key));
    target.updatedAt = Date.now();
    await this.clearStagedPrivatePostAttachments(entry.uploadedKeys).catch((error) => {
      this.logger.warn({ error, draftKey }, "failed to cleanup undone private post attachments");
    });
    return formatUndoImages(entry.attachmentCount, stylishEnabled);
  }

  private rebuildPrivatePostText(history: PrivatePostHistoryEntry[]) {
    return history
      .filter((entry): entry is Extract<PrivatePostHistoryEntry, { type: "text" }> => entry.type === "text")
      .map((entry) => entry.text)
      .join("\n")
      .trim();
  }

  private extractSemanticAppendText(currentText: string, semanticText: string) {
    const current = currentText.trim();
    const next = semanticText.trim();
    if (!next) {
      return "";
    }
    if (!current) {
      return next;
    }
    if (next === current) {
      return "";
    }
    if (next.startsWith(current)) {
      return next.slice(current.length).replace(/^\s+/, "").trim();
    }
    return next;
  }

  private async createPostFromPrivateDraft(
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null },
    userQqUin: string,
    draft: PrivatePostDraft,
  ) {
    const access = await this.ensurePrivatePostingAllowed(bot.tenantId, userQqUin);
    const text = draft.text.trim();
    const aiIntakeEnabled = await this.readPrivatePostAiIntakeEnabled(bot.tenantId);
    const blockReason = privatePostSubmitBlockReason(text, draft.attachments.length, aiIntakeEnabled);
    if (blockReason) {
      throw new BotWorkflowError(blockReason, 400);
    }

    // 注入检测：XSS、CSS、代码、CQ 码
    const injectionResult = detectPostInjection({ text });
    if (injectionResult.detected) {
      // 自动封禁一天
      await createAutoBan({
        tenantId: bot.tenantId,
        userId: access.operator.id,
        operatorId: access.operator.id,
        reason: injectionResult.reason,
        onBan: async (userId, allTenantIds, endsAt) => {
          const user = await prisma.user.findUnique({ where: { id: userId } });
          if (!user) return;
          const tenant = await prisma.tenant.findUnique({ where: { id: bot.tenantId } });
          const tenantName = tenant?.name ?? "校园墙";
          const qqUin = user.qqUin.toString();
          await this.sendPrivateMessageViaTenantBots(bot.tenantId, qqUin, formatBanNotify(tenantName, injectionResult.reason, endsAt));
        },
      }).catch((banErr: unknown) => {
        this.logger.warn({ error: banErr }, "failed to create auto ban");
      });

      throw new BotWorkflowError(`投稿包含不安全内容，账号已被封禁 24 小时：${injectionResult.reason}`, 403);
    }

    const initialStatus = "pending_approval";
    const logComment = "QQ 私聊投稿创建";

    let post: Awaited<ReturnType<typeof prisma.post.create>> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        post = await prisma.$transaction(
          async (tx) => {
            if (!await lockActiveTenantRuntime(tx, bot.tenantId)) {
              throw new BotWorkflowError("校园墙已暂停或归档", 409);
            }
            if (initialStatus === "pending_approval") {
              const pendingPostLimit = await readTenantPendingPostLimit(tx, bot.tenantId);
              if (pendingPostLimit > 0) {
                const pendingCount = await tx.post.count({
                  where: {
                    tenantId: bot.tenantId,
                    authorId: access.operator.id,
                    status: "pending_approval",
                  },
                });
                if (pendingCount >= pendingPostLimit) {
                  throw new BotWorkflowError(
                    `你还有 ${pendingCount} 条稿件待审核，当前校园墙最多同时保留 ${pendingPostLimit} 条待审核稿件。`,
                    409,
                  );
                }
              }
            }

            const tenant = await tx.tenant.update({
              where: {
                id: bot.tenantId,
              },
              data: {
                nextPostDisplayId: {
                  increment: 1,
                },
              },
              select: {
                nextPostDisplayId: true,
              },
            });
            const displayId = tenant.nextPostDisplayId - 1;

            return tx.post.create({
              data: {
                tenantId: bot.tenantId,
                authorId: access.operator.id,
                displayId,
                text,
                anonymous: draft.anonymous,
                attachments: draft.attachments,
                status: initialStatus,
                logs: {
                  create: {
                    tenantId: bot.tenantId,
                    actorId: access.operator.id,
                    newStatus: initialStatus,
                    comment: logComment,
                  },
                },
              },
            });
          },
          { isolationLevel: TransactionIsolationLevel.Serializable, maxWait: 15_000, timeout: 60_000 },
        );
        break;
      } catch (error) {
        if (error instanceof BotWorkflowError) {
          throw error;
        }
        if (isTransactionSerializationFailure(error) && attempt < 2) {
          continue;
        }
        throw error;
      }
    }

    if (!post) {
      throw new BotWorkflowError("投稿人数较多，请稍后再试", 503);
    }

    await writeAuditLog({
      tenantId: bot.tenantId,
      actorId: access.operator.id,
      action: "bot.post.create",
      targetType: "post",
      targetId: post.id,
      detail: {
        botQqUin: bot.qqUin.toString(),
        userQqUin,
        attachmentCount: draft.attachments.length,
      },
    });

    if (shouldNotifyReviewGroupAfterPrivatePostCreate(post)) {
      await this.notifyNewPost(post.id).catch((error) => {
        this.logger.warn({ error, postId: post.id }, "failed to notify review group from private post");
      });
    }
    void assessPostForReview({ tenantId: bot.tenantId, postId: post.id, logger: this.logger, onAssessmentReady: (readyPostId) => this.notifyAiReviewAssistance(readyPostId) }).catch((error) => {
      this.logger.warn({ error, postId: post.id }, "failed to assess private post for AI review");
    });

    return { post };
  }

  // 竞选相关通知：审核群与私信均走现有 review 通道。
  async notifyNewCampaign(campaignId: string) {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { author: true },
    });
    if (!campaign) return;
    const bots = await prisma.botAccount.findMany({
      where: { tenantId: campaign.tenantId, enabled: true, reviewGroupId: { not: null } },
      orderBy: { createdAt: "asc" },
    });
    const text = `竞选 #${campaign.displayId} 「${campaign.title}」待审核，可用 #投票通过 ${campaign.displayId} 或 #投票拒绝 <理由> ${campaign.displayId} 处理。`;
    for (const bot of bots) {
      if (!bot.reviewGroupId) continue;
      const status = this.getBotConnectionStatus(bot.qqUin.toString());
      if (!status.online) continue;
      try {
        await this.sendGroupMessage(bot.qqUin.toString(), bot.reviewGroupId, text);
      } catch (error) {
        this.logger.warn({ botId: bot.id, error }, "failed to notify review group for campaign");
      }
    }
    if (!campaign.anonymous && campaign.author) {
      void this.sendPrivateMessageViaTenantBots(campaign.tenantId, campaign.author.qqUin, `你发起的竞选 #${campaign.displayId}「${campaign.title}」已进入审核队列。`);
    }
  }

  async notifyCampaignApproved(campaignId: string) {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { author: true },
    });
    if (!campaign) return;
    if (!campaign.anonymous && campaign.author) {
      void this.sendPrivateMessageViaTenantBots(campaign.tenantId, campaign.author.qqUin, `你的竞选 #${campaign.displayId}「${campaign.title}」已通过审核，开始计时并开放投票。`);
    }
  }

  async notifyCampaignRejected(campaignId: string, reason: string | null) {
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { author: true },
    });
    if (!campaign) return;
    if (!campaign.anonymous && campaign.author) {
      const text = reason
        ? `你的竞选 #${campaign.displayId}「${campaign.title}」未通过审核。理由：${reason}`
        : `你的竞选 #${campaign.displayId}「${campaign.title}」未通过审核。`;
      void this.sendPrivateMessageViaTenantBots(campaign.tenantId, campaign.author.qqUin, text);
    }
  }

  async notifyCampaignTakenDown(campaignId: string, adminId: string) {
    void adminId;
    const campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { author: true },
    });
    if (!campaign) return;
    if (!campaign.anonymous && campaign.author) {
      void this.sendPrivateMessageViaTenantBots(campaign.tenantId, campaign.author.qqUin, `你的竞选 #${campaign.displayId}「${campaign.title}」已被管理员下架，不再接受投票。`);
    }
  }

  // 毕业去向相关通知：新记录进入审核队列、审核通过/驳回。
  async notifyNewGraduation(graduationId: string) {
    const record = await prisma.userGraduation.findUnique({
      where: { id: graduationId },
      include: { author: true },
    });
    if (!record) return;
    const bots = await prisma.botAccount.findMany({
      where: { tenantId: record.tenantId, enabled: true, reviewGroupId: { not: null } },
      orderBy: { createdAt: "asc" },
    });
    const authorName = record.author.displayName ?? record.author.qqUin.toString();
    // 用户可控字段先转义 CQ 码并压平换行，防止注入 [CQ:...] 段或伪造指令行。
    const singleLine = (value: string) => escapeCqCode(value).replace(/\r?\n/g, " ");
    const text = `毕业去向 #${record.displayId} 待审核：${singleLine(authorName)} 提交 ${record.graduationYear} 届（${record.classYear} 级）· ${singleLine(record.education)} · ${singleLine(record.destination)}。可用 #毕业通过 ${record.displayId} 或 #毕业拒绝 <理由> ${record.displayId} 处理。`;
    for (const bot of bots) {
      if (!bot.reviewGroupId) continue;
      const status = this.getBotConnectionStatus(bot.qqUin.toString());
      if (!status.online) continue;
      try {
        await this.sendGroupMessage(bot.qqUin.toString(), bot.reviewGroupId, text);
      } catch (error) {
        this.logger.warn({ botId: bot.id, error }, "failed to notify review group for graduation");
      }
    }
    void this.sendPrivateMessageViaTenantBots(record.tenantId, record.author.qqUin, `你提交的毕业去向 #${record.displayId} 已进入审核队列。`);
  }

  async notifyGraduationReviewed(graduationId: string, status: "approved" | "rejected", reason?: string | null) {
    const record = await prisma.userGraduation.findUnique({
      where: { id: graduationId },
      include: { author: true },
    });
    if (!record) return;
    const message = status === "approved"
      ? `你提交的毕业去向 #${record.displayId} 已通过审核。`
      : (reason ? `你提交的毕业去向 #${record.displayId} 未通过审核。理由：${reason}` : `你提交的毕业去向 #${record.displayId} 未通过审核。`);
    void this.sendPrivateMessageViaTenantBots(record.tenantId, record.author.qqUin, message);
  }

  private async handleGroupMessage(event: OneBotMessageEvent) {
    const botQqUin = normalizeId(event.self_id);
    const groupId = normalizeId(event.group_id);
    const operatorQqUin = normalizeId(event.user_id);
    if (!botQqUin || !groupId || !operatorQqUin || botQqUin === operatorQqUin) {
      return;
    }

    const bot = await findEnabledBot(botQqUin).catch(() => null);
    if (!bot) {
      return;
    }
    const reviewGroupId = normalizeId(bot.reviewGroupId ?? undefined);
    const privateForwardGroupId = resolvePrivateForwardGroupId(bot);
    const isReviewGroup = reviewGroupId === groupId;
    // 私聊消息转发到哪个群，就由哪个群承担 #回复（转发关闭时没有群可回复）。
    const isPrivateReplyGroup = privateForwardGroupId !== null && normalizeId(privateForwardGroupId) === groupId;
    if (!isReviewGroup && !isPrivateReplyGroup) {
      return;
    }

    const plainText = extractPlainText(event);

    // 引用消息预解析：用于多墙号去重路由与稿件编号解析（命令必须 @ 机器人才生效）。
    const quoted = await this.fetchQuotedReplyMessage(event, botQqUin, plainText);
    const quotedSenderId = quoted?.senderId ?? null;
    const quotedBotRow = quotedSenderId && quotedSenderId !== botQqUin
      ? await this.findBotAccountByQqUin(quotedSenderId).catch(() => null)
      : null;
    // 被引用消息来自本墙号自身或同租户墙号时，才作为多墙号被同时 @ 的去重路由依据；
    // 跨租户墙号的消息不劫持当前租户的 @ 路由，避免 # 命令被错误租户的墙号执行。
    const quotedBotSenderQqUin = quotedSenderId !== null && (quotedSenderId === botQqUin || quotedBotRow?.tenantId === bot.tenantId)
      ? quotedSenderId
      : null;

    let command = parseReviewGroupCommand(plainText);

    // 如果没有以 # 或 / 明确给出命令，但消息是 @ 机器人的短命令（比如 过/拒），支持基于 mention 的快捷命令。
    // 仅引用而不 @ 时指令不生效。
    if (!command && isMentioningBot(event, botQqUin)) {
      command = parseReviewGroupShortCommand(plainText);
    }

    // 私聊转发群只处理 #回复，其余审核指令仍然只属于审核群。
    if (!isReviewGroup && command?.name !== "回复") {
      return;
    }


    if (!command) {
      // 审核群里直接发「帮助」/help（不带 # 也行）就回指令清单；仍交给首选 Bot，避免多墙号各回一遍。
      // 单独的「？」不触发：群里问号多是追问稿件，刷清单会打断审核对话。
      if (isReviewGroup && isReviewGroupHelpCommandText(plainText)) {
        if (await this.shouldHandleReviewGroupCommandHere(event, bot, botQqUin, quotedBotSenderQqUin)) {
          await this.sendGroupMessage(botQqUin, groupId, await this.resolveReviewGroupHelpText(bot, isPrivateReplyGroup)).catch((error) => {
            this.logger.warn({ error, botQqUin, groupId }, "failed to send review group help");
          });
        }
        return;
      }

      const publishModeSelectionKey = this.getReviewPublishModeSelectionKey(botQqUin, operatorQqUin);
      const pendingPublishModeSelection = this.reviewPublishModeSelections.get(publishModeSelectionKey);
      const normalizedReply = plainText.trim();
      if (pendingPublishModeSelection && (normalizedReply === "1" || normalizedReply === "2" || normalizedReply === "3" || normalizedReply === "取消")) {
        const selection = pendingPublishModeSelection;
        await this.clearReviewPublishModeSelection(publishModeSelectionKey);
        if (normalizedReply === "3" || normalizedReply === "取消") {
          await this.clearReviewPublishAttachments(selection.uploadedKeys);
          await this.sendGroupMessage(botQqUin, groupId, "已取消本次发布。");
          return;
        }
        try {
          if (normalizedReply === "1") {
            const images = selection.attachments.length > 0 ? await this.readReviewPublishAttachmentsAsImages(selection.attachments) : undefined;
            const result = await publishTextDirectViaBot({
              botQqUin,
              groupId,
              operatorQqUin,
              text: selection.text,
              ...(images ? { images } : {}),
            });
            await this.clearReviewPublishAttachments(selection.uploadedKeys);
            const stylishEnabled = await this.resolveStylishEnabled(bot.tenantId);
            await this.sendGroupMessage(botQqUin, groupId, formatBotPublishSuccess(stylishEnabled, result.qzoneTid ?? undefined));
            return;
          }
          const created = await this.createApprovedPostFromReviewPublish({
            bot,
            operatorQqUin,
            text: selection.text,
            attachments: selection.attachments,
            uploadedKeys: selection.uploadedKeys,
          });
          await this.clearReviewPublishAttachments(selection.uploadedKeys);
          await this.sendGroupMessage(
            botQqUin,
            groupId,
            `已以墙的身份投稿发布，稿件 #${created.post.displayId} 已进入${created.publishMode.mode === "accumulate" ? "批量" : "即时"}发布队列`,
          );
          return;
        } catch (error) {
          await this.clearReviewPublishAttachments(selection.uploadedKeys);
          this.logger.warn({ error, botQqUin, groupId }, "review publish mode selection failed");
          await this.sendGroupMessage(botQqUin, groupId, toErrorMessage(error)).catch(() => undefined);
          return;
        }
      }
      await this.replyToReviewGroupMention(event, botQqUin, groupId);
      return;
    }

    // 如果消息 @ 了其他 bot 但不是当前 bot，跳过（对应 bot 会处理）。未 @ 的审核群命令只由租户首选审核通知 Bot 响应，避免多 Bot 重复回复。
    // 私聊转发群不做这层去重：同一群里可能有多个墙号，由 privateForwardMsgIdMap 判定该条转发属于哪个墙号。
    if (isReviewGroup && !(await this.shouldHandleReviewGroupCommandHere(event, bot, botQqUin, quotedBotSenderQqUin))) {
      return;
    }

    try {
      // 一次读取同时拿到审核指令开关与多彩消息开关，避免每条指令多查一次配置。
      const pluginConfig = await this.readPluginConfigSafe(bot.tenantId);
      const reviewPluginFlags = pluginConfig ? toReviewPluginFlags(pluginConfig) : null;
      const pluginBlockedMessage = resolveReviewPluginCommandBlock(command.name, reviewPluginFlags);
      if (pluginBlockedMessage) {
        await this.sendGroupMessage(botQqUin, groupId, pluginBlockedMessage);
        return;
      }
      const reviewHelp = buildReviewHelp(reviewPluginFlags, { includePrivateReply: isPrivateReplyGroup });
      // 审核群消息只用开关本身；配置读取失败按关闭处理。
      const stylishEnabled = pluginConfig ? readBotStylishSection(pluginConfig).enabled : false;

      // #帮助 / help：私聊里也能发，群里直接给指令清单，不需要 @ 机器人（群里不吃「？」）。
      if (isReviewGroupHelpCommandText(command.name) || isReviewGroupHelpCommandText(plainText)) {
        await this.sendGroupMessage(botQqUin, groupId, await this.resolveReviewGroupHelpText(bot, isPrivateReplyGroup));
        return;
      }

      if (command.name === "全部通过") {
        const result = await approveAllPendingPostsViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
        });
        await this.sendGroupMessage(botQqUin, groupId, result.approved === 0 ? "当前没有待审核稿件" : `已全部通过 ${result.approved} 条待审核稿件`);
        await Promise.all(result.approvedPostIds.map((postId) => this.notifyReviewResult(postId, "approved").catch(() => undefined)));
        return;
      }

      if (["审核队列", "待审核", "队列"].includes(command.name)) {
        await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");
        const queueSnapshot = await listPendingReviewQueue(prisma, bot.tenantId);
        for (const message of formatReviewQueueMessages(queueSnapshot.items, new Date(), queueSnapshot.hiddenCount)) {
          await this.sendGroupMessage(botQqUin, groupId, message);
        }
        return;
      }

      if (command.name === "投票通过") {
        const displayId = parseDisplayId(command.args);
        if (!displayId) {
          await this.sendGroupMessage(botQqUin, groupId, "用法：#投票通过 <竞选编号>");
          return;
        }
        const result = await reviewCampaignViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId,
          action: "approve",
        });
        await this.sendGroupMessage(botQqUin, groupId, `竞选 #${result.campaign.displayId} 已通过，开始开放投票。`);
        this.notifyCampaignApproved(result.campaign.id).catch(() => undefined);
        return;
      }

      if (command.name === "投票拒绝") {
        const args = command.args.trim();
        const tailMatch = args.match(/^(.*?)\s+(\d+)\s*$/);
        if (!tailMatch || !tailMatch[1] || !tailMatch[2]) {
          await this.sendGroupMessage(botQqUin, groupId, "用法：#投票拒绝 <理由> <竞选编号>");
          return;
        }
        const comment = tailMatch[1].trim();
        if (!comment) {
          await this.sendGroupMessage(botQqUin, groupId, "拒绝必须填写理由");
          return;
        }
        const displayId = Number(tailMatch[2]);
        const result = await reviewCampaignViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId,
          action: "reject",
          comment,
        });
        await this.sendGroupMessage(botQqUin, groupId, `竞选 #${result.campaign.displayId} 已拒绝`);
        this.notifyCampaignRejected(result.campaign.id, comment).catch(() => undefined);
        return;
      }

      // 毕业去向审核：#毕业通过 <编号> / #毕业拒绝 <理由> <编号>
      if (command.name === "毕业通过") {
        const displayId = parseDisplayId(command.args);
        if (!displayId) {
          await this.sendGroupMessage(botQqUin, groupId, "用法：#毕业通过 <毕业去向编号>");
          return;
        }
        const result = await reviewGraduationViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId,
          action: "approve",
        });
        await this.sendGroupMessage(botQqUin, groupId, `毕业去向 #${result.graduation.displayId} 已通过`);
        this.notifyGraduationReviewed(result.graduation.id, "approved").catch(() => undefined);
        return;
      }

      if (command.name === "毕业拒绝") {
        const args = command.args.trim();
        const tailMatch = args.match(/^(.*?)\s+(\d+)\s*$/);
        if (!tailMatch || !tailMatch[1] || !tailMatch[2]) {
          await this.sendGroupMessage(botQqUin, groupId, "用法：#毕业拒绝 <理由> <毕业去向编号>");
          return;
        }
        const comment = tailMatch[1].trim();
        if (!comment) {
          await this.sendGroupMessage(botQqUin, groupId, "拒绝必须填写理由");
          return;
        }
        const displayId = Number(tailMatch[2]);
        const result = await reviewGraduationViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId,
          action: "reject",
          comment,
        });
        await this.sendGroupMessage(botQqUin, groupId, `毕业去向 #${result.graduation.displayId} 已拒绝`);
        this.notifyGraduationReviewed(result.graduation.id, "rejected", comment).catch(() => undefined);
        return;
      }

      if (command.name === "通过") {
        let displayId = parseDisplayId(command.args);
        // 尝试从引用消息解析稿件编号：仅在 @机器人 时解析，引用但不 @ 不生效
        if (!displayId && isMentioningBot(event, botQqUin)) {
          displayId = await this.resolveDisplayIdFromQuotedReply(quoted, botQqUin, bot.tenantId);
        }
        if (!displayId) {
          await this.sendGroupMessage(botQqUin, groupId, [
            "未解析到稿件编号。可发送：#通过 <稿件id>",
            "或直接回复（引用）审核通知消息，并 @机器人 发送「通过」。",
          ].join("\n"));
          return;
        }
        const result = await reviewPostViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId,
          action: "approve",
        });
        await this.sendGroupMessage(botQqUin, groupId, formatReviewApprovedGroup(displayId, stylishEnabled));
        await this.notifyReviewResult(result.post.id, "approved").catch(() => undefined);
        return;
      }

      if (command.name === "拒绝") {
        // 拒绝可以是：#拒绝 <理由> <稿件id>
        // 也可以是：@bot 引用机器人通知消息之后发送 "拒 <理由>"
        let parsed = parseRejectArgs(command.args);
        if (!parsed) {
          // 如果没有在 args 里解析到 displayId，尝试从引用消息里解析
          const commentOnly = command.args.trim();
          if (!commentOnly) {
            await this.sendGroupMessage(botQqUin, groupId, reviewHelp);
            return;
          }
          // 引用解析编号仅在 @机器人 时尝试；引用但不 @ 不生效
          const displayIdFromReply = isMentioningBot(event, botQqUin)
            ? await this.resolveDisplayIdFromQuotedReply(quoted, botQqUin, bot.tenantId)
            : null;
          if (!displayIdFromReply) {
            await this.sendGroupMessage(botQqUin, groupId, reviewHelp);
            return;
          }
          parsed = { displayId: displayIdFromReply, comment: commentOnly };
        }
        const result = await reviewPostViaBot({
          queue: this.queue,
          botQqUin,
          groupId,
          operatorQqUin,
          displayId: parsed.displayId,
          action: "reject",
          comment: parsed.comment,
        });
        await this.sendGroupMessage(botQqUin, groupId, formatReviewRejectedGroup(parsed.displayId, parsed.comment, stylishEnabled));
        await this.notifyReviewResult(result.post.id, "rejected", parsed.comment).catch(() => undefined);
        return;
      }

      if (["登录", "刷新", "刷新qzone", "刷新QZone", "刷新cookies", "刷新Cookies", "刷新qzonecookies"].includes(command.name)) {
        const rawCookies = await this.getQZoneCookiesFromProtocol(botQqUin);
        const result = await refreshQZoneCookiesViaBot({
          botQqUin,
          groupId,
          operatorQqUin,
          rawCookies,
        });
        const checked = await checkAndUpdateQZoneSession(result.session.id);
        if (checked?.healthStatus === "available") {
          await this.resumeWaitingPublishAttemptsForBot(result.bot.id);
        }
        // 回复必须和刚做的检测结果一致：不能 cookies 已刷新却告诉用户“刷新成功”，
        // 随后心跳又播报“cookies 已失效”。
        const reply = checked?.healthStatus === "available"
          ? formatCookiesRefreshed(result.cookieNames.length, stylishEnabled)
          : checked?.healthStatus === "invalid"
            ? formatCookiesRefreshedInvalid(result.cookieNames.length, checked.healthMessage ?? "登录态检测失败", stylishEnabled)
            : formatCookiesRefreshedUnverified(result.cookieNames.length, stylishEnabled);
        await this.sendGroupMessage(botQqUin, groupId, reply);
        return;
      }

      if (["扫码登录", "二维码登录", "qzone扫码登录"].includes(command.name)) {
        await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");
        const task = await startQZoneQrLogin({
          botAccountId: bot.id,
          tenantId: bot.tenantId,
        });
        await this.sendGroupMessage(botQqUin, groupId, [
          {
            type: "text",
            data: {
              text: "请使用本号 QQ 手机端扫描以下二维码登录 QZone：",
            },
          },
          {
            type: "image",
            data: {
              file: task.qrImage,
            },
          },
        ]);
        for (let index = 0; index < 60; index += 1) {
          await sleep(2_000);
          const result = await pollQZoneQrLogin(task.id);
          if (result.status === "succeeded") {
            const session = await prisma.botSession.findFirst({
              where: {
                botAccountId: bot.id,
                type: "qzone",
                domain: qzoneCookieDomain,
              },
              orderBy: {
                refreshedAt: "desc",
              },
            });
            const checked = session ? await checkAndUpdateQZoneSession(session.id) : null;
            if (checked?.healthStatus === "available") {
              await this.resumeWaitingPublishAttemptsForBot(bot.id);
            }
            await this.sendGroupMessage(botQqUin, groupId, formatQrLoginSuccess(result.cookieNames.length, stylishEnabled));
            return;
          }
          if (result.status === "expired" || result.status === "failed") {
            await this.sendGroupMessage(botQqUin, groupId, result.message ?? "扫码登录失败");
            return;
          }
        }
        await this.sendGroupMessage(botQqUin, groupId, formatQrLoginTimeout(stylishEnabled));
        return;
      }

      if (command.name === "重发") {
        const displayId = parseDisplayId(command.args);
        if (!displayId) {
          await this.sendGroupMessage(botQqUin, groupId, reviewHelp);
          return;
        }
        const queuedAttempts = await enqueuePublishFanoutByDisplayId(this.queue, bot.tenantId, displayId, operatorQqUin);
        await this.sendGroupMessage(
          botQqUin,
          groupId,
          queuedAttempts.length > 0 ? formatRequeue(displayId, stylishEnabled) : `#${displayId} 没有可用的发布目标，未加入发布队列`,
        );
        return;
      }

      if (command.name === "回复") {
        if (!isPrivateReplyGroup) {
          await this.sendGroupMessage(
            botQqUin,
            groupId,
            privateForwardGroupId
              ? `私聊消息已转发到群 ${privateForwardGroupId}，请在该群引用消息使用 #回复。`
              : "当前没有开启私聊转发，无法回复私聊消息。",
          );
          return;
        }
        await this.handlePrivateReply({
          bot,
          botQqUin,
          groupId,
          operatorQqUin,
          event,
          replyText: command.args,
          stylishEnabled,
        });
        return;
      }

      if (["好友数", "好友数量"].includes(command.name)) {
        await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");
        const data = await this.callAction(botQqUin, "get_friend_list", {}, 45_000);
        const friendCount = parseFriendListCount(data);
        if (friendCount === null) {
          await this.sendGroupMessage(botQqUin, groupId, "获取好友列表失败，返回数据格式异常");
          return;
        }
        await this.sendGroupMessage(botQqUin, groupId, formatFriendCount(bot.displayName ?? `QQ ${botQqUin}`, friendCount, stylishEnabled));
        return;
      }

      if (command.name === "发布") {
        const publishText = command.args.trim();
        if (!publishText) {
          await this.sendGroupMessage(botQqUin, groupId, formatBotPublishHelp(stylishEnabled));
          return;
        }
        if (publishText.length > 1_000) {
          await this.sendGroupMessage(botQqUin, groupId, "发布内容太长，请控制在 1000 字以内");
          return;
        }
        const imageSegments = extractOneBotImageSegments(event.message);
        if (imageSegments.length > 9) {
          await this.sendGroupMessage(botQqUin, groupId, "最多 9 张图片");
          return;
        }
        const permit = this.interactionFence.snapshot(bot.tenantId);
        if (!this.interactionFence.isCurrent(permit)) {
          await this.sendGroupMessage(botQqUin, groupId, "校园墙已暂停或归档");
          return;
        }
        const key = this.getReviewPublishModeSelectionKey(botQqUin, operatorQqUin);
        await this.clearReviewPublishModeSelection(key);
        let staged: { attachments: PostAttachment[]; uploadedKeys: string[] } = { attachments: [], uploadedKeys: [] };
        if (imageSegments.length > 0) {
          try {
            staged = await this.stageReviewPublishAttachments(bot, event, permit);
          } catch (error) {
            await this.sendGroupMessage(botQqUin, groupId, toErrorMessage(error));
            return;
          }
        }
        this.reviewPublishModeSelections.set(key, {
          tenantId: bot.tenantId,
          botQqUin,
          operatorQqUin,
          groupId,
          text: publishText,
          attachments: staged.attachments,
          uploadedKeys: staged.uploadedKeys,
          stylishEnabled,
          createdAt: Date.now(),
        });
        await this.sendGroupMessage(
          botQqUin,
          groupId,
          "请回复发布方式：\n1️⃣ 直接发布\n2️⃣ 以墙的身份投稿发布\n3️⃣ 取消",
        );
        return;
      }

      if (["封禁", "ban"].includes(command.name)) {
        const { operator } = await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");
        const parsed = parseBanCommandArgs(command.args);
        if (!parsed) {
          await this.sendGroupMessage(botQqUin, groupId, "请提供要封禁的 QQ 号和理由，例如：#封禁 123456789 刷屏广告 或 ban 123456789 刷屏广告");
          return;
        }
        const targetUser = await prisma.user.findUnique({
          where: { qqUin: BigInt(parsed.qqUin) },
        });
        if (!targetUser) {
          await this.sendGroupMessage(botQqUin, groupId, `未找到 QQ ${parsed.qqUin} 对应的账号，请先让该账号通过 Bot 注册或由运维创建`);
          return;
        }
        const membership = await prisma.tenantMembership.findUnique({
          where: {
            tenantId_userId: {
              tenantId: bot.tenantId,
              userId: targetUser.id,
            },
          },
        });
        if (!membership) {
          await this.sendGroupMessage(botQqUin, groupId, "该用户不属于当前校园墙");
          return;
        }
        if (membership.role === "admin" || targetUser.systemRole === "operations_admin" || targetUser.systemRole === "system_operator") {
          await this.sendGroupMessage(botQqUin, groupId, "不能封禁管理员或运营管理");
          return;
        }
        const endsAt = new Date(PERMANENT_BAN_ENDS_AT);
        const banned = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
          await transaction.banRecord.create({
            data: { tenantId: bot.tenantId, userId: targetUser.id, operatorId: operator.id, comment: parsed.reason, endsAt },
          });
          await writeAuditLog({
            tenantId: bot.tenantId,
            actorId: operator.id,
            action: "ban.create",
            targetType: "user",
            targetId: targetUser.id,
            detail: { comment: parsed.reason, endsAt: endsAt.toISOString(), source: "review_group" },
          }, transaction);
          return transaction.tenant.findUnique({ where: { id: bot.tenantId }, select: { name: true } });
        });
        if (!banned.active) throw new BotWorkflowError("校园墙已暂停或归档", 409);
        await this.sendGroupMessage(botQqUin, groupId, `已封禁 QQ ${parsed.qqUin}，理由：${parsed.reason}`);
        const tenantName = banned.value?.name ?? "校园墙";
        await this.sendPrivateMessageViaTenantBots(bot.tenantId, parsed.qqUin, formatBanNotify(tenantName, parsed.reason, endsAt)).catch((error) => {
          this.logger.warn({ error, qqUin: parsed.qqUin }, "failed to send ban notification");
        });
        return;
      }

      if (["解封", "unban"].includes(command.name)) {
        const { operator } = await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");
        const parsed = parseUnbanCommandArgs(command.args);
        if (!parsed) {
          await this.sendGroupMessage(botQqUin, groupId, "请提供要解封的 QQ 号，例如：#解封 123456789");
          return;
        }
        const qqUin = parsed.qqUin;
        const targetUser = await prisma.user.findUnique({
          where: { qqUin: BigInt(qqUin) },
        });
        if (!targetUser) {
          await this.sendGroupMessage(botQqUin, groupId, formatUnbanNotFound(qqUin, stylishEnabled));
          return;
        }
        const activeBan = await findActiveBan(bot.tenantId, targetUser.id);
        if (!activeBan) {
          await this.sendGroupMessage(botQqUin, groupId, formatUnbanNotFound(qqUin, stylishEnabled));
          return;
        }
        const unbanned = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
          await transaction.banRecord.update({ where: { id: activeBan.id }, data: { endsAt: new Date() } });
          await writeAuditLog({
            tenantId: bot.tenantId,
            actorId: operator.id,
            action: "ban.unban",
            targetType: "user",
            targetId: targetUser.id,
          }, transaction);
          return transaction.tenant.findUnique({ where: { id: bot.tenantId }, select: { name: true } });
        });
        if (!unbanned.active) throw new BotWorkflowError("校园墙已暂停或归档", 409);
        await this.sendGroupMessage(botQqUin, groupId, formatUnbanSuccess(qqUin, stylishEnabled));
        // 发私信通知用户已解封
        const tenantName = unbanned.value?.name ?? "校园墙";
        await this.sendPrivateMessageViaTenantBots(bot.tenantId, qqUin, formatUnbanNotify(tenantName)).catch((error) => {
          this.logger.warn({ error, qqUin }, "failed to send unban notification");
        });
        return;
      }

      if (command.name === "撤回") {
        const { operator } = await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");

        // 参数可以是稿件编号（#撤回 164 / #164 / ！164），也可以是 qzoneTid（回复成功消息或手动 tid）
        const rawArgs = command.args.trim();
        const parsedDisplayId = parseDisplayId(rawArgs);
        // 只把 9 位以内的数字当稿件编号，避免把纯数字的长 tid 误当编号
        const displayIdArg =
          parsedDisplayId !== null && String(parsedDisplayId).length <= 9 ? parsedDisplayId : null;
        let qzoneTid: string | null = null;

        try {
          if (displayIdArg !== null) {
            const post = await prisma.post.findFirst({
              where: { tenantId: bot.tenantId, displayId: displayIdArg },
              select: { id: true },
            });
            if (!post) {
              await this.sendGroupMessage(botQqUin, groupId, `没有找到稿件 #${displayIdArg}，请确认编号`);
              return;
            }
            const postRecord = await prisma.post.findFirst({
              where: { tenantId: bot.tenantId, id: post.id },
              select: { status: true, manualPublishedAt: true },
            });
            // 手动发布的稿件（manual 模式下管理员确认的那批）没有成功的 publishAttempt，
            // 但它们确实已经发到空间——必须放行到 executePostRecall，
            // 由 PostRecallNoRecordError 引导「手动删除后回来确认」，而不是误报「还没有发布成功」。
            const manuallyPublished = (postRecord?.status === "published" || postRecord?.status === "pending_recall")
              && postRecord.manualPublishedAt !== null;
            if (!manuallyPublished) {
              const publishedCount = await prisma.publishAttempt.count({
                where: { tenantId: bot.tenantId, postId: post.id, status: "succeeded" },
              });
              if (publishedCount === 0) {
                await this.sendGroupMessage(botQqUin, groupId, `稿件 #${displayIdArg} 还没有发布成功，无法撤回`);
                return;
              }
            }
            const recalled = await executePostRecall({
              tenantId: bot.tenantId,
              postId: post.id,
              actorId: operator.id,
              logger: this.logger,
            });
            const targetCount = recalled.results.length;
            // 通知作者（群公告由下面的 #撤回 回复承担，避免重复）
            await this.notifyPostRecalled(post.id, targetCount, { skipGroup: true }).catch((error) => {
              this.logger.warn({ error, postId: post.id }, "failed to notify post recalled");
            });
            await this.sendGroupMessage(
              botQqUin,
              groupId,
              targetCount > 1
                ? `✅ 已撤回，共处理 ${targetCount} 个发布目标`
                : formatBotRecallSuccess(stylishEnabled),
            ).catch((error) => {
              this.logger.warn({ error, groupId, postId: post.id }, "failed to send recall success message");
            });
            return;
          }

          // 带了参数但解析不出时直接报错，避免误撤回复的消息
          qzoneTid = sanitizeQZoneTid(rawArgs);
          if (!qzoneTid && rawArgs) {
            await this.sendGroupMessage(botQqUin, groupId, "无法识别的参数，请使用 #撤回 <稿件编号>，或回复 #发布 成功消息后使用 #撤回");
            return;
          }
          if (!qzoneTid) {
            // 如果 #撤回 没有带参数，尝试从回复的 bot 消息中提取
            qzoneTid = await this.tryResolveQZoneTidFromReply(event, botQqUin);
          }
          if (!qzoneTid) {
            await this.sendGroupMessage(botQqUin, groupId, reviewHelp);
            return;
          }

          const recall = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
            const session = await transaction.botSession.findFirst({
              where: {
                botAccountId: bot.id,
                type: "qzone",
                domain: qzoneCookieDomain,
              },
              orderBy: { refreshedAt: "desc" },
            });
            if (!session || session.healthStatus !== "available") {
              throw new BotWorkflowError("机器人 QZone 登录态不可用", 409);
            }
            const cookies = decryptJson(session.cookies) as Record<string, string> | null;
            if (!cookies) {
              throw new BotWorkflowError("QZone cookies 解析失败", 502);
            }
            await setQZoneEmotionPrivate({
              targetName: bot.displayName ?? `QQ ${botQqUin}`,
              externalId: qzoneTid!,
              cookies,
            });
            return true;
          });
          if (!recall.active) {
            throw new BotWorkflowError("校园墙已暂停或归档", 409);
          }
          await this.sendGroupMessage(botQqUin, groupId, formatBotRecallSuccess(stylishEnabled)).catch((error) => {
            this.logger.warn({ error, groupId, qzoneTid }, "failed to send recall success message");
          });
        } catch (error) {
          // 只把业务错误原文发到群里；数据库/网络等未预期异常留在日志，避免把诊断信息刷进群
          const businessMessage = (() => {
            if (error instanceof PostRecallExecutionError) {
              return (
                error.results
                  .filter((result) => !result.ok)
                  .map((result) => `${result.targetName}：${result.message}`)
                  .join("；") || "撤回失败"
              );
            }
            if (
              error instanceof PostRecallNoRecordError ||
              error instanceof PostRecallNotSupportedError ||
              error instanceof BotWorkflowError ||
              error instanceof QZoneRecallError
            ) {
              return error.message;
            }
            return "撤回失败，请稍后重试或到后台处理";
          })();
          this.logger.warn(
            {
              errName: error instanceof Error ? error.name : typeof error,
              errMessage: error instanceof Error ? error.message : String(error),
              qzoneTid,
              displayId: displayIdArg,
              groupId,
              botId: bot.id,
            },
            "review group recall failed",
          );
          await this.sendGroupMessage(botQqUin, groupId, formatBotRecallFailed(businessMessage, stylishEnabled)).catch(
            () => undefined,
          );
        }
        return;
      }

      if (command.name === "撤回通过" || command.name === "撤回拒绝") {
        const approving = command.name === "撤回通过";
        const { operator } = await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");

        let displayId = parseDisplayId(command.args);
        let comment = "";
        if (approving) {
          // 「#撤回通过 12」之外，也支持引用撤回申请通知 + @机器人
          if (!displayId && isMentioningBot(event, botQqUin)) {
            displayId = await this.resolveDisplayIdFromQuotedReply(quoted, botQqUin, bot.tenantId);
          }
        } else {
          const parsed = parseRejectArgs(command.args);
          if (parsed) {
            displayId = parsed.displayId;
            comment = parsed.comment;
          } else if (command.args.trim() && isMentioningBot(event, botQqUin)) {
            const fromReply = await this.resolveDisplayIdFromQuotedReply(quoted, botQqUin, bot.tenantId);
            if (fromReply) {
              displayId = fromReply;
              comment = command.args.trim();
            }
          }
          if (!displayId) {
            // 只给了编号没给理由：明确提示，别让管理员以为是编号没解析出来
            const onlyId = parseDisplayId(command.args);
            if (onlyId) {
              await this.sendGroupMessage(
                botQqUin,
                groupId,
                `拒绝撤回需要说明理由：请发送 #撤回拒绝 <理由> ${onlyId}`,
              );
              return;
            }
          }
        }

        if (!displayId) {
          await this.sendGroupMessage(botQqUin, groupId, [
            approving
              ? "未解析到稿件编号。可发送：#撤回通过 <稿件id>"
              : "未解析到稿件编号。可发送：#撤回拒绝 <理由> <稿件id>",
            "或直接回复（引用）撤回申请通知，并 @机器人 发送对应指令。",
          ].join("\n"));
          return;
        }

        const recallPost = await prisma.post.findFirst({
          where: { tenantId: bot.tenantId, displayId },
          select: { id: true, status: true, displayId: true },
        });
        if (!recallPost) {
          await this.sendGroupMessage(botQqUin, groupId, `没有找到稿件 #${displayId}，请确认编号`);
          return;
        }
        if (recallPost.status !== "pending_recall") {
          await this.sendGroupMessage(botQqUin, groupId, `稿件 #${displayId} 当前没有待处理的撤回申请`);
          return;
        }

        if (approving) {
          try {
            const recalled = await executePostRecall({
              tenantId: bot.tenantId,
              postId: recallPost.id,
              actorId: operator.id,
              logger: this.logger,
            });
            const targetCount = recalled.results.length;
            // 群里的结果由下面的指令回复承担，这里只通知作者
            await this.notifyPostRecalled(recallPost.id, targetCount, { skipGroup: true }).catch((error) => {
              this.logger.warn({ error, postId: recallPost.id }, "failed to notify post recalled");
            });
            await this.sendGroupMessage(botQqUin, groupId, formatPostRecalledGroup(displayId, targetCount, stylishEnabled));
          } catch (error) {
            const businessMessage = (() => {
              if (error instanceof PostRecallExecutionError) {
                return (
                  error.results
                    .filter((result) => !result.ok)
                    .map((result) => `${result.targetName}：${result.message}`)
                    .join("；") || "撤回失败"
                );
              }
              if (error instanceof PostRecallNoRecordError || error instanceof PostRecallNotSupportedError || error instanceof BotWorkflowError) {
                return error.message;
              }
              return "撤回失败，请稍后重试或到后台处理";
            })();
            this.logger.warn(
              {
                errName: error instanceof Error ? error.name : typeof error,
                errMessage: error instanceof Error ? error.message : String(error),
                displayId,
                groupId,
                botId: bot.id,
              },
              "review group recall approve failed",
            );
            await this.sendGroupMessage(botQqUin, groupId, businessMessage).catch(() => undefined);
          }
          return;
        }

        const rejectReason = comment.trim() || "拒绝撤回申请";
        const rejected = await runWithActiveTenantLease(prisma, bot.tenantId, async (transaction) => {
          // 条件更新：校验与写入之间稿件可能已被网页端处理，状态不再是待撤回时放弃。
          const updated = await transaction.post.updateMany({
            where: { id: recallPost.id, tenantId: bot.tenantId, status: "pending_recall" },
            data: {
              status: "published",
              recallIgnored: false,
              recallIgnoredAt: null,
            },
          });
          if (updated.count === 0) {
            return null;
          }
          await transaction.postLog.create({
            data: {
              tenantId: bot.tenantId,
              postId: recallPost.id,
              actorId: operator.id,
              oldStatus: "pending_recall",
              newStatus: "published",
              comment: rejectReason,
            },
          });
          await writeAuditLog({
            tenantId: bot.tenantId,
            actorId: operator.id,
            action: "bot.recall.reject",
            targetType: "post",
            targetId: recallPost.id,
            detail: { displayId: recallPost.displayId, groupId, comment: rejectReason },
          }, transaction);
          return recallPost;
        });
        if (!rejected.active) {
          throw new BotWorkflowError("校园墙当前不可用", 409);
        }
        if (!rejected.value) {
          await this.sendGroupMessage(botQqUin, groupId, `稿件 #${recallPost.displayId} 的撤回申请刚被处理过，请刷新后确认`);
          return;
        }
        // 这条通知同时发审核群与作者，不再额外补群消息
        await this.notifyPostRecallRejected(recallPost.id, rejectReason).catch((error) => {
          this.logger.warn({ error, postId: recallPost.id }, "failed to notify post recall rejected");
        });
        return;
      }

      await this.sendGroupMessage(botQqUin, groupId, reviewHelp);
    } catch (error) {
      this.logger.warn({ error, botQqUin, groupId }, "review group command handler failed");
      await this.sendGroupMessage(botQqUin, groupId, toErrorMessage(error)).catch(() => undefined);
    }
  }

  private async replyToReviewGroupMention(event: OneBotMessageEvent, botQqUin: string, groupId: string) {
    if (!isMentioningBot(event, botQqUin)) {
      return;
    }
    const bot = await findEnabledBot(botQqUin).catch(() => null);
    if (!bot?.reviewGroupId || bot.reviewGroupId !== groupId) {
      return;
    }
    const savedReply = bot.reviewGroupMessageReply?.trim();
    const forwardTarget = resolvePrivateForwardGroupId(bot);
    const includePrivateReply = forwardTarget !== null && normalizeId(forwardTarget) === normalizeId(bot.reviewGroupId ?? undefined);
    const reviewHelp = await this.resolveReviewGroupHelpText(bot, includePrivateReply);
    await this.sendGroupMessage(botQqUin, groupId, reviewHelp).catch((error) => {
      this.logger.warn({ error, botQqUin, groupId }, "failed to send review group auto reply");
    });
  }

  /**
   * 审核群的指令清单：管理员自定义过就照旧用自定义文本；仍是数据库默认文本时改用按插件开关生成的帮助，
   * 避免默认提示里既缺已启用插件的指令、又宣传已关闭的指令。
   */
  private async resolveReviewGroupHelpText(
    bot: { tenantId: string; reviewGroupId?: string | null; reviewGroupMessageReply?: string | null },
    includePrivateReply: boolean,
  ) {
    const savedReply = bot.reviewGroupMessageReply?.trim();
    if (savedReply && savedReply !== defaultReviewGroupMessageReply) {
      return includePrivateReply ? savedReply : stripPrivateReplyHelpLines(savedReply);
    }
    return buildReviewHelp(await this.resolveReviewPluginFlags(bot.tenantId), { includePrivateReply });
  }

  /** 未 @ 的审核群指令只由租户首选审核通知 Bot 响应，避免多墙号重复回复。 */
  private async shouldHandleReviewGroupCommandHere(
    event: OneBotMessageEvent,
    bot: { id: string; tenantId: string },
    botQqUin: string,
    quotedBotSenderQqUin: string | null,
  ) {
    return shouldHandleReviewGroupCommandForBot({
      currentBotId: bot.id,
      currentBotQqUin: botQqUin,
      mentionedBotQqUins: readMentionedQqUins(event),
      preferredBotId: await this.findTenantReviewNotificationBot(bot.tenantId).then((candidate) => candidate?.id ?? null),
      quotedBotSenderQqUin,
    });
  }

  private shouldSendPrivateAutoReply(botAccountId: string, userQqUin: string, cooldownSeconds: number) {
    if (cooldownSeconds <= 0) {
      return true;
    }

    const key = `${botAccountId}:${userQqUin}`;
    const now = Date.now();
    const lastAt = this.privateAutoReplyAt.get(key) ?? 0;
    if (now - lastAt < cooldownSeconds * 1000) {
      return false;
    }

    this.privateAutoReplyAt.set(key, now);
    return true;
  }

  private async getQZoneCookiesFromProtocol(botQqUin: string) {
    try {
      const data = await this.callAction(botQqUin, "get_cookies", {
        domain: qzoneCookieDomain,
      });
      return extractCookiesFromActionData(data);
    } catch (error) {
      if (process.env.NODE_ENV === "production") {
        throw error;
      }

      this.logger.warn({ error, botQqUin }, "onebot get_cookies failed; using development mock cookies");
      return `uin=o${botQqUin}; skey=matcha-dev-skey; p_skey=matcha-dev-pskey; pt4_token=matcha-dev-token`;
    }
  }

  private bufferPrivatePostAggregateMessage({
    bot,
    botQqUin,
    userQqUin,
    userNickname,
    event,
    delaySeconds,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null; reviewGroupId: string | null; privateForwardGroupId?: string | null; userMessageReply: string | null; userMessageReplyCooldownSeconds: number };
    botQqUin: string;
    userQqUin: string;
    userNickname: string;
    event: OneBotMessageEvent;
    delaySeconds: number;
  }) {
    const key = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    let buffer = this.privatePostAggregateBuffers.get(key);
    const text = extractOneBotPlainText(event.message, event.raw_message).trim() || event.raw_message || "（不支持的消息类型）";
    if (!buffer) {
      buffer = {
        tenantId: bot.tenantId,
        bot,
        botQqUin,
        userQqUin,
        userNickname,
        events: [],
        messages: [],
        delayMs: delaySeconds * 1000,
        timer: null,
        typingTimer: null,
        userTyping: false,
      };
      this.privatePostAggregateBuffers.set(key, buffer);
    }
    buffer.bot = bot;
    buffer.userNickname = userNickname;
    buffer.delayMs = delaySeconds * 1000;
    buffer.events.push(event);
    buffer.messages.push({ time: Math.floor(Date.now() / 1000), text, segments: extractOneBotMessageSegments(event.message) });
    this.schedulePrivatePostAggregateFlush(key, buffer);
  }

  private schedulePrivatePostAggregateFlush(key: string, buffer: PrivatePostAggregateBuffer) {
    if (buffer.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    if (buffer.userTyping) {
      return;
    }
    buffer.timer = setTimeout(() => {
      this.flushPrivatePostAggregateBuffer(key).catch((error) => {
        this.logger.warn({ error, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin }, "AI 聚合私聊投稿失败");
      });
    }, buffer.delayMs);
  }

  private clearPrivatePostAggregateBuffer(key: string) {
    const buffer = this.privatePostAggregateBuffers.get(key);
    if (!buffer) return;
    if (buffer.timer) {
      clearTimeout(buffer.timer);
    }
    if (buffer.typingTimer) {
      clearTimeout(buffer.typingTimer);
    }
    this.privatePostAggregateBuffers.delete(key);
  }

  private async flushPrivatePostAggregateBuffer(key: string) {
    const buffer = this.privatePostAggregateBuffers.get(key);
    if (!buffer || buffer.events.length === 0) {
      this.privatePostAggregateBuffers.delete(key);
      return;
    }
    const permit = this.interactionFence.snapshot(buffer.tenantId);
    if (!this.interactionFence.isCurrent(permit)) {
      this.clearPrivatePostAggregateBuffer(key);
      return;
    }
    this.clearPrivatePostAggregateBuffer(key);
    if (this.privatePostDrafts.has(key) || this.privatePostPendingModes.has(key) || this.privatePostPendingConfirms.has(key)) {
      return;
    }

    const messageText = buffer.messages.map((entry) => entry.text).filter(Boolean).join("\n").trim();
    const imageCount = buffer.events.reduce((count, item) => count + extractOneBotImageSegments(item.message).length, 0);
    const semantic = await analyzePrivatePostSemantics({
      tenantId: buffer.tenantId,
      messageText,
      hasCurrentDraft: false,
      imageCount,
      logger: this.logger,
    });
    if (!this.interactionFence.isCurrent(permit)) {
      return;
    }
    if (semantic.intent === "post" && semantic.confidence >= 0.55 && (semantic.text || imageCount > 0)) {
      await this.startPrivatePostDraft({
        bot: buffer.bot,
        botQqUin: buffer.botQqUin,
        userQqUin: buffer.userQqUin,
        event: mergePrivatePostAggregateEvents(buffer.events, messageText),
        body: messageText,
        semantic,
        aiIntakeEnabled: true,
      });
      return;
    }

    if (this.isSkippablePrivateMessage(messageText)) {
      return;
    }

    // 跳过纯表情包消息
    const firstEvent = buffer.events[0];
    if (firstEvent && this.isStickerOnlyMessage(firstEvent)) {
      return;
    }

    // 跳过 "我是<昵称>" 的自我介绍消息
    if (buffer.userNickname && this.isSelfIntroMessage(messageText, buffer.userNickname)) {
      return;
    }

    if (resolvePrivateForwardGroupId(buffer.bot)) {
      if (!this.interactionFence.isCurrent(permit)) {
        return;
      }
      for (const entry of buffer.messages) {
        this.bufferPrivateForwardMessage({
          bot: buffer.bot,
          botQqUin: buffer.botQqUin,
          userQqUin: buffer.userQqUin,
          userNickname: buffer.userNickname,
          text: entry.text,
          segments: entry.segments,
        });
      }
    }
    if (this.shouldSendPrivateAutoReply(buffer.bot.id, buffer.userQqUin, buffer.bot.userMessageReplyCooldownSeconds)) {
      const stylishEnabled = await this.resolveStylishEnabled(buffer.tenantId);
      if (!this.interactionFence.isCurrent(permit)) {
        return;
      }
      await this.sendPrivateMessage(buffer.botQqUin, buffer.userQqUin, buffer.bot.userMessageReply || formatPrivateHelp(stylishEnabled)).catch(() => undefined);
    }
  }

  private bufferPrivateForwardMessage({
    bot,
    botQqUin,
    userQqUin,
    userNickname,
    text,
    segments,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null; reviewGroupId: string | null };
    botQqUin: string;
    userQqUin: string;
    userNickname: string;
    text: string;
    segments?: OneBotMessageSegment[];
  }) {
    // 异步递增私信接收计数
    runWithActiveTenantLease(prisma, bot.tenantId, (transaction) => transaction.botAccount.update({
      where: { id: bot.id },
      data: { privateMessagesReceived: { increment: 1 } },
    })).catch((error) => {
      this.logger.warn({ error, botId: bot.id }, "failed to increment private message counter");
    });

    // 一个 QQ 号只能绑定一个墙（Campux 的约束），所以 botQqUin 已经能唯一定位租户
    const key = this.getPrivatePostDraftKey(botQqUin, userQqUin);
    let buffer = this.privateForwardBuffers.get(key);
    if (!buffer) {
      buffer = {
        tenantId: bot.tenantId,
        botQqUin,
        userQqUin,
        userNickname,
        messages: [],
        timer: null,
      };
      this.privateForwardBuffers.set(key, buffer);
    }

    buffer.messages.push({
      time: Math.floor(Date.now() / 1000),
      text,
      segments: segments ?? [],
    });

    // 重置计时器：最后一条消息后等待 1 分钟
    if (buffer.timer) {
      clearTimeout(buffer.timer);
    }
    buffer.timer = setTimeout(() => {
      this.flushPrivateForwardBuffer(key).catch((error) => {
        this.logger.warn({ error, botQqUin, userQqUin }, "合并转发私聊消息到审核群失败");
      });
    }, 60_000);
  }

  private flushPrivateForwardBuffer(key: string): Promise<void> {
    const existing = this.privateForwardFlushes.get(key);
    if (existing) return existing;
    const task = this.executePrivateForwardFlush(key).finally(() => {
      if (this.privateForwardFlushes.get(key) === task) this.privateForwardFlushes.delete(key);
    });
    this.privateForwardFlushes.set(key, task);
    return task;
  }

  private async executePrivateForwardFlush(key: string) {
    const buffer = this.privateForwardBuffers.get(key);
    if (!buffer || buffer.messages.length === 0) {
      this.privateForwardBuffers.delete(key);
      return;
    }

    // 清除定时器
    if (buffer.timer) {
      clearTimeout(buffer.timer);
    }

    // 提前从 Map 删除，防止重复触发
    this.privateForwardBuffers.delete(key);
    const permit = this.interactionFence.snapshot(buffer.tenantId);

    try {
      // 重新获取 bot 信息以获取最新的转发群号
      const bot = await findEnabledBot(buffer.botQqUin).catch(() => null);
      const forwardGroupId = bot ? resolvePrivateForwardGroupId(bot) : null;
      if (!forwardGroupId) {
        // 墙号查不到（停用/重启窗口）：稍后重试；墙号正常但没配转发群 = 明确不转发，直接结束
        if (!bot) this.requeuePrivateForwardBuffer(key, buffer);
        return;
      }

      // 先按原样转发（图片、视频、分享卡片、名片、文件、链接一律不改写）；被协议端明确
      // 拒收时再退一步，把跨会话发不出去的元素换成文本；两次都拒才降级普通群消息。
      const forwardUser = { qqUin: buffer.userQqUin, nickname: buffer.userNickname };
      const attempts = [
        { label: "原样", nodes: buildForwardNodes(forwardUser, buffer.messages) },
        { label: "媒体降级", nodes: buildForwardNodes(forwardUser, buffer.messages, { degradeUnsupported: true }) },
      ];
      let msgId: string | null = null;
      let resultUnknown = false;
      for (const attempt of attempts) {
        try {
          const data = await this.callAction(buffer.botQqUin, "send_group_forward_msg", {
            group_id: Number(forwardGroupId),
            messages: attempt.nodes,
          });
          msgId = this.extractMessageId(data);
          break;
        } catch (error) {
          if (!isDefinitiveForwardRejection(error)) {
            // 超时/断连：可能已送达，交给重试队列，不静默丢弃
            this.logger.warn({ error, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin }, "合并转发结果未知，稍后重试");
            resultUnknown = true;
            break;
          }
          this.logger.warn({ error, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin, mode: attempt.label }, "合并转发被拒绝");
        }
      }
      if (!msgId && resultUnknown) {
        this.requeuePrivateForwardBuffer(key, buffer);
        return;
      }
      if (!msgId) {
        // 两次合并转发都被拒：降级为普通群消息，图片保留、at/reply 换成文本
        const fallbackSegments: OneBotMessageSegment[] = [
          { type: "text", data: { text: `📩 [QQ ${buffer.userQqUin}] ${buffer.userNickname} 发来私聊消息：` } },
        ];
        buffer.messages.forEach((entry, index) => {
          const content = sanitizeSegmentsForGroupSend(
            entry.segments.length > 0 ? entry.segments : [{ type: "text", data: { text: entry.text } }],
          );
          fallbackSegments.push({ type: "text", data: { text: `\n\n${index + 1}. ` } });
          fallbackSegments.push(...content);
        });
        try {
          const fallbackData = await this.callAction(buffer.botQqUin, "send_group_msg", {
            group_id: Number(forwardGroupId),
            message: fallbackSegments,
          });
          msgId = this.extractMessageId(fallbackData);
        } catch (fallbackError) {
          this.logger.warn({ error: fallbackError, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin }, "降级群发失败，稍后重试");
          this.requeuePrivateForwardBuffer(key, buffer);
          return;
        }
      }

      if (msgId && this.interactionFence.isCurrent(permit)) {
        this.storePrivateForwardMapping(msgId, buffer.tenantId, buffer.userQqUin, buffer.userNickname, buffer.botQqUin);
      }
    } catch (error) {
      this.logger.warn({ error, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin }, "转发私聊消息到审核群失败");
    }
  }

  /**
   * 转发失败后把整段缓冲放回队列稍后重试，避免私聊消息被静默丢弃。
   * 只有在超过重试上限时才放弃并记 error 日志（运维可在日志里看到）。
   */
  private requeuePrivateForwardBuffer(key: string, buffer: PrivateForwardBuffer) {
    if (this.closing) {
      this.logger.warn(
        { botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin, messageCount: buffer.messages.length },
        "服务关闭中，私聊转发停止重试",
      );
      return;
    }
    const attempts = (buffer.attempts ?? 0) + 1;
    if (attempts > 3) {
      this.logger.error(
        { botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin, messageCount: buffer.messages.length },
        "私聊消息转发重试 3 次仍失败，已放弃（消息内容见上一条 warn 日志）",
      );
      return;
    }
    // 期间同一用户又发了新消息：把旧消息并到新缓冲前面，避免覆盖新缓冲造成新的丢消息
    const existing = this.privateForwardBuffers.get(key);
    if (existing) {
      // 并入新缓冲时把已用掉的重试次数带过去，否则反复来新消息会让旧批次无限重试、
      // 永远到不了失败上限，也不会留下 error 日志。
      existing.messages = [...buffer.messages, ...existing.messages];
      existing.attempts = Math.max(existing.attempts ?? 0, attempts);
      return;
    }
    buffer.attempts = attempts;
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      this.flushPrivateForwardBuffer(key).catch((error) => {
        this.logger.warn({ error, botQqUin: buffer.botQqUin, userQqUin: buffer.userQqUin }, "私聊消息转发重试失败");
      });
    }, 30_000);
    this.privateForwardBuffers.set(key, buffer);
  }

  /**
   * 取回当前消息引用的被引用消息（get_msg）。
   * 仅在存在 reply 段且消息文本非空时调用 get_msg；失败或无引用时返回 null。
   */
  private async fetchQuotedReplyMessage(event: OneBotMessageEvent, botQqUin: string, plainText: string): Promise<QuotedReplyPayload | null> {
    if (!plainText.trim()) {
      return null;
    }
    try {
      // 只解析真正的 reply 段；不要回退到 event.message_id（那是当前消息，不是被引用的审核通知）。
      const replyId = this.extractReplyMessageId(event);
      if (!replyId) {
        return null;
      }

      const data = await this.callAction(botQqUin, "get_msg", { message_id: replyId }).catch(() => null);
      if (!data) return null;
      return readQuotedReplyPayload(data);
    } catch {
      return null;
    }
  }

  /**
   * 从预取的被引用消息解析稿件编号。
   * 仅接受发送者可识别且为本墙号或同租户其他墙号（如另一墙号发的审核通知）的消息；
   * 发送者缺失或为普通用户时拒绝，防止伪造「编号：#x」诱导误审。
   */
  private async resolveDisplayIdFromQuotedReply(quoted: QuotedReplyPayload | null, botQqUin: string, tenantId: string): Promise<number | null> {
    if (!quoted || !quoted.text) {
      return null;
    }
    const senderId = quoted.senderId ?? null;
    if (!senderId) {
      return null;
    }
    if (senderId !== botQqUin) {
      const row = await this.findBotAccountByQqUin(senderId).catch(() => null);
      if (!row || row.tenantId !== tenantId) {
        return null;
      }
    }
    return extractDisplayIdFromReviewText(quoted.text);
  }

  /** 按 QQ 号查找已登记的墙号账号（任意租户，无论当前是否启用）。 */
  private async findBotAccountByQqUin(qqUin: string): Promise<{ id: string; tenantId: string } | null> {
    if (!qqUin) {
      return null;
    }
    return prisma.botAccount.findFirst({
      where: {
        platform: "onebot",
        qqUin: BigInt(qqUin),
      },
      select: {
        id: true,
        tenantId: true,
      },
    });
  }

  private async tryResolveQZoneTidFromReply(event: OneBotMessageEvent, botQqUin: string): Promise<string | null> {
    try {
      const replyId = (() => {
        if (typeof event.raw_message === "string") {
          const m = event.raw_message.match(/\[CQ:reply,id=(\d+)(?:,.*)?\]/);
          if (m) return m[1];
        }
        if (Array.isArray(event.message)) {
          for (const seg of event.message as any[]) {
            if (!seg || typeof seg !== "object") continue;
            if (seg.type === "reply") {
              const id = seg.data?.id ?? seg.data?.msg_id ?? seg.data?.message_id;
              if (id) return String(id);
            }
          }
        }
        if (event.message_id) {
          return String(event.message_id);
        }
        return null;
      })();

      if (!replyId) {
        return null;
      }

      const data = await this.callAction(botQqUin, "get_msg", { message_id: replyId }).catch(() => null);
      if (!data) return null;

      // Verify the replied message was sent by the bot itself
      const sender = (data as any).sender ?? (data as any).user ?? null;
      const senderId = sender
        ? normalizeId(sender.user_id ?? sender.userId ?? sender.uin ?? sender.qq ?? sender.id)
        : null;
      if (!senderId || senderId !== botQqUin) {
        return null;
      }

      // Extract text from the replied message
      let text = "";
      if (Array.isArray((data as any).message)) {
        text = (data as any).message
          .map((seg: any) => (seg?.type === "text" ? seg?.data?.text ?? "" : ""))
          .join("");
      } else if (typeof (data as any).message === "string") {
        text = (data as any).message;
      } else if (typeof (data as any).raw_message === "string") {
        text = (data as any).raw_message;
      }

      if (!text) return null;

      // Extract qzoneTid from pattern `tid:xxxxx`（发布成功消息里是 `(tid:xxx)`，不能把结尾括号带进去）
      return extractQZoneTidFromMessageText(text);
    } catch (error) {
      return null;
    }
  }

  private resolvePendingAction(response: OneBotActionResponse) {
    const pending = response.echo ? this.pendingActions.get(response.echo) : null;
    if (!pending || !response.echo) {
      return;
    }

    clearTimeout(pending.timer);
    this.pendingActions.delete(response.echo);
    if (!this.interactionFence.isCurrent(pending.permit)) {
      pending.reject(new BotWorkflowError("校园墙已暂停或归档", 409));
      return;
    }
    pending.resolve(response);
  }

  private findConnection(botQqUin: string, binding?: { tenantId: string; botAccountId: string }) {
    for (const connection of this.connections) {
      if (
        connection.selfId === botQqUin
        && connection.socket.readyState === 1
        && this.interactionFence.isCurrent(connection.permit)
        && (!binding || (connection.tenantId === binding.tenantId && connection.botAccountId === binding.botAccountId))
      ) {
        return connection;
      }
    }
    return null;
  }

  private async authenticateConnection(request: { headers: Record<string, string | string[] | undefined>; url?: string }) {
    const url = request.url ? new URL(request.url, "http://localhost") : null;
    const botId = getHeaderValue(request.headers["x-bot-id"]) ?? url?.searchParams.get("bot_id") ?? null;
    const token = getHeaderValue(request.headers["x-onebot-token"]) ?? url?.searchParams.get("token") ?? url?.searchParams.get("access_token") ?? null;
    if (!botId || !token) {
      return null;
    }

    const bot = await prisma.botAccount.findFirst({
      where: {
        id: botId,
        connectionToken: token,
        enabled: true,
        tenant: tenantRuntimeRelationFilter,
      },
      select: {
        id: true,
        tenantId: true,
        qqUin: true,
      },
    });
    if (!bot) {
      return null;
    }
    return bot;
  }

  private async ensureConnectionTenantActive(connection: OneBotConnection) {
    if (!this.connections.has(connection)) {
      // Superseded by a reconnect (or closed) — only this socket dies.
      connection.socket.close?.(1008, "connection stale");
      return false;
    }
    const tenantActive = await isTenantRuntimeActive(prisma, connection.tenantId);
    // Re-read the registration and the fence AFTER the await: a reconnect may
    // have replaced this socket while the DB probe was in flight, which makes
    // both probe inputs stale for it. Acting on a stale "tenant-gone" verdict
    // would deactivate the renewed fence and kill the fresh socket.
    if (!this.connections.has(connection)) {
      connection.socket.close?.(1008, "connection superseded");
      return false;
    }
    const verdict = classifyConnectionLiveness({
      present: true,
      fenceCurrent: this.interactionFence.isCurrent(connection.permit),
      tenantActive,
    });
    if (verdict === "tenant-gone") {
      void this.disconnectTenant(connection.tenantId);
      this.logger.info({ tenantId: connection.tenantId, botAccountId: connection.botAccountId }, "onebot interaction blocked for inactive tenant");
      return false;
    }
    return true;
  }

  private async markBotSeen(connection: OneBotConnection) {
    const now = new Date();
    const leased = await runWithActiveTenantLease(prisma, connection.tenantId, async (transaction) => {
      if (!this.connections.has(connection) || !this.interactionFence.isCurrent(connection.permit)) {
        return false;
      }
      await transaction.botAccount.update({
        where: { id: connection.botAccountId },
        data: { lastSeenAt: now },
      });
      const tenant = await transaction.tenant.findUnique({
        where: { id: connection.tenantId },
        select: { readyAt: true, archiveWarningAt: true },
      });
      if (tenant && tenant.readyAt === null) {
        await transaction.tenant.update({
          where: { id: connection.tenantId },
          data: { readyAt: now, archiveWarningAt: null },
        });
        await writeAuditLog({
          tenantId: connection.tenantId,
          actorId: null,
          action: "tenant.ready",
          targetType: "tenant",
          targetId: connection.tenantId,
          detail: { botAccountId: connection.botAccountId, selfId: connection.selfId },
        }, transaction);
        return "ready" as const;
      }
      if (tenant && tenant.archiveWarningAt !== null) {
        await transaction.tenant.update({
          where: { id: connection.tenantId },
          data: { archiveWarningAt: null },
        });
      }
      return true;
    });
    if (leased.active && leased.value === "ready") {
      this.logger.info({ tenantId: connection.tenantId, botAccountId: connection.botAccountId }, "tenant marked ready after first bot connection");
    }
  }

  private async handlePrivateReply({
    bot,
    botQqUin,
    groupId,
    operatorQqUin,
    event,
    replyText,
    stylishEnabled,
  }: {
    bot: { id: string; tenantId: string; qqUin: bigint; displayName?: string | null; reviewGroupId: string | null };
    botQqUin: string;
    groupId: string;
    operatorQqUin: string;
    event: OneBotMessageEvent;
    replyText: string;
    stylishEnabled: boolean;
  }) {
    const text = replyText.trim();
    if (!text) {
      await this.sendGroupMessage(botQqUin, groupId, formatPrivateReplyNoTarget(stylishEnabled));
      return;
    }

    const replyToMsgId = this.extractReplyMessageId(event);
    if (!replyToMsgId) {
      await this.sendGroupMessage(botQqUin, groupId, formatPrivateReplyNoTarget(stylishEnabled));
      return;
    }

    let target = this.privateForwardMsgIdMap.get(`${botQqUin}:${replyToMsgId}`);
    if (!target) {
      // 映射只在内存里，部署/重启后清空；这里从被引用的消息本身还原用户，恢复历史卡片。
      const recovered = await this.resolvePrivateReplyTargetFromQuoted(botQqUin, replyToMsgId);
      if (recovered.status === "not-mine") {
        // 卡片是同一转发群里别的墙号发的：对方会自己处理，本墙号不要抢答。
        return;
      }
      if (recovered.status === "recovered") {
        target = {
          tenantId: bot.tenantId,
          userQqUin: recovered.qqUin,
          userNickname: recovered.nickname,
          botQqUin,
        };
        // 补写映射：同一张卡片被连续回复时不必每次都走协议反查。
        this.storePrivateForwardMapping(replyToMsgId, bot.tenantId, recovered.qqUin, recovered.nickname, botQqUin);
        this.logger.info(
          { botQqUin, replyToMsgId, userQqUin: recovered.qqUin },
          "私聊转发映射缺失，已按被引用消息还原用户",
        );
      }
    }
    if (!target) {
      // 多墙号共用转发群时，未命中也只让本墙首选通知墙号回一次，避免每个墙号各发一条错误。
      const preferredBotId = await this.findTenantReviewNotificationBot(bot.tenantId)
        .then((candidate) => candidate?.id ?? null)
        .catch(() => null);
      if (preferredBotId !== null && preferredBotId !== bot.id) {
        return;
      }
      await this.sendGroupMessage(botQqUin, groupId, formatPrivateReplyNoTarget(stylishEnabled));
      return;
    }
    if (target.botQqUin !== botQqUin) {
      // 不是当前 bot 转发的消息，跳过；对应 bot 也会收到此命令并处理
      return;
    }
    // 转发群可能包含非审核员：只对被引用消息所属墙号校验审核员身份。
    await requireBotTenantRole(bot.tenantId, operatorQqUin, "reviewer");

    await this.sendPrivateMessage(botQqUin, target.userQqUin, formatPrivateReplyReceived(text, stylishEnabled));
    await this.sendGroupMessage(botQqUin, groupId, formatPrivateReplySent(target.userNickname, target.userQqUin, stylishEnabled));

    // 异步递增管理员回复计数
    runWithActiveTenantLease(prisma, bot.tenantId, (transaction) => transaction.botAccount.update({
      where: { id: bot.id },
      data: { adminRepliesSent: { increment: 1 } },
    })).catch((error) => {
      this.logger.warn({ error, botId: bot.id }, "failed to increment admin reply counter");
    });
  }

  /**
   * 映射缺失时，从被引用的那条群消息反查私聊用户。
   *
   * 只接受「本墙号自己发的消息」：既避免别人伪造 `📩 昵称（QQ）` 头部让机器人私聊陌生人，
   * 也让多墙号共用转发群时各墙号只认自己的转发。
   */
  private async resolvePrivateReplyTargetFromQuoted(
    botQqUin: string,
    replyToMsgId: string,
  ): Promise<
    | { status: "recovered"; qqUin: string; nickname: string }
    | { status: "not-mine" }
    | { status: "unresolved" }
  > {
    try {
      const quoted = await this.callAction(botQqUin, "get_msg", { message_id: replyToMsgId }).catch(() => null);
      if (!quoted) {
        return { status: "unresolved" };
      }
      // 别的墙号发的卡片：本墙号应当保持沉默，不能回「请先引用」误导管理员。
      if (readMessageSenderQq(quoted) !== botQqUin) {
        return { status: "not-mine" };
      }

      // 情况 1：被引用的是合并转发卡片 —— 取回节点，用首个非本墙号节点作为用户。
      const forwardId = findForwardMessageId((quoted as any).message);
      if (forwardId) {
        const payload = await this.callAction(botQqUin, "get_forward_msg", { id: forwardId }).catch(() => null);
        for (const node of readForwardNodes(payload)) {
          const identity = readForwardNodeIdentity(node);
          if (identity && identity.qqUin !== botQqUin) {
            return { status: "recovered", qqUin: identity.qqUin, nickname: identity.nickname };
          }
        }
      }

      // 情况 2：合并转发被降级成普通消息，正文以 `📩 昵称（QQ）发来私聊消息：` 开头。
      const text = readSegmentText((quoted as any).message) || readSegmentText((quoted as any).raw_message);
      const header = parsePrivateForwardHeader(text);
      if (header && header.qqUin !== botQqUin) {
        return { status: "recovered", qqUin: header.qqUin, nickname: header.nickname };
      }
      return { status: "unresolved" };
    } catch (error) {
      this.logger.warn({ error, botQqUin, replyToMsgId }, "反查被引用的转发消息失败");
      return { status: "unresolved" };
    }
  }

  private storePrivateForwardMapping(msgId: string, tenantId: string, userQqUin: string, userNickname: string, botQqUin: string) {
    if (this.privateForwardMsgIdMap.size >= OneBotRuntime.MAX_FORWARD_MSG_ID_MAP_SIZE) {
      // 删除最早的一条记录
      const firstKey = this.privateForwardMsgIdMap.keys().next().value;
      if (firstKey !== undefined) {
        this.privateForwardMsgIdMap.delete(firstKey);
      }
    }
    // 同一个群可能被多个墙号转发，消息 ID 只在单个墙号内唯一，必须带上墙号做键。
    this.privateForwardMsgIdMap.set(`${botQqUin}:${msgId}`, { tenantId, userQqUin, userNickname, botQqUin });
  }

  private extractMessageId(data: unknown): string | null {
    if (!data || typeof data !== "object") {
      return null;
    }
    const d = data as Record<string, unknown>;
    if (d.message_id !== undefined && d.message_id !== null) {
      return String(d.message_id);
    }
    if (d.data && typeof d.data === "object") {
      // 嵌套里有可用 ID 才返回；否则继续走本层的 real_id 回退。
      const nested = this.extractMessageId(d.data);
      if (nested !== null) {
        return nested;
      }
    }
    if (d.real_id !== undefined && d.real_id !== null) {
      return String(d.real_id);
    }
    return null;
  }

  private extractReplyMessageId(event: OneBotMessageEvent): string | null {
    if (typeof event.raw_message === "string") {
      const m = event.raw_message.match(/\[CQ:reply,id=(\d+)(?:,.*)?\]/);
      if (m) return m[1] ?? null;
    }
    if (Array.isArray(event.message)) {
      for (const seg of event.message as any[]) {
        if (!seg || typeof seg !== "object") continue;
        if (seg.type === "reply") {
          const id = seg.data?.id ?? seg.data?.msg_id ?? seg.data?.message_id;
          if (id) return String(id);
        }
      }
    }
    return null;
  }

  private isSkippablePrivateMessage(text: string): boolean {
    return /请求添加(你为)?好友/.test(text);
  }

  /**
   * 检查消息是否仅包含 QQ 表情包（[CQ:image,sub_type=1]）和/或普通表情（[CQ:face]）。
   * 这类消息由 NapCat 在接收 QQ 动画表情/贴图时产生，无需转发或处理。
   */
  private isStickerOnlyMessage(event: OneBotMessageEvent): boolean {
    // 优先从消息段数组判断
    if (Array.isArray(event.message)) {
      const segments = event.message as OneBotMessageSegment[];
      if (segments.length === 0) return false;

      const hasStickerImage = segments.some(
        (seg) => seg.type === "image" && String(seg.data?.sub_type ?? "") === "1",
      );
      if (!hasStickerImage) return false;

      const allStickerOrFaceOrEmpty = segments.every((seg) => {
        if (seg.type === "text") {
          return String(seg.data?.text ?? "").trim().length === 0;
        }
        if (seg.type === "face") return true;
        if (seg.type === "image") {
          return String(seg.data?.sub_type ?? "") === "1";
        }
        return false;
      });

      return allStickerOrFaceOrEmpty;
    }

    // 兜底：从 raw_message 判断（NapCat 某些场景可能只给字符串）
    if (typeof event.raw_message === "string" && event.raw_message) {
      const stickerImageRe = /\[CQ:image,[^\]]*sub_type=1[^\]]*\]/;
      if (!stickerImageRe.test(event.raw_message)) return false;

      // 如果包含普通图片（非 sticker），保留不处理
      const normalImageRe = /\[CQ:image,[^\]]*sub_type=(?!1)\d+[^\]]*\]|\[CQ:image,(?!.*sub_type)[^\]]*\]/;
      if (normalImageRe.test(event.raw_message)) return false;

      // 移除所有 sticker image 和 face 段后，剩下的是纯表情包消息
      const cleaned = event.raw_message
        .replace(stickerImageRe, "")
        .replace(/\[CQ:face,[^\]]*\]/g, "")
        .replace(/\[CQ:text,[^\]]*\]/g, "")
        .trim();

      return cleaned.length === 0;
    }

    return false;
  }

  /**
   * 检查消息是否为 "我是<昵称>" 的自我介绍消息，这类消息无需转发。
   * 匹配时忽略前后空白、标点符号差异。
   */
  private isSelfIntroMessage(text: string, nickname: string): boolean {
    const intro = `我是${nickname}`;
    // 精确匹配：允许前后空白，允许昵称后有标点符号结束
    const pattern = new RegExp(`^我是${escapeRegex(nickname)}[，。！？,.\!?]?$`);
    return text.trim() === intro || pattern.test(text.trim());
  }

  private async loadPostAttachmentSegments(attachments: unknown) {
    if (!this.config || !Array.isArray(attachments)) {
      return [];
    }
    const storage = getStorageDriver(this.config);
    const segments = [];
    for (const attachment of attachments) {
      const candidate = attachment as any;
      if (!candidate.key) {
        continue;
      }
      try {
        const object = await storage.getBytes(candidate.key);
        if (!object) {
          continue;
        }
        const bytes = object.bytes;
        const contentType = object.contentType ?? inferImageContentType(candidate.fileName ?? candidate.key);
        segments.push({
          type: "image",
          data: {
            file: `base64://${Buffer.from(bytes).toString("base64")}`,
            type: contentType,
          },
        });
      } catch (error) {
        this.logger.warn({ error, attachmentKey: candidate.key }, "failed to load post attachment for onebot notification");
      }
    }
    return segments;
  }
}

async function enqueuePublishFanoutByDisplayId(queue: RuntimeQueue, tenantId: string, displayId: number, operatorQqUin: string) {
  const { operator } = await requireBotTenantRole(tenantId, operatorQqUin, "reviewer");
  const post = await prisma.post.findFirst({
    where: {
      tenantId,
      displayId,
    },
  });
  if (!post) {
    throw new BotWorkflowError(`稿件 #${displayId} 不存在`, 404);
  }
  return requeuePublishFanout(queue, tenantId, post.id, operator.id);
}

function formatDateTime(date: Date) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function inferImageContentType(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) {
    return "image/png";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  if (lower.endsWith(".gif")) {
    return "image/gif";
  }
  return "image/jpeg";
}

function getHeaderValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value ?? null;
}

/**
 * 去掉不影响命令正文的 CQ 段（引用/合并转发等）。
 * 用空格替换而不是删除，避免命令与稿件编号被粘在一起（如
 * `#通过[CQ:reply,id=1]6724` → `#通过6724`）。
 */
export function stripReviewCommandCqNoise(input: string) {
  return input
    .replace(/\[CQ:reply,[^\]]*\]/gi, " ")
    .replace(/\[CQ:forward,[^\]]*\]/gi, " ")
    .replace(/\[CQ:json,[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPlainText(event: OneBotMessageEvent) {
  if (Array.isArray(event.message)) {
    return event.message
      .map((segment) => {
        const item = segment as { type?: string; data?: { text?: string } };
        return item.type === "text" ? (item.data?.text ?? "") : "";
      })
      .join("");
  }
  if (typeof event.message === "string") {
    return stripReviewCommandCqNoise(event.message);
  }
  if (typeof event.raw_message === "string") {
    return stripReviewCommandCqNoise(event.raw_message);
  }
  return "";
}

function isMentioningBot(event: OneBotMessageEvent, botQqUin: string) {
  return readMentionedQqUins(event).includes(botQqUin);
}

function readMentionedQqUins(event: OneBotMessageEvent) {
  const mentions = new Set<string>();
  if (typeof event.raw_message === "string") {
    for (const match of event.raw_message.matchAll(/\[CQ:at,qq=(\d+)\]/g)) {
      const qqUin = normalizeId(match[1]);
      if (qqUin) {
        mentions.add(qqUin);
      }
    }
  }
  if (Array.isArray(event.message)) {
    for (const segment of event.message) {
      const item = segment as { type?: string; data?: { qq?: string | number } };
      const qqUin = item.type === "at" ? normalizeId(item.data?.qq) : null;
      if (qqUin) {
        mentions.add(qqUin);
      }
    }
  }
  return [...mentions];
}

export function shouldHandleReviewGroupCommandForBot(input: {
  currentBotId: string;
  currentBotQqUin: string;
  mentionedBotQqUins: string[];
  preferredBotId: string | null;
  /** 被引用消息的发送者是本系统登记的墙号时，传入其 QQ 号；否则传 null */
  quotedBotSenderQqUin?: string | null;
}) {
  const mentioned = input.mentionedBotQqUins;
  if (mentioned.length > 0) {
    // QQ 回复会自动 @ 被引用消息的发送者，叠加手动 @ 另一个墙号时会出现多个被 @ 的墙号；
    // 此时只让被引用消息所属的墙号处理，避免重复回复与「未解析到稿件编号」误报。
    if (input.quotedBotSenderQqUin && mentioned.includes(input.quotedBotSenderQqUin)) {
      return input.quotedBotSenderQqUin === input.currentBotQqUin;
    }
    return mentioned.includes(input.currentBotQqUin);
  }
  // 未 @ 任何墙号时，默认由首选审核通知墙号应答（与「通知墙号」设置保持一致）。
  return input.preferredBotId === null || input.preferredBotId === input.currentBotId;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCommandInput(input: string) {
  return stripReviewCommandCqNoise(input.replace(/\[CQ:at,qq=\d+\]/g, ""));
}

export function parseCommand(input: string) {
  const normalized = normalizeCommandInput(input);

  // 同时支持半角 # / 与全角 ＃ 作为命令前缀（全角 # 在中文输入法下很常见，否则会出现指令无法识别）
  const commandStart = normalized.search(/[#＃/]/);
  if (commandStart < 0) {
    return null;
  }
  const prefix = normalized.slice(0, commandStart).trim();
  if (prefix && !prefix.startsWith("@")) {
    return null;
  }
  const commandText = normalized.slice(commandStart);
  const match = commandText.match(/^[#＃/]\s*([^\s]+)\s*(.*)$/);
  const name = match?.[1];
  if (!match || !name) {
    return null;
  }
  return {
    name,
    args: match[2]?.trim() ?? "",
  };
}

export function parseReviewGroupCommand(input: string) {
  const command = parseCommand(input);
  if (command) {
    return command;
  }

  const normalized = normalizeCommandInput(input);
  const bareCommand = normalized.match(/^(ban|unban)\b(?:\s+(.*))?$/i);
  if (!bareCommand?.[1]) {
    return null;
  }
  return {
    name: bareCommand[1].toLowerCase(),
    args: bareCommand[2]?.trim() ?? "",
  };
}

/**
 * @机器人 的简写审核命令（过/通过/拒/拒绝）。
 * 只去掉 CQ at 段；args 保留原文，拒绝理由中的标点不得被改写。
 * 命令词后必须是结尾、空白或标点，避免「通过率」「拒绝率」被当成命令。
 * 「通过！6724」等混排由后续 parseDisplayId / parseRejectArgs 处理。
 */
export function parseReviewGroupShortCommand(input: string): { name: string; args: string } | null {
  const withoutAt = stripReviewCommandCqNoise(
    input.replace(/\[CQ:at,qq=\d+\]/g, ""),
  );
  // 长词优先；(?![\p{L}\p{N}_]) 拒绝与后续汉字/字母/数字粘连
  const approve = withoutAt.match(/^(通过|过)(?![\p{L}\p{N}_])([\s\S]*)$/u);
  if (approve) {
    return { name: "通过", args: (approve[2] ?? "").trim() };
  }
  const reject = withoutAt.match(/^(拒绝|拒)(?![\p{L}\p{N}_])([\s\S]*)$/u);
  if (reject) {
    return { name: "拒绝", args: (reject[2] ?? "").trim() };
  }
  return null;
}

export function shouldNotifyReviewGroupAfterPrivatePostCreate(post: { status: string }) {
  return post.status === "pending_approval";
}

export function shouldSubmitPrivatePostAfterModeSelection(semantic: PrivatePostSemanticResult | undefined) {
  return semantic?.intent === "post" && semantic.anonymous === null;
}

export function isPrivatePostAiIntakeActive(configured: boolean, llmAvailable: boolean) {
  return configured && llmAvailable;
}

export function shouldRunPrivatePostKeywordCommand(aiIntakeEnabled: boolean) {
  return !aiIntakeEnabled;
}

export function resolvePrivatePostSemanticAction(semantic: PrivatePostSemanticResult | undefined) {
  if (!semantic || semantic.confidence < 0.4) {
    return null;
  }
  if (hasPrivatePostCancelSemanticCue(semantic)) {
    return "cancel";
  }
  if (semantic.action !== "none") {
    return semantic.action;
  }
  return null;
}

export function shouldAppendPrivatePostContentForSemantic(semantic: PrivatePostSemanticResult | undefined) {
  if (!semantic) {
    return true;
  }
  if (semantic.intent === "command") {
    return false;
  }
  return semantic.action === "none" || semantic.intent === "post";
}

/**
 * 私聊投稿的统一提交闸门：`#结束`（进入二次确认）与最终提交必须共用同一套规则。
 * 返回需要提示给用户的原因，null 表示可以继续。
 * 旧实现只在最终提交时要求正文，纯图片草稿能一路走到「确认」，点确认才报错，
 * 而报错后草稿仍停在确认态，用户又无法补正文——这就是循环的根源。
 */
export function privatePostSubmitBlockReason(text: string, attachmentCount: number, aiIntakeEnabled = false) {
  const trimmed = text.trim();
  if (trimmed.length > 1_000) {
    return aiIntakeEnabled
      ? "正文太长了，请控制在 1000 字以内，再确认提交。"
      : "正文太长了，请控制在 1000 字以内，再发「结束」。";
  }
  // 私聊投稿必须带正文（图片可选）：没有文字就在进确认前直接拦下，
  // 不要等用户点了确认才报错（那会把人卡在确认态、又没法补正文）。
  if (!trimmed) {
    return aiIntakeEnabled
      ? "私聊投稿必须带正文：先发一段文字，再确认提交。"
      : "私聊投稿必须带正文：先发一段文字，再发「结束」。";
  }
  return null;
}

/**
 * 等待确认时，这条消息是否该当作「补充内容」写进稿件。
 * 只有 #/！ 开头的命令交给既有分发，其余有文字或图片的消息一律追加，
 * 否则用户按提示补正文时会被反复要求确认（旧实现的死循环）。
 */
/**
 * 关键词模式下容易被当成正文的裸确认短语（真正的确认命令是 #确认）。
 * 这类消息要重新提示确认，而不是真的写进稿件。
 */
export function isPrivatePostBareConfirmPhrase(text: string) {
  const normalized = text.trim().replace(/[\s，。！？!?,.；;：:、~～]/g, "").toLowerCase();
  if (!normalized || normalized.length > 8) {
    return false;
  }
  return /^(?:确认|确认发布|确定|好的?|好滴|行|可以|没问题|发布|提交|发出去|就这样|是的?|对的?|嗯+|收到|ok|okay|yes)$/.test(normalized);
}

const PRIVATE_POST_COMMAND_NAMES = new Set([
  "确认",
  "取消",
  "取消提交",
  "取消本次投稿",
  "撤回",
  "撤销",
  "结束",
  "完成",
  "帮助",
  "投稿",
  "匿名",
  "实名",
  "重来",
  "重新开始",
  "注册账号",
  "重置密码",
]);

/** 是否是真命令（按名字白名单），`#校园活动 明晚七点集合` 这种话题正文不算。 */
export function isPrivatePostCommandText(text: string) {
  const trimmed = text.trim();
  const command = parseCommand(trimmed) ?? parseCommand(trimmed.replace(/^[！!／]/, "#"));
  if (!command) {
    return false;
  }
  return PRIVATE_POST_COMMAND_NAMES.has(command.name);
}

export function shouldAppendPrivatePostContentWhileAwaitingConfirmation(input: {
  text: string;
  imageCount: number;
  aiIntakeEnabled: boolean;
  semantic?: PrivatePostSemanticResult | undefined;
}) {
  const trimmed = input.text.trim();
  if (isPrivatePostCommandText(trimmed)) {
    return false;
  }
  if (input.imageCount > 0) {
    return true;
  }
  if (!trimmed) {
    return false;
  }
  // 「确认 / 好的 / 发布」在两种模式下都是确认意图，不能当成正文吞掉；
  // AI 模式的语义识别偶尔把这类短句判成正文，这里兜一层。
  if (isPrivatePostBareConfirmPhrase(trimmed)) {
    return false;
  }
  return input.aiIntakeEnabled ? shouldAppendPrivatePostContentForSemantic(input.semantic) : true;
}

export function shouldApplyPrivatePostSemanticText(semantic: PrivatePostSemanticResult | undefined) {
  return semantic?.intent === "post" && Boolean(semantic.text);
}

export function shouldConfirmPrivatePostSubmissionFromSemantic(semantic: PrivatePostSemanticResult | undefined) {
  const action = resolvePrivatePostSemanticAction(semantic);
  if (action === "submit" || (semantic?.shouldSubmit === true && semantic.confidence >= 0.4)) {
    return { confirmed: true };
  }
  if (action === "cancel" || hasPrivatePostCancelSemanticCue(semantic)) {
    return { confirmed: false };
  }
  return null;
}

function hasPrivatePostCancelSemanticCue(semantic: PrivatePostSemanticResult | undefined) {
  if (!semantic || semantic.confidence < 0.4 || semantic.shouldSubmit === true) {
    return false;
  }
  const cancelCuePattern = /^(取消|取消投稿|确认取消|确认取消投稿|算了|不投了?|不想投了?|不要投了?|不发了?|放弃|放弃投稿|撤销稿件|撤销投稿|撤回投稿|撤稿)$/;
  const normalizedText = semantic.text.trim().replace(/[\s，。！？!?,.；;：:、]/g, "");
  if (normalizedText && normalizedText.length <= 12 && cancelCuePattern.test(normalizedText)) {
    return true;
  }
  const normalizedReason = semantic.reason.trim().replace(/[\s，。！？!?,.；;：:、]/g, "");
  if (!normalizedReason || /(?:不是|并非|没有|无)(?:要|想|表示)?(?:取消|放弃|撤销|撤回)/.test(normalizedReason)) {
    return false;
  }
  return /(?:用户|明确)?(?:想|要|表示|确认)?(?:取消|放弃|撤销|撤回)(?:当前|本次)?投稿/.test(normalizedReason);
}

export function resolvePrivatePostModeSelectionFromSemantic(semantic: PrivatePostSemanticResult | undefined) {
  if (!semantic || semantic.confidence < 0.4 || semantic.anonymous === null || semantic.anonymous === undefined) {
    return null;
  }
  return { anonymous: semantic.anonymous };
}

function parsePrivateCommand(input: string) {
  const command = parseCommand(input);
  if (command) {
    return command;
  }

  const normalized = input.trim();
  const match = normalized.match(/^(注册账号|重置密码)(?:\s+(.*))?$/);
  if (!match?.[1]) {
    return null;
  }
  return {
    name: match[1],
    args: match[2]?.trim() ?? "",
  };
}

/**
 * 帮助指令：`帮助`/`help`/`指令`/`命令`/`菜单`/`说明`，带 `#`、`＃`、`/` 前缀也行。
 * 私聊里单独一个 `?`/`？` 也算，用于随时查看指令清单，不依赖自动回复的冷却与关键词配置。
 * 审核群不走问号：群里「？」多是在追问稿件编号/结果，一问就刷一份清单属于误触发，
 * 所以审核群一侧改为 `allowQuestionMark: false`（见 isReviewGroupHelpCommandText）。
 */
const HELP_COMMAND_WORDS = ["帮助", "help", "指令", "命令", "菜单", "说明"];

export function isHelpCommandText(text: string, options: { allowQuestionMark?: boolean } = {}) {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed === "?" || trimmed === "？") {
    return options.allowQuestionMark !== false;
  }
  const normalized = trimmed
    .toLowerCase()
    .replace(/^[#＃/]+\s*/, "")
    .replace(/[\s，。！？!?,、~～…]+$/g, "")
    .trim();
  return HELP_COMMAND_WORDS.includes(normalized);
}

/**
 * 审核群的帮助触发词：同私聊，但**不吃单独的「？」「?」**。
 * 审核群里一个问号通常是在追问某条稿件的处理结果，直接把整份指令清单刷进群会淹没对话。
 * 想查清单请发「帮助」「help」「#帮助」。
 */
export function isReviewGroupHelpCommandText(text: string) {
  return isHelpCommandText(text, { allowQuestionMark: false });
}

export function parseDisplayId(args: string) {
  // 整段必须是独立编号，仅允许前后粘连明确支持的标点/前缀：
  // "6724"、"！6724"、"6724！"、"#6724"、"#6724！"
  // 拒绝 "abc123"、"误操作 6724" 等夹杂普通文本的输入。
  const match = args.trim().match(/^[#＃！!]?\s*(\d+)\s*[！!]?$/);
  if (!match?.[1]) {
    return null;
  }
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function parseRejectArgs(args: string) {
  // 兼容尾部标点：#拒绝 理由 6724！
  const match = args.trim().match(/^(.*\S)\s+#?(\d+)[！!。．]*$/);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const comment = match[1];
  const id = match[2];
  if (!comment || !id) {
    return null;
  }
  const displayId = Number(id);
  if (!Number.isInteger(displayId) || displayId <= 0) {
    return null;
  }
  return {
    comment: comment.trim(),
    displayId,
  };
}

export function parseBanCommandArgs(args: string) {
  const match = args.trim().match(/^(\d+)\s+(.+\S)$/);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return {
    qqUin: match[1],
    reason: match[2].trim(),
  };
}

export function parseUnbanCommandArgs(args: string) {
  const match = args.trim().match(/^(\d+)$/);
  if (!match?.[1]) {
    return null;
  }
  return {
    qqUin: match[1],
  };
}

function readPrivateInputStatus(event: OneBotMessageEvent): { typing: boolean } | null {
  const notice = String(event.notice_type ?? "").toLowerCase();
  const subType = String(event.sub_type ?? "").toLowerCase();
  const status = event.status;
  const normalizedStatus = typeof status === "string" ? status.toLowerCase() : typeof status === "number" ? String(status) : "";
  const raw = [notice, subType, normalizedStatus].filter(Boolean).join(" ");
  if (!raw) {
    return null;
  }
  const isInputNotice = raw.includes("input") || raw.includes("typing") || raw.includes("input_status") || raw.includes("inputstatus");
  if (!isInputNotice) {
    return null;
  }
  if (raw.includes("stop") || raw.includes("end") || raw.includes("idle") || raw.includes("false") || raw.includes("0") || raw.includes("off")) {
    return { typing: false };
  }
  if (raw.includes("start") || raw.includes("begin") || raw.includes("typing") || raw.includes("input") || raw.includes("true") || raw.includes("1") || raw.includes("on")) {
    return { typing: true };
  }
  return null;
}

function mergePrivatePostAggregateEvents(events: OneBotMessageEvent[], text: string): OneBotMessageEvent {
  const first = events[0] ?? {};
  const message: unknown[] = text ? [{ type: "text", data: { text } }] : [];
  for (const event of events) {
    const images = extractOneBotImageSegments(event.message);
    message.push(...images);
  }
  const merged: OneBotMessageEvent = {
    ...first,
    message,
  };
  const rawMessage = text || first.raw_message;
  if (rawMessage) {
    merged.raw_message = rawMessage;
  }
  return merged;
}

function normalizeId(value: string | number | undefined) {
  if (value === undefined || value === null) {
    return null;
  }
  return String(value);
}

function extractCookiesFromActionData(data: unknown) {
  if (typeof data === "string") {
    return data;
  }
  if (data && typeof data === "object" && "cookies" in data) {
    const cookies = (data as { cookies?: unknown }).cookies;
    if (typeof cookies === "string") {
      return cookies;
    }
    if (cookies && typeof cookies === "object") {
      return Object.entries(cookies as Record<string, unknown>)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join("; ");
    }
  }
  throw new BotWorkflowError("协议端没有返回 cookies 数据", 502);
}

function clampReason(reason: string) {
  // 与 Web API recallRequestSchema.max(500) 对齐，避免超长理由写入日志
  return reason.length > 500 ? reason.slice(0, 500) : reason;
}

function toErrorMessage(error: unknown) {
  if (error instanceof BotWorkflowError) {
    return error.message;
  }
  if (error instanceof Error) {
    const message = error.message;
    // Dependency/driver failures: same user-facing copy as unexpected errors.
    if (
      message.includes("Transaction API error")
      || message.includes("expired transaction")
      || message.includes("Invalid `prisma.")
      || message.includes("Connection")
    ) {
      return "系统繁忙，请稍后再试";
    }
    // Unexpected Error: do not leak internals into QQ chats; callers should log.
    return "系统繁忙，请稍后再试";
  }
  return "Bot 命令处理失败";
}

function formatQZoneAutoRefreshReason(reason: string) {
  if (reason === "publish_login_required") {
    return "发布时检测到登录态失效";
  }
  if (reason === "publish_preflight_invalid") {
    return "发布前发现登录态不可用";
  }
  return "定时检测发现登录态失效";
}

function normalizeImageFileName(value: unknown) {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("base64://")) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const lastPathPart = url.pathname.split("/").filter(Boolean).pop();
    return lastPathPart || undefined;
  } catch {
    const withoutQuery = (trimmed.split("?")[0] ?? "").toString();
    const lastPathPart = withoutQuery.split("/").filter(Boolean).pop();
    return lastPathPart ?? undefined;
  }
}

function readImageUrlCandidate(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  return trimmed;
}

function readImageTokenCandidate(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("base64://") || /^https?:\/\//i.test(trimmed)) {
    return null;
  }

  return trimmed;
}

function extractImageUrlFromOneBotResponse(data: unknown) {
  if (typeof data === "string" && /^https?:\/\//i.test(data)) {
    return data;
  }
  if (!data || typeof data !== "object") {
    return null;
  }

  const candidate = data as { url?: unknown; file?: unknown; data?: { url?: unknown; file?: unknown } };
  const direct = typeof candidate.url === "string" ? candidate.url : typeof candidate.file === "string" ? candidate.file : null;
  if (typeof direct === "string" && /^https?:\/\//i.test(direct)) {
    return direct;
  }

  const nested = candidate.data;
  if (nested) {
    const nestedUrl = typeof nested.url === "string" ? nested.url : typeof nested.file === "string" ? nested.file : null;
    if (typeof nestedUrl === "string" && /^https?:\/\//i.test(nestedUrl)) {
      return nestedUrl;
    }
  }

  return null;
}

type PrivatePostImageFetchLimits = {
  maxBytes: number;
  sizeErrorMessage: string;
};

const defaultPrivatePostImageFetchLimits: PrivatePostImageFetchLimits = {
  maxBytes: imageStorageHardMaxBytes,
  sizeErrorMessage: `图片不能超过 ${imageUploadSourceHardMaxSizeMb}MB`,
};

async function fetchPrivatePostImage(
  source: string,
  fileName?: string,
  limits: PrivatePostImageFetchLimits = defaultPrivatePostImageFetchLimits,
) {
  if (source.startsWith("base64://")) {
    const encoded = source.slice("base64://".length);
    const paddingBytes = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const estimatedBytes = Math.max(0, Math.floor(encoded.length * 3 / 4) - paddingBytes);
    if (estimatedBytes > limits.maxBytes) {
      throw new BotWorkflowError(limits.sizeErrorMessage, 413);
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength > limits.maxBytes) {
      throw new BotWorkflowError(limits.sizeErrorMessage, 413);
    }
    return {
      bytes,
      contentType: inferImageContentType(fileName || "attachment.jpg"),
      fileName,
      url: source,
    };
  }

  const response = await fetch(source);
  if (!response.ok) {
    throw new BotWorkflowError(`图片下载失败：${response.status}`, 502);
  }

  let bytes: Buffer;
  try {
    bytes = await readResponseBufferWithLimit(response, limits.maxBytes);
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new BotWorkflowError(limits.sizeErrorMessage, 413);
    }
    throw error;
  }
  const headerContentType = response.headers.get("content-type")?.split(";")[0]?.trim() || null;
  const contentType = headerContentType && headerContentType.startsWith("image/")
    ? headerContentType
    : inferImageContentType(fileName || source);

  return {
    bytes,
    contentType,
    fileName,
    url: source,
  };
}
