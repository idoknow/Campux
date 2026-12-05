/**
 * OAuth 授权服务器设置的读取入口。
 *
 * 两个层级共用同一套设置结构：
 *   - 租户级：存 `tenant_metadata` 的 `oauth_server` 键，随校园墙隔离（原有行为）。
 *   - 平台级：存 `system_setting` 的 `platform_oauth_server` 键，全局唯一。
 *
 * 分开读而不是合并，是为了让租户级行为完全不变：租户级客户端只会读到自己墙的设置。
 */

import { prisma } from "./prisma";
import { normalizeOAuthServerSettings, type OAuthServerSettings } from "./oauth";

export const tenantOAuthSettingsKey = "oauth_server";
export const platformOAuthSettingsKey = "platform_oauth_server";

export async function readTenantOAuthSettings(tenantId: string): Promise<OAuthServerSettings> {
  const record = await prisma.tenantMetadata.findUnique({
    where: {
      tenantId_key: {
        tenantId,
        key: tenantOAuthSettingsKey,
      },
    },
  });

  return normalizeOAuthServerSettings(record?.value);
}

export async function readPlatformOAuthSettings(): Promise<OAuthServerSettings> {
  const record = await prisma.systemSetting.findUnique({
    where: { key: platformOAuthSettingsKey },
    select: { value: true },
  });

  return normalizeOAuthServerSettings(record?.value);
}

/**
 * 按客户端层级选择设置来源：平台级客户端（tenantId 为空）用平台设置，
 * 租户级客户端用所属墙的设置。tenantId 同时用于回退——租户级客户端
 * 一定带 tenantId，所以调用方可以不判断层级直接传。
 */
export async function readOAuthSettingsForClient(client: { tenantId: string | null }): Promise<OAuthServerSettings> {
  return client.tenantId
    ? readTenantOAuthSettings(client.tenantId)
    : readPlatformOAuthSettings();
}

/** 平台级客户端可用的 scope 集合；租户级客户端不允许申请 tenants。 */
export const platformOAuthScopes = ["profile", "tenant", "tenants"] as const;
export const tenantOAuthScopes = ["profile", "tenant"] as const;

export function isPlatformOAuthScope(scope: string) {
  return (platformOAuthScopes as readonly string[]).includes(scope);
}
