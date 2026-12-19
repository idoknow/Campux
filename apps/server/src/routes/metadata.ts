import { Buffer } from "node:buffer";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CampuxConfig } from "@campux/config";
import type { Prisma } from "@campux/db";
import { requireTenantContext, requireTenantRole } from "../lib/auth";
import { writeAuditLog } from "../lib/audit";
import { compressImageBuffer, uploadAttachmentBytes } from "../lib/attachments";
import { prisma } from "../lib/prisma";
import { readTenantPluginConfig, writeTenantPluginConfig } from "../lib/tenant-plugin-config";
import { readSvgAvatarDataUrl } from "../lib/svg-avatars";
import { assertTenantLogoUpload, tenantLogoMaxBytes } from "../lib/tenant-logo-upload";
import {
  maxPendingPostLimit,
  normalizePendingPostLimit,
  pendingPostLimitMetadataKey,
  publishRateLimitMetadataKey,
  isValidPublishRateLimits,
  normalizePublishRateLimits,
  countTenantSuccessfulPublishes,
  readTenantPublishRateLimits,
  nextPublishRateLimitWindowEnd,
  imageCompressionEnabledKey,
  imageCompressionQualityKey,
  imageCompressionMaxDimensionKey,
  imageMaxSizeMetadataKey,
  readTenantImageCompression,
  publishModeKey,
  publishAccumulateMinImagesKey,
  publishAccumulateMaxImagesKey,
  publishAccumulateStaleMinutesKey,
  normalizePublishMode,
  normalizeAccumulateImages,
  normalizeAccumulateStaleMinutes,
  publishAccumulateImageHardMax,
  readTenantPublishMode,
  publishLlmSummaryEnabledKey,
  normalizePublishLlmSummaryEnabled,
  followedPostCommentNotifyEnabledKey,
  normalizeFollowedPostCommentNotifyEnabled,
  operateModeKey,
  normalizeOperateMode,
  operateEverManualKey,
  readTenantEverManual,
  manualPublishTemplateKey,
  manualWallQqKey,
  normalizeManualPublishTemplate,
  normalizeManualWallQq,
  type ManualPublishTemplate,
} from "../lib/tenant-metadata";
import { ingressRequiredMessage, readTenantIngressAvailabilityFromDb } from "../lib/tenant-ingress";
import { maxImageMaxSizeMb, minImageMaxSizeMb, normalizeImageMaxSizeMb } from "../lib/image-upload-policy";

const publicMetadataKeys = [
  "brand",
  "banner",
  "logo_url",
  "post_rules",
  "services",
  pendingPostLimitMetadataKey,
  imageCompressionEnabledKey,
  imageCompressionQualityKey,
  imageCompressionMaxDimensionKey,
  imageMaxSizeMetadataKey,
  publishModeKey,
  publishAccumulateMinImagesKey,
  publishAccumulateMaxImagesKey,
  publishAccumulateStaleMinutesKey,
  publishLlmSummaryEnabledKey,
  followedPostCommentNotifyEnabledKey,
  operateModeKey,
  operateEverManualKey,
  manualPublishTemplateKey,
  manualWallQqKey,
] as const;

