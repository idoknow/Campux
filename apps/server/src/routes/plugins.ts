import type { FastifyInstance } from "fastify";
import type { PluginRegistry } from "@campux/plugin";
import { requireReadyTenant } from "../lib/auth";
import { prisma } from "../lib/prisma";
import { writeAuditLog } from "../lib/audit";
import { PRESET_PLUGINS, PRESET_NAME_BY_ID, PRESET_ID_BY_NAME, type PresetPluginId } from "../lib/preset-plugins";
import {
  readTenantPluginConfig,
  tenantPluginConfigSchema,
  writeTenantPluginConfig,
  maskAggregateAppKey,
  maskAggregateLoginSection,
  restoreAggregateAppKey,
  restoreBotAlertPass,
  maskBotAlertSection,
  maskBotAlertPass,
  maskAuditDetailSections,
  BOT_ALERT_PASS_MASK,
  AGGREGATE_APPKEY_MASK,
  type TenantPluginConfig,
} from "../lib/tenant-plugin-config";
import { z } from "zod";

const pluginStatusSchema = z.object({
  status: z.enum(["enabled", "disabled"]),
});

const eventLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const auditLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
});

/**
 * 插件管理路由。
 * 提供已注册插件的列表查询、启用/禁用和事件日志，供管理面板使用。
 */
