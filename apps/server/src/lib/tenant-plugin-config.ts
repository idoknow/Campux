import { z } from "zod";
import type { Prisma } from "@campux/db";
import { prisma } from "./prisma";

type MetadataClient = typeof prisma | Prisma.TransactionClient;

export const tenantPluginConfigKey = "plugin_config";

export const BOT_MESSAGE_TYPE_MAX_LENGTH = 10;
export const ANONYMOUS_AVATAR_MAX_COUNT = 20;
export const COLOR_PRESET_MAX_COUNT = 10;
export const BROADCAST_PRESET_MAX_COUNT = 5;

const colorPresetSchema = z.object({
  value: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});

const colorPresetListSchema = z
  .array(colorPresetSchema)
  .max(COLOR_PRESET_MAX_COUNT)
  .refine(
    (presets) => new Set(presets.map((preset) => preset.value)).size === presets.length,
    { message: "颜色预设的 value 不能重复" },
  );

export const tenantPluginConfigSchema = z.object({
  markdownRender: z
    .object({ enabled: z.boolean() })
    .default({ enabled: false }),
  colorSelection: z
    .object({
      enabled: z.boolean(),
      backgroundColors: colorPresetListSchema.default([]),
      textColors: colorPresetListSchema.default([]),
    })
    .default({ enabled: false, backgroundColors: [], textColors: [] }),
  fontSelection: z
    .object({
      enabled: z.boolean(),
      fonts: z
        .array(
          z.object({
            value: z.string().min(1),
            enabled: z.boolean(),
          }),
        )
        .default([]),
    })
    .default({ enabled: false, fonts: [] }),
  anonymousAvatar: z
    .object({
      enabled: z.boolean(),
      items: z
        .array(
          z.object({
            // 标识符：内置头像用文件名（如 "开心.svg"）；自定义头像用短 hash 作为稳定标识
            id: z.string().min(1).max(120),
            // 自定义 SVG 内容：形如 data:image/svg+xml;base64,.... 为空表示使用内置文件
            svg: z.string().max(65536).optional(),
          }),
        )
        .max(ANONYMOUS_AVATAR_MAX_COUNT)
        .default([]),
    })
    .default({ enabled: false, items: [] }),
  botStylishMessages: z
    .object({
      enabled: z.boolean(),
      messageTypes: z
        .array(
          z.object({
            type: z.string().min(1).max(60),
            label: z.string().min(1).max(60),
            enabled: z.boolean(),
            messages: z.array(z.string().min(1).max(240)).max(BOT_MESSAGE_TYPE_MAX_LENGTH),
          }),
        )
        .default([]),
    })
    .default({ enabled: false, messageTypes: [] }),
  // 投票竞选：开启后投稿页出现「投票」胶囊与服务页入口；
  // allowAnonymousCreate 关闭时不展示匿名发起开关，maxActivePerUser 统计「待审核 + 进行中」。
  campaigns: z
    .object({
      enabled: z.boolean(),
      allowAnonymousCreate: z.boolean(),
      maxActivePerUser: z.number().int().min(1).max(50),
      maxOptions: z.number().int().min(2).max(200).default(30),
    })
    .default({ enabled: false, allowAnonymousCreate: false, maxActivePerUser: 1, maxOptions: 30 }),
  // 广播通知：开启后投稿页顶部出现「广播通知」胶囊与服务页入口。
  // quickPresets 是管理员配置的「快选生效时长」，发帖人点一下即可按当前时间推算结束时间；
  // 通知本身落 TenantBroadcast 表，不在本配置里持久化。
  broadcast: z
    .object({
      enabled: z.boolean(),
      quickPresets: z
        .array(
          z.object({
            label: z.string().min(1).max(24),
            // 自当前时刻起算的分钟数，必须为正且不超过 7 天
            minutes: z.number().int().min(1).max(10080),
          }),
        )
        .max(BROADCAST_PRESET_MAX_COUNT)
        .default([]),
    })
    .default({ enabled: false, quickPresets: [] }),
  // 毕业去向：开启后投稿页顶部出现「毕业」胶囊与服务页入口；
  // 入学年份（级）与毕业年份（届）均由用户在投稿页自行填写，审核通过后计入服务页统计。
  graduation: z
    .object({
      enabled: z.boolean(),
    })
    .default({ enabled: false }),
  // 聚合登录：把第三方平台（QQ/微信/支付宝等）身份绑定到已有账号后，用该身份直接登录。
  // 凭证（appid/appkey/endpoint）放在本配置里（租户级）。默认未绑定的第三方身份不自动建号，
  // 而是引导先登录已有账号完成绑定；开启 autoCreateAccount 后，首次扫码即建号进墙。
  aggregateLogin: z
    .object({
      enabled: z.boolean(),
      // 公开给登录页的第三方登录方式（仅在该集合内的方式才会出现在登录按钮上）。
      loginTypes: z.array(z.string()).default([]),
      // 聚合登录开放平台的凭证与接口地址。
      appId: z.string().max(128).default(""),
      appKey: z.string().max(256).default(""),
      endpoint: z.string().max(512).default(""),
      // 开启后，未绑定的 QQ 身份在首次登录时自动建号并加入本墙（与游客投稿同口径）。
      // 关闭时保持原有严格行为：只做登录与绑定，不注册。
      autoCreateAccount: z.boolean().default(false),
    })
    .default({
      enabled: false,
      loginTypes: [],
      appId: "",
      appKey: "",
      endpoint: "",
      autoCreateAccount: false,
    }),
  // 意见反馈：开启后投稿页顶部出现入口；提交后发到审核群。
  feedback: z
    .object({
      enabled: z.boolean(),
    })
    .default({ enabled: false }),
  // Bot 异常通知：登录态失效且自动刷新失败、或 bot 连接断开时，向配置的邮箱发送通知。
  botAlert: z
    .object({
      enabled: z.boolean(),
      // 连接断开通知：与登录态失效通知分开，避免长时间离线刷屏（默认开，按墙可关）。
      notifyOnDisconnect: z.boolean().default(true),
      smtpHost: z.string().max(255).default(""),
      smtpPort: z.number().int().min(1).max(65535).default(465),
      smtpUser: z.string().max(255).default(""),
      smtpPass: z.string().max(255).default(""),
      fromEmail: z.string().max(255).default(""),
      toEmails: z.array(z.string().max(255)).max(20).default([]),
    })
    .default({
      enabled: false,
      notifyOnDisconnect: true,
      smtpHost: "",
      smtpPort: 465,
      smtpUser: "",
      smtpPass: "",
      fromEmail: "",
      toEmails: [],
    }),
  // 那年今日：开启后投稿页顶部出现「那年今日」胶囊，展示历史上同一月同一日的已发布稿件。
  todayInHistory: z
    .object({
      enabled: z.boolean(),
    })
    .default({ enabled: false }),
  // 热度榜：基于浏览/赞/评论/转发的加权热度排序，并支持话题榜。
  heatBoard: z
    .object({
      enabled: z.boolean(),
      maxTagCount: z.number().int().positive().max(20).default(5),
    })
    .default({ enabled: false, maxTagCount: 5 }),
  // 评论管理：开启后管理员可在网页端删除已发布稿件的 QZone 评论；
  // allowUserDeleteOwnPostComments 控制普通用户是否可以删除自己稿件下的评论。
  commentManagement: z
    .object({
      enabled: z.boolean(),
      allowUserDeleteOwnPostComments: z.boolean(),
    })
    .default({ enabled: false, allowUserDeleteOwnPostComments: false }),
  // 网页评论：开启后已发布稿件卡片出现网页评论区；
  // qzoneSyncEnabled 控制网页评论是否单向同步到 QQ 空间（发表/回复/删除对应空间写入）。
  webComments: z
    .object({
      enabled: z.boolean().default(false),
      qzoneSyncEnabled: z.boolean().default(false),
    })
    .default({ enabled: false, qzoneSyncEnabled: false }),
  // 吉祥萌宠：开启后服务页展示吉祥萌宠入口与成长值统计，桌面侧边栏与移动端页头展示 Live2D 小狗。
  lingling: z
    .object({
      enabled: z.boolean(),
    })
    .default({ enabled: false }),
  // 游客投稿：开启后，本墙登录页允许访客用「QQ 号 + 用户名 + 密码」自助注册并登录投稿，
  // 无需先由机器人建号；无 Bot 模式下这是普通用户唯一的进站方式。
  guestSubmission: z
    .object({
      enabled: z.boolean(),
    })
    .default({ enabled: false }),
});

