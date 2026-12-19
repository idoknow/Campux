import {
  LEGACY_POST_BG_STYLES,
  POST_META_DARK,
  POST_META_LIGHT,
  postCardMetaColors,
  resolvePostBgCss,
  resolveReadablePostTextColor,
} from "@campux/domain";
import type { CSSProperties } from "react";
import type { PluginColorPreset } from "../../types/app";

export const LIGHT_META_STRONG = POST_META_LIGHT.strong;
export const LIGHT_META_MUTED = POST_META_LIGHT.muted;
export const DARK_META_STRONG = POST_META_DARK.strong;
export const DARK_META_MUTED = POST_META_DARK.muted;

export { postCardMetaColors };

export function postCardBgStyle(bgColor: string | null, presets: readonly PluginColorPreset[]): string | undefined {
  const css = resolvePostBgCss(bgColor, presets);
  if (!css || css === LEGACY_POST_BG_STYLES.white) return undefined;
  return `background: ${css}`;
}

export function postCardSurfaceStyle(
  bgColor: string | null,
  presets: readonly PluginColorPreset[],
): CSSProperties | undefined {
  const css = resolvePostBgCss(bgColor, presets);
  if (!css) return undefined;
  const meta = postCardMetaColors(bgColor, presets);
  return {
    background: css,
    "--post-meta-strong": meta?.strong ?? DARK_META_STRONG,
    "--post-meta-muted": meta?.muted ?? DARK_META_MUTED,
  } as CSSProperties;
}

export function postCardTextColor(
  textColor: string | null,
  presets: readonly PluginColorPreset[],
  bgColor: string | null,
  bgPresets: readonly PluginColorPreset[],
): string | undefined {
  return resolveReadablePostTextColor(textColor, presets, bgColor, bgPresets);
}
