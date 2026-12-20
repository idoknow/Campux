import type { TenantSummary } from "@campux/domain";

export type MainTab = "post" | "posts" | "stats" | "services" | "admin" | "ai";
export type PostsTab = "mine" | "review" | "published" | "feedback" | "history" | "pendingPublish";
export type AdminTab = "users" | "bans" | "metadata" | "bots" | "publish" | "pluginConfig";
export type TenantRole = "submitter" | "broadcaster" | "reviewer" | "admin";
export type SystemRole = "operations_admin" | "system_operator";

export type OAuthServerSettings = {
  enabled: boolean;
  authorizationCodeTtlMinutes: number;
  accessTokenTtlMinutes: number;
  refreshTokenTtlDays: number;
  pkceRequired: boolean;
  allowPlainPkce: boolean;
  stateKey?: string | null;
};

export type OAuthClientItem = {
  id: string;
  tenantId: string | null;
  /** 客户端层级：租户级只能在自己的墙授权；平台级可在任意墙授权并读取多墙信息。 */
  level: "tenant" | "platform";
  clientId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  pkceRequired: boolean;
  redirectUris: string[];
  scopes: string[];
  createdAt: string;
  updatedAt: string;
};

export type OAuthClientSecretResponse = {
  client: OAuthClientItem;
  clientSecret: string;
};

export type OAuthAuthorizeClientResponse = {
  client: OAuthClientItem;
  settings: OAuthServerSettings;
  tenant: {
    id: string;
    name: string;
    slug: string;
  };
};

export type OAuthClientSettingsResponse = {
  settings: OAuthServerSettings;
};

/** 平台级 OAuth 客户端：带活跃 token 数，运维面板用来判断谁在用。 */
export type PlatformOAuthClientItem = OAuthClientItem & {
  level: "platform";
  activeTokenCount: number;
};

/** 一条平台级授权记录：谁在哪个墙授权了哪个应用。 */
export type PlatformOAuthGrantItem = {
  id: string;
  clientId: string;
  clientName: string;
  userId: string;
  qqUin: string;
  displayName: string | null;
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  scope: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  active: boolean;
};

export type Pagination = {
  page: number;
  limit: number;
  total: number;
  pageCount: number;
};

export type Membership = {
  id: string;
  role: TenantRole;
  tenant: TenantSummary;
};

export type CurrentMembership = {
  id: string;
  role: TenantRole;
};

export type ActiveBan = {
  id: string;
  comment: string;
  startsAt: string;
  endsAt: string;
  createdAt: string;
};

export type MeResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      user: {
        id: string;
        qqUin: string;
        email: string | null;
        displayName: string | null;
        systemRole: SystemRole | null;
        passwordChangeRequired: boolean;
        autoFollowOwnPosts: boolean;
      };
      memberships: Membership[];
      systemAccessibleTenants?: TenantSummary[];
      currentTenant: TenantSummary | null;
      currentMembership: CurrentMembership | null;
      activeBan: ActiveBan | null;
      needsTenantSelection: boolean;
      hostLocked: boolean;
      /** 靠私聊 Bot 建号、尚未绑邮箱的账号：提示把之前的网页账号绑过来。
       * 服务端只在「这堵墙经历过无 Bot 模式」时才置 true（粘性标记）。 */
      shouldPromptAccountMerge?: boolean;
      /** 用已合并旧号的凭据登录时返回：说明已登录到合并后的账号 */
      mergedAccount?: { mergedFromQqUin: string; message: string };
    };

