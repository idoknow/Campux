import { describe, expect, test } from "bun:test";
import {
  AUTO_MODERATION_ACTION_LABELS,
  AUTO_MODERATION_OUTCOME_LABELS,
  POST_REVIEW_ACTION_LABELS,
  POST_REVIEW_ANALYSIS_STATUS_LABELS,
  POST_REVIEW_RISK_LABELS,
  autoModerationRuleLabel,
  localizeAutoModerationExplanation,
  localizePostReviewTerm,
} from "./ai-review-labels";

describe("ai review labels", () => {
  test("面向审核员的枚举值全部是中文", () => {
    for (const label of [
      ...Object.values(POST_REVIEW_RISK_LABELS),
      ...Object.values(POST_REVIEW_ACTION_LABELS),
      ...Object.values(POST_REVIEW_ANALYSIS_STATUS_LABELS),
      ...Object.values(AUTO_MODERATION_ACTION_LABELS),
      ...Object.values(AUTO_MODERATION_OUTCOME_LABELS),
    ]) {
      expect(label).toMatch(/[\u3400-\u9fff]/u);
      expect(label).not.toMatch(/^[A-Za-z_]+$/);
    }
  });

  test("规则 id 显示为中文名称，未知规则退回原 id", () => {
    expect(autoModerationRuleLabel("policy.enabled")).toBe("自动审核开关");
    expect(autoModerationRuleLabel("custom_rule")).toBe("custom_rule");
  });

  test("常见英文类别与敏感信息类型翻成中文，中文自定义值不动", () => {
    expect(localizePostReviewTerm("privacy")).toBe("隐私");
    expect(localizePostReviewTerm("campus_news")).toBe("校园资讯");
    expect(localizePostReviewTerm("phone")).toBe("手机号");
    expect(localizePostReviewTerm("表白")).toBe("表白");
    expect(localizePostReviewTerm("unknown_term")).toBe("unknown_term");
  });

  test("原型链上的键不会被当成已知词", () => {
    expect(localizePostReviewTerm("__proto__")).toBe("__proto__");
    expect(localizePostReviewTerm("constructor")).toBe("constructor");
    expect(localizePostReviewTerm("toString")).toBe("toString");
    expect(autoModerationRuleLabel("__proto__")).toBe("__proto__");
    expect(autoModerationRuleLabel("constructor")).toBe("constructor");
    expect(localizeAutoModerationExplanation("__proto__")).toBe("__proto__");
    expect(localizeAutoModerationExplanation("constructor")).toBe("constructor");
  });

  test("历史记录里的英文规则说明在读取时翻回中文", () => {
    expect(localizeAutoModerationExplanation("Automatic moderation is enabled.")).toBe("自动审核已开启。");
    expect(localizeAutoModerationExplanation("Risk level is low.")).toBe("风险等级为低风险。");
    expect(localizeAutoModerationExplanation("自动审核已开启。")).toBe("自动审核已开启。");
  });
});
