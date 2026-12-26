import { URL } from "node:url";
import { marked } from "marked";
import { FONT_OPTIONS, isDefaultFont, isLegacyPostBgColor, isLegacyPostTextColor } from "@campux/domain";
import { prisma } from "./prisma";

// ── 允许的字体名称 ────────────────────────────────────
const ALLOWED_FONTS = new Set<string>([
  ...FONT_OPTIONS.filter((font) => !isDefaultFont(font.value)).map((font) => font.value),
]);

// ── 注入检测正则 ──────────────────────────────────────

/** HTML 标签检测 */
const HTML_TAG_RE = /<[a-z][\s\S]*?>/i;

/** 内联 CSS 注入检测：url(), @import, expression(), javascript: */
const CSS_INJECTION_RE = /url\s*\(|@import|expression\s*\(|javascript\s*:/i;

/** QQ/OneBot CQ 码检测：如 [CQ:at,qq=123]、[CQ:image,file=...] */
const CQ_CODE_RE = /\[CQ:[a-z]+,/i;

/** javascript: 伪协议链接 */
const JAVASCRIPT_PROTOCOL_RE = /javascript\s*:/i;

/** data: URI 检测 */
const DATA_URI_RE = /^data:/i;

// ── SSRF 黑名单 ───────────────────────────────────────

/** 私有 / 内网 IP 前缀（IPv4） */
const PRIVATE_IP_PREFIXES = [
  "127.",
  "10.",
  "172.16.",
  "172.17.",
  "172.18.",
  "172.19.",
  "172.20.",
  "172.21.",
  "172.22.",
  "172.23.",
  "172.24.",
  "172.25.",
  "172.26.",
  "172.27.",
  "172.28.",
  "172.29.",
  "172.30.",
  "172.31.",
  "192.168.",
  "0.",
  "169.254.",
  "100.64.",
  "100.65.",
  "100.66.",
  "100.67.",
  "100.68.",
  "100.69.",
  "100.70.",
  "100.71.",
  "100.72.",
  "100.73.",
  "100.74.",
  "100.75.",
  "100.76.",
  "100.77.",
  "100.78.",
  "100.79.",
  "100.80.",
  "100.81.",
  "100.82.",
  "100.83.",
  "100.84.",
  "100.85.",
  "100.86.",
  "100.87.",
  "100.88.",
  "100.89.",
  "100.90.",
  "100.91.",
  "100.92.",
  "100.93.",
  "100.94.",
  "100.95.",
  "100.96.",
  "100.97.",
  "100.98.",
  "100.99.",
  "100.100.",
  "100.101.",
  "100.102.",
  "100.103.",
  "100.104.",
  "100.105.",
  "100.106.",
  "100.107.",
  "100.108.",
  "100.109.",
  "100.110.",
  "100.111.",
  "100.112.",
  "100.113.",
  "100.114.",
  "100.115.",
  "100.116.",
  "100.117.",
  "100.118.",
  "100.119.",
  "100.120.",
  "100.121.",
  "100.122.",
  "100.123.",
  "100.124.",
  "100.125.",
  "100.126.",
  "100.127.",
  "198.18.",
  "198.19.",
];

const PRIVATE_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "[::1]",
]);

const PRIVATE_HOSTNAME_SUFFIXES = [
  ".local",
  ".internal",
  ".lan",
  ".localhost",
];

// ── 注入检测类型 ──────────────────────────────────────

export type InjectionType =
  | "html_tag"
  | "css_injection"
  | "cq_code"
  | "javascript_protocol";

export type InjectionResult = {
  detected: true;
  type: InjectionType;
  reason: string;
} | { detected: false };

type MarkdownTokenLike = {
  type?: unknown;
  raw?: unknown;
  text?: unknown;
  href?: unknown;
  title?: unknown;
  tokens?: unknown;
  items?: unknown;
  header?: unknown;
  rows?: unknown;
};

/** 受信任的 HTTP(S)/mailto 自动链接，包括其标签文本，可豁免注入检测。 */
function isExemptAutolink(token: MarkdownTokenLike): boolean {
  if (token.type !== "link" || typeof token.raw !== "string" || typeof token.href !== "string") return false;
  if (!/^(?:https?:\/\/|mailto:)/i.test(token.href)) return false;
  return /^<(?:https?:\/\/|mailto:)[^\s<>]+>$/i.test(token.raw)
    || /^<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>$/i.test(token.raw)
    || /^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(token.raw);
}

/** 递归收集 Markdown token 中代码区之外的文本与链接目标。 */
function collectTokenText(value: unknown, parts: string[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const token = item as MarkdownTokenLike;
    if (token.type === "code" || token.type === "codespan") continue;
    if (token.type === "link") {
      if (isExemptAutolink(token)) continue;
      if (typeof token.href === "string") parts.push(token.href);
      if (typeof token.title === "string") parts.push(token.title);
      // 保留链接标签的方括号，避免 [CQ:...] 被拆掉括号后逃过 CQ 码检测
      const labelParts: string[] = [];
      collectTokenText(token.tokens, labelParts);
      if (labelParts.length > 0) parts.push(`[${labelParts.join("")}]`);
      continue;
    }
    if (typeof token.href === "string") parts.push(token.href);
    if (typeof token.title === "string") parts.push(token.title);
    if (Array.isArray(token.tokens)) {
      collectTokenText(token.tokens, parts);
    } else if (typeof token.text === "string") {
      parts.push(token.text);
    }
    if (Array.isArray(token.items)) collectTokenText(token.items, parts);
    if (Array.isArray(token.header)) collectTokenText(token.header, parts);
    if (Array.isArray(token.rows)) {
      for (const row of token.rows) collectTokenText(row, parts);
    }
  }
}

/**
 * 使用 marked 的词法分析取出代码区之外的可检查文本。
 * 代码块与内联代码只会作为转义后的文本展示，不参与 HTML、CSS、CQ 码和 JS 协议检测；
 * 原始 HTML、链接目标等非代码内容仍会被保留并检查。
 * 直接复用渲染器同款解析器，避免自行扫描 Markdown 边界时与渲染结果不一致。
 */
function collectInspectableMarkdownText(text: string): string {
  const parts: string[] = [];
  collectTokenText(marked.lexer(text), parts);
  return parts.join("\n");
}

/**
 * 检测投稿文本中的各类注入。
 * 任一匹配即返回对应的 InjectionType 与原因描述。
 * Markdown 代码区与自动链接会先被排除，避免正常 Markdown 内容被误判为注入。
 */
export function detectTextInjection(text: string): InjectionResult {
  const checked = collectInspectableMarkdownText(text);
  if (HTML_TAG_RE.test(checked)) {
    return { detected: true, type: "html_tag", reason: "投稿内容包含 HTML 标签" };
  }
  if (CSS_INJECTION_RE.test(checked)) {
    return { detected: true, type: "css_injection", reason: "投稿内容包含 CSS 注入" };
  }
  if (CQ_CODE_RE.test(checked)) {
    return { detected: true, type: "cq_code", reason: "投稿内容包含 CQ 码" };
  }
  if (JAVASCRIPT_PROTOCOL_RE.test(checked)) {
    return { detected: true, type: "javascript_protocol", reason: "投稿内容包含 JavaScript 伪协议" };
  }
  return { detected: false };
}

/**
 * 检测颜色值是否安全：只允许旧版语义名称，或调用方传入的租户预设 value 列表。
 */
export function validateBgColor(
  value: string | null | undefined,
  allowedPresetValues: readonly string[] = [],
): boolean {
  if (!value) return true;
  return isLegacyPostBgColor(value) || allowedPresetValues.includes(value);
}

export function validateTextColor(
  value: string | null | undefined,
  allowedPresetValues: readonly string[] = [],
): boolean {
  if (!value) return true;
  return isLegacyPostTextColor(value) || allowedPresetValues.includes(value);
}

export function validateFont(value: string | null | undefined): boolean {
  if (isDefaultFont(value)) return true;
  return typeof value === "string" && ALLOWED_FONTS.has(value);
}

/**
 * 检测单条 URL 是否存在 SSRF 风险。
 * 仅允许 http/https，禁止内网地址。
 */
export function validateUrlForFetch(url: string): { valid: true } | { valid: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, reason: "URL 格式无效" };
  }

  // 仅允许 http / https
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, reason: "仅允许 http/https 协议" };
  }

  // 检查主机名黑名单
  const hostname = parsed.hostname.toLowerCase();

  if (PRIVATE_HOSTNAMES.has(hostname)) {
    return { valid: false, reason: "不允许访问内网地址" };
  }

  for (const suffix of PRIVATE_HOSTNAME_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      return { valid: false, reason: "不允许访问内网地址" };
    }
  }

  // 检查 IP 黑名单
  if (PRIVATE_IP_PREFIXES.some((prefix) => hostname.startsWith(prefix))) {
    return { valid: false, reason: "不允许访问内网地址" };
  }

  return { valid: true };
}