export type AuthenticatedMe = Extract<MeResponse, { authenticated: true }>;
export type TenantMetadata = {
  brand: string;
  banner: string;
  logoUrl: string;
  postRules: string[];
  pendingPostLimit: number;
  publishRateLimits: { hourly: number; daily: number };
  services: Array<{
    title: string;
    description?: string;
    url?: string;
  }>;
  imageCompression: {
    enabled: boolean;
    quality: number;
    maxDimension: number;
  };
  imageMaxSizeMb: number;
  publishMode: "single" | "accumulate";
  publishAccumulate: {
    minImages: number;
    maxImages: number;
    staleMinutes: number;
  };
  publishLlmSummaryEnabled: boolean;
  botStylishMessagesEnabled: boolean;
  enableColorSelection: boolean;
  enableMarkdownRender: boolean;
  enableFontSelection: boolean;
  enableAnonymousAvatarSelection: boolean;
  /** 关注稿件有新评论时是否私信推送摘要（墙面设置开关，默认开启） */
  followedPostCommentNotifyEnabled: boolean;
  /** 评论管理插件是否启用；关闭时稿件卡片不显示评论删除按钮 */
  enableCommentManagement: boolean;
  /** 评论管理插件是否允许用户删除自己稿件下的评论；插件关闭时为 false */
  allowUserDeleteOwnPostComments: boolean;
  /** 网页评论区开关（已发布稿件卡片出现评论区） */
  enableWebComments: boolean;
  /** 网页评论是否单向同步到 QQ 空间（需先开启网页评论区） */
  enableCommentQzoneSync: boolean;
  /** 字体选择插件启用的字体 value 白名单（包含 "default"） */
  availableFonts: string[];
  /** 多彩投稿插件启用的背景色预设（未配置时为空数组，投稿页不展示背景色选项） */
  availableBgColors: PluginColorPreset[];
  /** 多彩投稿插件启用的文字色预设（未配置时为空数组，投稿页不展示文字色选项） */
  availableTextColors: PluginColorPreset[];
  /** 匿名头像插件配置的头像池：id 为持久标识符，svg 为 data URL（内置头像由服务端解析） */
  availableAvatars: Array<{ id: string; svg: string; label: string }>;
  /** 投票竞选插件是否启用；关闭时投稿胶囊与服务页入口全部隐藏 */
  enableCampaigns: boolean;
  /** 投票竞选插件是否允许匿名发起；插件关闭时为 false */
  allowAnonymousCampaign: boolean;
  /** 每个用户最多同时进行的竞选数（待审核 + 进行中）；插件关闭时为 0 */
  maxActiveCampaignsPerUser: number;
  /** 单场竞选最多选项数；默认 30 */
  maxCampaignOptions: number;
  /** 聚合登录插件是否启用；关闭时服务页「第三方登录」入口隐藏 */
  enableAggregateLogin: boolean;
  /** 广播通知插件是否启用；关闭时投稿页顶部胶囊与服务页入口隐藏 */
  enableBroadcast: boolean;
  /** 广播通知快选生效时长（插件配置下发）；发帖人点一下即可按当前时刻推算结束时间 */
  broadcastQuickPresets: Array<{ label: string; minutes: number }>;
  enableFeedback: boolean;
  enableBotAlert: boolean;
  /** 毕业去向插件是否启用；关闭时投稿页顶部胶囊与服务页入口隐藏 */
  enableGraduation: boolean;
  /** 那年今日插件是否启用；关闭时投稿页顶部胶囊隐藏 */
  enableTodayInHistory: boolean;
  enableHeatBoard: boolean;
  heatBoardMaxTagCount: number;
  /** 吉祥萌宠插件是否启用；关闭时服务页入口与侧边栏/页头 Live2D 小狗隐藏 */
  enableLingling: boolean;
  /** 游客投稿插件是否启用；开启时登录页允许访客用 QQ 号 + 用户名 + 密码注册 */
  enableGuestSubmission?: boolean;
  /** 运营模式：manual 为无 Bot 模式，审核通过的稿件进入待发布列表 */
  operateMode?: "bot" | "manual";
  /** 粘性标记：这堵墙是否曾处于无 Bot 模式（切回 bot 后仍为 true）。
   * 「绑定之前的账号」提示只对经历过模式切换的墙有意义。 */
  operateEverManual?: boolean;
  /** 无 Bot 模式手动发说说用的文案模板与渲染图角落墙号 QQ */
  manualPublishTemplate?: { customText: string; suffixText: string; includePostId: boolean; includeAuthorQq: boolean };
  manualWallQq?: string;
};

export type BotMessageTypeConfig = {
  type: string;
  label: string;
  enabled: boolean;
  messages: string[];
};

export type PluginColorPreset = {
  value: string;
  label: string;
  hex: string;
};

export type PluginFontOption = {
  value: string;
  enabled: boolean;
};

export type PluginSvgAvatarItem = {
  /** 稳定标识符：内置头像为文件名；自定义头像为短 hash */
  id: string;
  /** 自定义 SVG data URL（data:image/svg+xml;base64,...）；仅自定义头像使用 */
  svg?: string | undefined;
};

