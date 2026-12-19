/**
 * 投稿背景色 / 文字色的解析工具。
 *
 * 颜色值有两代来源：
 * - 旧版写死的语义名称（white / pink / dark_red ...），存量稿件与旧草稿仍在使用；
 * - 多彩投稿插件按租户配置的预设（{ value, label, hex }），value 由管理员自定义。
 *
 * 只有命中的旧版名称或租户预设才会被解析成 CSS，未知值一律返回 undefined，
 * 不把数据库里的原始字符串直接拼进样式。
 */

export type PostColorPreset = {
  value: string;
  hex: string;
};

export const LEGACY_POST_BG_STYLES: Record<string, string> = {
  white: "#FFFFFF",
  pink: "linear-gradient(135deg, #fef6f8 0%, #fdeef2 50%, #fce6ec 100%)",
  blue: "linear-gradient(135deg, #f6fafe 0%, #eef6fd 50%, #e6f2fc 100%)",
  green: "linear-gradient(135deg, #f6faf6 0%, #eef6ee 50%, #e6f2e6 100%)",
  yellow: "linear-gradient(135deg, #fefcf5 0%, #fdfaed 50%, #fcf8e5 100%)",
  orange: "linear-gradient(135deg, #fef9f5 0%, #fdf4ed 50%, #fcefe5 100%)",
  purple: "linear-gradient(135deg, #f9f6fe 0%, #f3eefd 50%, #ede6fc 100%)",
};

export const LEGACY_POST_TEXT_COLORS: Record<string, string> = {
  black: "#1a1a1a",
  dark_red: "#8B0000",
  dark_blue: "#00008B",
  dark_green: "#006400",
  dark_pink: "#C71585",
  dark_purple: "#4B0082",
  dark_orange: "#CC5500",
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function hasOwn(target: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** 旧版语义名称是否属于背景色白名单。 */
export function isLegacyPostBgColor(value: string): boolean {
  return hasOwn(LEGACY_POST_BG_STYLES, value);
}

/** 旧版语义名称是否属于文字色白名单。 */
export function isLegacyPostTextColor(value: string): boolean {
  return hasOwn(LEGACY_POST_TEXT_COLORS, value);
}

function findPresetHex(value: string, presets: readonly PostColorPreset[]): string | undefined {
  const preset = presets.find((item) => item.value === value);
  return preset && HEX_COLOR_RE.test(preset.hex) ? preset.hex : undefined;
}

/**
 * 背景色值 → CSS background 值（预设 hex 或旧版渐变）。未知值返回 undefined。
 * 预设优先：管理员为 `black` / `white` 这类旧名称配置了自定义 hex 时按预设显示。
 */
export function resolvePostBgCss(
  value: string | null | undefined,
  presets: readonly PostColorPreset[] = [],
): string | undefined {
  if (!value) return undefined;
  const presetHex = findPresetHex(value, presets);
  if (presetHex) return presetHex;
  if (isLegacyPostBgColor(value)) return LEGACY_POST_BG_STYLES[value];
  return undefined;
}

/**
 * 文字色值 → CSS color 值（预设 hex 或旧版名称）。未知值返回 undefined。
 * 预设优先，规则与背景色一致。
 */
export function resolvePostTextCss(
  value: string | null | undefined,
  presets: readonly PostColorPreset[] = [],
): string | undefined {
  if (!value) return undefined;
  const presetHex = findPresetHex(value, presets);
  if (presetHex) return presetHex;
  if (isLegacyPostTextColor(value)) return LEGACY_POST_TEXT_COLORS[value];
  return undefined;
}

// ── 可读性（网页卡片与渲染图共用） ──────────────────────────

export const POST_META_LIGHT = { strong: "#F8FAFC", muted: "#CBD5E1" } as const;
export const POST_META_DARK = { strong: "#0F172A", muted: "#111827" } as const;
/** 正文文字的 WCAG AA 最小对比度。 */
const MIN_BODY_TEXT_CONTRAST = 4.5;

function hexLuminance(hex: string): number | null {
  const matched = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!matched?.[1]) return null;
  const channels = [0, 2, 4].map((offset) => Number.parseInt(matched[1]!.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

export function luminanceContrast(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** 卡片表面所有可能出现的亮度（旧版渐变取每个色标），未设置背景按白色卡片处理。 */
export function postColorSurfaceLuminances(bgColor: string | null | undefined, presets: readonly PostColorPreset[] = []): number[] {
  const css = resolvePostBgCss(bgColor, presets);
  if (!css) return [1];
  const hexes = css.match(/#[0-9a-fA-F]{6}/g) ?? [];
  const luminances = hexes.map(hexLuminance).filter((value): value is number => value !== null);
  return luminances.length > 0 ? luminances : [1];
}

function minContrastAgainst(luminance: number, surfaces: readonly number[]): number {
  return Math.min(...surfaces.map((surface) => luminanceContrast(luminance, surface)));
}

function pickHigherContrast(surfaces: readonly number[], light: string, dark: string): string {
  const lightContrast = minContrastAgainst(hexLuminance(light) ?? 1, surfaces);
  const darkContrast = minContrastAgainst(hexLuminance(dark) ?? 0, surfaces);
  return lightContrast >= darkContrast ? light : dark;
}

/** 自定义背景卡片上的标题/作者与次要元信息颜色：按所有色标里最低的对比度选浅色或深色。 */
export function postCardMetaColors(
  bgColor: string | null | undefined,
  presets: readonly PostColorPreset[] = [],
): { strong: string; muted: string } | undefined {
  if (!resolvePostBgCss(bgColor, presets)) return undefined;
  const surfaces = postColorSurfaceLuminances(bgColor, presets);
  return {
    strong: pickHigherContrast(surfaces, POST_META_LIGHT.strong, POST_META_DARK.strong),
    muted: pickHigherContrast(surfaces, POST_META_LIGHT.muted, POST_META_DARK.muted),
  };
}

/**
 * 解析最终正文文字色：预设解析不到时按表面亮度给白色或保持默认深色；
 * 与表面（含渐变色标的最低点）对比度低于 WCAG AA 4.5 时回退到对比度更高的白色/默认深色。
 */
export function resolveReadablePostTextColor(
  textColor: string | null | undefined,
  textPresets: readonly PostColorPreset[],
  bgColor: string | null | undefined,
  bgPresets: readonly PostColorPreset[],
): string | undefined {
  const surfaces = postColorSurfaceLuminances(bgColor, bgPresets);
  const legacyDark = LEGACY_POST_TEXT_COLORS.black ?? "#1a1a1a";
  const whiteContrast = minContrastAgainst(1, surfaces);
  const darkContrast = minContrastAgainst(hexLuminance(legacyDark) ?? 0.01, surfaces);
  const fallback = whiteContrast > darkContrast ? "#FFFFFF" : undefined;
  const css = resolvePostTextCss(textColor, textPresets);
  if (!css) return fallback;
  const textLuminance = hexLuminance(css);
  if (textLuminance !== null && minContrastAgainst(textLuminance, surfaces) < MIN_BODY_TEXT_CONTRAST) {
    return fallback;
  }
  if (css === legacyDark) return undefined;
  return css;
}