/**
 * 对 SSRF 检测的完整 URL 列表进行检查。
 * 返回所有非法 URL 的列表。
 */
export function validateRemoteGifUrls(urls: string[]): { valid: true } | { valid: false; invalidUrls: string[]; reason: string } {
  const invalidUrls: string[] = [];

  for (const url of urls) {
    const result = validateUrlForFetch(url);
    if (!result.valid) {
      invalidUrls.push(url);
    }
  }

  if (invalidUrls.length > 0) {
    return {
      valid: false,
      invalidUrls,
      reason: `以下 URL 不允许访问：${invalidUrls.join(", ")}`,
    };
  }

  return { valid: true };
}

/**
 * 检测投稿正文是否存在注入风险。
 * 颜色/字体等样式字段由 validateBgColor / validateTextColor / validateFont 在投稿路由按
 * 本墙预设白名单单独校验（非法返回 400），这里只检测正文，避免将来调用方再次把预设值当注入封号。
 */
export function detectPostInjection(fields: {
  text: string;
}): InjectionResult {
  // 检查文本注入
  return detectTextInjection(fields.text);
}

/**
 * 对文本进行安全清理（用于显示时去除不安全内容）。
 * - 移除 HTML 标签
 * - 转义 CQ 码（QQ 消息注入防护）
 */