export type TenantPluginConfig = {
  markdownRender: {
    enabled: boolean;
  };
  colorSelection: {
    enabled: boolean;
    backgroundColors: PluginColorPreset[];
    textColors: PluginColorPreset[];
  };
  fontSelection: {
    enabled: boolean;
    fonts: PluginFontOption[];
  };
  anonymousAvatar: {
    enabled: boolean;
    items: PluginSvgAvatarItem[];
  };
  botStylishMessages: {
    enabled: boolean;
    messageTypes: BotMessageTypeConfig[];
  };
  campaigns: {
    enabled: boolean;
    /** 是否允许匿名发起竞选 */
    allowAnonymousCreate: boolean;
    /** 每个用户最多同时在进行的竞选数（待审核 + 进行中），默认 1 */
    maxActivePerUser: number;
    /** 单场竞选最多选项数，默认 30 */
    maxOptions: number;
  };
  aggregateLogin: {
    enabled: boolean;
    /** 公开给登录页的第三方登录方式白名单 */
    loginTypes: string[];
    appId: string;
    appKey: string;
    endpoint: string;
    /** 首次扫码即自动建号并加入本墙（关闭时只做登录/绑定） */
    autoCreateAccount: boolean;
  };
  /** 广播通知插件：开关 + 快选生效时长 */
  broadcast: {
    enabled: boolean;
    quickPresets: PluginBroadcastPreset[];
  };
  /** 意见反馈插件 */
  feedback: {
    enabled: boolean;
  };
  botAlert: {
    enabled: boolean;
    notifyOnDisconnect: boolean;
    smtpHost: string;
    smtpPort: number;
    smtpUser: string;
    smtpPass: string;
    fromEmail: string;
    toEmails: string[];
  };
  /** 毕业去向插件：开关 */
  graduation: {
    enabled: boolean;
  };
  /** 那年今日插件：开关 */
  todayInHistory: {
    enabled: boolean;
  };
  /** 热度榜插件：开关 + 单篇最多话题 */
  heatBoard: {
    enabled: boolean;
    maxTagCount: number;
  };
  /** 评论管理插件：开关 + 是否允许用户删除自己稿件下的评论 */
  commentManagement: {
    enabled: boolean;
    allowUserDeleteOwnPostComments: boolean;
  };
  /** 网页评论插件：开关 + 是否把网页评论单向同步到 QQ 空间 */
  webComments: {
    enabled: boolean;
    qzoneSyncEnabled: boolean;
  };
  /** 吉祥萌宠插件：开关 */
  lingling: {
    enabled: boolean;
  };
  /** 游客投稿插件：开放 QQ 号 + 用户名 + 密码自助注册 */
  guestSubmission: {
    enabled: boolean;
  };
};

export type PluginBroadcastPreset = {
  /** 管理员填写的展示名，如「半小时内」 */
  label: string;
  /** 自当前时刻起算的分钟数 */
  minutes: number;
};
/** 广播通知：投稿页发起，有明确时效结束时间 */
export type BroadcastItem = {
  id: string;
  displayId: number;
  content: string;
  endsAt: string;
  broadcastCount: number;
  /** 发出后作者改过内容：卡片橙色，排在未广播之后已广播之前 */
  modified: boolean;
  createdAt: string;
  updatedAt: string;
  author: { displayName: string | null; qqUin: string } | null;
};

/** 广播通知历史版本快照 */
export type BroadcastVersion = {
  id: string;
  version: number;
  content: string;
  /** 本次发出（首发）或修改的时间 */
  changedAt: string;
  endsAt: string;
  broadcastCount: number;
  changedBy: { displayName: string | null; qqUin: string } | null;
};

export type BroadcastListResponse = {
  items: BroadcastItem[];
  now: string;
  pagination: { page: number; limit: number; total: number };
};

export type BroadcastVersionListResponse = {
  versions: BroadcastVersion[];
};

export type PostAttachment = {
  kind: "image";
  key: string;
  url: string;
  fileName: string;
  contentType?: string;
  size?: number;
  width?: number;
  height?: number;
};

export type PendingAttachment = {
  id: string;
  file: File;
  blobUrl: string;
  kind: "image";
  sortOrder: number;
  progress: number;
  status: "ready" | "converting" | "uploading" | "failed";
  errorMessage?: string;
  /** Original video file before GIF conversion (if attachment started as video) */
  originalVideo: File | undefined;
  /** Remote GIF URL returned by the validated server-side converter. */
  remoteGifUrl?: string;
  /** Short-lived server claim authorizing the converted GIF URL. */
  remoteGifProof?: string;
};