const patchMetadataSchemaBase = z.object({
  tenantName: z.string().min(1).max(80).optional(),
  slug: z.string().min(4).max(16).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/).optional(),
  themeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  brand: z.string().min(1).optional(),
  banner: z.string().optional(),
  logoUrl: z.string().trim().max(1000).refine((value) => value === "" || /^https?:\/\//i.test(value) || value.startsWith("/"), "Logo URL 必须是 http(s) 或站内路径").optional(),
  postRules: z.array(z.string().min(1)).optional(),
  pendingPostLimit: z.number().int().min(0).max(maxPendingPostLimit).optional(),
  publishRateLimitHourly: z.number().int().min(0).max(10_000).optional(),
  publishRateLimitDaily: z.number().int().min(0).max(10_000).optional(),
  services: z.array(
    z.object({
      title: z.string().min(1),
      description: z.string().optional(),
      url: z.string().url().optional(),
    }),
  ).optional(),
  imageCompressionEnabled: z.boolean().optional(),
  imageCompressionQuality: z.number().int().min(40).max(95).optional(),
  imageCompressionMaxDimension: z.number().int().min(512).max(4096).optional(),
  imageMaxSizeMb: z.number().int().min(minImageMaxSizeMb).max(maxImageMaxSizeMb).optional(),
  publishMode: z.enum(["single", "accumulate"]).optional(),
  publishAccumulateMinImages: z.number().int().min(1).max(publishAccumulateImageHardMax).optional(),
  publishAccumulateMaxImages: z.number().int().min(1).max(publishAccumulateImageHardMax).optional(),
  publishAccumulateStaleMinutes: z.number().int().min(1).max(1440).optional(),
  publishLlmSummaryEnabled: z.boolean().optional(),
  followedPostCommentNotifyEnabled: z.boolean().optional(),
  operateMode: z.enum(["bot", "manual"]).optional(),
  // 无 Bot 模式：手动发说说用的文案模板与渲染图角落墙号 QQ。
  manualPublishTemplate: z.object({
    customText: z.string().max(200).optional(),
    suffixText: z.string().max(200).optional(),
    includePostId: z.boolean().optional(),
    includeAuthorQq: z.boolean().optional(),
  }).optional(),
  manualWallQq: z.string().trim().max(20).optional(),
  // 明确切到无 Bot 模式时，若本墙没有任何自助进站通道，必须显式确认要照常开启。
  confirmNoIngress: z.boolean().optional(),
  // 切到无 Bot 模式时顺手开启「游客投稿」插件：确认弹窗里选择「开启并切换」时传 true。
  enableGuestSubmissionOnManual: z.boolean().optional(),
});

/** 导出供单测验证 refine 语义：开启标志必须与 operateMode=manual 绑定。 */
export const patchMetadataSchema = patchMetadataSchemaBase.refine(
  (body) => body.enableGuestSubmissionOnManual !== true || body.operateMode === "manual",
  { message: "enableGuestSubmissionOnManual 只能与 operateMode=manual 一起使用" },
);

