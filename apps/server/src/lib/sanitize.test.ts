import { describe, expect, test } from "bun:test";
import { postFontDefault } from "@campux/domain";
import { detectPostInjection, validateBgColor, validateFont, validateTextColor } from "./sanitize";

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
});
