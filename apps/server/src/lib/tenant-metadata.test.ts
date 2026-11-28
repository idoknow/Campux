import { describe, expect, it } from "bun:test";
import {
  isValidPublishRateLimits,
  nextPublishRateLimitWindowEnd,
  normalizePublishRateLimits,
  operateEverManualKey,
  readTenantEverManual,
  readTenantOperateMode,
} from "./tenant-metadata";

describe("tenant publish rate limit helpers", () => {
  it("keeps independent hourly and daily caps when valid", () => {
    expect(normalizePublishRateLimits({ hourly: 2, daily: 24 })).toEqual({ hourly: 2, daily: 24 });
    expect(isValidPublishRateLimits({ hourly: 2, daily: 24 })).toBe(true);
  });

  it("resets invalid hourly-times-twelve greater than daily configuration", () => {
    expect(isValidPublishRateLimits({ hourly: 2, daily: 23 })).toBe(false);
    expect(normalizePublishRateLimits({ hourly: 2, daily: 23 })).toEqual({ hourly: 0, daily: 0 });
  });

  it("treats zero as a disabled cap", () => {
    expect(normalizePublishRateLimits({ hourly: 0, daily: 0 })).toEqual({ hourly: 0, daily: 0 });
    expect(isValidPublishRateLimits({ hourly: 0, daily: 5 })).toBe(true);
    expect(isValidPublishRateLimits({ hourly: 1, daily: 0 })).toBe(true);
  });

  it("returns the next natural hour and day boundaries", () => {
    const now = new Date("2025-01-01T10:37:42.123+08:00");
    expect(nextPublishRateLimitWindowEnd(now, "hour").toISOString()).toBe("2025-01-01T03:00:00.000Z");
    expect(nextPublishRateLimitWindowEnd(now, "day").toISOString()).toBe("2025-01-01T16:00:00.000Z");
  });
});

/**
 * `readTenantEverManual` / `readTenantOperateMode` 接受任意 MetadataClient，
 * 这里用最小内存桩驱动真实实现（沿用 user-merge.test.ts 的桩风格），
 * 验证标记行读取、manual 模式证据与审计历史自愈三条路径。
 * 审计查询与回写都走传入的 client（实现不得硬编码全局 prisma），
 * 桩未实现的方法一旦被调用会抛错，从而暴露实现里的查询放大。
 */
type MetadataRow = { tenantId: string; key: string; value: unknown };
type AuditRow = { tenantId: string; action: string; detail: unknown; createdAt: Date };

function makeClient(input: { metadata: MetadataRow[]; audits: AuditRow[] }) {
  const metadata = [...input.metadata];
  const writes: Array<{ tenantId: string; key: string; value: unknown }> = [];
  const auditQueries: string[] = [];
  const client = {
    tenantMetadata: {
      findUnique: async ({ where }: { where: { tenantId_key: { tenantId: string; key: string } } }) => {
        return metadata.find((row) => row.tenantId === where.tenantId_key.tenantId && row.key === where.tenantId_key.key) ?? null;
      },
      upsert: async ({ where, update, create }: {
        where: { tenantId_key: { tenantId: string; key: string } };
        update: { value: unknown };
        create: { tenantId: string; key: string; value: unknown };
      }) => {
        const existing = metadata.find((row) => row.tenantId === where.tenantId_key.tenantId && row.key === where.tenantId_key.key);
        if (existing) {
          existing.value = update.value;
          writes.push({ tenantId: existing.tenantId, key: existing.key, value: update.value });
          return existing;
        }
        metadata.push(create);
        writes.push({ tenantId: create.tenantId, key: create.key, value: create.value });
        return create;
      },
    },
    auditLog: {
      findMany: async ({ where }: { where: { tenantId: string; action: string } }) => {
        auditQueries.push(where.action);
        return input.audits
          .filter((row) => row.tenantId === where.tenantId && row.action === where.action)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      },
    },
  };
  return { client, writes, auditQueries };
}

const tenantId = "11111111-2222-3333-4444-555555555555";

function modeRow(value: unknown): MetadataRow {
  return { tenantId, key: "operate_mode", value };
}

function manualAudit(daysAgo: number): AuditRow {
  return { tenantId, action: "tenant.operate_mode.update", detail: { operateMode: "manual" }, createdAt: new Date(Date.now() - daysAgo * 86_400_000) };
}

describe("readTenantOperateMode", () => {
  it("defaults to bot when the operate_mode row is absent", async () => {
    const { client } = makeClient({ metadata: [], audits: [] });
    expect(await readTenantOperateMode(client as never, tenantId)).toBe("bot");
  });
});

describe("readTenantEverManual", () => {
  it("returns the stored marker without touching audits when the row exists", async () => {
    const { client, writes, auditQueries } = makeClient({
      metadata: [{ tenantId, key: operateEverManualKey, value: true }],
      audits: [],
    });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(true);
    expect(writes).toHaveLength(0);
    expect(auditQueries).toHaveLength(0);
  });

  it("returns false from a stored false marker without touching audits", async () => {
    const { client, writes, auditQueries } = makeClient({
      metadata: [{ tenantId, key: operateEverManualKey, value: false }],
      audits: [manualAudit(1)],
    });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(false);
    expect(writes).toHaveLength(0);
    expect(auditQueries).toHaveLength(0);
  });

  it("treats a missing marker with current manual mode as ever-manual and backfills true", async () => {
    const { client, writes, auditQueries } = makeClient({
      metadata: [modeRow("manual")],
      audits: [],
    });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(true);
    expect(writes).toEqual([{ tenantId, key: operateEverManualKey, value: true }]);
    // 当前模式已是直接证据，不应再查审计。
    expect(auditQueries).toHaveLength(0);
    // 第二次读取直接命中标记行，不再重复回写。
    expect(await readTenantEverManual(client as never, tenantId)).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("recovers manual history from the audit log and backfills true", async () => {
    const { client, writes, auditQueries } = makeClient({
      metadata: [modeRow("bot")],
      audits: [manualAudit(3)],
    });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(true);
    expect(writes).toEqual([{ tenantId, key: operateEverManualKey, value: true }]);
    expect(auditQueries).toEqual(["tenant.operate_mode.update"]);
  });

  it("backfills false when no evidence matches, without misreporting", async () => {
    const { client, writes } = makeClient({
      metadata: [modeRow("bot")],
      audits: [{ tenantId, action: "tenant.operate_mode.update", detail: { operateMode: "bot" }, createdAt: new Date() }],
    });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(false);
    expect(writes).toEqual([{ tenantId, key: operateEverManualKey, value: false }]);
  });

  it("backfills false for a wall with no marker, no manual mode and no audits", async () => {
    const { client, writes } = makeClient({ metadata: [], audits: [] });
    expect(await readTenantEverManual(client as never, tenantId)).toBe(false);
    expect(writes).toEqual([{ tenantId, key: operateEverManualKey, value: false }]);
  });
});