function normalizeMetadata(entries: Array<{ key: string; value: unknown }>) {
  const record = Object.fromEntries(entries.map((entry) => [entry.key, entry.value]));

  const normalizeEnabled = (v: unknown) => typeof v === "boolean" ? v : typeof v === "string" ? v === "true" || v === "1" : true;
  const normalizeQuality = (v: unknown) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : 80;
    return Number.isFinite(n) ? Math.max(40, Math.min(95, Math.floor(n))) : 80;
  };
  const normalizeMaxDimension = (v: unknown) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : 2048;
    return Number.isFinite(n) ? Math.max(512, Math.min(4096, Math.floor(n))) : 2048;
  };

  return {
    brand: typeof record.brand === "string" ? record.brand : "校园墙",
    banner: typeof record.banner === "string" ? record.banner : "",
    logoUrl: typeof record.logo_url === "string" ? record.logo_url : "",
    postRules: Array.isArray(record.post_rules) ? record.post_rules.filter((rule) => typeof rule === "string") : [],
    pendingPostLimit: normalizePendingPostLimit(record[pendingPostLimitMetadataKey]),
    publishRateLimits: { hourly: 0, daily: 0 },
    services: Array.isArray(record.services) ? record.services : [],
    imageCompression: {
      enabled: normalizeEnabled(record[imageCompressionEnabledKey]),
      quality: normalizeQuality(record[imageCompressionQualityKey]),
      maxDimension: normalizeMaxDimension(record[imageCompressionMaxDimensionKey]),
    },
    imageMaxSizeMb: normalizeImageMaxSizeMb(record[imageMaxSizeMetadataKey]),
    botStylishMessagesEnabled: false,
    publishMode: normalizePublishMode(record[publishModeKey]),
    publishAccumulate: {
      ...normalizeAccumulateImages(record[publishAccumulateMinImagesKey], record[publishAccumulateMaxImagesKey]),
      staleMinutes: normalizeAccumulateStaleMinutes(record[publishAccumulateStaleMinutesKey]),
    },
    publishLlmSummaryEnabled: normalizePublishLlmSummaryEnabled(record[publishLlmSummaryEnabledKey]),
    // 四个样式开关的唯一真相是插件配置；读不到插件配置时按关闭处理（fail-closed）。
    enableColorSelection: false,
    enableMarkdownRender: false,
    enableFontSelection: false,
    enableAnonymousAvatarSelection: false,
    followedPostCommentNotifyEnabled: normalizeFollowedPostCommentNotifyEnabled(record[followedPostCommentNotifyEnabledKey]),
    operateMode: normalizeOperateMode(record[operateModeKey]),
    // 粘性标记：这堵墙是否曾处于无 Bot 模式（切回 bot 后仍为 true）。
    // 「绑定之前的账号」提示只对经历过模式切换的墙有意义，前端按它决定要不要弹。
    // 先给保守值，下面 readPublicMetadata 会用 readTenantEverManual 覆盖成权威结果。
    operateEverManual: record[operateEverManualKey] === true || normalizeOperateMode(record[operateModeKey]) === "manual",
    manualPublishTemplate: normalizeManualPublishTemplate(record[manualPublishTemplateKey]),
    manualWallQq: normalizeManualWallQq(record[manualWallQqKey]),
    availableFonts: [] as string[],
    availableBgColors: [] as Array<{ value: string; label: string; hex: string }>,
    availableTextColors: [] as Array<{ value: string; label: string; hex: string }>,
    availableAvatars: [] as Array<{ id: string; svg: string; label: string }>,
    enableCampaigns: false,
    allowAnonymousCampaign: false,
    maxActiveCampaignsPerUser: 0,
    maxCampaignOptions: 30,
    enableAggregateLogin: false,
    enableBroadcast: false,
    broadcastQuickPresets: [] as Array<{ label: string; minutes: number }>,
    enableFeedback: false,
    enableBotAlert: false,
    enableGraduation: false,
    enableTodayInHistory: false,
    enableHeatBoard: false,
    heatBoardMaxTagCount: 5,
    enableCommentManagement: false,
    allowUserDeleteOwnPostComments: false,
    enableWebComments: false,
    enableCommentQzoneSync: false,
    enableLingling: false,
    enableGuestSubmission: false,
  };
}

async function readLogoPartCapped(sourceStream: NodeJS.ReadableStream): Promise<Buffer> {
  let transferredBytes = 0;
  const chunks: Buffer[] = [];
  const cap = tenantLogoMaxBytes();

  const limitedStream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferredBytes += chunk.length;
      if (transferredBytes > cap) {
        callback(new Error("tenant logo size limit exceeded"));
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
    if (error instanceof Error && error.message.includes("tenant logo size limit exceeded")) {
      throw {
        status: 413,
        message: "Logo 图片不能超过 5MB",
      };
    }
    throw error;
  }
}