export type TenantPluginConfig = z.infer<typeof tenantPluginConfigSchema>;
export type BotMessageTypeConfig = TenantPluginConfig["botStylishMessages"]["messageTypes"][number];
export type ColorPresetConfig = TenantPluginConfig["colorSelection"]["backgroundColors"][number];
export type SvgAvatarConfigItem = TenantPluginConfig["anonymousAvatar"]["items"][number];

export const defaultTenantPluginConfig: TenantPluginConfig = {
  markdownRender: { enabled: false },
  colorSelection: { enabled: false, backgroundColors: [], textColors: [] },
  fontSelection: { enabled: false, fonts: [] },
  anonymousAvatar: { enabled: false, items: [] },
  botStylishMessages: { enabled: false, messageTypes: [] },
  campaigns: { enabled: false, allowAnonymousCreate: false, maxActivePerUser: 1, maxOptions: 30 },
  broadcast: { enabled: false, quickPresets: [] },
  graduation: { enabled: false },
  aggregateLogin: {
    enabled: false,
    loginTypes: [],
    appId: "",
    appKey: "",
    endpoint: "",
    autoCreateAccount: false,
  },
  feedback: { enabled: false },
  botAlert: { enabled: false, notifyOnDisconnect: true, smtpHost: "", smtpPort: 465, smtpUser: "", smtpPass: "", fromEmail: "", toEmails: [] },
  todayInHistory: { enabled: false },
  heatBoard: { enabled: false, maxTagCount: 5 },
  commentManagement: { enabled: false, allowUserDeleteOwnPostComments: false },
  webComments: { enabled: false, qzoneSyncEnabled: false },
  lingling: { enabled: false },
  guestSubmission: { enabled: false },
};