export type PostItem = {
  id: string;
  displayId: number;
  title: string;
  text: string;
  attachments: unknown;
  anonymous: boolean;
  anonymousAvatar: string | null;
  bgColor: string | null;
  textColor: string | null;
  font: string | null;
  status: string;
  recallIgnored: boolean;
  recallIgnoredAt: string | null;
  createdAt: string;
  updatedAt: string;
  recallReason: string | null;
  /** 被拒绝时给投稿人看的原因（无 Bot 模式没有私聊通道，只能靠这里回显） */
  rejectReason?: string | null;
  /** 无 Bot 模式：管理员手动确认发布的时间与说说链接 */
  manualPublishedAt?: string | null;
  manualPublishUrl?: string | null;
  following?: boolean;
  submissionChannel: "web" | "private";
  qzoneStats: {
    visitorCount: number | null;
    likeCount: number | null;
    commentCount: number | null;
    forwardCount: number | null;
    checkedAt: string | null;
    targets: Array<{
      /** 发布记录 id：评论管理插件按目标（墙号）定位删除，null 表示缺失 */
      attemptId: string | null;
      targetName: string;
      botName: string | null;
      botQqUin: string | null;
      qzoneTid: string;
      visitorCount: number | null;
      likeCount: number | null;
      commentCount: number | null;
      forwardCount: number | null;
      checkedAt: string | null;
      lastError: string | null;
      comments?: Array<{
        id: string;
        uin: string;
        name: string;
        content: string;
        images?: string[];
        createdAt: string | null;
        /** 评论已通过墙号删除（QZone 侧已不可见），仅管理员/审核员可见 */
        deleted?: boolean;
        deletedAt?: string;
        deletedBy?: string;
        replies?: Array<{ id?: string; uin: string; name: string; content: string; images?: string[]; createdAt: string | null }>;
      }>;
    }>;
    logs: Array<{
      targetName: string;
      botName: string | null;
      botQqUin: string | null;
      qzoneTid: string;
      message: string;
      checkedAt: string | null;
    }>;
  } | null;
  batch?: {
    postCount: number;
    displayIds: number[];
    otherDisplayIds: number[];
    collecting: boolean;
  } | null;
  tags: AssignedPostTag[];
};

export type PostTimelineEntry = {
  actorId: string | null;
  actorName: string | null;
  actorQq: string | null;
  oldStatus: string | null;
  newStatus: string;
  comment: string;
  createdAt: string;
};

export type AutoModerationTrace = {
  rules: Array<{ ruleId: string; outcome: "pass" | "fail" | "indeterminate"; explanation: string; matchSemantics?: "literal_substring" }>;
  finalAction: "approve" | "reject" | "manual_review";
  explanation: string;
};

export type ReviewPostItem = PostItem & {
  author: {
    id: string;
    qqUin: string;
    displayName: string | null;
  } | null;
  timeline?: PostTimelineEntry[];
  aiReview?: { mode: "assist" | "auto" | "shadow"; status: "completed" | "failed" | "unavailable"; analysisId?: string; autoDecisionReason?: string | null; assessment?: { riskLevel: "low" | "medium" | "high" | "critical"; categories: string[]; sensitiveFindings: Array<{ type: string; excerpt: string; reason: string }>; suggestedAction: "approve" | "reject" | "manual_review"; reasons: string[]; confidence: number; maskedText: string | null; rewrittenText: string | null; rejectionReason: string | null } } | null;
  aiAutoDecision?: { action: string; reason: string; analysisId: string; trace?: AutoModerationTrace } | null;
};

export type PublishedFeedAuthor = {
  displayName: string;
  qqUin: string;
} | null;

export type PublishedFeedPost = {
  id: string;
  displayId: number;
  text: string;
  attachments: unknown;
  anonymous: boolean;
  /** 当前登录用户是否为这篇稿件的作者（用于评论管理插件的“删除自己稿件下的评论”） */
  mine: boolean;
  author: PublishedFeedAuthor;
  bgColor: string | null;
  textColor: string | null;
  font: string | null;
  createdAt: string;
  tags: AssignedPostTag[];
};