async function readPublicMetadata(tenantId: string, includeAdminLimits = false) {
  const entries = await prisma.tenantMetadata.findMany({
    where: {
      tenantId,
      key: {
        in: [...publicMetadataKeys],
      },
    },
  });

  const metadata = normalizeMetadata(entries);
  if (includeAdminLimits) {
    metadata.publishRateLimits = await readTenantPublishRateLimits(prisma, tenantId);
  }
  // 粘性标记的权威值来自 readTenantEverManual：它会按当前模式与审计历史自愈推断，
  // 与登录、/api/me、/api/me/account-merge 的判定保持同一口径
  //（normalizeMetadata 只看标记行，存量墙在回写成功前会漏判）。
  try {
    metadata.operateEverManual = await readTenantEverManual(prisma, tenantId);
  } catch {
    // 推断失败时保留 normalizeMetadata 的保守值。
  }
  // 插件开关从 tenant_metadata.plugin_config 读取，保留对前端公开 metadata 的
  // 字段兼容性（投稿页、稿件事件的开关均走这里）。
  try {
    const pluginConfig = await readTenantPluginConfig(prisma, tenantId);
    metadata.enableMarkdownRender = pluginConfig.markdownRender.enabled;
    metadata.enableColorSelection = pluginConfig.colorSelection.enabled;
    metadata.enableFontSelection = pluginConfig.fontSelection.enabled;
    metadata.enableAnonymousAvatarSelection = pluginConfig.anonymousAvatar.enabled;
    metadata.botStylishMessagesEnabled = pluginConfig.botStylishMessages.enabled;
    // 字体选择插件：将已勾选的字体值白名单透出，投稿页仅展示这些字体；
    // 默认字体是否可用由管理员单独控制（FONT_OPTIONS 中 value="default"）。
    metadata.availableFonts = pluginConfig.fontSelection.fonts.filter((f) => f.enabled).map((f) => f.value);
    // 多彩投稿插件：透出已配置的背景色/文字色预设。未配置时为空，投稿页不展示对应选项。
    metadata.availableBgColors = pluginConfig.colorSelection.backgroundColors;
    metadata.availableTextColors = pluginConfig.colorSelection.textColors;
    // 匿名头像插件：透出当前租户配置的头像池（内置为文件名、自定义为 data URL）。
    metadata.availableAvatars = pluginConfig.anonymousAvatar.items.map((item, index) => {
      const isCustom = Boolean(item.svg);
      const label = isCustom
        ? `自定义头像 ${index + 1}`
        : (item.id.endsWith(".svg") ? item.id.slice(0, -4) : item.id);
      const svg = isCustom
        ? item.svg!
        : readSvgAvatarDataUrl(item.id) ?? "";
      return { id: item.id, svg, label };
    });
    // 投票竞选插件：三项均为后端真实值，前端不做 fallback；
    // 插件未启用时名额下发 0，投稿页与服务页入口都隐藏。
    metadata.enableCampaigns = pluginConfig.campaigns.enabled;
    metadata.allowAnonymousCampaign = pluginConfig.campaigns.enabled && pluginConfig.campaigns.allowAnonymousCreate;
    metadata.maxActiveCampaignsPerUser = pluginConfig.campaigns.enabled
      ? pluginConfig.campaigns.maxActivePerUser
      : 0;
    metadata.maxCampaignOptions = pluginConfig.campaigns.maxOptions;
    // 聚合登录：未启用时服务页的「第三方登录」入口隐藏。
    metadata.enableAggregateLogin = pluginConfig.aggregateLogin.enabled;
    // 广播通知：未启用时投稿页顶部胶囊与服务页入口隐藏；快选时长仅在该插件开启时透出。
    metadata.enableBroadcast = pluginConfig.broadcast.enabled;
    metadata.broadcastQuickPresets = pluginConfig.broadcast.enabled
      ? pluginConfig.broadcast.quickPresets.map((preset) => ({ ...preset }))
      : [];
    // 意见反馈：未启用时投稿页顶部入口隐藏。
    metadata.enableFeedback = pluginConfig.feedback.enabled;
    // Bot 异常通知：仅暴露启用状态给管理端。
    metadata.enableBotAlert = pluginConfig.botAlert.enabled;
    // 毕业去向：未启用时投稿页顶部胶囊与服务页入口隐藏。
    metadata.enableGraduation = pluginConfig.graduation.enabled;
    // 那年今日：未启用时投稿页顶部胶囊隐藏。
    metadata.enableTodayInHistory = pluginConfig.todayInHistory.enabled;
    // 热度榜：服务页入口与投稿页话题选择器由该开关控制。
    metadata.enableHeatBoard = pluginConfig.heatBoard.enabled;
    metadata.heatBoardMaxTagCount = pluginConfig.heatBoard.maxTagCount;
    // 评论管理：暴露插件启用状态与用户侧删除开关。
    metadata.enableCommentManagement = pluginConfig.commentManagement.enabled;
    metadata.allowUserDeleteOwnPostComments = pluginConfig.commentManagement.enabled
      && pluginConfig.commentManagement.allowUserDeleteOwnPostComments;
    metadata.enableWebComments = pluginConfig.webComments.enabled;
    metadata.enableCommentQzoneSync = pluginConfig.webComments.enabled
      && pluginConfig.webComments.qzoneSyncEnabled;
    // 吉祥萌宠：未启用时服务页入口与侧边栏/页头 Live2D 小狗隐藏。
    metadata.enableLingling = pluginConfig.lingling.enabled;
    metadata.enableGuestSubmission = pluginConfig.guestSubmission.enabled;
  } catch {
    // 读取插件配置失败：上面的默认值全部为关闭，前端按"插件未启用"渲染，
    // 不再回落到 tenant_metadata 里的旧开关（旧值可能是关闭插件之前的残留）。
  }
  return metadata;
}