/** 旧数据里可能存在重复 value 的颜色预设：读取时按首个保留去重。 */
function dedupeColorPresetsByValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const seen = new Set<string>();
  return value.filter((item) => {
    if (!item || typeof item !== "object") return true;
    const key = (item as { value?: unknown }).value;
    if (typeof key !== "string") return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function parseTenantPluginConfig(value: unknown): TenantPluginConfig {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    return structuredClone(defaultTenantPluginConfig);
  }
  // 兼容旧版持久化的 { filename } 结构：迁移为 { id }，无 svg 字段。
  const maybeLegacy = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...maybeLegacy };
  const colorSelection = maybeLegacy.colorSelection as Record<string, unknown> | undefined;
  if (colorSelection && typeof colorSelection === "object" && !Array.isArray(colorSelection)) {
    normalized.colorSelection = {
      ...colorSelection,
      backgroundColors: dedupeColorPresetsByValue(colorSelection.backgroundColors),
      textColors: dedupeColorPresetsByValue(colorSelection.textColors),
    };
  }
  // 兼容旧版把网页评论开关放在 commentManagement 下的配置：迁移到独立的 webComments 插件段。
  const rawWebComments = maybeLegacy.webComments;
  const legacyCommentManagement = maybeLegacy.commentManagement as Record<string, unknown> | undefined;
  if ((!rawWebComments || typeof rawWebComments !== "object") && legacyCommentManagement && typeof legacyCommentManagement === "object") {
    normalized.webComments = {
      enabled: legacyCommentManagement.webCommentsEnabled === true,
      qzoneSyncEnabled: legacyCommentManagement.qzoneSyncEnabled === true,
    };
  }
  const anonymousAvatar = maybeLegacy.anonymousAvatar as Record<string, unknown> | undefined;
  if (anonymousAvatar && Array.isArray(anonymousAvatar.items)) {
    normalized.anonymousAvatar = {
      ...anonymousAvatar,
      items: (anonymousAvatar.items as Array<Record<string, unknown>>).map((item) => {
        const id = typeof item.id === "string" ? item.id : typeof item.filename === "string" ? item.filename : "";
        const svg = typeof item.svg === "string" ? item.svg : undefined;
        return svg ? { id, svg } : { id };
      }).filter((item) => Boolean((item as { id: string }).id)),
    };
  }
  const result = tenantPluginConfigSchema.safeParse(normalized);
  return result.success ? result.data : structuredClone(defaultTenantPluginConfig);
}

