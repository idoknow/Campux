import { describe, expect, test } from "bun:test";
import { postFontDefault } from "@campux/domain";
import { detectPostInjection, sanitizeTextForStorage, validateBgColor, validateFont, validateTextColor } from "./sanitize";

describe("validateFont", () => {
  test("accepts empty and default font values", () => {
    expect(validateFont(undefined)).toBe(true);
    expect(validateFont(null)).toBe(true);
    expect(validateFont("")).toBe(true);
    expect(validateFont(postFontDefault)).toBe(true);
  });

  test("rejects unknown font values", () => {
    expect(validateFont("Comic Sans MS")).toBe(false);
  });
});

describe("color preset validation", () => {
  test("still accepts legacy semantic color names", () => {
    expect(validateBgColor("pink")).toBe(true);
    expect(validateBgColor("white")).toBe(true);
    expect(validateTextColor("dark_red")).toBe(true);
    expect(validateTextColor("black")).toBe(true);
  });

  test("accepts values from the tenant's configured presets", () => {
    expect(validateBgColor("warm", ["warm", "rose"])).toBe(true);
    expect(validateTextColor("cream", ["white", "cream"])).toBe(true);
  });

  test("rejects preset values that are not configured for this tenant", () => {
    expect(validateBgColor("warm")).toBe(false);
    expect(validateTextColor("cream")).toBe(false);
    expect(validateBgColor("url(javascript:alert(1))", ["warm"])).toBe(false);
    expect(validateBgColor("constructor")).toBe(false);
  });
});

describe("detectPostInjection only checks post text", () => {
  test("does not treat style fields as injection", () => {
    expect(detectPostInjection({ text: "正常投稿" })).toEqual({ detected: false });
  });

  test("still flags text injection", () => {
    expect(detectPostInjection({ text: "<script>alert(1)</script>" }).detected).toBe(true);
  });

  test("allows Markdown inline code, code blocks and autolinks", () => {
    expect(detectPostInjection({ text: "网页投稿：`zhs.campux.top`" })).toEqual({ detected: false });
    expect(detectPostInjection({ text: "示例：`<div>hello</div>` 和 `url(x)`" })).toEqual({ detected: false });
    expect(detectPostInjection({ text: "```html\n<script>alert(1)</script>\n```" })).toEqual({ detected: false });
    expect(detectPostInjection({ text: "~~~\n[CQ:at,qq=1]\n~~~" })).toEqual({ detected: false });
    expect(detectPostInjection({ text: "访问 <https://zhs.campux.top>" })).toEqual({ detected: false });
    expect(detectPostInjection({ text: "访问 <https://example.com/url(x)> 和 <mailto:a@b.com>" })).toEqual({ detected: false });
  });

  test("still flags injection outside Markdown code regions", () => {
    expect(detectPostInjection({ text: "正文 <img src=x onerror=alert(1)>" }).detected).toBe(true);
    expect(detectPostInjection({ text: "[点我](javascript:alert(1))" }).detected).toBe(true);
    expect(detectPostInjection({ text: "普通文本 [CQ:at,qq=1]" }).detected).toBe(true);
    expect(detectPostInjection({ text: "[CQ:at,qq=all](https://example.test)" })).toMatchObject({ detected: true, type: "cq_code" });
    expect(detectPostInjection({ text: "[点我](https://example.com/url(x))" })).toMatchObject({ detected: true, type: "css_injection" });
    expect(detectPostInjection({ text: "[x](https://ok.com \"javascript:alert(1)\")" }).detected).toBe(true);
  });

  test("is not bypassed by malformed Markdown constructs", () => {
    expect(detectPostInjection({ text: "```\r\nsafe\r\n```\r\n<img src=x onerror=alert(1)>" }).detected).toBe(true);
    expect(detectPostInjection({ text: "`a\n\n<img src=x onerror=alert(1)>\n\nb`" }).detected).toBe(true);
    expect(detectPostInjection({ text: "\\`<img src=x onerror=alert(1)>\\`" }).detected).toBe(true);
    expect(detectPostInjection({ text: "<https://example.test/<script>alert(1)</script>" }).detected).toBe(true);
  });
});

describe("sanitizeTextForStorage", () => {
  test("preserves Markdown code contents", () => {
    const text = "Use `<b>x</b>` here\n\n```\n[CQ:at,qq=1] javascript:alert(1)\n```";
    expect(sanitizeTextForStorage(text)).toBe(text);
  });

  test("still sanitizes text outside Markdown code", () => {
    expect(sanitizeTextForStorage("正文 <b>x</b> [CQ:at,qq=1] javascript:alert(1) `安全`"))
      .toBe("正文 x &#91;CQ:at,qq=1] alert(1) `安全`");
  });
});