export type PublishedFeedItem = {
  kind: "single" | "batch";
  key: string;
  publishedAt: string;
  posts: PublishedFeedPost[];
  qzoneStats: PostItem["qzoneStats"];
  /** 无 Bot 模式下管理员手动确认发布时填写的说说链接（自动发布为 null） */
  manualPublishUrl?: string | null;
  /** 无 Bot 模式下管理员手动确认发布的时间（自动发布为 null） */
  manualPublishedAt?: string | null;
  /** 是否存在可自动撤回的 QZone 发布记录；false 表示需要手动删除说说后确认 */
  hasPublishRecord?: boolean;
  /** 是否存在启用的 QZone 发布尝试（不限成功/失败/重试/跳过状态）；为 true 时不再渲染无 attemptId 的站内评论区 */
  hasQZoneAttempt?: boolean;
};

/** 网页注册的邮箱验证策略（租户级）。allowedSuffixes 为空数组 = 不限制后缀。 */
export type RegistrationEmailPolicy = {
  required: boolean;
  allowedSuffixes: string[];
};

/** 租户发件配置。official = 平台官方发件；smtp = 运营者自备。 */
export type RegistrationMailSender = {
  mode: "official" | "smtp";
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  /** 读取方向为掩码占位符；提交时回传掩码表示「不修改」。 */
  smtpPass: string;
  fromEmail: string;
  fromName: string;
};

export type RegistrationSettings = {
  emailPolicy: RegistrationEmailPolicy;
  mailSender: RegistrationMailSender;
  /** 常用精确域名（如 qq.com）。 */
  commonSuffixes: string[];
  /** 常用通配域树（如 edu.cn，放开其下所有子域）。 */
  commonWildcardDomains?: string[];
  officialMailerAvailable: boolean;
  officialFromEmail: string;
  effectiveFromEmail: string;
  maxAllowedSuffixes: number;
};

export type AdminMember = {
  id: string;
  role: TenantRole;
  createdAt: string;
  user: {
    id: string;
    qqUin: string;
    displayName: string | null;
    systemRole: string | null;
  };
};

export type AdminMemberDetail = {
  member: AdminMember;
  stats: {
    postsTotal: number;
    postsByStatus: Record<string, number>;
    activeBanCount: number;
  };
  posts: Array<{
    id: string;
    displayId: number;
    text: string;
    anonymous: boolean;
    status: string;
    imageCount: number;
    createdAt: string;
    updatedAt: string;
  }>;
  bans: Array<{
    id: string;
    comment: string;
    startsAt: string;
    endsAt: string;
    createdAt: string;
    active: boolean;
    operator: {
      id: string;
      qqUin: string;
      displayName: string | null;
    } | null;
  }>;
};

export type PublishTargetItem = {
  id: string;
  type: string;
  displayName: string;
  enabled: boolean;
  required: boolean;
  publishDelaySeconds: number;
  failurePolicy: string;
  qzoneRefreshMode: "protocol" | "qr";
  botAccount: {
    id: string;
    platform: "onebot" | "personal_qq";
    qqUin: string;
    displayName: string;
    enabled: boolean;
    connectionToken: string;
    publishTextTemplate: PublishTextTemplate;
    qzoneSession: AdminBotSession | null;
  };
};

export type PublishAttemptItem = {
  id: string;
  status: string;
  attempt: number;
  lastError: string | null;
  nextRunAt: string | null;
  externalId: string | null;
  qzoneTid: string | null;
  verbose: PublishAttemptVerbose | null;
  updatedAt: string;
  platform: "onebot" | "personal_qq" | string;
  destinationLabel: string;
  destinationId: string | null;
  externalIdLabel: string;
  qzoneTidLabel: string;
  post: {
    id: string;
    displayId: number;
    text: string;
    anonymous: boolean;
    status: string;
    author: {
      qqUin: string;
      displayName: string | null;
    };
  };
  publishTarget: {
    id: string;
    displayName: string;
    required: boolean;
    botAccount: {
      platform: "onebot" | "personal_qq" | string;
      qqUin: string;
      reviewGroupId: string | null;
      displayName: string;
    };
  };
};

export type PublishAttemptVerbose = {
  mode?: string;
  appId?: string | null;
  guildId?: string | null;
  channelId?: string | null;
  feedId?: string | null;
  shareUrl?: string | null;
  title?: string | null;
  contentLength?: number;
  targetName?: string;
  renderedBytes?: number;
  imageCount?: number;
  renderedImageIncluded?: boolean;
  cookieStatus?: string;
  cookieNames?: string[];
  uin?: string | null;
  qzoneTid?: string | null;
  publishedAt?: string | null;
  note?: string;
  http?: Array<{
    label: string;
    durationMs?: number;
    request: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: Record<string, string>;
    };
    response?: {
      status: number;
      statusText: string;
      headers?: Record<string, string>;
      body: string;
      parsed?: unknown;
    };
    error?: string;
  }>;
  [key: string]: unknown;
};

