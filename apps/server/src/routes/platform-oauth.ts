/**
 * 平台级 OAuth 授权服务器的运维接口。
 *
 * 与租户级 `/api/admin/oauth/*` 是同一套逻辑的第二层级：
 *   - 设置存 `system_setting.platform_oauth_server`，全局唯一，不再按墙隔离。
 *   - 客户端 `tenantId` 为空，任何校园墙都能发起授权；userinfo 会额外返回
 *     授权发生的墙和被授权账号加入的全部墙及其角色。
 *
 * 权限：只有系统运维（system_operator）可以读写，运营管理员只能看列表。
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { hashPassword } from "@campux/db";
import type { Prisma } from "@campux/db";
import { z } from "zod";
import { requirePlatformAdmin, requireSystemOperator } from "../lib/auth";
import { getDeployMode } from "../lib/deploy-mode";
import { writeAuditLog } from "../lib/audit";
import { prisma } from "../lib/prisma";
import {
  defaultOAuthServerSettings,
  generateOAuthClientId,
  generateOAuthSecret,
  normalizeOAuthServerSettings,
  normalizeRedirectUris,
} from "../lib/oauth";
import {
  platformOAuthScopes,
  platformOAuthSettingsKey,
  readPlatformOAuthSettings,
} from "../lib/oauth-server";

const platformOAuthServerSettingsSchema = z.object({
  enabled: z.boolean().default(defaultOAuthServerSettings.enabled),
  authorizationCodeTtlMinutes: z.number().int().min(1).max(1440).default(defaultOAuthServerSettings.authorizationCodeTtlMinutes),
  accessTokenTtlMinutes: z.number().int().min(5).max(10080).default(defaultOAuthServerSettings.accessTokenTtlMinutes),
  refreshTokenTtlDays: z.number().int().min(1).max(3650).default(defaultOAuthServerSettings.refreshTokenTtlDays),
  pkceRequired: z.boolean().default(defaultOAuthServerSettings.pkceRequired),
  allowPlainPkce: z.boolean().default(defaultOAuthServerSettings.allowPlainPkce),
  stateKey: z.string().min(1).max(1024).optional().nullable(),
});

const platformOAuthClientCreateSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(200).optional().nullable(),
  redirectUris: z.array(z.string().url()).min(1),
  // 只能申请平台级 scope，避免创建出无法生效的配置。
  scopes: z.array(z.enum(platformOAuthScopes)).min(1).default(["profile"]),
  enabled: z.boolean().default(true),
  pkceRequired: z.boolean().default(true),
});

const platformOAuthClientPatchSchema = platformOAuthClientCreateSchema.partial();

const clientParamsSchema = z.object({ id: z.string().min(1) });

export function registerPlatformOAuthRoutes(app: FastifyInstance) {
  /**
   * 平台级 OAuth 只在多租户运营形态下有意义：单墙自用部署里没有「跨墙」概念，
   * 租户级 OAuth 已经覆盖全部需求，平台级面板也不该出现。
   * 所以这里统一前置一道部署模式闸门，避免单墙实例被误配出跨墙凭证。
   */
  async function requireMultiTenantMode(reply: FastifyReply) {
    if ((await getDeployMode()) !== "multi") {
      reply.code(404).send({ message: "单墙部署模式不提供平台级 OAuth" });
      return false;
    }
    return true;
  }

  app.get("/api/system/oauth/settings", async (request, reply) => {
    const context = await requirePlatformAdmin(request, reply);
    if (!context) return;
    if (!(await requireMultiTenantMode(reply))) return;
    return { settings: await readPlatformOAuthSettings() };
  });

  app.patch("/api/system/oauth/settings", async (request, reply) => {
    const context = await requireSystemOperator(request, reply);
    if (!(await requireMultiTenantMode(reply))) return;
    const body = platformOAuthServerSettingsSchema.parse(request.body);

    await prisma.systemSetting.upsert({
      where: { key: platformOAuthSettingsKey },
      update: { value: body },
      create: { key: platformOAuthSettingsKey, value: body },
    });

    await writeAuditLog({
      tenantId: null,
      actorId: context.user.id,
      action: "system.oauth.settings.update",
      targetType: "system_setting",
      targetId: platformOAuthSettingsKey,
      detail: body,
    });

    return { settings: normalizeOAuthServerSettings(body) };
  });

  // 平台级客户端列表：带使用概览，方便运维判断谁在用、授权过哪些墙。
  app.get("/api/system/oauth/clients", async (request, reply) => {
    const context = await requirePlatformAdmin(request, reply);
    if (!context) return;
    if (!(await requireMultiTenantMode(reply))) return;

    const clients = await prisma.oAuthClient.findMany({
      where: { tenantId: null },
      orderBy: { createdAt: "desc" },
      include: {
        _count: {
          select: {
            accessTokens: { where: { revokedAt: null } },
          },
        },
      },
    });

    return {
      clients: clients.map((client) => ({
        ...toPlatformOAuthClient(client),
        activeTokenCount: client._count.accessTokens,
      })),
      availableScopes: [...platformOAuthScopes],
    };
  });

  app.post("/api/system/oauth/clients", async (request, reply) => {
    const context = await requireSystemOperator(request, reply);
    if (!(await requireMultiTenantMode(reply))) return;
    const body = platformOAuthClientCreateSchema.parse(request.body);
    const clientSecret = generateOAuthSecret();

    const client = await prisma.oAuthClient.create({
      data: {
        tenantId: null,
        clientId: generateOAuthClientId(),
        clientSecretHash: await hashPassword(clientSecret),
        name: body.name,
        description: body.description ?? null,
        redirectUris: normalizeRedirectUris(body.redirectUris),
        scopes: Array.from(new Set(body.scopes)),
        enabled: body.enabled,
        pkceRequired: body.pkceRequired,
      },
    });

    await writeAuditLog({
      tenantId: null,
      actorId: context.user.id,
      action: "system.oauth.client.create",
      targetType: "oauth_client",
      targetId: client.id,
      detail: { clientId: client.clientId, name: client.name, scopes: client.scopes },
    });

    return { client: toPlatformOAuthClient(client), clientSecret };
  });

  app.patch("/api/system/oauth/clients/:id", async (request, reply) => {
    const context = await requireSystemOperator(request, reply);
    if (!(await requireMultiTenantMode(reply))) return;
    const { id } = clientParamsSchema.parse(request.params);
    const body = platformOAuthClientPatchSchema.parse(request.body);

    const client = await findPlatformClient(id);
    if (!client) {
      return reply.code(404).send({ message: "未找到平台级 OAuth 应用" });
    }

    const updated = await prisma.oAuthClient.update({
      where: { id: client.id },
      data: {
        name: body.name ?? client.name,
        description: body.description === undefined ? client.description : body.description,
        enabled: body.enabled ?? client.enabled,
        pkceRequired: body.pkceRequired ?? client.pkceRequired,
        ...(body.redirectUris !== undefined ? { redirectUris: normalizeRedirectUris(body.redirectUris) } : {}),
        ...(body.scopes !== undefined ? { scopes: Array.from(new Set(body.scopes)) } : {}),
      },
    });

    await writeAuditLog({
      tenantId: null,
      actorId: context.user.id,
      action: "system.oauth.client.update",
      targetType: "oauth_client",
      targetId: updated.id,
      detail: { clientId: updated.clientId },
    });

    return { client: toPlatformOAuthClient(updated) };
  });

  app.post("/api/system/oauth/clients/:id/secret", async (request, reply) => {
    const context = await requireSystemOperator(request, reply);
    if (!(await requireMultiTenantMode(reply))) return;
    const { id } = clientParamsSchema.parse(request.params);

    const client = await findPlatformClient(id);
    if (!client) {
      return reply.code(404).send({ message: "未找到平台级 OAuth 应用" });
    }

    const clientSecret = generateOAuthSecret();
    const updated = await prisma.oAuthClient.update({
      where: { id: client.id },
      data: { clientSecretHash: await hashPassword(clientSecret) },
    });

    await writeAuditLog({
      tenantId: null,
      actorId: context.user.id,
      action: "system.oauth.client.secret.rotate",
      targetType: "oauth_client",
      targetId: updated.id,
      detail: { clientId: updated.clientId },
    });

    return { client: toPlatformOAuthClient(updated), clientSecret };
  });

  app.delete("/api/system/oauth/clients/:id", async (request, reply) => {
    const context = await requireSystemOperator(request, reply);
    if (!(await requireMultiTenantMode(reply))) return;
    const { id } = clientParamsSchema.parse(request.params);

    const client = await findPlatformClient(id);
    if (!client) {
      return reply.code(404).send({ message: "未找到平台级 OAuth 应用" });
    }

    await prisma.oAuthClient.delete({ where: { id: client.id } });

    await writeAuditLog({
      tenantId: null,
      actorId: context.user.id,
      action: "system.oauth.client.delete",
      targetType: "oauth_client",
      targetId: client.id,
      detail: { clientId: client.clientId },
    });

    return { ok: true };
  });

  // 授权记录：哪个账号从哪个墙授权了这个平台级应用、拿到什么 scope、当前是否有效。
  app.get("/api/system/oauth/grants", async (request, reply) => {
    const context = await requirePlatformAdmin(request, reply);
    if (!context) return;
    if (!(await requireMultiTenantMode(reply))) return;

    const query = z
      .object({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        clientId: z.string().trim().optional(),
      })
      .parse(request.query);

    const where: Prisma.OAuthAccessTokenWhereInput = {
      client: { tenantId: null },
      ...(query.clientId ? { clientId: query.clientId } : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.oAuthAccessToken.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          client: { select: { clientId: true, name: true } },
          user: { select: { id: true, qqUin: true, displayName: true } },
        },
      }),
      prisma.oAuthAccessToken.count({ where }),
    ]);

    const now = Date.now();
    return {
      grants: rows.map((row) => ({
        id: row.id,
        clientId: row.client.clientId,
        clientName: row.client.name,
        userId: row.user.id,
        qqUin: row.user.qqUin.toString(),
        displayName: row.user.displayName,
        tenantId: row.tenant.id,
        tenantName: row.tenant.name,
        tenantSlug: row.tenant.slug,
        scope: row.scope,
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
        active: !row.revokedAt && row.expiresAt.getTime() > now,
      })),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        pageCount: Math.max(1, Math.ceil(total / query.limit)),
      },
    };
  });
}

function findPlatformClient(id: string) {
  return prisma.oAuthClient.findFirst({ where: { id, tenantId: null } });
}

function toPlatformOAuthClient(client: {
  id: string;
  tenantId: string | null;
  clientId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  pkceRequired: boolean;
  redirectUris: Prisma.JsonValue;
  scopes: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: client.id,
    tenantId: client.tenantId,
    level: "platform" as const,
    clientId: client.clientId,
    name: client.name,
    description: client.description,
    enabled: client.enabled,
    pkceRequired: client.pkceRequired,
    redirectUris: normalizeRedirectUris(client.redirectUris),
    scopes: Array.isArray(client.scopes) ? client.scopes.filter((scope): scope is string => typeof scope === "string") : [],
    createdAt: client.createdAt.toISOString(),
    updatedAt: client.updatedAt.toISOString(),
  };
}