export function registerMetadataRoutes(app: FastifyInstance, config: CampuxConfig) {
  app.get("/api/context", async (request, reply) => {
    const context = await requireTenantContext(request, reply);

    return {
      tenant: {
        id: context.selectedTenant.id,
        slug: context.selectedTenant.slug,
        name: context.selectedTenant.name,
        themeColor: context.selectedTenant.themeColor,
      },
      membership: {
        id: context.selectedMembership.id,
        role: context.selectedMembership.role,
      },
      user: {
        id: context.user.id,
        qqUin: context.user.qqUin.toString(),
        displayName: context.user.displayName,
        systemRole: context.user.systemRole,
      },
    };
  });

  app.get("/api/tenant/metadata", async (request, reply) => {
    const context = await requireTenantContext(request, reply);
    return readPublicMetadata(context.selectedTenant.id);
  });

  app.post("/api/admin/tenant/logo", async (request, reply) => {
    const context = await requireTenantRole(request, reply, "admin");
    let uploadedLogoUrl = "";

    try {
      for await (const part of request.parts()) {
        if (part.type === "field") {
          continue;
        }

        if (part.fieldname !== "logo") {
          part.file.destroy();
          continue;
        }

        const mime = part.mimetype || "application/octet-stream";
        const mimeValidation = assertTenantLogoUpload({ contentType: mime, size: 0 });
        if (!mimeValidation.ok) {
          part.file.destroy();
          return reply.code(mimeValidation.status).send({ message: mimeValidation.message });
        }

        const rawBuffer = await readLogoPartCapped(part.file);
        const sizeValidation = assertTenantLogoUpload({ contentType: mime, size: rawBuffer.length });
        if (!sizeValidation.ok) {
          return reply.code(sizeValidation.status).send({ message: sizeValidation.message });
        }

        const compression = await readTenantImageCompression(prisma, context.selectedTenant.id);
        const finalBuffer = await compressImageBuffer(rawBuffer, mime, compression);
        const attachment = await uploadAttachmentBytes({
          config,
          tenantId: context.selectedTenant.id,
          kind: "image",
          contentType: mime,
          fileName: part.filename || "tenant-logo.png",
          body: finalBuffer,
        });
        uploadedLogoUrl = attachment.url;
        break;
      }
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "FST_INVALID_MULTIPART_CONTENT_TYPE") {
        return reply.code(400).send({ message: "上传请求格式异常，请重新选择文件上传" });
      }
      if (typeof error === "object" && error !== null && "status" in error && "message" in error) {
        const errorObj = error as { status: number; message: string };
        return reply.code(errorObj.status).send({ message: errorObj.message });
      }
      throw error;
    }

    if (!uploadedLogoUrl) {
      return reply.code(400).send({ message: "请选择要上传的 Logo 图片" });
    }

    await prisma.tenantMetadata.upsert({
      where: {
        tenantId_key: {
          tenantId: context.selectedTenant.id,
          key: "logo_url",
        },
      },
      update: {
        value: uploadedLogoUrl,
      },
      create: {
        tenantId: context.selectedTenant.id,
        key: "logo_url",
        value: uploadedLogoUrl,
      },
    });

    await writeAuditLog({
      tenantId: context.selectedTenant.id,
      actorId: context.user.id,
      action: "tenant.logo.upload",
      targetType: "tenant",
      targetId: context.selectedTenant.id,
      detail: {
        logoUrl: uploadedLogoUrl,
      },
    });

    return {
      logoUrl: uploadedLogoUrl,
      metadata: await readPublicMetadata(context.selectedTenant.id),
    };
  });

  app.patch("/api/admin/tenant/metadata", async (request, reply) => {
    const context = await requireTenantRole(request, reply, "admin");
    const body = patchMetadataSchema.parse(request.body);

    if (body.slug !== undefined && body.slug !== context.selectedTenant.slug) {
      return reply.code(400).send({ message: "访问标识创建后不可修改" });
    }

    // 前置校验：只要 hourly 或 daily 任一传入，就用库中当前值合成 next 并按事务内
    // 同一条规则校验，不通过直接 400，不写任何东西——让「开启游客投稿并切换」
    // 在被拒绝的请求上不留下任何副作用（插件开关此时尚未写入）。
    if (body.publishRateLimitHourly !== undefined || body.publishRateLimitDaily !== undefined) {
      const current = await readTenantPublishRateLimits(prisma, context.selectedTenant.id);
      const next = { hourly: body.publishRateLimitHourly ?? current.hourly, daily: body.publishRateLimitDaily ?? current.daily };
      if (!isValidPublishRateLimits(next)) {
        return reply.code(400).send({ message: "每小时上限 × 12 不能超过每日上限" });
      }
    }

    // 「开启游客投稿并切换」的实际写入库在下方同一个 $transaction 里完成，
    // 与 operate_mode / 其余字段一起提交，失败整体回滚，不会出现「插件已开、模式未切」的半程状态。
    // enabledBefore（审计用）在事务内、写入前从同一份配置读取，
    // 避免外层读取与事务提交之间被并发保存改动导致审计记录 false→true 被记成 true→true。

    const tenantUpdate: { name?: string; themeColor?: string } = {};
    if (body.tenantName !== undefined) tenantUpdate.name = body.tenantName;
    if (body.themeColor !== undefined) tenantUpdate.themeColor = body.themeColor;
    const updates: Array<{ key: string; value: Prisma.InputJsonValue }> = [];
    if (body.brand !== undefined) {
      updates.push({ key: "brand", value: body.brand });
    }
    if (body.banner !== undefined) {
      updates.push({ key: "banner", value: body.banner });
    }
    if (body.logoUrl !== undefined) {
      updates.push({ key: "logo_url", value: body.logoUrl });
    }
    if (body.postRules !== undefined) {
      updates.push({ key: "post_rules", value: body.postRules });
    }
    if (body.publishRateLimitHourly !== undefined || body.publishRateLimitDaily !== undefined) {
      // Rate pair is resolved inside the transaction that writes every PATCH field.
    }
    if (body.pendingPostLimit !== undefined) {
      updates.push({ key: pendingPostLimitMetadataKey, value: body.pendingPostLimit });
    }
    if (body.services !== undefined) {
      updates.push({ key: "services", value: body.services });
    }
    if (body.imageCompressionEnabled !== undefined) {
      updates.push({ key: imageCompressionEnabledKey, value: body.imageCompressionEnabled });
    }
    if (body.imageCompressionQuality !== undefined) {
      updates.push({ key: imageCompressionQualityKey, value: body.imageCompressionQuality });
    }
    if (body.imageCompressionMaxDimension !== undefined) {
      updates.push({ key: imageCompressionMaxDimensionKey, value: body.imageCompressionMaxDimension });
    }
    if (body.imageMaxSizeMb !== undefined) {
      updates.push({ key: imageMaxSizeMetadataKey, value: normalizeImageMaxSizeMb(body.imageMaxSizeMb) });
    }
    if (body.publishMode !== undefined) {
      updates.push({ key: publishModeKey, value: body.publishMode });
    }
    if (body.publishAccumulateMinImages !== undefined || body.publishAccumulateMaxImages !== undefined) {
      const current = await readTenantPublishMode(prisma, context.selectedTenant.id);
      const { minImages, maxImages } = normalizeAccumulateImages(
        body.publishAccumulateMinImages ?? current.minImages,
        body.publishAccumulateMaxImages ?? current.maxImages,
      );
      updates.push({ key: publishAccumulateMinImagesKey, value: minImages });
      updates.push({ key: publishAccumulateMaxImagesKey, value: maxImages });
    }
    if (body.publishAccumulateStaleMinutes !== undefined) {
      updates.push({ key: publishAccumulateStaleMinutesKey, value: normalizeAccumulateStaleMinutes(body.publishAccumulateStaleMinutes) });
    }
    if (body.publishLlmSummaryEnabled !== undefined) {
      updates.push({ key: publishLlmSummaryEnabledKey, value: body.publishLlmSummaryEnabled });
    }
    if (body.followedPostCommentNotifyEnabled !== undefined) {
      updates.push({ key: followedPostCommentNotifyEnabledKey, value: body.followedPostCommentNotifyEnabled });
    }
    if (body.operateMode !== undefined) {
      updates.push({ key: operateModeKey, value: body.operateMode });
      // 粘性标记：一旦切到无 Bot 模式就永久记录「这堵墙经历过模式切换」。
      // 「绑定之前的账号」提示以它为准，切回 bot 后也不会对从未切换过的墙误弹。
      if (body.operateMode === "manual") {
        updates.push({ key: operateEverManualKey, value: true });
      }
      // 切到无 Bot 模式时校验进站通道：没有游客投稿 / 聚合登录自动建号，
      // 普通用户就无法注册进墙，管理员也无法代为创建账号。
      // 「开启游客投稿并切换」时插件会在下方同一事务里写入，无需再拦。
      if (body.operateMode === "manual" && body.enableGuestSubmissionOnManual !== true) {
        const ingress = await readTenantIngressAvailabilityFromDb(prisma, context.selectedTenant.id);
        if (!ingress.available && body.confirmNoIngress !== true) {
          return reply.code(409).send({
            message: ingressRequiredMessage,
            code: "NO_USER_INGRESS",
            ingress,
          });
        }
      }
    }
    if (body.manualPublishTemplate !== undefined) {
      const current = normalizeManualPublishTemplate((await prisma.tenantMetadata.findUnique({
        where: { tenantId_key: { tenantId: context.selectedTenant.id, key: manualPublishTemplateKey } },
        select: { value: true },
      }))?.value);
      const next: ManualPublishTemplate = normalizeManualPublishTemplate({ ...current, ...body.manualPublishTemplate });
      updates.push({ key: manualPublishTemplateKey, value: next });
    }
    if (body.manualWallQq !== undefined) {
      updates.push({ key: manualWallQqKey, value: normalizeManualWallQq(body.manualWallQq) });
    }

    // 审计用的「变更前状态」声明在事务外、赋值在事务内写入前：
    // $transaction 的回调在 await 期间执行，声明若放在事务之后会进入 TDZ，
    // 事务内赋值直接抛 ReferenceError，让「开启游客投稿并切换」必 500。
    let guestSubmissionEnabledBefore = false;
    const valid = await prisma.$transaction(async (transaction) => {
      // A real row update serializes concurrent partial-pair PATCH requests on both SQLite and PostgreSQL.
      await transaction.tenant.update({ where: { id: context.selectedTenant.id }, data: { ...tenantUpdate, updatedAt: new Date() } });
      if (body.publishRateLimitHourly !== undefined || body.publishRateLimitDaily !== undefined) {
        const current = await readTenantPublishRateLimits(transaction, context.selectedTenant.id);
        const next = { hourly: body.publishRateLimitHourly ?? current.hourly, daily: body.publishRateLimitDaily ?? current.daily };
        if (!isValidPublishRateLimits(next)) return false;
        updates.push({ key: publishRateLimitMetadataKey, value: next });
      }
      // 「开启游客投稿并切换」：插件配置与 operate_mode 在同一事务里提交，
      // 任一步失败整体回滚，不会留下「插件已开、模式未切」的半程状态。
      // enabledBefore 在事务内、写入前从同一份配置读取：
      // 外层读取与提交之间若被并发保存改动，审计仍能记录真实的变更前状态。
      if (body.enableGuestSubmissionOnManual === true && body.operateMode === "manual") {
        const currentConfig = await readTenantPluginConfig(transaction, context.selectedTenant.id);
        guestSubmissionEnabledBefore = currentConfig.guestSubmission.enabled;
        await writeTenantPluginConfig(transaction, context.selectedTenant.id, {
          ...currentConfig,
          guestSubmission: { enabled: true },
        });
      }
      await Promise.all(updates.map((entry) => transaction.tenantMetadata.upsert({
          where: {
            tenantId_key: {
              tenantId: context.selectedTenant.id,
              key: entry.key,
            },
          },
          update: {
            value: entry.value,
          },
          create: {
            tenantId: context.selectedTenant.id,
            key: entry.key,
            value: entry.value,
          },
        })));
      return true;
    });
    if (!valid) return reply.code(400).send({ message: "每小时上限 × 12 不能超过每日上限" });

    // 插件开启的审计在事务确认成功后写：事务回滚时绝不留下「已启用」记录。
    // enabledBefore 引用的是事务前声明的同一变量（事务内闭包捕获赋值）。
    if (body.enableGuestSubmissionOnManual === true && body.operateMode === "manual") {
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "tenant.plugin.guestSubmission.enable",
        targetType: "tenant_plugin",
        targetId: "guestSubmission",
        detail: {
          summary: "已启用",
          enabledBefore: guestSubmissionEnabledBefore,
          enabledAfter: true,
          reason: "switch_operate_mode_manual",
        },
      });
    }

    await writeAuditLog({
      tenantId: context.selectedTenant.id,
      actorId: context.user.id,
      action: "tenant.metadata.update",
      targetType: "tenant",
      targetId: context.selectedTenant.id,
      detail: { fields: Object.keys(body) },
    });
    // 运营模式切换单独留一条审计：事后追「什么时候切成无 Bot 的」比翻整包字段更直接。
    if (body.operateMode !== undefined) {
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "tenant.operate_mode.update",
        targetType: "tenant",
        targetId: context.selectedTenant.id,
        detail: { operateMode: body.operateMode },
      });
    }
    // 无 Bot 模式不需要墙号上线：选定后立即把墙标记为已开通，
    if (body.operateMode === "manual" && context.selectedTenant.readyAt === null) {
      const now = new Date();
      await prisma.tenant.update({
        where: { id: context.selectedTenant.id },
        data: { readyAt: now },
      });
      await writeAuditLog({
        tenantId: context.selectedTenant.id,
        actorId: context.user.id,
        action: "tenant.ready",
        targetType: "tenant",
        targetId: context.selectedTenant.id,
        detail: { operateMode: "manual" },
      });
    }

    return readPublicMetadata(context.selectedTenant.id, true);
  });
}
