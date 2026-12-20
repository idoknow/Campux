import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { CampuxConfig } from "@campux/config";
import { TransactionIsolationLevel, isTransactionSerializationFailure } from "@campux/db";
import { getStorageDriver } from "@campux/integrations";
import { renderPostCard } from "@campux/render";
import { getSessionContext, hasTenantRole, requireReadyTenant, requireTenantContext } from "../lib/auth";
import { assertTenantLogoUpload } from "../lib/tenant-logo-upload";
import { toPostListItem } from "../lib/posts";
import { buildPublishedFeed, filterPublishedFeedByTag, withAttemptFallbackMetrics, type BatchFeedInput, type RawFeedPost, type SingleFeedInput } from "../lib/published-feed";
import { serializeAssignedPostTags } from "../lib/post-tags";
import { parsePostDisplayIdFilter } from "../lib/post-display-id-filter";
import { prisma } from "../lib/prisma";
import { readTenantPendingPostLimit, readTenantImageCompression } from "../lib/tenant-metadata";
import { isTenantRuntimeActiveStatus } from "../lib/tenant-runtime";
import { lockActiveTenantRuntime } from "../lib/tenant-runtime-lease";
import {
  buildImageSourceSizeErrorMessage,
  buildVideoGifFfmpegArgs,
  convertedVideoGifSizeErrorMessage,
  createConvertedGifClaim,
  detectRasterImageMime,
  hasGifSignature,
  imageStorageHardMaxBytes,
  isAllowedPostImageMime,
  isAttachmentOrderCompatible,
  isTrustedConvertedGifUrl,
  readResponseBufferWithLimit,
  resolveImageUploadLimits,
  restoreAttachmentOrder,
  ResponseBodyTooLargeError,
  shouldExposeRemoteGifIndexes,
  type AttachmentOrderKind,
  validateConvertedGifClaim,
  validateConvertedVideoGifSize,
  validateProcessedImageSize,
} from "../lib/image-upload-policy";
import { writeAuditLog } from "../lib/audit";
import {
  compressImageBuffer,
  decideUploadAccess,
  deleteAttachmentObjects,
  extractPostImageKey,
  parseTenantIdFromUploadKey,
  uploadAttachmentBytes,
  type PostAttachment,
} from "../lib/attachments";
import { detectPostInjection, validateRemoteGifUrls, createAutoBan, validateBgColor, validateTextColor, validateFont } from "../lib/sanitize";
import { formatBanNotify } from "../lib/bot-messages";
import { readSvgAvatarDataUrl } from "../lib/svg-avatars";
import { readTenantPluginConfig } from "../lib/tenant-plugin-config";
import type { TenantPluginConfig } from "../lib/tenant-plugin-config";
import {
  disabledPresentationPluginGates,
  presentationPluginGatesFrom,
  stripDisabledPresentationFields,
  type PresentationPluginGates,
} from "../lib/presentation-plugins";
import type { EventBus } from "@campux/plugin";
import type { RuntimeQueue } from "../runtime/queue";
import type { OneBotRuntime } from "../runtime/onebot";
import { autoTagPost } from "../runtime/post-tagging";
import { assessPostForReview } from "../runtime/post-review";
import { verifyPublicForumMediaSignature } from "../lib/public-forum-media";
import { getServerSigningSecret } from "../lib/server-signing-secret";
import {
  ConvertedGifClaimStore,
  ConvertedGifClaimUnavailableError,
  convertedGifClaimSettingPrefix,
} from "../lib/converted-gif-claim-store";
import {
  reconcilePostCreateTransactionOutcome,
  shouldCompensatePostAttachments,
  type PostPersistenceState,
} from "../lib/post-create-transaction-outcome";
import { readSingleVideoUpload, SingleVideoUploadError } from "../lib/single-video-upload";

const fileQuerySchema = z.object({
  key: z.string().min(1),
});

const publicForumMediaQuerySchema = fileQuerySchema.extend({
  expires: z.coerce.number().int().positive(),
  signature: z.string().min(1),
});

/**
 * 该 key 若是所属墙当前配置的 Logo，返回它（供匿名分支判定）。
 * 只服务 post-image 的匿名分支，私有上传（稿件图等）仍然要求登录。
 */
async function resolveTenantLogoKey(key: string): Promise<string | null> {
  const tenantId = parseTenantIdFromUploadKey(key);
  if (!tenantId) {
    return null;
  }
  const record = await prisma.tenantMetadata.findUnique({
    where: { tenantId_key: { tenantId, key: "logo_url" } },
    select: { value: true },
  });
  return extractPostImageKey(typeof record?.value === "string" ? record.value : "");
}

const postParamsSchema = z.object({
  id: z.string().min(1),
});

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  q: z.string().trim().max(200).optional(),
});

const publishedListQuerySchema = listQuerySchema.extend({
  tag: z.string().trim().max(80).optional(),
});

const recallRequestSchema = z.object({
  reason: z.string().trim().min(1, "请填写撤回理由").max(500),
});

class PendingPostLimitError extends Error {
  constructor(
    readonly pendingCount: number,
    readonly limit: number,
  ) {
    super("pending post limit exceeded");
  }
}

class ConvertedVideoGifSizeError extends Error {
  constructor() {
    super(convertedVideoGifSizeErrorMessage);
    this.name = "ConvertedVideoGifSizeError";
  }
}

class PostCreateTransactionOutcomeUnknownError extends Error {
  constructor(
    readonly postCandidateId: string,
    readonly reconciliationError: unknown,
  ) {
    super("post creation transaction outcome is unknown");
    this.name = "PostCreateTransactionOutcomeUnknownError";
  }
}

export function sanitizeUploadExtension(fileName: string | undefined): string {
  const raw = fileName?.split(".").pop();
  if (!raw) {
    return "bin";
  }
  return raw.replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "bin";
}

const VIDEO_CONVERT_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-msvideo",
  "video/x-matroska",
  "video/3gpp",
]);

function isConvertibleVideoType(contentType: string): boolean {
  return VIDEO_CONVERT_MIME_TYPES.has(contentType);
}

const MAX_TAGS_PER_POST = 5;
const MAX_PENDING_TAGS_PER_POST = 5;
const VIDEO_SIZE_CAP = 15 * 1024 * 1024;
const REMOTE_VIDEO_SIZE_CAP = VIDEO_SIZE_CAP;
const MAX_VIDEO_DURATION_SEC = 60;
const SCDN_API_URL = "https://img.scdn.io/api/v1.php";
const SCDN_RESPONSE_MAX_BYTES = 64 * 1024;
const MAX_CONCURRENT_VIDEO_GIF_CONVERSIONS = 2;
const VIDEO_UPLOAD_DEADLINE_MS = 30_000;
const activeVideoGifConversions = new Set<string>();
const convertedGifClaimStore = new ConvertedGifClaimStore({
  transaction: (callback) => prisma.$transaction(async (tx) => callback({
    findExistingKeys: async (keys) => {
      const records = await tx.systemSetting.findMany({
        where: { key: { in: keys } },
        select: { key: true },
      });
      return records.map((record) => record.key);
    },
    deleteByKeys: async (keys) => {
      const deleted = await tx.systemSetting.deleteMany({
        where: { key: { in: keys } },
      });
      return deleted.count;
    },
  })),
  pruneAndCreate: async (cutoff, setting) => {
    await prisma.$transaction([
      prisma.systemSetting.deleteMany({
        where: {
          key: { startsWith: convertedGifClaimSettingPrefix },
          updatedAt: { lte: cutoff },
        },
      }),
      prisma.systemSetting.create({ data: setting }),
    ]);
  },
});

function reserveVideoGifConversion(conversionKey: string): (() => void) | null {
  if (activeVideoGifConversions.has(conversionKey)
    || activeVideoGifConversions.size >= MAX_CONCURRENT_VIDEO_GIF_CONVERSIONS) {
    return null;
  }
  activeVideoGifConversions.add(conversionKey);
  return () => {
    activeVideoGifConversions.delete(conversionKey);
  };
}

const VIDEO_CONTAINER_FORMATS = new Set([
  "3gp",
  "3g2",
  "avi",
  "matroska",
  "mj2",
  "mov",
  "mp4",
  "webm",
]);

