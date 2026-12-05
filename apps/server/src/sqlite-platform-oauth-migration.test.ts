import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { applySqliteBaseline, type SqliteMigrateLogger } from "@campux/db/src/migrate-sqlite";
import { getSqliteBaselineSql } from "./lib/sqlite-baseline";

const logger: SqliteMigrateLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
const PLATFORM_OAUTH_MIGRATION = "20261205180000_platform_level_oauth_clients";
const dbPath = "/tmp/campux-platform-oauth-sqlite-check.db";

function tenantIdIsNullable(db: Database): boolean {
  const column = db
    .query(`SELECT "notnull" AS is_not_null FROM pragma_table_info('OAuthClient') WHERE name = 'tenantId'`)
    .get() as { is_not_null: number } | null;
  if (!column) {
    throw new Error("OAuthClient.tenantId 不存在");
  }
  return column.is_not_null === 0;
}

describe("sqlite 平台级 OAuth 迁移", () => {
  try {
    unlinkSync(dbPath);
  } catch {
    // 库不存在时忽略。
  }

  test("新库：baseline 里 tenantId 已是可空，迁移幂等跳过", () => {
    const result = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(result.applied).toContain("0_sqlite_baseline");
    expect(result.skipped).toContain(PLATFORM_OAUTH_MIGRATION);

    const db = new Database(dbPath);
    expect(tenantIdIsNullable(db)).toBe(true);
    db.close();
  });

  test("老库：tenantId 为 NOT NULL 时能重建为可空且保留数据", () => {
    const db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("BEGIN");
    // 上一次失败运行可能留下中间表/索引，先清干净再退化 schema。
    db.exec(`DROP INDEX IF EXISTS "OAuthClient_tenantId_enabled_idx"`);
    db.exec(`DROP TABLE IF EXISTS "OAuthClient__old"`);
    // 退回到「平台级功能上线前」的 schema：tenantId NOT NULL。
    db.exec(`CREATE TABLE "OAuthClient__old" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "tenantId" TEXT NOT NULL,
      "clientId" TEXT NOT NULL,
      "clientSecretHash" TEXT,
      "name" TEXT NOT NULL,
      "description" TEXT,
      "enabled" BOOLEAN NOT NULL DEFAULT true,
      "pkceRequired" BOOLEAN NOT NULL DEFAULT true,
      "redirectUris" JSONB NOT NULL DEFAULT '[]',
      "scopes" JSONB NOT NULL DEFAULT '[]',
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "OAuthClient_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    db.exec(`CREATE INDEX "OAuthClient_tenantId_enabled_idx" ON "OAuthClient__old"("tenantId", "enabled")`);
    db.exec(`DROP TABLE "OAuthClient"`);
    db.exec(`ALTER TABLE "OAuthClient__old" RENAME TO "OAuthClient"`);
    db.exec(`DELETE FROM "OAuthClient"`);
    db.exec(`INSERT INTO "Tenant" ("id","slug","name","updatedAt") VALUES ('t1','wall-one','一号墙',CURRENT_TIMESTAMP)`);
    db.exec(`INSERT INTO "OAuthClient" ("id","tenantId","clientId","name","updatedAt")
             VALUES ('c1','t1','legacy-client','历史应用',CURRENT_TIMESTAMP)`);
    db.exec(`DELETE FROM "_prisma_migrations" WHERE migration_name = '${PLATFORM_OAUTH_MIGRATION}'`);
    db.exec("COMMIT");
    db.exec("PRAGMA foreign_keys=ON");
    db.close();

    const upgraded = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(upgraded.applied).toContain(PLATFORM_OAUTH_MIGRATION);

    const db2 = new Database(dbPath);
    expect(tenantIdIsNullable(db2)).toBe(true);
    // 历史数据必须原样保留（重建表不能丢行）。
    const kept = db2.query(`SELECT "clientId" AS clientId, "tenantId" AS tenantId FROM "OAuthClient"`).get() as
      | { clientId: string; tenantId: string | null }
      | null;
    expect(kept?.clientId).toBe("legacy-client");
    expect(kept?.tenantId).toBe("t1");
    // 重建后索引还在。
    expect(
      db2.query(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='OAuthClient_tenantId_enabled_idx'`).get(),
    ).not.toBeNull();
    // 允许写入平台级客户端（tenantId 为空）。
    db2.exec(`INSERT INTO "OAuthClient" ("id","tenantId","clientId","name","updatedAt")
              VALUES ('c2',NULL,'platform-client','平台应用',CURRENT_TIMESTAMP)`);
    expect(db2.query(`SELECT 1 FROM "OAuthClient" WHERE "tenantId" IS NULL`).get()).not.toBeNull();
    db2.close();

    // 可重复运行：第二次必须跳过而不是再重建一次。
    const again = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(again.skipped).toContain(PLATFORM_OAUTH_MIGRATION);
  });
});
