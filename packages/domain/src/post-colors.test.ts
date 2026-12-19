import { describe, expect, test } from "bun:test";
import { POST_META_DARK, POST_META_LIGHT, postCardMetaColors, resolvePostBgCss, resolvePostTextCss, resolveReadablePostTextColor } from "./post-colors";

const presets = [
  { value: "warm", hex: "#F97316" },
  { value: "cream", hex: "#FDE68A" },
];

describe("resolvePostBgCss", () => {
  test("resolves legacy semantic names", () => {
    expect(resolvePostBgCss("pink")).toContain("linear-gradient");
    expect(resolvePostBgCss("white")).toBe("#FFFFFF");
  });

  test("resolves tenant presets to their hex", () => {
    expect(resolvePostBgCss("warm", presets)).toBe("#F97316");
  });

  test("returns undefined for unknown or malformed values", () => {
    expect(resolvePostBgCss("unknown", presets)).toBeUndefined();
    expect(resolvePostBgCss("pink; background:url(x)", presets)).toBeUndefined();
    expect(resolvePostBgCss("constructor", presets)).toBeUndefined();
    expect(resolvePostBgCss(null, presets)).toBeUndefined();
  });

  test("rejects non-hex preset payloads", () => {
    expect(resolvePostBgCss("bad", [{ value: "bad", hex: "url(x)" }])).toBeUndefined();
  });
});

describe("resolvePostTextCss", () => {
  test("resolves legacy names and tenant presets", () => {
    expect(resolvePostTextCss("dark_red")).toBe("#8B0000");
    expect(resolvePostTextCss("cream", presets)).toBe("#FDE68A");
  });

  test("returns undefined for unknown values", () => {
    expect(resolvePostTextCss("cream")).toBeUndefined();
    expect(resolvePostTextCss("toString", presets)).toBeUndefined();
  });

  test("tenant presets take precedence over legacy names", () => {
    expect(resolvePostTextCss("black", [{ value: "black", hex: "#000000" }])).toBe("#000000");
    expect(resolvePostBgCss("white", [{ value: "white", hex: "#F5F5F5" }])).toBe("#F5F5F5");
    expect(resolvePostBgCss("pink", [{ value: "pink", hex: "#FF0000" }])).toBe("#FF0000");
  });
});

describe("readable post colors", () => {
  const gray = (hex: string) => [{ value: "gray", hex }];

  test("rejects mid-gray text on white (below WCAG AA)", () => {
    expect(resolveReadablePostTextColor("faded", gray("#999999"), null, [])).toBeUndefined();
  });

  test("falls back to white for dark text on a medium-dark background", () => {
    expect(resolveReadablePostTextColor("black", [], "gray", gray("#555555"))).toBe("#FFFFFF");
  });

  test("applies the same fallback across a legacy gradient's worst stop", () => {
    expect(resolveReadablePostTextColor("faded", gray("#B1B1B1"), "pink", [])).toBeUndefined();
  });

  test("picks light metadata for #555555 and dark metadata for mid-gray", () => {
    expect(postCardMetaColors("gray", gray("#555555"))).toEqual({ strong: POST_META_LIGHT.strong, muted: POST_META_LIGHT.muted });
    expect(postCardMetaColors("gray", gray("#aaaaaa"))).toEqual({ strong: POST_META_DARK.strong, muted: POST_META_DARK.muted });
  });
});