async function probeVideoFile(inputPath: string): Promise<number> {
  const { spawn } = await import("node:child_process");
  return new Promise<number>((resolve, reject) => {
    const proc = spawn("ffprobe", [
      "-v", "quiet",
      "-print_format", "json",
      "-show_entries", "format=duration,format_name:stream=codec_type",
      inputPath,
    ], { timeout: 10000 });
    let stdout = "";
    let stdoutBytes = 0;
    let stdoutTooLarge = false;
    proc.stdout?.on("data", (data: Buffer) => {
      stdoutBytes += data.byteLength;
      if (stdoutBytes > 64 * 1024) {
        stdoutTooLarge = true;
        proc.kill("SIGKILL");
        return;
      }
      stdout += data.toString();
    });
    proc.on("close", (code) => {
      if (stdoutTooLarge) {
        reject(new Error("视频元数据过大"));
        return;
      }
      if (code !== 0) {
        reject(new Error("无法解析视频信息"));
        return;
      }
      try {
        const info = JSON.parse(stdout) as {
          format?: { duration?: string; format_name?: string };
          streams?: Array<{ codec_type?: string }>;
        };
        const duration = Number(info.format?.duration);
        const formats = new Set((info.format?.format_name ?? "").split(","));
        const hasSupportedContainer = [...formats].some((format) => VIDEO_CONTAINER_FORMATS.has(format));
        const hasVideoStream = info.streams?.some((stream) => stream.codec_type === "video") ?? false;
        if (!Number.isFinite(duration) || duration <= 0 || !hasSupportedContainer || !hasVideoStream) {
          reject(new Error("文件不是受支持的视频"));
          return;
        }
        resolve(duration);
      } catch {
        reject(new Error("无法解析视频信息"));
      }
    });
    proc.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT"
        ? new Error("服务端未安装 ffprobe，请使用 Web 前端投稿")
        : error);
    });
  });
}

async function probeVideoBuffer(videoBuffer: Buffer): Promise<number> {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "campux-video-probe-"));
  const inputPath = join(tmpDir, "input.bin");
  try {
    writeFileSync(inputPath, videoBuffer);
    return await probeVideoFile(inputPath);
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function uploadVideoToScdn(videoBuffer: Buffer, fileName: string, mimeType: string): Promise<string> {
  const formData = new FormData();
  formData.append("image", new Blob([Uint8Array.from(videoBuffer)], { type: mimeType }), fileName);
  formData.append("outputFormat", "gif");
  formData.append("cdn_domain", "cloudflarecnimg.scdn.io");
  formData.append("storage_destination", "telegram");

  const response = await fetch(SCDN_API_URL, {
    method: "POST",
    body: formData,
    redirect: "manual",
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`视频转换服务返回 HTTP ${response.status}`);
  }
  const body = await readResponseBufferWithLimit(response, SCDN_RESPONSE_MAX_BYTES);
  let payload: { success?: boolean; data?: { url?: string }; message?: string; error?: string };
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("视频转换服务返回了无效响应");
  }
  const url = payload.data?.url;
  if (!payload.success || typeof url !== "string" || !isTrustedConvertedGifUrl(url)) {
    throw new Error(payload.message || payload.error || "视频转换服务未返回可信 GIF 地址");
  }
  return url;
}

/**
 * Convert a bounded video buffer to a bounded GIF using ffmpeg.
 * Output is constrained before encoding starts so crafted videos cannot grow
 * unbounded temporary files or heap allocations.
 */
async function convertVideoToGif(videoBuffer: Buffer): Promise<{ buffer: Buffer }> {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");

  const tmpDir = mkdtempSync(join(tmpdir(), "campux-video-"));
  const inputPath = join(tmpDir, "input.mp4");
  const outputPath = join(tmpDir, "output.gif");

  try {
    writeFileSync(inputPath, videoBuffer);

    const duration = await probeVideoFile(inputPath);

    if (duration > MAX_VIDEO_DURATION_SEC) {
      throw new Error(`视频时长 ${Math.round(duration)}s 超过限制 (${MAX_VIDEO_DURATION_SEC}s)`);
    }

    await new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn("ffmpeg", buildVideoGifFfmpegArgs(inputPath, outputPath), { timeout: 60000 });
      let stderr = "";
      ffmpeg.stderr?.on("data", (d: Buffer) => {
        stderr = `${stderr}${d.toString()}`.slice(-4_096);
      });
      ffmpeg.on("close", (code) => {
        if (code !== 0) { reject(new Error(`ffmpeg 转换失败: ${stderr.slice(-200)}`)); return; }
        resolve();
      });
      ffmpeg.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          reject(new Error("服务端未安装 ffmpeg，请使用 Web 前端投稿"));
        } else {
          reject(err);
        }
      });
    });

    const sizeValidation = validateConvertedVideoGifSize(statSync(outputPath).size);
    if (!sizeValidation.ok) {
      throw new ConvertedVideoGifSizeError();
    }
    return { buffer: readFileSync(outputPath) };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function headerIncludes(value: string | string[] | undefined, expected: string): boolean {
  return Array.isArray(value) ? value.some((item) => item.includes(expected)) : Boolean(value?.includes(expected));
}

function isUploadTooLargeError(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = "code" in error ? String(error.code) : "";
  return code === "FST_REQ_FILE_TOO_LARGE" || error.message.includes("size limit exceeded") || error.message.includes("File size limit exceeded");
}

const multipartLimitErrorCodes = new Set([
  "FST_PARTS_LIMIT",
  "FST_FILES_LIMIT",
  "FST_FIELDS_LIMIT",
  "FST_REQ_FILE_TOO_LARGE",
]);

function isMultipartLimitError(error: unknown): boolean {
  return Boolean(error
    && typeof error === "object"
    && "code" in error
    && multipartLimitErrorCodes.has(String(error.code)));
}

function isMultipartContentTypeError(error: unknown): boolean {
  return Boolean(error
    && typeof error === "object"
    && "code" in error
    && error.code === "FST_INVALID_MULTIPART_CONTENT_TYPE");
}

/**
 * 回放已存储的图片：统一 nosniff；只有字节确实是位图才内联。
 * 存储里的 Content-Type 不可信（OneBot 会原样保存远端 image/*，历史附件可能没有类型），
 * SVG/XML 等文档一旦被当作图片内联，就是同源 XSS。
 */
export function storedImageResponseHeaders(bytes: Uint8Array): { headers: Record<string, string>; cacheable: boolean } {
  const mime = detectRasterImageMime(bytes);
  if (mime) {
    return {
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Content-Type": mime,
      },
      cacheable: true,
    };
  }
  return {
    headers: {
      "X-Content-Type-Options": "nosniff",
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename=\"image\"",
      "Cache-Control": "no-store",
    },
    cacheable: false,
  };
}

/** 返回 true 表示可以按图片缓存，调用方自行补 Cache-Control。 */
function applyStoredImageHeaders(reply: FastifyReply, bytes: Uint8Array): boolean {
  const { headers, cacheable } = storedImageResponseHeaders(bytes);
  for (const [name, value] of Object.entries(headers)) {
    reply.header(name, value);
  }
  return cacheable;
}

/**
 * 投稿样式类插件的开关与颜色预设。读取失败按全部关闭处理：宁可少一个样式，
 * 也不要出现"插件关了还生效"。
 */
type PresentationPluginState = {
  gates: PresentationPluginGates;
  colorSelection: TenantPluginConfig["colorSelection"];
};

const emptyColorSelection: TenantPluginConfig["colorSelection"] = {
  enabled: false,
  backgroundColors: [],
  textColors: [],
};

/** 读取样式类插件开关与颜色预设；读不到配置时全部按关闭处理（fail-closed）。 */
async function readPresentationPluginState(tenantId: string): Promise<PresentationPluginState> {
  try {
    const config = await readTenantPluginConfig(prisma, tenantId);
    return {
      gates: presentationPluginGatesFrom(config),
      colorSelection: config.colorSelection,
    };
  } catch {
    return {
      gates: disabledPresentationPluginGates,
      colorSelection: emptyColorSelection,
    };
  }
}