export function sanitizeTextForDisplay(text: string): string {
  return text
    // 移除 HTML 标签
    .replace(/<[a-z][\s\S]*?>/gi, "")
    // 转义 CQ 码：将 [ 和 ] 替换为全角字符，防止 OneBot 解析
    .replace(/\[CQ:/gi, "［CQ:")
    .replace(/\](?!\s|$|\.|,|!|\?|;|:)/g, "］"); // 保守处理
}

/**
 * 对文本进行安全清理，用于存储（去除注入内容但保留正文）。
 * - 移除 HTML 标签
 * - 保留 Markdown 代码块与内联代码（渲染层负责转义）
 * - 转义 CQ 码
 * - 移除 javascript: 伪协议
 * 所有替换只在 Markdown 代码区之外进行，避免破坏代码示例。
 */
export function sanitizeTextForStorage(text: string): string {
  const codeRaws: string[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    if ((token.type === "code" || token.type === "codespan") && typeof token.raw === "string") {
      codeRaws.push(token.raw);
    }
  });

  const transform = (segment: string) => segment
    // 移除 HTML 标签（同时处理闭标签）
    .replace(/<\/?[a-z][^>]*>/gi, "")
    // 转义 CQ 码
    .replace(/\[CQ:/gi, "&#91;CQ:")
    // 移除 javascript: 伪协议
    .replace(/javascript\s*:/gi, "");

  // marked 的词法 token 按文档顺序给出 raw，且 raw 是输入文本中的连续切片；
  // 这里按顺序定位代码区，只对代码区之外的片段做清理。
  let result = "";
  let cursor = 0;
  for (const raw of codeRaws) {
    if (!raw) continue;
    const index = text.indexOf(raw, cursor);
    if (index < 0) continue;
    result += transform(text.slice(cursor, index)) + raw;
    cursor = index + raw.length;
  }
  return result + transform(text.slice(cursor));
}

/**
 * 移除 Unicode 格式控制字符（Cf 类别），包括零宽空格、零宽连字、
 * 零宽非连字、字节顺序标记等不可见字符。
 * 使用 Unicode property escape `\p{Cf}` 覆盖整个类别，避免硬编码码点列表。
 */
export function stripZeroWidthChars(text: string): string {
  return text.replace(/\p{Cf}/gu, "");
}

// ── 自动封禁 ──────────────────────────────────────────

const BAN_DURATION_MS = 24 * 60 * 60 * 1000; // 1 天

/**
 * 封禁账号：为该用户所有已加入的校园墙创建封禁记录。
 * 这确保用户在所有校园墙内都无法操作（全局封禁账号）。
 */
export async function createAutoBan({
  tenantId,
  userId,
  operatorId,
  reason,
  onBan,
}: {
  tenantId: string;
  userId: string;
  operatorId?: string;
  reason: string;
  onBan?: (userId: string, allTenantIds: string[], endsAt: Date) => Promise<void>;
}): Promise<void> {
  const endsAt = new Date(Date.now() + BAN_DURATION_MS);

  // 查出该用户所有已加入的校园墙
  const memberships = await prisma.tenantMembership.findMany({
    where: { userId },
    select: { tenantId: true },
  });

  const allTenantIds = [
    ...new Set([tenantId, ...memberships.map((m) => m.tenantId)]),
  ];

  // 为每个校园墙创建封禁记录
  await prisma.banRecord.createMany({
    data: allTenantIds.map((tid) => ({
      tenantId: tid,
      userId,
      operatorId: operatorId ?? null,
      comment: `自动封禁（24小时）：${reason}`,
      endsAt,
    })),
  });

  // 封禁后回调（用于发送通知等）
  if (onBan) {
    await onBan(userId, allTenantIds, endsAt).catch(() => undefined);
  }
}