export type AdminBotAccount = {
  id: string;
  platform: "onebot" | "personal_qq";
  qqUin: string;
  personalQqTokenConfigured: boolean;
  personalQqToken?: string;
  displayName: string;
  enabled: boolean;
  reviewGroupId: string | null;
  privateForwardGroupId: string | null;
  reviewNotificationEnabled: boolean;
  reviewQueueAutoReminderEnabled: boolean;
  reviewQueueReminderThresholdHours: number;
  reviewQueueReminderAtAll: boolean;
  autoFriendRequestApprovalEnabled: boolean;
  connectionToken: string;
  publishTextTemplate: PublishTextTemplate;
  userMessageReply: string;
  userMessageReplyCooldownSeconds: number;
  reviewGroupMessageReply: string;
  lastSeenAt: string | null;
  createdAt: string;
  connection: {
    online: boolean;
    connectionCount: number;
  };
  sessions: Array<{
    id: string;
    type: string;
    domain: string;
    refreshedAt: string;
    expiresAt: string | null;
    status: "unchecked" | "available" | "invalid" | "expired";
    checkedAt: string | null;
    message: string | null;
  }>;
  publishTargets: Array<{
    id: string;
    type: string;
    displayName: string;
    enabled: boolean;
    required: boolean;
  }>;
};

export type AiRules = {
  aiReviewRules?: {
    blockedPatterns?: string[] | undefined;
    allowedCategories?: string[] | undefined;
    tone?: string | undefined;
    strictPrivacy?: boolean | undefined;
    ruleBasedReview?: boolean | undefined;
  };
  aiReviewMode?: "off" | "shadow" | "assist" | "auto";
  /** 是否在人工审核时记录 AI 反馈并用于训练/校准 AI，默认开启 */
  aiReviewFeedbackEnabled?: boolean;
  /** 单租户同时进行的 AI 审核请求数上限（1-5） */
  aiReviewConcurrency?: number;
  autoModeration: { enabled?: boolean | undefined; globalKillSwitch?: boolean | undefined; autoApproveEnabled?: boolean | undefined; autoRejectEnabled?: boolean | undefined; minimumConfidence?: number | undefined; autoApproveMinimumConfidence?: number | undefined; autoRejectMinimumConfidence?: number | undefined; delaySeconds?: number | undefined; };
  /** 是否启用私聊投稿 AI 语义收稿 */
  privatePostAiEnabled?: boolean;
  /** 是否启用投稿后的 LLM 自动打标 */
  postTaggingEnabled?: boolean;
  /** 是否启用 LLM 定期维护标签库 */
  postTagMaintenanceEnabled?: boolean;
  /** 私聊 AI 聚合收稿等待秒数，0 表示不聚合 */
  privatePostAggregateDelaySeconds?: number;
  /** 对话投稿额外触发关键词，如 ["发帖", "吐槽", "表白"] */
  postTriggerKeywords?: string[];
  /** 私聊投稿的关键词（可不带 #），按操作分组；空数组表示关闭该组 */
  privatePostKeywords?: Partial<Record<PrivatePostKeywordGroup, string[]>>;
  /** 私聊投稿 AI 语义收稿的完整系统提示词，留空使用内置默认提示词 */
  privatePostPrompt?: string;
};

/** 私聊投稿关键词分组：开始、选匿名/实名、取消、结束、撤回、确认。 */
export type PrivatePostKeywordGroup = "start" | "anonymous" | "realname" | "cancel" | "finish" | "undo" | "confirm";

export type PostTag = {
  id: string;
  name: string;
  description: string | null;
  color: string;
  status: string;
  source: string;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  postCount?: number;
};

export type AssignedPostTag = PostTag & {
  assignmentSource: string;
  confidence: number | null;
};

/** 一个 OpenAI 兼容通道：主模型 + 备用模型，keyIds 为空表示该通道使用全部密钥。 */
export type AiProviderEndpoint = {
  id: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
  keyIds: string[];
};