export function registerPostRoutes(app: FastifyInstance, config: CampuxConfig, queue: RuntimeQueue, oneBot?: OneBotRuntime) {
  app.get("/api/public/forum-media", async (request, reply) => {
    const query = publicForumMediaQuerySchema.parse(request.query);
    if (!verifyPublicForumMediaSignature(query.key, query.expires, query.signature)) {
      return reply.code(403).send({ message: "图片链接无效或已过期" });
    }
    if (!/^tenants\/[^/]+\/(?:uploads|legacy|published\/qq-forum)\//.test(query.key)) {
      return reply.code(403).send({ message: "图片路径不允许公开访问" });
    }

    const storage = getStorageDriver(config);
    const object = await storage.getBytes(query.key);
    if (!object) {
      return reply.code(404).send({ message: "图片不存在" });
    }
    if (applyStoredImageHeaders(reply, object.bytes)) {
      reply.header("Cache-Control", "public, max-age=3600");
    }
    return reply.send(Buffer.from(object.bytes));
  });

  app.get("/api/uploads/post-image", async (request, reply) => {
    const query = fileQuerySchema.parse(request.query);
    // 这个接口同时承载私有的稿件图与公开的墙品牌图，所以鉴权不能一刀切：
    // 登录页、无痕窗口要在未登录状态下渲染墙 Logo。
    // 会话解析失败（如过期会话已被并发请求删除）按匿名处理，别让 Logo 请求 500。
    const context = await getSessionContext(request).catch(() => null);
    const selectedTenant = context?.selectedTenant && context.selectedMembership ? context.selectedTenant : null;
    if (selectedTenant) {
      // 与 requireTenantContext 一致的访问门槛：封禁 / 待改密 / 暂停归档的墙不能读私有附件。
      if (!isTenantRuntimeActiveStatus(selectedTenant.status)) {
        return reply.code(403).send({ message: "校园墙已暂停或归档，请联系系统运维恢复后再操作" });
      }
      if (context?.activeBan) {
        return reply.code(403).send({ message: `账号已被封禁：${context.activeBan.comment}` });
      }
      if (context?.user.passwordChangeRequired) {
        return reply.code(403).send({ message: "请先修改初始密码" });
      }
    }
    const tenantId = selectedTenant?.id ?? null;
    const decision = decideUploadAccess({
      key: query.key,
      tenantId,
      // 仅匿名请求需要查 Logo 归属，登录用户走租户前缀校验。
      logoKey: tenantId ? null : await resolveTenantLogoKey(query.key),
    });
    if (!decision.allow) {
      return reply.code(decision.status).send({ message: decision.message });
    }

    const storage = getStorageDriver(config);
    const object = await storage.getBytes(query.key);
    if (!object) {
      return reply.code(404).send({ message: "图片不存在" });
    }

    if (!tenantId) {
      // 匿名只能拿到图片类 Logo：即使 logo_url 被指到别的文件，也不给脚本类内容开匿名口子。
      if (!assertTenantLogoUpload({ contentType: object.contentType ?? "application/octet-stream", size: 0 }).ok) {
        return reply.code(404).send({ message: "图片不存在" });
      }
    }
    if (applyStoredImageHeaders(reply, object.bytes)) {
      reply.header("Cache-Control", decision.cacheControl);
    }
    return reply.send(Buffer.from(object.bytes));
  });

  app.post("/api/uploads/video-gif", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const activeBan = await prisma.banRecord.findFirst({
      where: {
        tenantId: context.selectedTenant.id,
        userId: context.user.id,
        endsAt: { gt: new Date() },
      },
      orderBy: { endsAt: "desc" },
    });
    if (activeBan) {
      return reply.code(403).send({ message: `账号已被封禁：${activeBan.comment}` });
    }
    const signingSecret = getServerSigningSecret();
    const conversionKey = `${context.selectedTenant.id}:${context.user.id}`;
    const releaseConversion = reserveVideoGifConversion(conversionKey);
    if (!releaseConversion) {
      reply.header("Connection", "close");
      reply.raw.once("finish", () => request.raw.destroy());
      return reply.code(429).send({ message: "视频转换繁忙，请稍后重试" });
    }
    const uploadDeadline = setTimeout(() => {
      request.raw.destroy(new Error("video upload deadline exceeded"));
    }, VIDEO_UPLOAD_DEADLINE_MS);

    try {
      let videoUpload: Awaited<ReturnType<typeof readSingleVideoUpload>>;
      try {
        videoUpload = await readSingleVideoUpload(request, {
          maxBytes: REMOTE_VIDEO_SIZE_CAP,
          isAllowedMimeType: isConvertibleVideoType,
          missingMessage: "请选择视频文件",
          sizeMessage: "视频原文件不能超过 15MB",
          shapeMessage: "视频上传字段或附件超过限制",
          typeMessage: "仅支持 MP4、WebM、MOV、AVI、MKV 或 3GP 视频",
        });
        clearTimeout(uploadDeadline);
      } catch (error) {
        if (error instanceof SingleVideoUploadError) {
          return reply.code(error.status).send({ message: error.message });
        }
        throw error;
      }
      const {
        buffer: videoBuffer,
        filename: videoFilename,
        mimetype: videoMimetype,
      } = videoUpload;

      try {
        const duration = await probeVideoBuffer(videoBuffer);
        if (duration > MAX_VIDEO_DURATION_SEC) {
          return reply.code(400).send({ message: `视频时长不能超过 ${MAX_VIDEO_DURATION_SEC} 秒` });
        }
      } catch (error) {
        return reply.code(400).send({
          message: error instanceof Error ? error.message : "无法解析视频信息",
        });
      }

      let url: string;
      try {
        url = await uploadVideoToScdn(
          videoBuffer,
          videoFilename,
          videoMimetype,
        );
      } catch (error) {
        app.log.warn({ error }, "server-side video GIF conversion failed");
        return reply.code(502).send({
          message: error instanceof Error ? error.message : "视频转换服务暂时不可用",
        });
      }

      const claimNow = Date.now();
      const proof = createConvertedGifClaim({
        url,
        tenantId: context.selectedTenant.id,
        userId: context.user.id,
        sessionTokenHash: context.session.tokenHash,
        signingSecret,
        now: claimNow,
      });
      await convertedGifClaimStore.issue(proof, claimNow);
      reply.header("Cache-Control", "no-store");
      return reply.send({ url, proof });
    } finally {
      clearTimeout(uploadDeadline);
      releaseConversion();
    }
  });

  app.post("/api/posts", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const compression = await readTenantImageCompression(prisma, context.selectedTenant.id);
    const imageUploadLimits = resolveImageUploadLimits({
      maxSizeMb: compression.maxSizeMb,
      compressionEnabled: compression.enabled,
    });

    // Check ban first
    const activeBan = await prisma.banRecord.findFirst({
      where: {
        tenantId: context.selectedTenant.id,
        userId: context.user.id,
        endsAt: {
          gt: new Date(),
        },
      },
      orderBy: {
        endsAt: "desc",
      },
    });
    if (activeBan) {
      return reply.code(403).send({ message: `账号已被封禁：${activeBan.comment}` });
    }

    const uploadedKeys: string[] = [];
    let text = "";
    let anonymous = false;
    let anonymousAvatar: string | null = null;
    let bgColor: string | null = null;
    let textColor: string | null = null;
    let font: string | null = null;
    let pendingTagNames: string[] = [];
    const staged: PostAttachment[] = [];
    const remoteGifClaims: Array<{ url: string; proof: string }> = [];
    let attachmentOrder: AttachmentOrderKind[] | null = null;
    let postPersistenceState: PostPersistenceState = "not-started";

    try {
      let fileIndex = 0;
      for await (const part of request.parts({
        limits: {
          fieldNameSize: 64,
          fieldSize: 32 * 1024,
          fields: 11,
          files: 9,
          headerPairs: 32,
          parts: 20,
          fileSize: Math.max(REMOTE_VIDEO_SIZE_CAP, imageUploadLimits.sourceMaxBytes),
        },
      })) {
        if (part.type === "field") {
          if (part.fieldnameTruncated || part.valueTruncated) {
            throw {
              status: 413,
              message: "投稿字段过大",
            };
          }
          if (part.fieldname === "text") {
            text = String(part.value ?? "");
          } else if (part.fieldname === "anonymous") {
            anonymous = part.value === "true" || part.value === true;
          } else if (part.fieldname === "anonymousAvatar") {
            anonymousAvatar = String(part.value ?? "") || null;
          } else if (part.fieldname === "bgColor") {
            bgColor = String(part.value ?? "") || null;
          } else if (part.fieldname === "textColor") {
            textColor = String(part.value ?? "") || null;
          } else if (part.fieldname === "font") {
            font = String(part.value ?? "") || null;
          } else if (part.fieldname === "pendingTagNames") {
            pendingTagNames = String(part.value ?? "").split(",").map((value) => value.trim()).filter(Boolean);
          } else if (part.fieldname === "attachmentOrder") {
            try {
              const parsed = JSON.parse(String(part.value ?? "[]"));
              if (!Array.isArray(parsed)
                || parsed.length > 9
                || parsed.some((kind) => kind !== "local" && kind !== "remote")) {
                throw new Error("invalid attachment order");
              }
              attachmentOrder = parsed;
            } catch {
              throw {
                status: 400,
                message: "附件顺序格式无效",
              };
            }
          } else if (part.fieldname === "remoteGifUrls") {
            throw {
              status: 400,
              message: "视频转换凭证缺失，请重新转换",
            };
          } else if (part.fieldname === "remoteGifClaims") {
            try {
              const parsed = JSON.parse(String(part.value ?? "[]"));
              if (!Array.isArray(parsed)
                || parsed.length > 9
                || parsed.some((claim) => !claim
                  || typeof claim !== "object"
                  || typeof claim.url !== "string"
                  || claim.url.length > 2_048
                  || typeof claim.proof !== "string"
                  || claim.proof.length > 256)) {
                throw new Error("invalid claims");
              }
              remoteGifClaims.push(...parsed.map((claim) => ({
                url: claim.url,
                proof: claim.proof,
              })));
            } catch {
              throw {
                status: 400,
                message: "视频转换凭证格式无效",
              };
            }
          }
          continue;
        }

        const isImage = part.fieldname === "images";
        if (!isImage) {
          part.file.destroy();
          continue;
        }

        if (staged.length >= 9) {
          part.file.destroy();
          throw {
            status: 400,
            message: "最多 9 个文件",
            fileIndex,
          };
        }

        const mime = part.mimetype || "application/octet-stream";

        if (!isAllowedPostImageMime(mime) && !isConvertibleVideoType(mime)) {
          part.file.destroy();
          throw {
            status: 415,
            message: "仅支持图片和视频格式",
            fileIndex,
          };
        }

        const isVideo = isConvertibleVideoType(mime);
        const cap = isVideo ? VIDEO_SIZE_CAP : imageUploadLimits.sourceMaxBytes;
        const sizeErrorMessage = isVideo
          ? "视频原文件不能超过 15MB"
          : buildImageSourceSizeErrorMessage({
              compressionEnabled: compression.enabled,
              maxSizeMb: compression.maxSizeMb,
            });
        const releaseConversion = isVideo
          ? reserveVideoGifConversion(`${context.selectedTenant.id}:${context.user.id}`)
          : null;
        if (isVideo && !releaseConversion) {
          part.file.destroy();
          reply.header("Connection", "close");
          reply.raw.once("finish", () => request.raw.destroy());
          throw {
            status: 429,
            message: "视频转换繁忙，请稍后重试",
            fileIndex,
          };
        }
        const uploadDeadline = isVideo
          ? setTimeout(() => request.raw.destroy(new Error("video upload deadline exceeded")), VIDEO_UPLOAD_DEADLINE_MS)
          : null;

        let finalBuf: Buffer;
        let finalMime: string;
        let finalFileName: string;
        try {
          const buf = await readPartCapped(part.file, cap, fileIndex, sizeErrorMessage);
          if (uploadDeadline) {
            clearTimeout(uploadDeadline);
          }
          if (part.file.truncated) {
            throw {
              status: 413,
              message: sizeErrorMessage,
              fileIndex,
            };
          }

          if (isVideo) {
            try {
              const converted = await convertVideoToGif(buf);
              finalBuf = converted.buffer;
              finalMime = "image/gif";
              finalFileName = (part.filename || "video").replace(/\.[^.]+$/, ".gif");
            } catch (convErr) {
              if (convErr instanceof ConvertedVideoGifSizeError) {
                throw {
                  status: 413,
                  message: convertedVideoGifSizeErrorMessage,
                  fileIndex,
                };
              }
              throw {
                status: 400,
                message: `视频转换失败：${convErr instanceof Error ? convErr.message : "未知错误"}`,
                fileIndex,
              };
            }
          } else {
            finalBuf = await compressImageBuffer(buf, mime, compression);
            finalMime = mime;
            finalFileName = part.filename || "attachment.jpg";
          }
        } finally {
          if (uploadDeadline) {
            clearTimeout(uploadDeadline);
          }
          releaseConversion?.();
        }

        const sizeValidation = isVideo
          ? validateConvertedVideoGifSize(finalBuf.byteLength)
          : validateProcessedImageSize(finalBuf.byteLength, compression.maxSizeMb);
        if (!sizeValidation.ok) {
          throw {
            status: sizeValidation.status,
            message: sizeValidation.message,
            fileIndex,
          };
        }

        // Upload to S3
        const att = await uploadAttachmentBytes({
          config,
          tenantId: context.selectedTenant.id,
          kind: "image",
          contentType: finalMime,
          fileName: finalFileName,
          body: finalBuf,
        });
        uploadedKeys.push(att.key);
        staged.push(att);
        fileIndex += 1;
      }

      if (staged.length + remoteGifClaims.length > 9) {
        throw {
          status: 400,
          message: "最多 9 个文件",
        };
      }
      const localAttachmentCount = staged.length;
      if (attachmentOrder && !isAttachmentOrderCompatible(
        attachmentOrder,
        localAttachmentCount,
        remoteGifClaims.length,
      )) {
        throw {
          status: 400,
          message: "附件顺序与文件数量不匹配",
        };
      }

      // Validate content before any remote GIF network work.
      if (text.trim().length === 0) {
        throw {
          status: 400,
          message: "正文不能为空",
        };
      }
      if (text.length > 1000) {
        throw {
          status: 400,
          message: "正文最多 1000 字",
        };
      }

      // 样式字段受预设插件控制：先按开关剥离（插件关闭时服务端一律丢弃，避免旧草稿、
      // 缓存的前端包或构造的请求把已关闭的效果带进新稿件），再校验取值。
      const presentationState = await readPresentationPluginState(context.selectedTenant.id);
      ({ anonymousAvatar, bgColor, textColor, font, pendingTagNames } = stripDisabledPresentationFields(
        { anonymousAvatar, bgColor, textColor, font, pendingTagNames },
        presentationState.gates,
      ));

      // 颜色只接受旧版语义名称或本墙当前配置的预设值，字体只接受内置字体。
      // 预设可能被管理员随时调整或删除，旧页面提交了失效选项按 400 提示刷新，
      // 不走注入自动封禁（否则正常选色会直接封号 24 小时）。
      if (bgColor && !validateBgColor(
        bgColor,
        presentationState.colorSelection.backgroundColors.map((preset) => preset.value),
      )) {
        throw {
          status: 400,
          message: "背景色选项已失效，请刷新页面后重试",
        };
      }
      if (textColor && !validateTextColor(
        textColor,
        presentationState.colorSelection.textColors.map((preset) => preset.value),
      )) {
        throw {
          status: 400,
          message: "文字色选项已失效，请刷新页面后重试",
        };
      }
      if (font && !validateFont(font)) {
        throw {
          status: 400,
          message: "字体选项无效，请刷新页面后重试",
        };
      }

      // 注入检测：XSS、CSS、代码、CQ 码（样式字段已在上方按白名单校验，这里只看正文）
      const injectionResult = detectPostInjection({ text });
      if (injectionResult.detected) {
        // 自动封禁一天
        await createAutoBan({
          tenantId: context.selectedTenant.id,
          userId: context.user.id,
          operatorId: context.user.id,
          reason: injectionResult.reason,
          onBan: async (userId) => {
            const user = await prisma.user.findUnique({ where: { id: userId } });
            if (!user) return;
            const qqUin = user.qqUin.toString();
            const endsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
            oneBot?.sendPrivateMessageViaTenantBots(context.selectedTenant.id, qqUin, formatBanNotify(context.selectedTenant.name, injectionResult.reason, endsAt)).catch((notifyErr) => {
              app.log.warn({ error: notifyErr }, "failed to send ban notification");
            });
          },
        }).catch((banErr) => {
          app.log.warn({ error: banErr }, "failed to create auto ban");
        });

        throw {
          status: 403,
          message: `投稿包含不安全内容，账号已被封禁 24 小时：${injectionResult.reason}`,
        };
      }

      const remoteGifUrls = remoteGifClaims.map((claim) => claim.url);
      const remoteGifSigningSecret = remoteGifClaims.length > 0
        ? getServerSigningSecret()
        : null;
      const invalidRemoteGifUrlIndexes = remoteGifUrls.flatMap((url, remoteGifIndex) => {
        const validation = validateRemoteGifUrls([url]);
        return validation.valid && isTrustedConvertedGifUrl(url) ? [] : [remoteGifIndex];
      });
      if (invalidRemoteGifUrlIndexes.length > 0) {
        throw {
          status: 400,
          message: "视频转换结果来源不受信任",
          remoteGifIndexes: invalidRemoteGifUrlIndexes,
          permanentRemoteGifFailure: true,
        };
      }
      const invalidRemoteGifIndexes = remoteGifClaims.flatMap((claim, remoteGifIndex) => (
        validateConvertedGifClaim({
          url: claim.url,
          proof: claim.proof,
          tenantId: context.selectedTenant.id,
          userId: context.user.id,
          sessionTokenHash: context.session.tokenHash,
          signingSecret: remoteGifSigningSecret!,
        }) ? [] : [remoteGifIndex]
      ));
      if (invalidRemoteGifIndexes.length > 0) {
        throw {
          status: 403,
          message: "视频转换凭证无效或已过期，请重新转换",
          remoteGifIndexes: invalidRemoteGifIndexes,
          permanentRemoteGifFailure: true,
        };
      }

      try {
        await convertedGifClaimStore.assertAvailable(
          remoteGifClaims.map(({ proof }) => proof),
        );
      } catch (caught) {
        if (caught instanceof ConvertedGifClaimUnavailableError) {
          throw {
            status: 403,
            message: "视频转换凭证已使用、重复或已失效，请重新转换",
            remoteGifIndexes: caught.unavailableIndexes.length > 0
              ? caught.unavailableIndexes
              : remoteGifClaims.map((_, index) => index),
            permanentRemoteGifFailure: true,
          };
        }
        throw caught;
      }

      const releaseRemoteGifIngestion = remoteGifClaims.length > 0
        ? reserveVideoGifConversion(`${context.selectedTenant.id}:${context.user.id}`)
        : null;
      if (remoteGifClaims.length > 0 && !releaseRemoteGifIngestion) {
        throw {
          status: 429,
          message: "视频处理繁忙，请稍后重试",
        };
      }
      const remoteGifIngestionSignal = remoteGifClaims.length > 0
        ? AbortSignal.timeout(60_000)
        : null;

      try {
        // Only server-issued converted-video claims receive the stable 50MB cap.
        for (const [remoteGifIndex, { url: gifUrl }] of remoteGifClaims.entries()) {
        try {
          const response = await fetch(gifUrl, {
            redirect: "manual",
            signal: remoteGifIngestionSignal,
          });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => undefined);
            throw {
              status: 400,
              message: "视频转换结果不允许重定向",
              remoteGifIndexes: [remoteGifIndex],
              permanentRemoteGifFailure: true,
            };
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            app.log.warn({ url: gifUrl, status: response.status }, "failed to fetch remote GIF");
            const permanentRemoteGifFailure = response.status >= 400
              && response.status < 500
              && ![408, 425, 429].includes(response.status);
            throw {
              status: permanentRemoteGifFailure ? 410 : 502,
              message: permanentRemoteGifFailure
                ? "视频转换结果已失效，请重新转换"
                : "视频转换结果下载失败，请重试",
              remoteGifIndexes: [remoteGifIndex],
              permanentRemoteGifFailure,
            };
          }
          if (response.url && !isTrustedConvertedGifUrl(response.url)) {
            await response.body?.cancel().catch(() => undefined);
            throw {
              status: 400,
              message: "视频转换结果来源不受信任",
              remoteGifIndexes: [remoteGifIndex],
              permanentRemoteGifFailure: true,
            };
          }
          let buf: Buffer;
          try {
            buf = await readResponseBufferWithLimit(response, imageStorageHardMaxBytes);
          } catch (error) {
            if (error instanceof ResponseBodyTooLargeError) {
              throw {
                status: 413,
                message: convertedVideoGifSizeErrorMessage,
                remoteGifIndexes: [remoteGifIndex],
                permanentRemoteGifFailure: true,
              };
            }
            throw error;
          }
          if (!hasGifSignature(buf)) {
            throw {
              status: 415,
              message: "视频转换结果不是有效的 GIF",
              remoteGifIndexes: [remoteGifIndex],
              permanentRemoteGifFailure: true,
            };
          }
          const sizeValidation = validateConvertedVideoGifSize(buf.byteLength);
          if (!sizeValidation.ok) {
            throw {
              status: sizeValidation.status,
              message: sizeValidation.message,
              remoteGifIndexes: [remoteGifIndex],
              permanentRemoteGifFailure: true,
            };
          }

          const att = await uploadAttachmentBytes({
            config,
            tenantId: context.selectedTenant.id,
            kind: "image",
            contentType: "image/gif",
            fileName: "video.gif",
            body: buf,
          });
          uploadedKeys.push(att.key);
          staged.push(att);
        } catch (fetchErr) {
          if (fetchErr && typeof fetchErr === "object" && "status" in fetchErr && "message" in fetchErr) {
            throw fetchErr;
          }
          app.log.warn({ error: fetchErr, url: gifUrl }, "failed to process remote GIF");
          throw {
            status: 502,
            message: "视频转换结果下载失败，请重试",
            remoteGifIndexes: [remoteGifIndex],
          };
        }
        }
      } finally {
        releaseRemoteGifIngestion?.();
      }

      if (attachmentOrder) {
        const localAttachments = staged.slice(0, localAttachmentCount);
        const remoteAttachments = staged.slice(localAttachmentCount);
        const ordered = restoreAttachmentOrder(localAttachments, remoteAttachments, attachmentOrder)!;
        staged.splice(0, staged.length, ...ordered);
      }

      const initialStatus: "pending_approval" = "pending_approval";
      const logComment = "投稿创建";
      const parsedPendingTagNames = Array.isArray(pendingTagNames)
        ? [...new Set(pendingTagNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0))].slice(0, MAX_PENDING_TAGS_PER_POST)
        : [];

      // Create post and consume converted-GIF claims in one transaction with retry logic.
      // A stable candidate ID lets us reconcile a lost commit acknowledgement safely.
      const postCandidateId = randomUUID();
      let post: Awaited<ReturnType<typeof prisma.post.create>> | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          post = await prisma.$transaction(
            async (tx) => {
              if (!await lockActiveTenantRuntime(tx, context.selectedTenant.id)) {
                throw { status: 409, message: "校园墙已暂停或归档" };
              }
              await convertedGifClaimStore.consumeUsing(
                remoteGifClaims.map((claim) => claim.proof),
                {
                  findExistingKeys: async (keys) => {
                    const records = await tx.systemSetting.findMany({
                      where: { key: { in: keys } },
                      select: { key: true },
                    });
                    return records.map((record) => record.key);
                  },
                  deleteByKeys: async (keys) => {
                    const deleted = await tx.systemSetting.deleteMany({
                      where: { key: { in: keys } },
                    });
                    return deleted.count;
                  },
                },
              );

              // 只有待审核状态才受待审核数量限制
              if (initialStatus === "pending_approval") {
                const pendingPostLimit = await readTenantPendingPostLimit(tx, context.selectedTenant.id);
                if (pendingPostLimit > 0) {
                  const pendingCount = await tx.post.count({
                    where: {
                      tenantId: context.selectedTenant.id,
                      authorId: context.user.id,
                      status: "pending_approval",
                    },
                  });
                  if (pendingCount >= pendingPostLimit) {
                    throw new PendingPostLimitError(pendingCount, pendingPostLimit);
                  }
                }
              }

              const tenant = await tx.tenant.update({
                where: {
                  id: context.selectedTenant.id,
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

              const created = await tx.post.create({
                data: {
                  id: postCandidateId,
                  tenantId: context.selectedTenant.id,
                  authorId: context.user.id,
                  displayId,
                  text,
                  anonymous,
                  anonymousAvatar,
                  bgColor,
                  textColor,
                  font: font || null,
                  attachments: staged,
                  status: initialStatus,
                  pendingTags: parsedPendingTagNames.length > 0 ? parsedPendingTagNames.join(",") : null,
                  logs: {
                    create: {
                      tenantId: context.selectedTenant.id,
                      actorId: context.user.id,
                      newStatus: initialStatus,
                      comment: logComment,
                    },
                  },
                },
              });

              return tx.post.findUniqueOrThrow({
                where: { id: created.id },
                include: {
                  tagAssignments: {
                    include: { tag: true },
                    orderBy: { createdAt: "asc" },
                  },
                },
              });
            },
            { isolationLevel: TransactionIsolationLevel.Serializable, maxWait: 15_000, timeout: 60_000 },
          );
          break;
        } catch (caught) {
          if (isTransactionSerializationFailure(caught)) {
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 10));
              continue;
            }
            // 序列化冲突意味着事务必然整体回滚，不存在"已提交但未确认"的分支；
            // 重试耗尽后向用户隐藏 Prisma 内部错误，只回报限流提示。
            postPersistenceState = "rolled-back";
            request.log.warn({ err: caught }, "post create transaction exhausted serialization retries");
            throw { status: 503, message: "投稿人数较多，请稍后再试" };
          }

          // Reconcile by the stable candidate ID before mapping any domain error.
          // This closes the lost-acknowledgement path without restoring claims or
          // deleting objects that may already be referenced by a committed post.
          const outcome = await reconcilePostCreateTransactionOutcome(() => (
            prisma.post.findUnique({
              where: { id: postCandidateId },
              include: {
                tagAssignments: {
                  include: { tag: true },
                  orderBy: { createdAt: "asc" },
                },
              },
            })
          ));
          if (outcome.kind === "committed") {
            postPersistenceState = "committed";
            post = outcome.post;
            break;
          }
          if (outcome.kind === "unknown") {
            postPersistenceState = "unknown";
            throw new PostCreateTransactionOutcomeUnknownError(postCandidateId, outcome.error);
          }

          postPersistenceState = "rolled-back";
          if (caught instanceof PendingPostLimitError) {
            throw caught;
          }
          if (caught instanceof ConvertedGifClaimUnavailableError) {
            throw {
              status: 403,
              message: "视频转换凭证已使用、重复或已失效，请重新转换",
              remoteGifIndexes: caught.unavailableIndexes.length > 0
                ? caught.unavailableIndexes
                : remoteGifClaims.map((_, index) => index),
              permanentRemoteGifFailure: true,
            };
          }
          throw caught;
        }
      }

      if (!post) {
        throw {
          status: 503,
          message: "投稿人数较多，请稍后再试",
        };
      }
      postPersistenceState = "committed";

      oneBot?.notifyNewPost(post.id).catch((error) => {
        app.log.warn({ error, postId: post.id }, "failed to notify review group");
      });
      autoTagPost({
        tenantId: context.selectedTenant.id,
        postId: post.id,
        logger: request.log,
      }).catch((error) => {
        app.log.warn({ error, postId: post.id }, "failed to auto-tag post");
      });
      void assessPostForReview({ tenantId: context.selectedTenant.id, postId: post.id, logger: request.log, onAssessmentReady: (readyPostId) => oneBot?.notifyAiReviewAssistance(readyPostId) ?? Promise.resolve() }).catch((error) => {
        app.log.warn({ error, postId: post.id }, "failed to assess post for AI review");
      });

      // 触发插件事件：稿件创建
      const events = app.pluginEvents as EventBus | undefined;
      events?.emit({
        type: "post:created",
        tenantId: context.selectedTenant.id,
        postId: post.id,
      });

      return {
        post: toPostListItem(post, { keepDeletedComments: hasTenantRole(context.selectedMembership.role, "reviewer") }),
      };
    } catch (err) {
      if (err instanceof PostCreateTransactionOutcomeUnknownError) {
        app.log.error({
          error: err.reconciliationError,
          postCandidateId: err.postCandidateId,
        }, "post transaction outcome is unknown; skipped attachment compensation");
        return reply.code(503).send({
          message: "投稿结果暂时无法确认，请勿重复提交，稍后刷新稿件列表确认",
        });
      }

      // Cleanup is safe only before persistence or after a successful read proved rollback.
      if (shouldCompensatePostAttachments(postPersistenceState)) {
        await deleteAttachmentObjects(config, uploadedKeys).catch((cleanupErr) => {
          app.log.warn({ error: cleanupErr }, "failed to cleanup uploaded attachments");
        });
      }

      // Handle errors
      if (isMultipartLimitError(err)) {
        return reply.code(413).send({ message: "投稿附件或字段超过限制" });
      }

      // 网页端投稿始终以 multipart/form-data 提交；收到非 multipart 请求说明
      // 请求来自异常客户端或被中间层改写，记录 Content-Type 便于排查。
      if (isMultipartContentTypeError(err)) {
        request.log.warn({
          contentType: request.headers["content-type"],
        }, "post submission rejected: request is not multipart");
        return reply.code(400).send({ message: "投稿请求格式异常，请刷新页面后重试" });
      }

      if (err instanceof PendingPostLimitError) {
        return reply.code(409).send({
          message: `你还有 ${err.pendingCount} 条稿件待审核，当前校园墙最多同时保留 ${err.limit} 条待审核稿件。`,
        });
      }

      if (typeof err === "object" && err !== null && "status" in err && "message" in err) {
        const errorObj = err as {
          status: number;
          message: string;
          fileIndex?: number;
          remoteGifIndexes?: number[];
          permanentRemoteGifFailure?: boolean;
        };
        return reply.code(errorObj.status).send({
          message: errorObj.message,
          ...(errorObj.fileIndex !== undefined ? { fileIndex: errorObj.fileIndex } : {}),
          ...(errorObj.remoteGifIndexes
            && shouldExposeRemoteGifIndexes(errorObj.permanentRemoteGifFailure)
            ? { remoteGifIndexes: errorObj.remoteGifIndexes }
            : {}),
        });
      }

      throw err;
    }
  });

  /**
   * Read from a readable stream with size cap enforcement.
   */
  async function readPartCapped(
    sourceStream: NodeJS.ReadableStream,
    cap: number,
    fileIndex: number,
    sizeErrorMessage: string,
  ): Promise<Buffer> {
    let transferredBytes = 0;
    const chunks: Buffer[] = [];

    const limitedStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        transferredBytes += chunk.length;
        if (transferredBytes > cap) {
          callback(new Error("size limit exceeded"));
          return;
        }
        chunks.push(chunk);
        callback();
      },
    });

    try {
      await pipeline(sourceStream, limitedStream);
      return Buffer.concat(chunks);
    } catch (error) {
      if (!limitedStream.destroyed) {
        limitedStream.destroy();
      }
      if (error instanceof Error && (error.message === "size limit exceeded" || error.message.includes("size limit exceeded"))) {
        throw {
          status: 413,
          message: sizeErrorMessage,
          fileIndex,
        };
      }
      throw error;
    }
  }


  app.get("/api/posts/mine", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    const query = listQuerySchema.parse(request.query);
    const where: Record<string, unknown> = {
      tenantId: context.selectedTenant.id,
      authorId: context.user.id,
    };
    const keyword = query.q?.trim();
    if (keyword) {
      const displayId = parsePostDisplayIdFilter(keyword);
      where.OR = [
        { text: { contains: keyword } },
        ...(displayId !== null ? [{ displayId }] : []),
      ];
    }
    const [total, posts] = await Promise.all([
      prisma.post.count({ where }),
      prisma.post.findMany({
        where,
        include: {
          logs: {
            orderBy: {
              createdAt: "asc",
            },
          },
          follows: {
            where: {
              userId: context.user.id,
            },
            select: {
              id: true,
            },
            take: 1,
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
    ]);

    return {
      posts: posts.map((post) => toPostListItem(post, { keepDeletedComments: hasTenantRole(context.selectedMembership.role, "reviewer") })),
      pagination: toPagination(query.page, query.limit, total),
    };
  });

  function toPagination(page: number, limit: number, total: number) {
    return {
      page,
      limit,
      total,
      pageCount: Math.max(1, Math.ceil(total / limit)),
    };
  }

  // 「已发布」聚合 feed：按说说为单位返回已发布稿件（独立发布 + 批量发布），
  // 互动数据按说说聚合，匿名作者按调用者角色脱敏（审核员可见真实身份）。
  // 面向本墙任意登录成员公开。
  app.get("/api/posts/published", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const query = publishedListQuerySchema.parse(request.query);
    const tenantId = context.selectedTenant.id;
    const viewerIsReviewer = hasTenantRole(context.selectedMembership.role, "reviewer");
    const keyword = query.q?.trim();

    const metricInclude = {
      include: {
        publishAttempt: {
          select: {
            id: true,
            status: true,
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
    } as const;

    const authorSelect = { select: { displayName: true, qqUin: true } } as const;

    // Build keyword filter for Prisma queries
    let keywordSingleFilter: Record<string, unknown> = {};
    let keywordBatchFilter: Record<string, unknown> = {};
    if (keyword) {
      const displayIdFilter = parsePostDisplayIdFilter(keyword);
      const orClauses: Record<string, unknown>[] = [{ text: { contains: keyword } }];
      if (displayIdFilter !== null) {
        orClauses.push({ displayId: displayIdFilter });
      }
      keywordSingleFilter = { OR: orClauses };
      keywordBatchFilter = {
        items: {
          some: {
            post: {
              OR: orClauses,
            },
          },
        },
      };
    }

    const [singlePosts, batches] = await Promise.all([
      // A) 独立发布稿件：已发布且不属于任何批次
      prisma.post.findMany({
        where: {
          tenantId,
          status: "published",
          batchItem: { is: null },
          ...keywordSingleFilter,
        },
        include: {
          author: authorSelect,
          tagAssignments: {
            include: { tag: true },
            orderBy: { createdAt: "asc" },
          },
          qzonePostMetrics: metricInclude,
          publishAttempts: {
            select: {
              id: true,
              status: true,
              qzoneTid: true,
              externalId: true,
              publishTarget: {
                select: {
                  type: true,
                  enabled: true,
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
        orderBy: { updatedAt: "desc" },
      }),
      // B) 已发布批次（批量）
      prisma.publishBatch.findMany({
        where: {
          tenantId,
          status: "published",
          ...(keyword ? keywordBatchFilter : {}),
        },
        include: {
          items: {
            orderBy: { position: "asc" },
            include: {
              post: {
                include: {
                  author: authorSelect,
                  tagAssignments: {
                    include: { tag: true },
                    orderBy: { createdAt: "asc" },
                  },
                },
              },
            },
          },
          attempts: {
            include: {
              qzonePostMetrics: metricInclude,
              publishTarget: {
                select: {
                  type: true,
                  enabled: true,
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
        orderBy: { flushedAt: "desc" },
      }),
    ]);

    const toRawPost = (post: {
      id: string;
      displayId: number;
      text: string;
      attachments: unknown;
      anonymous: boolean;
      authorId: string | null;
      bgColor: string | null;
      textColor: string | null;
      font: string | null;
      manualPublishUrl?: string | null;
      createdAt: Date;
      author: { displayName: string | null; qqUin: bigint } | null;
      tagAssignments?: Parameters<typeof serializeAssignedPostTags>[0];
    }): RawFeedPost => ({
      id: post.id,
      displayId: post.displayId,
      text: post.text,
      attachments: post.attachments,
      anonymous: post.anonymous,
      authorId: post.authorId,
      bgColor: post.bgColor,
      textColor: post.textColor,
      font: post.font,
      author: post.author ? { displayName: post.author.displayName ?? "", qqUin: post.author.qqUin } : null,
      createdAt: post.createdAt,
      tags: serializeAssignedPostTags(post.tagAssignments),
    });

    const singles: SingleFeedInput[] = singlePosts.map((post) => ({
      post: toRawPost(post),
      publishedAt: post.updatedAt,
      metrics: withAttemptFallbackMetrics(post.qzonePostMetrics, post.publishAttempts),
      manualPublishUrl: post.manualPublishUrl ?? null,
      manualPublishedAt: post.manualPublishedAt,
      hasPublishRecord: post.publishAttempts.some((attempt) => Boolean(attempt.qzoneTid || attempt.externalId)),
      hasQZoneAttempt: post.publishAttempts.some((attempt) => attempt.publishTarget.type === "qzone" && attempt.publishTarget.enabled),
    }));

    const batchInputs: BatchFeedInput[] = batches.map((batch) => {
      const metrics = withAttemptFallbackMetrics(
        batch.attempts.flatMap((attempt) => attempt.qzonePostMetrics),
        batch.attempts,
      );
      return {
        batchId: batch.id,
        publishedAt: batch.flushedAt ?? batch.updatedAt,
        posts: batch.items.map((item) => toRawPost(item.post)),
        metrics,
        hasQZoneAttempt: batch.attempts.some((attempt) => attempt.publishTarget.type === "qzone" && attempt.publishTarget.enabled),
      };
    });

    let allItems = filterPublishedFeedByTag(
      buildPublishedFeed({ singles, batches: batchInputs, viewerIsReviewer, viewerUserId: context.user.id }),
      query.tag,
    );

    // 按关键词过滤已发布稿件（匹配正文内容或稿件编号）
    if (keyword) {
      const keywordLower = keyword.toLowerCase();
      const displayIdFilter = parsePostDisplayIdFilter(keyword);
      allItems = allItems.filter((item) => {
        for (const post of item.posts) {
          if (displayIdFilter !== null && post.displayId === displayIdFilter) {
            return true;
          }
          if (post.text.toLowerCase().includes(keywordLower)) {
            return true;
          }
        }
        return false;
      });
    }

    const total = allItems.length;
    const start = (query.page - 1) * query.limit;
    const items = allItems.slice(start, start + query.limit);

    return {
      items,
      pagination: toPagination(query.page, query.limit, total),
    };
  });

  // 手动刷新稿件在 QQ 空间的指标与评论：入队 refreshQZonePostMetric（逐 attempt 去重）。
  // 与每小时的定时扫描互补，让管理员发布后无需等待即可拉到最新评论（含删除所需的评论 id）。
  // 批量稿件的多个 post 对应同一条说说，一次性把所有 post id 传进来统一入队。
  app.post("/api/posts/qzone-metrics/refresh", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const body = z.object({ postIds: z.array(z.string().min(1)).min(1).max(50) }).parse(request.body);

    const posts = await prisma.post.findMany({
      where: { id: { in: body.postIds }, tenantId: context.selectedTenant.id },
      select: { id: true, status: true },
    });
    const refreshable = posts.filter((post) => post.status === "published" || post.status === "pending_recall");
    if (refreshable.length === 0) {
      return reply.code(400).send({ message: "没有可刷新的已发布稿件" });
    }

    const attempts = await prisma.publishAttempt.findMany({
      where: {
        postId: { in: refreshable.map((post) => post.id) },
        status: "succeeded",
        qzoneTid: { not: null },
        publishTarget: { type: "qzone", enabled: true, botAccount: { enabled: true } },
      },
      select: { id: true },
    });
    if (attempts.length === 0) {
      return reply.code(400).send({ message: "这些稿件没有可刷新的 QZone 发布记录" });
    }

    let enqueued = 0;
    const runAt = new Date();
    for (const attempt of attempts) {
      const dedupeKey = `refreshQZonePostMetric:${attempt.id}`;
      const queued = queue.enqueueUnique(
        {
          name: "refreshQZonePostMetric",
          tenantId: context.selectedTenant.id,
          payload: { attemptId: attempt.id, force: true },
          runAt,
        },
        dedupeKey,
      );
      if (queued) {
        enqueued += 1;
        continue;
      }
      // 同一 attempt 已有排队任务时不能直接重复入队：把既有任务升级为强制刷新
      // 并提前到本次请求的执行时间，否则它会按原 payload / 计划运行，手动刷新落空。
      if (queue.updateQueued(dedupeKey, { payload: { attemptId: attempt.id, force: true }, runAt })) {
        enqueued += 1;
      }
    }
    return { enqueued, total: attempts.length, attemptIds: attempts.map((attempt) => attempt.id) };
  });

  // 轮询刷新任务是否还在队列 / 处理中：避免用 metric.checkedAt 判断完成
  // （原子 claim 会先改写 checkedAt，此时 QZone 请求尚未返回，评论还是旧快照）。
  app.get("/api/posts/qzone-metrics/refresh-status", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const query = z.object({ attemptIds: z.string().min(1).max(50_000) }).parse(request.query ?? {});
    const attemptIds = Array.from(new Set(
      query.attemptIds.split(",").map((value) => value.trim()).filter(Boolean),
    ));
    if (attemptIds.length === 0) {
      return { pendingAttemptIds: [] };
    }
    const foundIds: string[] = [];
    for (let index = 0; index < attemptIds.length; index += 200) {
      const chunk = attemptIds.slice(index, index + 200);
      const attempts = await prisma.publishAttempt.findMany({
        where: { id: { in: chunk }, tenantId: context.selectedTenant.id },
        select: { id: true },
      });
      foundIds.push(...attempts.map((attempt) => attempt.id));
    }
    return {
      pendingAttemptIds: foundIds
        .filter((attemptId) => queue.hasPending(`refreshQZonePostMetric:${attemptId}`)),
    };
  });

  app.get("/api/posts/:id/render-preview", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        tenantId: context.selectedTenant.id,
        id: params.id,
      },
      include: {
        author: true,
        tenant: true,
        tagAssignments: {
          include: { tag: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.authorId !== context.user.id && !hasTenantRole(context.selectedMembership.role, "reviewer")) {
      return reply.code(403).send({ message: "没有权限预览该稿件" });
    }

    const previewBot = await prisma.botAccount.findFirst({
      where: {
        tenantId: context.selectedTenant.id,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });

    const customAvatarByShortId = new Map<string, string>();
    let colorSelection: TenantPluginConfig["colorSelection"] = emptyColorSelection;
    try {
      const pluginConfig = await readTenantPluginConfig(prisma, post.tenantId);
      colorSelection = pluginConfig.colorSelection;
      for (const item of pluginConfig.anonymousAvatar.items) {
        if (item.svg) customAvatarByShortId.set(item.id, item.svg);
      }
    } catch {
      // 忽略：找不到插件配置时回退到内置头像与旧版颜色映射
    }

    const anonymousAvatar = post.anonymous && post.anonymousAvatar
      ? (customAvatarByShortId.get(post.anonymousAvatar) ?? readSvgAvatarDataUrl(post.anonymousAvatar) ?? undefined)
      : undefined;

    const bytes = await renderPostCard({
      tenantName: post.tenant.name,
      displayHost: post.tenant.host,
      displayId: post.displayId,
      authorName: post.author.displayName ?? post.author.qqUin.toString(),
      authorQq: post.author.qqUin.toString(),
      cornerQq: previewBot?.qqUin.toString(),
      text: post.text,
      createdAt: post.createdAt,
      anonymous: post.anonymous,
      anonymousAvatar: anonymousAvatar ?? undefined,
      bgColor: post.bgColor ?? null,
      textColor: post.textColor ?? null,
      bgColorPresets: colorSelection.backgroundColors,
      textColorPresets: colorSelection.textColors,
      font: post.font ?? null,
      tags: serializeAssignedPostTags(post.tagAssignments).map((tag) => ({ name: tag.name, color: tag.color })),
    });

    reply.header("Cache-Control", "private, max-age=60");
    reply.type("image/jpeg");
    return reply.send(Buffer.from(bytes));
  });

  // ── 投稿前字体预览 ──────────────────────────────────────
  // 用户在选择了非默认字体时，提交前先调此接口生成渲染图确认效果。
  const renderPreviewBodySchema = z.object({
    text: z.string().min(1).max(1000),
    font: z.string().optional(),
    bgColor: z.string().optional(),
    textColor: z.string().optional(),
    anonymous: z.boolean().optional(),
  });

  app.post("/api/posts/render-preview", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    const body = renderPreviewBodySchema.parse(request.body);
    // 预览也遵守插件开关：字体/配色插件关闭时按默认样式渲染，否则预览会给出
    // 一个投稿时并不会生效的效果。
    const presentationState = await readPresentationPluginState(context.selectedTenant.id);
    const previewStyle = stripDisabledPresentationFields(
      {
        anonymousAvatar: null,
        bgColor: body.bgColor ?? null,
        textColor: body.textColor ?? null,
        font: body.font ?? null,
        pendingTagNames: [],
      },
      presentationState.gates,
    );

    const previewBot = await prisma.botAccount.findFirst({
      where: {
        tenantId: context.selectedTenant.id,
        enabled: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });

    try {
      const bytes = await renderPostCard({
        tenantName: context.selectedTenant.name,
        displayHost: context.selectedTenant.host,
        authorName: context.user.displayName ?? context.user.qqUin.toString(),
        authorQq: context.user.qqUin.toString(),
        cornerQq: previewBot?.qqUin.toString(),
        text: body.text,
        createdAt: new Date(),
        anonymous: body.anonymous ?? false,
        anonymousAvatar: previewStyle.anonymousAvatar ?? undefined,
        bgColor: previewStyle.bgColor,
        textColor: previewStyle.textColor,
        bgColorPresets: presentationState.colorSelection.backgroundColors,
        textColorPresets: presentationState.colorSelection.textColors,
        font: previewStyle.font,
      });

      reply.header("Cache-Control", "no-store");
      reply.type("image/jpeg");
      return reply.send(Buffer.from(bytes));
    } catch (err) {
      app.log.error({ err, font: previewStyle.font }, "render-preview failed");
      return reply.code(500).send({ message: "渲染预览失败，请稍后重试" });
    }
  });

  app.post("/api/posts/:id/cancel", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
        authorId: context.user.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status !== "pending_approval") {
      return reply.code(409).send({ message: "只有待审核稿件可以取消" });
    }

    const updated = await prisma.$transaction(async (transaction) => {
      const changed = await transaction.post.updateMany({
        where: { id: post.id, tenantId: context.selectedTenant.id, authorId: context.user.id, status: "pending_approval" },
        data: { status: "cancelled" },
      });
      if (changed.count === 0) return null;
      await transaction.postLog.create({
        data: {
          tenantId: context.selectedTenant.id,
          postId: post.id,
          actorId: context.user.id,
          oldStatus: post.status,
          newStatus: "cancelled",
          comment: "用户取消",
        },
      });
      await transaction.tenantPublishQuotaReservation.updateMany({
        where: { tenantId: context.selectedTenant.id, postId: post.id, status: "reserved" },
        data: { status: "released" },
      });
      return transaction.post.findUniqueOrThrow({ where: { id: post.id } });
    });
    if (!updated) return reply.code(409).send({ message: "稿件状态已变化，取消未生效" });
    oneBot?.notifyPostCancelled(updated.id).catch((error) => {
      app.log.warn({ error, postId: updated.id }, "failed to notify post cancellation");
    });

    return {
      post: toPostListItem(updated, { keepDeletedComments: hasTenantRole(context.selectedMembership.role, "reviewer") }),
    };
  });

  app.post("/api/posts/:id/recall/request", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "submitter");
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
        authorId: context.user.id,
      },
    });

    if (!post) {
      return reply.code(404).send({ message: "稿件不存在" });
    }
    if (post.status === "pending_recall") {
      return {
        post: toPostListItem(post, { keepDeletedComments: hasTenantRole(context.selectedMembership.role, "reviewer") }),
      };
    }
    if (post.status !== "published") {
      return reply.code(409).send({ message: "只有已发表稿件可以申请撤回" });
    }
    const batchItem = await prisma.publishBatchItem.findUnique({
      where: { postId: post.id },
      select: { id: true },
    });
    if (batchItem) {
      return reply.code(409).send({ message: "批量发布的稿件不支持程序撤回，请联系管理员手动到 QQ 空间删除对应说说" });
    }
    const body = recallRequestSchema.parse(request.body ?? {});
    const reason = body.reason.trim();

    const updated = await prisma.post.update({
      where: {
        id: post.id,
      },
      include: {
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
      data: {
        status: "pending_recall",
        recallIgnored: false,
        recallIgnoredAt: null,
        logs: {
          create: {
            tenantId: context.selectedTenant.id,
            actorId: context.user.id,
            oldStatus: post.status,
            newStatus: "pending_recall",
            comment: `用户申请撤回：${reason}`,
          },
        },
      },
    });
    await writeAuditLog({
      tenantId: context.selectedTenant.id,
      actorId: context.user.id,
      action: "post.recall.request",
      targetType: "post",
      targetId: post.id,
      detail: {
        displayId: post.displayId,
        reason,
      },
    });
    oneBot?.notifyPostRecallRequested(updated.id).catch((error) => {
      app.log.warn({ error, postId: updated.id }, "failed to notify post recall request");
    });

    // 触发插件事件：稿件撤回申请
    const events = app.pluginEvents as EventBus | undefined;
    events?.emit({
      type: "post:recalled",
      tenantId: context.selectedTenant.id,
      postId: post.id,
    });

    return {
      post: toPostListItem(updated, { keepDeletedComments: hasTenantRole(context.selectedMembership.role, "reviewer") }),
    };
  });

  app.post("/api/posts/:id/follow", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    const params = postParamsSchema.parse(request.params);
    const post = await prisma.post.findFirst({
      where: {
        id: params.id,
        tenantId: context.selectedTenant.id,
        authorId: context.user.id,
      },
      select: {
        id: true,
        qzonePostMetrics: {
          select: {
            commentCount: true,
          },
        },
      },
    });
    if (!post) {
      return reply.code(404).send({ message: "稿件不存在或不是你的稿件" });
    }
    const currentCommentCount = post.qzonePostMetrics.reduce((sum, metric) => sum + (metric.commentCount ?? 0), 0);
    await prisma.postFollow.upsert({
      where: {
        postId_userId: {
          postId: post.id,
          userId: context.user.id,
        },
      },
      create: {
        tenantId: context.selectedTenant.id,
        postId: post.id,
        userId: context.user.id,
        // Seed the baseline at the current comment count so the first scheduled
        // push only reports comments that arrive after the user starts following.
        lastPushedCommentCount: currentCommentCount,
      },
      update: {},
    });
    return { following: true };
  });

  app.delete("/api/posts/:id/follow", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    const params = postParamsSchema.parse(request.params);
    await prisma.postFollow.deleteMany({
      where: {
        postId: params.id,
        userId: context.user.id,
        tenantId: context.selectedTenant.id,
      },
    });
    return { following: false };
  });
}
