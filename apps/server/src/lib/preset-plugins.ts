/**
 * 预设插件元数据。
 *
 * 6 个租户级预设插件（Markdown 渲染 / 多彩投稿 / 字体选择 / 匿名头像 / Bot 多彩消息 / 投票竞选）
 * 已经存在 tenant_metadata.plugin_config 里，不作为 CampuxPlugin 实例注册进 pluginRegistry。
 * 每个租户的「已注册插件」= registry 已注册插件 + 6 个预设插件；
 * 预设插件的「已启用」= plugin_config.*.enabled === true。
 *
 * 服务端 GET /api/admin/plugins 会把预设插件合入返回，PATCH /api/admin/plugins/:name/status
 * 对预设插件名生效并写回 config.enabled；对 registry 插件名走 pluginRegistry.setStatus。
 */

import type { PluginPermission, PluginRiskLevel } from "@campux/plugin";

export type PresetPluginId =
  | "markdownRender"
  | "colorSelection"
  | "fontSelection"
  | "anonymousAvatar"
  | "botStylishMessages"
  | "campaigns"
  | "aggregateLogin"
  | "broadcast"
  | "feedback"
  | "botAlert"
  | "graduation"
  | "todayInHistory"
  | "heatBoard"
  | "webComments"
  | "commentManagement"
  | "lingling"
  | "guestSubmission";

export interface PresetPluginEntry {
  /** tenant_metadata.plugin_config 的 section 名 */
  id: PresetPluginId;
  /** /api/admin/plugins 展示的 name（同时用作 PATCH /status 的 name 参数） */
  name: string;
  version: string;
  description: string;
  required: PluginPermission[];
  riskLevel: PluginRiskLevel;
  rationale: string;
}