export function registerPluginRoutes(app: FastifyInstance, pluginRegistry: PluginRegistry) {
  // 获取已注册插件列表：registry 插件 + 当前租户的 5 个预设插件。
  // 预设插件的 status 从 tenant_metadata.plugin_config.*.enabled 读取。
  app.get("/api/admin/plugins", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");

    const statuses = pluginRegistry.listStatuses();
    const registryPlugins = pluginRegistry.list().map((plugin) => ({
      name: plugin.name,
      version: plugin.version,
      description: plugin.description ?? null,
      campuxVersion: plugin.campuxVersion ?? null,
      hasInit: !!plugin.hooks?.onInit,
      hasReady: !!plugin.hooks?.onReady,
      hasClose: !!plugin.hooks?.onClose,
      status: statuses.get(plugin.name) ?? "enabled",
    }));

    // 预设插件：每个租户都“已注册”（因为它们是产品内置的租户级功能）；
    // 是否“已启用”从 plugin_config 读取。
    const cfg = await readTenantPluginConfig(prisma, context.selectedTenant.id);
    const presetPlugins = PRESET_PLUGINS.map((preset) => ({
      name: preset.name,
      version: preset.version,
      description: preset.description,
      campuxVersion: null,
      hasInit: false,
      hasReady: false,
      hasClose: false,
      status: cfg[preset.id].enabled ? "enabled" : "disabled",
    }));

    return { plugins: [...registryPlugins, ...presetPlugins] };
  });

  // 设置插件启用/禁用状态
  app.patch("/api/admin/plugins/:name/status", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const params = z.object({ name: z.string().min(1) }).parse(request.params);
    const body = pluginStatusSchema.parse(request.body);

    // 预设插件：直接写 tenant_metadata.plugin_config.*.enabled（无需 registry）。
    const presetId = PRESET_ID_BY_NAME[params.name];
    if (presetId) {
      const before = await readTenantPluginConfig(prisma, context.selectedTenant.id);
      const enabled = body.status === "enabled";
      const next: TenantPluginConfig = { ...before, [presetId]: { ...before[presetId], enabled } };
      const saved = await writeTenantPluginConfig(prisma, context.selectedTenant.id, next);
      const beforeEnabled = before[presetId].enabled;
      if (beforeEnabled !== enabled) {
        // 状态变更同样先脱敏再入审计日志：botAlert.smtpPass / aggregateLogin.appKey 不落明文。
        const safeBefore = presetId === "aggregateLogin"
          ? maskAggregateLoginSection(before[presetId] as Record<string, unknown>)
          : presetId === "botAlert"
            ? maskBotAlertSection(before[presetId] as Record<string, unknown>)
            : before[presetId];
        const safeAfter = presetId === "aggregateLogin"
          ? maskAggregateLoginSection(saved[presetId] as Record<string, unknown>)
          : presetId === "botAlert"
            ? maskBotAlertSection(saved[presetId] as Record<string, unknown>)
            : saved[presetId];
        await writeAuditLog({
          tenantId: context.selectedTenant.id,
          actorId: context.user.id,
          action: `tenant.plugin.${presetId}.${enabled ? "enable" : "disable"}`,
          targetType: "tenant_plugin",
          targetId: presetId,
          detail: {
            summary: enabled ? "已启用" : "已禁用",
            enabledBefore: beforeEnabled,
            enabledAfter: enabled,
            before: safeBefore,
            after: safeAfter,
          },
        });
      }
      app.log.info(`[PluginRoutes] preset plugin "${params.name}" status set to "${body.status}" by admin`);
      return { ok: true, name: params.name, status: body.status };
    }

    // 非预设插件：走 registry setStatus
    const plugin = pluginRegistry.get(params.name);
    if (!plugin) {
      return reply.code(404).send({ message: "插件不存在" });
    }
    pluginRegistry.setStatus(params.name, body.status);
    app.log.info(`[PluginRoutes] plugin "${params.name}" status set to "${body.status}" by admin`);

    return {
      ok: true,
      name: params.name,
      status: body.status,
    };
  });

  // 获取插件事件日志
  app.get("/api/admin/plugins/events", async (request, reply) => {
    await requireReadyTenant(request, reply, "admin");
    const query = eventLogQuerySchema.parse(request.query);

    const events = pluginRegistry.getEventBus().getRecentEvents(query.limit);

    return {
      events: events.map((entry) => ({
        timestamp: new Date(entry.timestamp).toISOString(),
        type: entry.event.type,
        ...Object.fromEntries(
          Object.entries(entry.event).filter(([key]) => key !== "type")
        ),
      })),
    };
  });

  // 获取插件权限声明
  app.get("/api/admin/plugins/permissions", async (request, reply) => {
    await requireReadyTenant(request, reply, "admin");

    const permissions = pluginRegistry.listPermissions();

    return {
      permissions: permissions.map((p) => ({
        name: p.name,
        required: p.permissions?.required ?? [],
        riskLevel: p.permissions?.riskLevel ?? "unknown",
        rationale: p.permissions?.rationale ?? null,
      })),
    };
  });
  // 获取插件审计日志：合并 registry runtime audit 与 prisma 中的 tenant.plugin.* 配置变更。
  // 两者共用 entry_type 区分来源，前端 PluginPanel 在同一张表展示。
  app.get("/api/admin/plugins/audit", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const query = auditLogQuerySchema.parse(request.query);

    const runtime = pluginRegistry.getAuditLog(query.limit);
    const dbRows = await prisma.auditLog.findMany({
      where: {
        tenantId: context.selectedTenant.id,
        targetType: "tenant_plugin",
      },
      include: { actor: true },
      orderBy: { createdAt: "desc" },
      take: query.limit,
    });
    type DbRow = {
      id: string;
      createdAt: Date;
      action: string;
      targetId: string | null;
      detail: unknown;
      actor: { displayName: string | null; qqUin: bigint } | null;
    };

    const merged = [...runtime, ...dbRows];
    merged.sort((a, b) => {
      const ta = "timestamp" in a ? a.timestamp : (a as DbRow).createdAt.getTime();
      const tb = "timestamp" in b ? b.timestamp : (b as DbRow).createdAt.getTime();
      return tb - ta;
    });
    const limited = merged.slice(0, query.limit);

    const auditLog = limited.map((entry) => {
      if ("pluginName" in entry) {
        // registry runtime audit（插件注册、状态变更、事件等）
        return {
          entry_type: "runtime" as const,
          id: `${entry.timestamp}-${entry.pluginName}`,
          timestamp: new Date(entry.timestamp).toISOString(),
          action: entry.action,
          pluginName: entry.pluginName,
          operator: entry.operator ?? null,
          detail: typeof entry.detail === "string" ? entry.detail : entry.detail ?? null,
          metadata: entry.metadata ?? null,
        };
      }
      // tenant.plugin.* 配置变更（从 prisma auditLog 表读取）
      const row = entry as DbRow;
      const pluginName = row.targetId ? PRESET_NAME_BY_ID[row.targetId as PresetPluginId] ?? row.targetId : null;
      const meta = (row.detail as { summary?: string; enabledBefore?: boolean; enabledAfter?: boolean } | null) ?? null;
      const detailText = meta?.summary
        ? `${meta.summary}（启用：${meta.enabledBefore ? "是" : "否"} → ${meta.enabledAfter ? "是" : "否"}）`
        : null;
      return {
        entry_type: "config" as const,
        id: row.id,
        timestamp: row.createdAt.toISOString(),
        action: row.action,
        pluginName,
        operator: row.actor?.displayName ?? (row.actor?.qqUin != null ? String(row.actor.qqUin) : null),
        detail: detailText,
        metadata: maskAuditDetailSections((row.detail as Record<string, unknown> | null) ?? null),
      };
    });

    return { auditLog };
  });
  // 读取插件配置（Markdown 渲染、多彩投稿、字体选择、匿名头像、Bot 多彩消息、聚合登录）
  app.get("/api/admin/plugins/settings", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const config = await readTenantPluginConfig(prisma, context.selectedTenant.id);
    // 敏感凭证只写回，不回显明文（避免出现在响应/网络日志）。
    return { config: maskBotAlertPass(maskAggregateAppKey(config)) };
  });

  // 保存插件配置
  app.patch("/api/admin/plugins/settings", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const parsed = tenantPluginConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({ message: firstIssue ? `插件配置格式不正确：${firstIssue}` : "插件配置格式不正确" });
    }
    const before = await readTenantPluginConfig(prisma, context.selectedTenant.id);
    // 提交的 smtpPass 仍是掩码时，只允许在 SMTP 连接信息（host/port/user）不变的情况下
    // 沿用库中密码；否则拒绝保存，避免把已存储的凭证配到新的服务器/账号上。
    if (
      parsed.data.botAlert.smtpPass === BOT_ALERT_PASS_MASK &&
      (parsed.data.botAlert.smtpHost !== before.botAlert.smtpHost ||
        parsed.data.botAlert.smtpPort !== before.botAlert.smtpPort ||
        parsed.data.botAlert.smtpUser !== before.botAlert.smtpUser)
    ) {
      return reply.code(400).send({ message: "SMTP 服务器信息已修改，请重新输入 SMTP 授权码" });
    }
    // 提交的 appKey 仍是掩码时，只允许在 endpoint/appId 不变的情况下沿用库中密钥；
    // 否则拒绝保存，避免把已存储的 appKey 发往新的认证服务器。
    if (
      parsed.data.aggregateLogin.appKey === AGGREGATE_APPKEY_MASK &&
      (parsed.data.aggregateLogin.endpoint !== before.aggregateLogin.endpoint ||
        parsed.data.aggregateLogin.appId !== before.aggregateLogin.appId)
    ) {
      return reply.code(400).send({ message: "聚合登录服务器信息已修改，请重新输入 AppKey" });
    }
    // 聚合登录 AppKey 若仍是掩码占位符则保留库中原值，避免把占位符写回导致凭证失效。
    const toSave = restoreBotAlertPass(restoreAggregateAppKey(parsed.data, before), before);
    const saved = await writeTenantPluginConfig(prisma, context.selectedTenant.id, toSave);

    // 按插件维度逐项写入审计日志，便于管理员追溯单个插件的配置变更
    const diffs: Array<{ pluginId: string; enabled: boolean; summary: string }> = [];
    const pluginSections: Array<[string, unknown, unknown]> = [
      ["markdownRender", before.markdownRender, saved.markdownRender],
      ["colorSelection", before.colorSelection, saved.colorSelection],
      ["fontSelection", before.fontSelection, saved.fontSelection],
      ["anonymousAvatar", before.anonymousAvatar, saved.anonymousAvatar],
      ["botStylishMessages", before.botStylishMessages, saved.botStylishMessages],
      ["aggregateLogin", before.aggregateLogin, saved.aggregateLogin],
      ["broadcast", before.broadcast, saved.broadcast],
      ["feedback", before.feedback, saved.feedback],
      ["botAlert", before.botAlert, saved.botAlert],
      ["campaigns", before.campaigns, saved.campaigns],
      ["graduation", before.graduation, saved.graduation],
      ["todayInHistory", before.todayInHistory, saved.todayInHistory],
      ["heatBoard", before.heatBoard, saved.heatBoard],
      ["webComments", before.webComments, saved.webComments],
      ["commentManagement", before.commentManagement, saved.commentManagement],
      ["guestSubmission", before.guestSubmission, saved.guestSubmission],
    ];
    for (const [pluginId, beforeValue, afterValue] of pluginSections) {
      if (JSON.stringify(beforeValue) !== JSON.stringify(afterValue)) {
        const enabledAfter = Boolean((afterValue as { enabled?: boolean })?.enabled);
        const enabledBefore = Boolean((beforeValue as { enabled?: boolean })?.enabled);
        let summary = "配置已更新";
        if (enabledBefore !== enabledAfter) {
          summary = enabledAfter ? "已启用" : "已禁用";
        }
        diffs.push({ pluginId, enabled: enabledAfter, summary });
        // 聚合登录段先脱敏再入审计日志，避免明文 appkey 落库（审计可能被读取/导出）。
        const safeBefore = pluginId === "aggregateLogin"
          ? maskAggregateLoginSection(beforeValue as Record<string, unknown>)
          : pluginId === "botAlert"
            ? maskBotAlertSection(beforeValue as Record<string, unknown>)
            : beforeValue;
        const safeAfter = pluginId === "aggregateLogin"
          ? maskAggregateLoginSection(afterValue as Record<string, unknown>)
          : pluginId === "botAlert"
            ? maskBotAlertSection(afterValue as Record<string, unknown>)
            : afterValue;
        await writeAuditLog({
          tenantId: context.selectedTenant.id,
          actorId: context.user.id,
          action: `tenant.plugin.${pluginId}.${enabledBefore !== enabledAfter ? (enabledAfter ? "enable" : "disable") : "config"}`,
          targetType: "tenant_plugin",
          targetId: pluginId,
          detail: {
            summary,
            enabledBefore,
            enabledAfter,
            before: safeBefore,
            after: safeAfter,
          },
        });
      }
    }

    // 响应同样脱敏，避免保存后的明文 appKey 回显到前端/网络日志。
    return { config: maskBotAlertPass(maskAggregateAppKey(saved)), changed: diffs };
  });

  // 读取插件配置审计日志（最近 N 条 tenant.plugin.* 记录）
  app.get("/api/admin/plugins/settings/logs", async (request, reply) => {
    const context = await requireReadyTenant(request, reply, "admin");
    const query = auditLogQuerySchema.parse(request.query);
    const rows = await prisma.auditLog.findMany({
      where: {
        tenantId: context.selectedTenant.id,
        targetType: "tenant_plugin",
      },
      include: { actor: true },
      orderBy: { createdAt: "desc" },
      take: query.limit,
    });
    type AuditRow = {
      id: string;
      createdAt: Date;
      action: string;
      targetId: string | null;
      detail: unknown;
      actor: { displayName: string | null; qqUin: bigint } | null;
    };
    return {
      logs: (rows as unknown as AuditRow[]).map((entry) => ({
        id: entry.id,
        createdAt: entry.createdAt.toISOString(),
        action: entry.action,
        targetId: entry.targetId,
        detail: maskAuditDetailSections(entry.detail ?? null),
        actor: entry.actor ? { displayName: entry.actor.displayName, qqUin: entry.actor.qqUin.toString() } : null,
      })),
    };
  });
}