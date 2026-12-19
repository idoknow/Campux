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
const POST_COMMENT_MIGRATION = "20261219120000_add_post_comment";
const dbPath = "/tmp/campux-post-comment-sqlite-check.db";

function tableExists(db: Database, name: string): boolean {
  return Boolean(db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function indexExists(db: Database, name: string): boolean {
  return Boolean(db.query(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name));
}

describe("sqlite 网页评论 PostComment 迁移", () => {
  try {
    unlinkSync(dbPath);
  } catch {
    // 库不存在时忽略。
  }

  test("新库：baseline 已包含 PostComment，迁移幂等跳过", () => {
    const result = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(result.applied).toContain("0_sqlite_baseline");
    expect(result.skipped).toContain(POST_COMMENT_MIGRATION);

    const db = new Database(dbPath);
    expect(tableExists(db, "PostComment")).toBe(true);
    expect(indexExists(db, "PostComment_qzoneSyncState_idx")).toBe(true);
    db.close();
  });

  test("老库：缺少 PostComment 时补表和索引且保留既有数据", () => {
    const db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("BEGIN");
    db.exec(`DROP TABLE IF EXISTS "PostComment"`);
    db.exec(`INSERT INTO "Tenant" ("id","slug","name","updatedAt") VALUES ('t1','wall-one','一号墙',CURRENT_TIMESTAMP)`);
    db.exec(`DELETE FROM "_prisma_migrations" WHERE migration_name = '${POST_COMMENT_MIGRATION}'`);
    db.exec("COMMIT");
    db.exec("PRAGMA foreign_keys=ON");
    db.close();

    const upgraded = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(upgraded.applied).toContain(POST_COMMENT_MIGRATION);

    const db2 = new Database(dbPath);
    expect(tableExists(db2, "PostComment")).toBe(true);
    expect(indexExists(db2, "PostComment_tenantId_attemptId_createdAt_idx")).toBe(true);
    expect(indexExists(db2, "PostComment_postId_attemptId_createdAt_idx")).toBe(true);
    expect(indexExists(db2, "PostComment_attemptId_qzoneCommentId_idx")).toBe(true);
    expect(indexExists(db2, "PostComment_qzoneSyncState_idx")).toBe(true);
    const tenant = db2.query(`SELECT "name" AS name FROM "Tenant" WHERE "id" = 't1'`).get() as { name: string } | null;
    expect(tenant?.name).toBe("一号墙");
    db2.close();

    const again = applySqliteBaseline(getSqliteBaselineSql(), `file:${dbPath}`, logger);
    expect(again.skipped).toContain(POST_COMMENT_MIGRATION);
  });
});