/** 已保存的密钥只回传掩码，明文只在提交时上行。 */
export type AiApiKeySummary = {
  id: string;
  label: string;
  masked: string;
};

export type LlmModelOption = {
  id: string;
  ownedBy: string | null;
};

export type TenantAiSettings = {
  enabled: boolean;
  mode: "local" | "llm";
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  temperature: number;
  timeoutSeconds: number;
  /** 服务商通道列表；第一项与 provider/baseUrl/model 三列镜像 */
  providers: AiProviderEndpoint[];
  apiKeys: AiApiKeySummary[];
  rules: AiRules;
};

export type PublishTextTemplate = {
  customText: string;
  suffixText: string;
  includePostId: boolean;
  includeAuthorMention: boolean;
  includeLinks: boolean;
  includeQZoneLink: boolean;
  qzoneLinkBotAccountId: string;
};

export type AdminBotSession = AdminBotAccount["sessions"][number];

export type AdminBotEvent = {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  detail: unknown;
  createdAt: string;
  actor: {
    id: string;
    qqUin: string;
    displayName: string | null;
  } | null;
};

export type TenantStats = {
  generatedAt: string;
  range: {
    days: number;
    since: string;
    until: string;
  };
  overview: {
    totalPosts: number;
    recent7Posts: number;
    recent30Posts: number;
    uniqueAuthors: number;
    activeAuthors30d: number;
    anonymousPosts: number;
    anonymousRate: number | null;
    postsWithImages: number;
    imageRate: number | null;
    imagesTotal: number;
    avgImagesPerPost: number | null;
    avgReviewMinutes: number | null;
  };
  posts: {
    totalPosts: number;
    byStatus: Record<string, number>;
    bySource: {
      private: number;
      web: number;
    };
    anonymousPosts: number;
    anonymousRate: number | null;
    postsWithImages: number;
    imageRate: number | null;
    imagesTotal: number;
    avgImagesPerPost: number | null;
    daily: Array<{ date: string; total: number; approved: number; rejected: number; published: number }>;
    userDaily: Array<{ date: string; newMembers: number; totalMembers: number }>;
    hourly: Array<{ hour: number; total: number }>;
    topAuthors30d: Array<{
      authorId: string;
      count: number;
      user: {
        id: string;
        qqUin: string;
        displayName: string | null;
      } | null;
    }>;
  };
  review: {
    reviewed30d: number;
    approved30d: number;
    rejected30d: number;
    avgReviewMinutes: number | null;
  };
  publishing: {
    byStatus: Record<string, number>;
    successRate: number | null;
    targets: Array<{
      id: string;
      displayName: string;
      enabled: boolean;
      required: boolean;
      delaySeconds: number;
      bot: {
        qqUin: string;
        displayName: string;
      };
      counts: Record<string, number>;
      successRate: number | null;
    }>;
    recentFailures: Array<{
      id: string;
      postDisplayId: number;
      postText: string;
      postStatus: string;
      targetName: string;
      botName: string;
      botQqUin: string;
      lastError: string | null;
      updatedAt: string;
    }>;
  };
  members: {
    byRole: Record<string, number>;
    total: number;
    activeBans: number;
    totalBans: number;
  };
  qzoneVisitors: {
    daily: Array<{ date: string; todayCount: number; totalCount: number }>;
    targets: Array<{
      id: string;
      displayName: string;
      bot: {
        displayName: string;
        qqUin: string;
      };
      daily: Array<{ date: string; todayCount: number; totalCount: number }>;
    }>;
  };
  botFriends: {
    daily: Array<{ date: string; friendCount: number }>;
    bots: Array<{
      botAccountId: string;
      bot: {
        displayName: string;
        qqUin: string;
      };
      daily: Array<{ date: string; friendCount: number }>;
    }>;
  };
  bots: Array<{
    id: string;
    qqUin: string;
    displayName: string;
    enabled: boolean;
    reviewGroupId: string | null;
    publishTargetCount: number;
    lastSeenAt: string | null;
    qzoneSession: {
      status: string;
      checkedAt: string | null;
      message: string | null;
      refreshedAt: string;
    } | null;
  }>;
  audit: {
    actions30d: Array<{ action: string; count: number }>;
  };
};

export type AdminBanRecord = {
  id: string;
  comment: string;
  startsAt: string;
  endsAt: string;
  createdAt: string;
  active: boolean;
  user: {
    id: string;
    qqUin: string;
    displayName: string | null;
  } | null;
  operator: {
    id: string;
    qqUin: string;
    displayName: string | null;
  } | null;
};