export const PRESET_PLUGINS: PresetPluginEntry[] = [
  {
    id: "markdownRender",
    name: "campux-plugin-markdown-render",
    version: "1.0.0",
    description: "Markdown 渲染：为投稿稿件启用 Markdown 语法渲染",
    required: ["config:read", "db:read", "db:write"],
    riskLevel: "low",
    rationale: "仅开关型插件：读取/写入 tenant_metadata.plugin_config，无用户数据接触。",
  },
  {
    id: "colorSelection",
    name: "campux-plugin-color-selection",
    version: "1.0.0",
    description: "多彩投稿：自定义投稿背景色与文字色的预设色板",
    required: ["config:read", "db:read", "db:write", "tenant:data"],
    riskLevel: "medium",
    rationale: "开启后投稿页向 tenant:data 提交色彩预设 ID，需防止预设被滥用为恶意内容。",
  },
  {
    id: "fontSelection",
    name: "campux-plugin-font-selection",
    version: "1.0.0",
    description: "字体选择：从固定字体库中勾选启用的字体",
    required: ["config:read", "db:read", "db:write", "tenant:data"],
    riskLevel: "low",
    rationale: "仅开放字体白名单，不引入外部字体源。",
  },
  {
    id: "anonymousAvatar",
    name: "campux-plugin-anonymous-avatar",
    version: "1.0.0",
    description: "匿名头像：投稿页可选匿名头像",
    required: ["config:read", "db:read", "db:write", "user:data", "tenant:data"],
    riskLevel: "medium",
    rationale: "读取/写入 tenant_metadata.plugin_config；匿名头像会关联到 user:data，需限制访问。",
  },
  {
    id: "botStylishMessages",
    name: "campux-plugin-bot-stylish-messages",
    version: "1.0.0",
    description: "Bot 多彩消息：为预设消息类型配置多彩内容",
    required: ["config:read", "db:read", "db:write", "events:emit", "events:listen"],
    riskLevel: "low",
    rationale: "仅写入 tenant_metadata.plugin_config；事件只在本租户内。",
  },
  {
    id: "campaigns",
    name: "campux-plugin-campaigns",
    version: "1.0.0",
    description: "投票竞选：投稿页发起投票竞选，经审核群/网页审核通过后在服务页公开投票",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data", "events:emit"],
    riskLevel: "medium",
    rationale: "开启后投稿页新增发起入口与服务页浏览入口；竞选内容、投票明细与发起人 QQ 私聊均接入 tenant 数据。",
  },
  {
    id: "aggregateLogin",
    name: "campux-plugin-aggregate-login",
    version: "1.0.0",
    description: "聚合登录：绑定第三方平台身份后，用 QQ/微信/支付宝等直接登录，不自动建号",
    required: ["config:read", "db:read", "db:write", "user:data", "http:route"],
    riskLevel: "medium",
    rationale: "把第三方社交 UID 建立对本地账号的绑定，并用其匹配登录；凭证(appid/appkey)属租户配置，需限制访问。",
  },
  {
    id: "broadcast",
    name: "campux-plugin-broadcast",
    version: "1.0.0",
    description: "广播通知：投稿页发起有时效的校园通知，广播员可手动标记已广播，管理员可下架",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后投稿页新增发起入口与服务页管理入口；通知内容、广播计数与作者头像均接入租户与用户数据。",
  },
  {
    id: "feedback",
    name: "campux-plugin-feedback",
    version: "1.0.0",
    description: "意见反馈：投稿页顶部入口，提交后通知审核群",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后用户可提交文字意见并通知审核群；需读写插件配置，并关联投稿人身份与租户数据。",
  },
  {
    id: "botAlert",
    name: "campux-plugin-bot-alert",
    version: "1.0.0",
    description: "Bot 异常通知：登录态失效自动刷新失败时邮件通知管理员",
    required: ["config:read", "db:read", "db:write", "tenant:data"],
    riskLevel: "medium",
    rationale: "开启后检测到 QZone 登录态失效且自动刷新失败时，向配置的邮箱发送通知；需读写插件配置与租户数据。",
  },
  {
    id: "graduation",
    name: "campux-plugin-graduation",
    version: "1.0.0",
    description: "毕业去向：投稿页填写届/级与学历，提交毕业去向，审核通过后进入服务页四视图统计",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后投稿页与服务页新增毕业去向入口；毕业信息（届/级/学历/去向）与作者 QQ 关联，仅供审核员统计查阅。",
  },
  {
    id: "todayInHistory",
    name: "campux-plugin-today-in-history",
    version: "1.0.0",
    description: "那年今日：投稿页胶囊展示历史上同一月同一日的已发布稿件，按年份倒序分组",
    required: ["config:read", "db:read", "tenant:data", "user:data"],
    riskLevel: "low",
    rationale: "开启后投稿页新增那年今日入口，仅读取已发布稿件并按年月日筛选，不写入任何数据。",
  },
  {
    id: "heatBoard",
    name: "campux-plugin-heat-board",
    version: "1.0.0",
    description: "热度榜：服务页展示稿件热度排行与话题热度排行，投稿可添加话题",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后服务页新增热榜入口，投稿页可选话题；热度读取已发布稿件与话题关联，话题写入 tenant:data。",
  },
  {
    id: "webComments",
    name: "campux-plugin-web-comments",
    version: "1.0.0",
    description: "网页评论：已发布稿件卡片出现网页评论区，可选将网页评论单向同步到 QQ 空间",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后用户可在网页发表评论与回复，并读写评论数据；开启同步时会代表墙号在 QQ 空间发表/回复/删除评论，属于对外可见的写操作。",
  },
  {
    id: "commentManagement",
    name: "campux-plugin-comment-management",
    version: "1.0.0",
    description: "评论管理：网页端通过墙号删除已发布稿件在 QQ 空间的评论，可选允许用户删除自己稿件下的评论",
    required: ["config:read", "db:read", "db:write", "tenant:data", "user:data"],
    riskLevel: "medium",
    rationale: "开启后代表墙号调用 QZone 评论删除接口，属于对外可见的不可逆操作；用户侧删除受独立开关限制且仅限本人稿件。",
  },
  {
    id: "guestSubmission",
    name: "campux-plugin-guest-submission",
    version: "1.0.0",
    description: "游客投稿：允许访客用 QQ 号、用户名和密码自助注册并登录投稿",
    required: ["config:read", "db:read", "db:write", "user:data", "tenant:data"],
    riskLevel: "medium",
    rationale: "开放注册会创建 user:data 账号并加入本墙；注册入口受本开关与站点域名双重限制，关闭后不再接受新账号。",
  },
  {
    id: "lingling",
    name: "campux-plugin-lingling",
    version: "1.0.0",
    description: "吉祥萌宠：服务页展示宠物与成长值，侧边栏/页头展示 Live2D 小狗",
    required: ["config:read", "db:read", "tenant:data"],
    riskLevel: "low",
    rationale: "开启后服务页新增吉祥萌宠入口与 Live2D 小狗；成长值仅由已发布稿件、互动指标与运行天数等租户统计数据计算，不写入任何数据。",
  },
];

export const PRESET_NAME_BY_ID: Record<PresetPluginId, string> = Object.fromEntries(
  PRESET_PLUGINS.map((entry) => [entry.id, entry.name])
) as Record<PresetPluginId, string>;

export const PRESET_ID_BY_NAME: Record<string, PresetPluginId> = Object.fromEntries(
  PRESET_PLUGINS.map((entry) => [entry.name, entry.id])
);
