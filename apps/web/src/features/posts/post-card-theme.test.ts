import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DARK_META_MUTED, DARK_META_STRONG, LIGHT_META_MUTED, LIGHT_META_STRONG, postCardMetaColors, postCardTextColor } from "./post-card-colors";

const source = readFileSync(new URL("./PostsPage.tsx", import.meta.url), "utf8");
const styles = readFileSync(new URL("../../styles.css", import.meta.url), "utf8");

describe("post card custom colors in dark mode", () => {
  test("marks every author-colored card surface for a dark-mode override", () => {
    const customBackgroundUses = source.match(/style=\{cardBg \?/g) ?? [];
    const themedSurfaceUses = source.match(/post-themed-surface/g) ?? [];

    expect(customBackgroundUses.length).toBeGreaterThan(0);
    expect(themedSurfaceUses).toHaveLength(customBackgroundUses.length);
    expect(styles).toMatch(/\.dark \.post-themed-surface\s*\{[^}]*background:/s);
    expect(styles).toMatch(/\.dark \.post-themed-surface\s*\{[^}]*!important/s);
  });

  test("marks custom post text so its light-mode color cannot reduce dark-mode contrast", () => {
    const customTextUses = source.match(/style=\{textColor \?/g) ?? [];
    const themedTextUses = source.match(/post-themed-text/g) ?? [];

    expect(customTextUses.length).toBeGreaterThan(0);
    expect(themedTextUses).toHaveLength(customTextUses.length);
    expect(styles).toMatch(/\.dark \.post-themed-text\s*\{[^}]*color:/s);
    expect(styles).toMatch(/\.dark \.post-themed-text\s*\{[^}]*!important/s);
  });

  test("uses contrast-aware CSS variables for card metadata on custom backgrounds", () => {
    expect(styles).toMatch(/\.post-card-custom-surface \.post-card-meta-strong\s*\{[^}]*var\(--post-meta-strong/s);
    expect(styles).toMatch(/\.post-card-custom-surface \.post-card-meta-muted\s*\{[^}]*var\(--post-meta-muted/s);
    expect(source).toMatch(/postCardSurfaceStyle\(post\.bgColor, bgColorPresets\)/);
  });
});

describe("post card metadata colors", () => {
  const presets = (hex: string) => [{ value: "custom", label: "custom", hex }];

  test("picks dark metadata on a mid-gray background", () => {
    const meta = postCardMetaColors("custom", presets("#aaaaaa"));
    expect(meta?.strong).toBe(DARK_META_STRONG);
    expect(meta?.muted).toBe(DARK_META_MUTED);
  });

  test("picks light metadata on a dark background", () => {
    const meta = postCardMetaColors("custom", presets("#111111"));
    expect(meta?.strong).toBe(LIGHT_META_STRONG);
    expect(meta?.muted).toBe(LIGHT_META_MUTED);
  });

  test("rejects light text that fails any gradient stop", () => {
    expect(postCardTextColor("faded", presets("#B1B1B1"), "pink", [])).toBeUndefined();
  });
});