export type TenantStatus = "active" | "paused" | "archived";

export type SystemTenant = {
  id: string;
  slug: string;
  host: string | null;
  name: string;
  status: TenantStatus;
  ready: boolean;
  readyAt: string | null;
  archiveWarningAt: string | null;
  createdAt: string;
  updatedAt: string;
  botAccountCount: number;
  postCount: number;
  memberCount: number;
  bots: Array<{
    id: string;
    platform: string;
    qqUin: string;
    displayName: string;
    enabled: boolean;
    reviewGroupId: string | null;
    lastSeenAt: string | null;
    connection: {
      online: boolean;
      connectionCount: number;
    };
    publishTargets: Array<{
      id: string;
      displayName: string;
      enabled: boolean;
      required: boolean;
      status: "ready" | "unavailable" | "disabled";
    }>;
  }>;
};

export type SystemUser = {
  id: string;
  qqUin: string;
  email: string | null;
  displayName: string | null;
  systemRole: SystemRole | null;
  isTestAccount: boolean;
  createdAt: string;
  memberships: Array<{
    id: string;
    role: TenantRole;
    tenant: {
      id: string;
      name: string;
      slug: string;
      status: TenantStatus;
    };
  }>;
};

export type SystemBot = {
  id: string;
  qqUin: string;
  displayName: string;
  enabled: boolean;
  reviewGroupId: string | null;
  lastSeenAt: string | null;
  tenant: {
    id: string;
    name: string;
    slug: string;
    status: TenantStatus;
  };
  publishTargets: Array<{
    id: string;
    displayName: string;
    enabled: boolean;
    required: boolean;
  }>;
};

export type SystemQueueSnapshot = {
  runtime: {
    running: boolean;
    queued: number;
    processing: number;
    failed: number;
    lastError: string | null;
  };
  publishAttempts: {
    queued: number;
    running: number;
    failed: number;
    succeeded: number;
  };
};

export type AuditLogItem = {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  detail: unknown;
  createdAt: string;
  tenant: {
    id: string;
    name: string;
    slug: string;
  } | null;
  actor: {
    id: string;
    qqUin: string;
    displayName: string | null;
  } | null;
};

/** 无 Bot 模式的待发布稿件（审核通过，等待管理员手动发布）。 */
export type PendingPublishItem = {
  id: string;
  displayId: number;
  text: string;
  anonymous: boolean;
  attachmentCount: number;
  /** 稿件原始配图（.url 可直接预览/下载，手动发说说时要连同配图一起发） */
  attachments: Array<{ url?: string; fileName?: string; kind?: string }>;
  createdAt: string;
  author: {
    id: string;
    qqUin: string;
    displayName: string | null;
  };
};

/** 无 Bot 模式手动发说说用的文案模板。 */
export type ManualPublishTemplate = {
  customText: string;
  suffixText: string;
  includePostId: boolean;
  includeAuthorQq: boolean;
};

/** 待发布工作台上下文：模式、滞留量、在途发布量、文案模板、墙号 QQ、进站通道可用性。 */
export type PendingPublishContext = {
  operateMode: "bot" | "manual";
  residual: number;
  /** 仍在自动发布队列里的稿件数（bot → manual 后用于提示停止在途发布）。 */
  inFlight: number;
  template: ManualPublishTemplate;
  wallQq: string;
  ingress: {
    guestSubmission: boolean;
    aggregateLogin: boolean;
    available: boolean;
  };
};

export type FeedbackMessageItem = {
  id: string;
  role: "user" | "admin";
  authorLabel: string | null;
  content: string;
  createdAt: string;
};

export type FeedbackItem = {
  id: string;
  content: string;
  createdAt: string;
  author: {
    id: string;
    displayName: string | null;
    qqUin: string;
  };
  canViewIdentity: boolean;
  messages: FeedbackMessageItem[];
};

/** 租户管理员 → Campux 开发/运维的平台意见（运维面板「开发意见」）。 */
export type PlatformFeedbackItem = {
  id: string;
  content: string;
  createdAt: string;
  notifiedAt: string | null;
  notifyError: string | null;
  tenant: {
    id: string;
    name: string;
    slug: string;
  };
  author: {
    id: string;
    displayName: string | null;
    qqUin: string;
    email: string | null;
  };
};
