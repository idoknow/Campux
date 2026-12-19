import { describe, expect, test } from "bun:test";
import {
  defaultTenantPluginConfig,
  parseTenantPluginConfig,
  tenantPluginConfigSchema,
} from "./tenant-plugin-config";

const preset = (value: string, hex: string) => ({ value, label: value, hex });

describe("tenantPluginConfigSchema color presets", () => {
  test("rejects duplicate preset values", () => {
    const result = tenantPluginConfigSchema.safeParse({
      colorSelection: {
        enabled: true,
        backgroundColors: [preset("warm", "#F97316"), preset("warm", "#111111")],
        textColors: [],
      },
    });
    expect(result.success).toBe(false);
  });

  test("accepts unique preset values", () => {
    const result = tenantPluginConfigSchema.safeParse({
      colorSelection: {
        enabled: true,
        backgroundColors: [preset("warm", "#F97316"), preset("rose", "#EC4899")],
        textColors: [preset("white", "#FFFFFF"), preset("black", "#000000")],
      },
    });
    expect(result.success).toBe(true);
  });
});

describe("parseTenantPluginConfig legacy duplicates", () => {
  test("dedupes duplicate preset values instead of discarding the whole config", () => {
    const parsed = parseTenantPluginConfig({
      markdownRender: { enabled: true },
      colorSelection: {
        enabled: true,
        backgroundColors: [preset("warm", "#F97316"), preset("warm", "#111111")],
        textColors: [preset("white", "#FFFFFF"), preset("white", "#EEEEEE")],
      },
    });
    expect(parsed.markdownRender.enabled).toBe(true);
    expect(parsed.colorSelection.backgroundColors).toEqual([preset("warm", "#F97316")]);
    expect(parsed.colorSelection.textColors).toEqual([preset("white", "#FFFFFF")]);
  });
});

describe("tenant plugin config web comments plugin", () => {
  test("defaults web comments plugin switches to false", () => {
    expect(defaultTenantPluginConfig.webComments).toEqual({ enabled: false, qzoneSyncEnabled: false });
    expect(defaultTenantPluginConfig.commentManagement).toEqual({
      enabled: false,
      allowUserDeleteOwnPostComments: false,
    });
    expect(parseTenantPluginConfig(undefined).webComments).toEqual({ enabled: false, qzoneSyncEnabled: false });
  });

  test("fills missing webComments section as disabled for legacy JSON", () => {
    const parsed = parseTenantPluginConfig({
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: true,
      },
    });
    expect(parsed.commentManagement).toEqual({
      enabled: true,
      allowUserDeleteOwnPostComments: true,
    });
    expect(parsed.webComments).toEqual({ enabled: false, qzoneSyncEnabled: false });
  });

  test("migrates legacy commentManagement web comment switches into webComments", () => {
    const parsed = parseTenantPluginConfig({
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: true,
        webCommentsEnabled: true,
        qzoneSyncEnabled: true,
      },
    });
    expect(parsed.commentManagement).toEqual({
      enabled: true,
      allowUserDeleteOwnPostComments: true,
    });
    expect(parsed.webComments).toEqual({ enabled: true, qzoneSyncEnabled: true });
  });

  test("keeps explicit values for webComments section", () => {
    const parsed = tenantPluginConfigSchema.parse({
      webComments: {
        enabled: true,
        qzoneSyncEnabled: true,
      },
    });
    expect(parsed.webComments).toEqual({ enabled: true, qzoneSyncEnabled: true });
  });

  test("prefers webComments section over legacy fields when both exist", () => {
    const parsed = parseTenantPluginConfig({
      commentManagement: {
        enabled: true,
        allowUserDeleteOwnPostComments: false,
        webCommentsEnabled: true,
        qzoneSyncEnabled: true,
      },
      webComments: {
        enabled: false,
        qzoneSyncEnabled: false,
      },
    });
    expect(parsed.webComments).toEqual({ enabled: false, qzoneSyncEnabled: false });
  });
});
