import { describe, expect, it } from "bun:test";
import { patchMetadataSchema } from "./metadata";

/**
 * 只验证 patchMetadataSchema 的 refine 语义（纯 zod 校验，不需要数据库）：
 * 「开启游客投稿并切换」必须与 operateMode=manual 绑定，避免单独发标志
 * 也触发插件开启/409 跳过。
 */
const baseBody = {
  tenantName: "测试墙",
};

describe("patchMetadataSchema refine（enableGuestSubmissionOnManual）", () => {
  it("accepts the flag together with operateMode=manual", () => {
    const result = patchMetadataSchema.safeParse({
      ...baseBody,
      operateMode: "manual",
      enableGuestSubmissionOnManual: true,
    });
    expect(result.success).toBe(true);
  });

  it("rejects the flag without operateMode", () => {
    const result = patchMetadataSchema.safeParse({
      ...baseBody,
      enableGuestSubmissionOnManual: true,
    });
    expect(result.success).toBe(false);
  });

  it("rejects the flag paired with operateMode=bot", () => {
    const result = patchMetadataSchema.safeParse({
      ...baseBody,
      operateMode: "bot",
      enableGuestSubmissionOnManual: true,
    });
    expect(result.success).toBe(false);
  });

  it("accepts operateMode=manual without the flag", () => {
    const result = patchMetadataSchema.safeParse({
      ...baseBody,
      operateMode: "manual",
    });
    expect(result.success).toBe(true);
  });
});