export async function readTenantPluginConfig(
  client: MetadataClient,
  tenantId: string,
): Promise<TenantPluginConfig> {
  const entry = await client.tenantMetadata.findUnique({
    where: { tenantId_key: { tenantId, key: tenantPluginConfigKey } },
    select: { value: true },
  });
  return parseTenantPluginConfig(entry?.value);
}

export async function writeTenantPluginConfig(
  client: MetadataClient,
  tenantId: string,
  config: TenantPluginConfig,
): Promise<TenantPluginConfig> {
  const normalized = tenantPluginConfigSchema.parse(config);
  await client.tenantMetadata.upsert({
    where: { tenantId_key: { tenantId, key: tenantPluginConfigKey } },
    update: { value: normalized },
    create: { tenantId, key: tenantPluginConfigKey, value: normalized },
  });
  return normalized;
}

/** AppKey 返回给管理端前端时的掩码占位符。 */
export const AGGREGATE_APPKEY_MASK = "••••••••";

/**
 * 把聚合登录的 AppKey 脱敏后再返回给前端（只读方向），避免明文凭证出现在
 * 前端响应/审计。保存方向由路由层负责：若提交值等于掩码则保留库中原值。
 */
export function maskAggregateAppKey(config: TenantPluginConfig): TenantPluginConfig {
  const appKey = config.aggregateLogin.appKey;
  if (!appKey) {
    return config;
  }
  return {
    ...config,
    aggregateLogin: {
      ...config.aggregateLogin,
      appKey: AGGREGATE_APPKEY_MASK,
    },
  };
}

/** 段级别脱敏：对 aggregateLogin 配置段本身（非完整配置）脱敏 AppKey，供审计日志等使用。 */
export function maskAggregateLoginSection<T extends { appKey?: string }>(section: T): T {
  if (section && typeof section === "object" && section.appKey) {
    return { ...section, appKey: AGGREGATE_APPKEY_MASK };
  }
  return section;
}

/** 保存方向：若组件提交的 AppKey 仍是掩码占位符，说明未改动，用库中原值替换，避免把掩码写回。 */
export function restoreAggregateAppKey(submitted: TenantPluginConfig, existing: TenantPluginConfig): TenantPluginConfig {
  const appKey = submitted.aggregateLogin.appKey;
  if (appKey === AGGREGATE_APPKEY_MASK) {
    return {
      ...submitted,
      aggregateLogin: { ...submitted.aggregateLogin, appKey: existing.aggregateLogin.appKey },
    };
  }
  return submitted;
}

export const BOT_ALERT_PASS_MASK = "••••••••";

export function maskBotAlertPass(config: TenantPluginConfig): TenantPluginConfig {
  if (!config.botAlert.smtpPass) return config;
  return { ...config, botAlert: { ...config.botAlert, smtpPass: BOT_ALERT_PASS_MASK } };
}

export function maskBotAlertSection<T extends { smtpPass?: string }>(section: T): T {
  if (section && typeof section === "object" && section.smtpPass) {
    return { ...section, smtpPass: BOT_ALERT_PASS_MASK };
  }
  return section;
}

export function restoreBotAlertPass(submitted: TenantPluginConfig, existing: TenantPluginConfig): TenantPluginConfig {
  if (submitted.botAlert.smtpPass === BOT_ALERT_PASS_MASK) {
    return { ...submitted, botAlert: { ...submitted.botAlert, smtpPass: existing.botAlert.smtpPass } };
  }
  return submitted;
}

// 审计读取兜底：历史明细行可能在脱敏修复前写入了明文凭证，读取端点返回 detail 前
// 对 before/after 段做再脱敏，保证 aggregateLogin.appKey / botAlert.smtpPass 不回显。
export function maskAuditDetailSections<T>(detail: T): T {
  if (!detail || typeof detail !== "object") return detail;
  const source = detail as Record<string, unknown>;
  const result: Record<string, unknown> = { ...source };
  for (const key of ["before", "after"]) {
    const section = result[key];
    if (section && typeof section === "object") {
      result[key] = maskBotAlertSection(maskAggregateLoginSection(section as Record<string, unknown>));
    }
  }
  return result as T;
}
