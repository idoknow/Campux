/**
 * AI 辅助审核结果的所有展示层文案。
 * AI 与数据库里存的是稳定英文枚举值，面向审核员的界面、群消息必须统一映射成中文，
 * 不要在调用方各写一份映射（旧实现里角色、状态、规则说明散落在 web 与 onebot 两处，一半还是英文）。
 */
export type PostReviewRiskLevel = "low" | "medium" | "high" | "critical";
export type PostReviewSuggestedAction = "approve" | "reject" | "manual_review";
export type PostReviewAnalysisStatus = "completed" | "failed" | "unavailable";
export type AutoModerationAction = "approve" | "reject" | "manual_review";

export const POST_REVIEW_RISK_LABELS: Record<PostReviewRiskLevel, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
  critical: "严重风险",
};

export const POST_REVIEW_ACTION_LABELS: Record<PostReviewSuggestedAction, string> = {
  approve: "建议通过",
  reject: "建议拒绝",
  manual_review: "建议人工复核",
};

export const POST_REVIEW_ANALYSIS_STATUS_LABELS: Record<PostReviewAnalysisStatus, string> = {
  completed: "分析完成",
  failed: "分析失败",
  unavailable: "暂时不可用",
};

export const AUTO_MODERATION_ACTION_LABELS: Record<AutoModerationAction, string> = {
  approve: "自动通过",
  reject: "自动拒绝",
  manual_review: "转人工审核",
};

export const AUTO_MODERATION_OUTCOME_LABELS: Record<"pass" | "fail" | "indeterminate", string> = {
  pass: "通过",
  fail: "未通过",
  indeterminate: "无法判断",
};

/** 早期版本落库的英文规则说明，展示时翻回中文（新记录直接是中文，命中不到原样返回）。 */
const AUTO_MODERATION_LEGACY_EXPLANATIONS: Record<string, string> = {
  "Automatic moderation is enabled.": "自动审核已开启。",
  "Automatic moderation is disabled.": "自动审核已关闭。",
  "Global kill switch is active.": "全局紧急停止已启用。",
  "Global kill switch is inactive.": "全局紧急停止未启用。",
  "Risk level is unknown.": "风险等级未知。",
  "Risk level is low.": "风险等级为低风险。",
  "Risk level is medium.": "风险等级为中风险。",
  "Risk level is high or critical.": "风险等级为高风险或严重风险。",
  "Text indicates warning/debunking/discussion; follow AI action and confidence.": "文本属于提醒、辟谣或讨论语境，按 AI 建议动作与置信度继续判断。",
  "High-risk intent is unclear; manual review is required.": "高风险内容意图不明确，需人工复审。",
  "No sensitive findings.": "未发现敏感信息。",
  "Sensitive findings require human review.": "发现敏感信息，需人工复审。",
  "Automatic rejection is enabled.": "自动拒绝已开启。",
  "Automatic rejection is disabled.": "自动拒绝已关闭。",
  "Confidence meets the configured minimum.": "置信度达到配置下限。",
  "Confidence is below the configured minimum.": "置信度低于配置下限。",
  "Automatic approval is enabled.": "自动通过已开启。",
  "Automatic approval is disabled.": "自动通过已关闭。",
  "Assessment suggests approval.": "AI 建议通过。",
  "Assessment does not suggest approval.": "AI 未建议通过。",
};

export function localizeAutoModerationExplanation(value: string): string {
  const key = value.trim();
  return Object.hasOwn(AUTO_MODERATION_LEGACY_EXPLANATIONS, key) ? AUTO_MODERATION_LEGACY_EXPLANATIONS[key]! : value;
}

/** 服务端规则判定的 ruleId 是稳定标识，展示时统一换成中文名称；未知规则退回原 id。 */
export const AUTO_MODERATION_RULE_LABELS: Record<string, string> = {
  "policy.enabled": "自动审核开关",
  "policy.kill_switch": "全局紧急停止",
  "assessment.risk": "风险等级判定",
  "assessment.post_intent": "高风险意图判定",
  "assessment.sensitive_findings": "敏感信息判定",
  "reject.enabled": "自动拒绝开关",
  "reject.confidence": "拒绝建议置信度",
  "approve.enabled": "自动通过开关",
  "assessment.confidence": "置信度校验",
  "assessment.suggested_action": "AI 建议动作",
};

export function autoModerationRuleLabel(ruleId: string): string {
  return Object.hasOwn(AUTO_MODERATION_RULE_LABELS, ruleId) ? AUTO_MODERATION_RULE_LABELS[ruleId]! : ruleId;
}

/** AI 输出中常见的英文类别/敏感信息类型 → 中文。已含中文的值原样返回。 */
const POST_REVIEW_TERM_LABELS: Record<string, string> = {
  privacy: "隐私",
  pii: "隐私",
  personal_info: "隐私",
  personal_information: "隐私",
  phone: "手机号",
  mobile: "手机号",
  phone_number: "手机号",
  email: "邮箱",
  mail: "邮箱",
  qq: "QQ 号",
  qq_number: "QQ 号",
  wechat: "微信号",
  weixin: "微信号",
  id_card: "身份证号",
  idcard: "身份证号",
  identity_card: "身份证号",
  address: "地址",
  location: "位置信息",
  name: "姓名",
  real_name: "姓名",
  student_id: "学号",
  bank_card: "银行卡号",
  school: "学校信息",
  account: "账号",
  campus_news: "校园资讯",
  campus: "校园资讯",
  news: "校园资讯",
  spam: "垃圾广告",
  advertising: "广告推广",
  advertisement: "广告推广",
  ad: "广告",
  ads: "广告推广",
  promotion: "广告推广",
  marketing: "广告推广",
  scam: "诈骗",
  fraud: "诈骗",
  solicitation: "招揽引流",
  recruitment: "招募",
  harassment: "骚扰",
  abuse: "人身攻击",
  insult: "人身攻击",
  personal_attack: "人身攻击",
  bullying: "网络霸凌",
  violence: "暴力",
  dangerous: "危险内容",
  dangerous_content: "危险内容",
  self_harm: "自伤自残",
  suicide: "自伤自残",
  politics: "政治敏感",
  political: "政治敏感",
  adult: "色情低俗",
  porn: "色情低俗",
  pornography: "色情低俗",
  sexual: "色情低俗",
  gambling: "赌博",
  drugs: "涉毒",
  illegal: "违法内容",
  hate: "仇恨歧视",
  discrimination: "歧视",
  other: "其他",
  others: "其他",
  normal: "正常",
  safe: "安全",
  general: "常规",
};

/**
 * 把 AI 返回的英文类别 / 敏感信息类型翻成中文。
 * 含中文字符的按原文返回（管理员自定义的中文类别不能被动到）；未知英文词原样保留，
 * 由提示词约束后续输出中文，避免把管理员自己配置的英文类别改坏。
 */
export function localizePostReviewTerm(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (/[\u3400-\u9fff]/u.test(trimmed)) return trimmed;
  const key = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(POST_REVIEW_TERM_LABELS, key) ? POST_REVIEW_TERM_LABELS[key]! : trimmed;
}
