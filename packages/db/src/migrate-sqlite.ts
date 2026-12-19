import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

/**
 * SQLite 自包含迁移器。
 *
 * 单文件 / 自托管 SQLite 形态以派生 baseline 建库，并在每次启动时继续执行本文件登记的
 * 增量迁移。baseline 由 scripts/generate-sqlite-schema.ts 生成并在编译期内嵌。
 *
 * 记账：沿用与 Prisma 兼容的 `_prisma_migrations` 表，把 baseline 记作一条名为
 * `0_sqlite_baseline` 的迁移（checksum = sha256(baselineSql)）。重复启动时按 name 跳过，
 * 实现幂等。这样即便将来引入「sqlite 增量迁移目录」，也能与本 baseline 记账无缝衔接。
 *
 * 仅依赖 Bun 内置的 `bun:sqlite`，无需 Prisma 引擎，可在 Prisma Client 初始化之前安全运行。
 */

const SQLITE_BASELINE_NAME = "0_sqlite_baseline";
const FIRST_PRIVATE_MESSAGE_MIGRATION_NAME = "20260713120000_auto_register_on_first_private_message";
const LAST_PUBLISH_STARTED_AT_MIGRATION_NAME = "20260724090000_add_bot_last_publish_started_at";
const REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME = "20260815120000_add_bot_review_queue_reminder_at_all";
const VOTING_CAMPAIGNS_MIGRATION_NAME = "20260906120000_add_voting_campaigns";
const CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME = "20260906150000_add_campaign_admin_only";
const BROADCAST_NOTIFICATIONS_MIGRATION_NAME = "20260924120000_add_broadcast_notifications";
const TENANT_FEEDBACK_MIGRATION_NAME = "20260913140000_add_tenant_feedback";
const TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME = "20260913160000_add_tenant_feedback_messages";
const PLATFORM_FEEDBACK_MIGRATION_NAME = "20261113220000_add_platform_feedback";

const USER_GRADUATION_MIGRATION_NAME = "20260925120000_add_user_graduation";
const POST_PENDING_TAGS_MIGRATION_NAME = "20261004000000_add_pending_tags";
const MANUAL_PUBLISH_RECORD_MIGRATION_NAME = "20261122150000_add_manual_publish_record";
const EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME = "20261122170000_add_email_verification_and_user_merge";
const MERGE_PROMPT_DISMISSED_MIGRATION_NAME = "20261128170000_add_merge_prompt_dismissed";
const PLATFORM_OAUTH_CLIENT_MIGRATION_NAME = "20261205180000_platform_level_oauth_clients";
const POST_COMMENT_MIGRATION_NAME = "20261219120000_add_post_comment";
const AUTO_MODERATION_SCHEDULE_MIGRATION_NAME = "20261024120000_ai_auto_moderation_schedule_quota";
const PRIVATE_FORWARD_GROUP_MIGRATION_NAME = "20261029120000_add_private_forward_group";
const TENANT_PUBLISH_QUOTA_MIGRATION_NAME = "20261027120000_durable_tenant_publish_quota_reservations";
const SCHOOL_RELATIONS_MIGRATION_NAME = "20261031120000_add_school_relations";
const SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME = "20261031130000_add_school_relation_extractions";
const SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME = "20261031150000_school_relation_extraction_cursor";
const SCHOOL_ENTITY_ALIASES_MIGRATION_NAME = "20261031140000_school_entity_aliases";

const OLD_PRIVATE_MESSAGE_REPLY = `发送 #注册账号 可以用当前 QQ 注册本校园墙账号。
发送 #重置密码 可以重置你的登录密码。`;
const NEW_PRIVATE_MESSAGE_REPLY = `首次私聊会自动注册 Campux 账号。
发送 #投稿 开始投稿。
忘记密码时，请发送 #重置密码 获取新密码。`;

const PRISMA_MIGRATIONS_DDL_SQLITE = `CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "checksum" TEXT NOT NULL,
  "finished_at" DATETIME,
  "migration_name" TEXT NOT NULL,
  "logs" TEXT,
  "rolled_back_at" DATETIME,
  "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
)`;

export interface SqliteMigrateResult {
  applied: string[];
  skipped: string[];
}

export interface SqliteMigrateLogger {
  info: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

/**
 * 把 `file:/path/to.db` / `sqlite:/path` / 裸路径 归一化为磁盘文件路径。
 * 支持 `file:./data/campux.db`（相对当前工作目录）与 `file:/abs/path.db`（绝对）。
 */
export function sqliteFilePathFromUrl(databaseUrl: string): string {
  let p = databaseUrl.trim();
  if (p.startsWith("file:")) p = p.slice("file:".length);
  else if (p.startsWith("sqlite://")) p = p.slice("sqlite://".length);
  else if (p.startsWith("sqlite:")) p = p.slice("sqlite:".length);
  // 去掉可能的查询串（?connection_limit=... 之类，SQLite 用不到）
  const q = p.indexOf("?");
  if (q >= 0) p = p.slice(0, q);
  return p;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function applyReviewQueueReminderClaimSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const postTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Post'`)
    .get() as { present: number } | null;
  if (!postTable) return;

  if (doneNames.has(REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME)) {
    skipped.push(REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME);
    return;
  }

  const existingColumns = new Set(
    (db.query(`SELECT name FROM pragma_table_info('Post')`).all() as Array<{ name: string }>).map((column) => column.name),
  );

  logger.info({ migration: REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!existingColumns.has("reviewQueueReminderClaimedAt")) {
      try {
        db.exec(`ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimedAt" DATETIME`);
      } catch (error) {
        // 两个进程同时迁移时，另一个可能刚提交完；列已存在就不算失败。
        const message = error instanceof Error ? error.message : String(error);
        if (!/duplicate column name/i.test(message)) throw error;
      }
    }
    if (!existingColumns.has("reviewQueueReminderClaimToken")) {
      try {
        db.exec(`ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimToken" TEXT`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/duplicate column name/i.test(message)) throw error;
      }
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(
          `ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimedAt" DATETIME; ALTER TABLE "Post" ADD COLUMN "reviewQueueReminderClaimToken" TEXT`,
        ),
        REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME);
  applied.push(REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME);
  logger.info({ migration: REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME }, "sqlite incremental migration applied");
}

const REVIEW_QUEUE_REMINDER_CLAIM_MIGRATION_NAME = "20261218170000_add_review_queue_reminder_claim";

function ensurePostCommentReconcileColumns(db: Database): void {
  const columns = new Set(
    (db.query(`PRAGMA table_info("PostComment")`).all() as Array<{ name: string }>).map((column) => column.name),
  );
  const additions: Array<[string, string]> = [
    ["qzoneSyncPhase", "TEXT"],
    ["qzoneSyncSubmittedContent", "TEXT"],
    ["qzoneSyncExcludedIds", "JSONB"],
    ["qzoneSyncResolvedId", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE "PostComment" ADD COLUMN "${name}" ${type}`);
    }
  }
}

function applyPostCommentSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  const postTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Post'`)
    .get() as { present: number } | null;
  if (!tenantTable || !postTable) return;

  const existingTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'PostComment'`)
    .get() as { present: number } | null;
  if (existingTable) {
    ensurePostCommentReconcileColumns(db);
  }
  if (doneNames.has(POST_COMMENT_MIGRATION_NAME)) {
    skipped.push(POST_COMMENT_MIGRATION_NAME);
    return;
  }
  if (existingTable) {
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [randomUUID(), checksumOf("post comment table already present"), POST_COMMENT_MIGRATION_NAME],
    );
    doneNames.add(POST_COMMENT_MIGRATION_NAME);
    skipped.push(POST_COMMENT_MIGRATION_NAME);
    return;
  }

  logger.info({ migration: POST_COMMENT_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE "PostComment" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "tenantId" TEXT NOT NULL,
      "postId" TEXT NOT NULL,
      "attemptId" TEXT,
      "authorUserId" TEXT NOT NULL,
      "content" TEXT NOT NULL,
      "replyToId" TEXT,
      "replyToQzoneCommentId" TEXT,
      "status" TEXT NOT NULL DEFAULT 'visible',
      "deletedAt" DATETIME,
      "deletedById" TEXT,
      "qzoneSyncState" TEXT NOT NULL DEFAULT 'none',
      "qzoneSyncError" TEXT,
      "qzoneSyncPhase" TEXT,
      "qzoneSyncSubmittedContent" TEXT,
      "qzoneSyncExcludedIds" JSONB,
      "qzoneSyncResolvedId" TEXT,
      "qzoneCommentId" TEXT,
      "syncedViaAt" BOOLEAN,
      "syncAttempts" INTEGER NOT NULL DEFAULT 0,
      "notifiedReplyIds" JSONB,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "PostComment_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "PostComment_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
      CONSTRAINT "PostComment_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "PostComment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
    )`);
    db.exec(`CREATE INDEX "PostComment_tenantId_attemptId_createdAt_idx" ON "PostComment"("tenantId", "attemptId", "createdAt")`);
    db.exec(`CREATE INDEX "PostComment_postId_attemptId_createdAt_idx" ON "PostComment"("postId", "attemptId", "createdAt")`);
    db.exec(`CREATE INDEX "PostComment_attemptId_qzoneCommentId_idx" ON "PostComment"("attemptId", "qzoneCommentId")`);
    db.exec(`CREATE INDEX "PostComment_qzoneSyncState_idx" ON "PostComment"("qzoneSyncState")`);
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf("create post comment table and indexes"),
        POST_COMMENT_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(POST_COMMENT_MIGRATION_NAME);
  applied.push(POST_COMMENT_MIGRATION_NAME);
  logger.info({ migration: POST_COMMENT_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyFirstPrivateMessageSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const botTable = db
    .query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'BotAccount'`)
    .get() as { sql: string } | null;
  // Small migration-unit tests and pre-Campux databases may not contain this product table.
  if (!botTable) return;

  if (doneNames.has(FIRST_PRIVATE_MESSAGE_MIGRATION_NAME)) {
    skipped.push(FIRST_PRIVATE_MESSAGE_MIGRATION_NAME);
    return;
  }

  const oldDefault = `DEFAULT ${sqlStringLiteral(OLD_PRIVATE_MESSAGE_REPLY)}`;
  const newDefault = `DEFAULT ${sqlStringLiteral(NEW_PRIVATE_MESSAGE_REPLY)}`;
  const schemaObjects = db
    .query(
      `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = 'BotAccount' AND type IN ('index', 'trigger') AND sql IS NOT NULL
       ORDER BY type, name`,
    )
    .all() as Array<{ type: string; name: string; sql: string }>;

  logger.info({ migration: FIRST_PRIVATE_MESSAGE_MIGRATION_NAME }, "applying sqlite incremental migration");
  // Rebuilding a referenced table requires foreign_keys=OFF outside the transaction. The
  // transaction plus foreign_key_check still makes the operation atomic and integrity-checked.
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec("BEGIN");
  try {
    // The DDL stored in sqlite_master may use ' literals or '' escaped form; we check by SQL content.
    const currentDefault = (
      db.query(`SELECT "dflt_value" FROM pragma_table_info('BotAccount') WHERE name = 'userMessageReply'`).get() as { dflt_value: string | null } | null
    )?.dflt_value ?? null;
    if (currentDefault === newDefault || currentDefault === sqlStringLiteral(newDefault)) {
      // Already on the new default — nothing to do.
    } else if (botTable.sql.includes(oldDefault)) {
      const temporaryTable = "BotAccount__first_private_message_migration";
      const createSql = botTable.sql
        .replace(/^CREATE TABLE\s+"?BotAccount"?/i, `CREATE TABLE ${quoteIdentifier(temporaryTable)}`)
        .replace(oldDefault, newDefault);
      if (createSql === botTable.sql || !createSql.includes(newDefault)) {
        throw new Error("could not rewrite BotAccount userMessageReply default");
      }

      const columns = (
        db.query(`SELECT name FROM pragma_table_info('BotAccount') ORDER BY cid`).all() as Array<{ name: string }>
      ).map((row) => quoteIdentifier(row.name));
      const columnList = columns.join(", ");
      db.exec(createSql);
      db.exec(
        `INSERT INTO ${quoteIdentifier(temporaryTable)} (${columnList}) SELECT ${columnList} FROM "BotAccount"`,
      );
      db.exec(`DROP TABLE "BotAccount"`);
      db.exec(`ALTER TABLE ${quoteIdentifier(temporaryTable)} RENAME TO "BotAccount"`);
      for (const schemaObject of schemaObjects) {
        db.exec(schemaObject.sql);
      }
    } else {
      throw new Error("BotAccount userMessageReply has an unrecognized default; refusing unsafe schema rewrite");
    }

    db.run(`UPDATE "BotAccount" SET "userMessageReply" = ? WHERE "userMessageReply" = ?`, [
      NEW_PRIVATE_MESSAGE_REPLY,
      OLD_PRIVATE_MESSAGE_REPLY,
    ]);
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`${oldDefault}\n${newDefault}`),
        FIRST_PRIVATE_MESSAGE_MIGRATION_NAME,
      ],
    );
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }

  doneNames.add(FIRST_PRIVATE_MESSAGE_MIGRATION_NAME);
  applied.push(FIRST_PRIVATE_MESSAGE_MIGRATION_NAME);
  logger.info({ migration: FIRST_PRIVATE_MESSAGE_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyLastPublishStartedAtSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const botTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'BotAccount'`)
    .get() as { present: number } | null;
  if (!botTable) return;

  if (doneNames.has(LAST_PUBLISH_STARTED_AT_MIGRATION_NAME)) {
    skipped.push(LAST_PUBLISH_STARTED_AT_MIGRATION_NAME);
    return;
  }

  const publishStartedColumn = db
    .query(`SELECT 1 AS present FROM pragma_table_info('BotAccount') WHERE name = 'lastPublishStartedAt'`)
    .get() as { present: number } | null;
  const hasColumn = publishStartedColumn !== null;

  logger.info({ migration: LAST_PUBLISH_STARTED_AT_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      db.exec(`ALTER TABLE "BotAccount" ADD COLUMN "lastPublishStartedAt" DATETIME`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "BotAccount" ADD COLUMN "lastPublishStartedAt" DATETIME`),
        LAST_PUBLISH_STARTED_AT_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(LAST_PUBLISH_STARTED_AT_MIGRATION_NAME);
  applied.push(LAST_PUBLISH_STARTED_AT_MIGRATION_NAME);
  logger.info({ migration: LAST_PUBLISH_STARTED_AT_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyReviewQueueReminderAtAllSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const botTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'BotAccount'`)
    .get() as { present: number } | null;
  if (!botTable) return;

  if (doneNames.has(REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME)) {
    skipped.push(REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME);
    return;
  }

  const reminderAtAllColumn = db
    .query(`SELECT 1 AS present FROM pragma_table_info('BotAccount') WHERE name = 'reviewQueueReminderAtAll'`)
    .get() as { present: number } | null;
  const hasColumn = reminderAtAllColumn !== null;

  logger.info({ migration: REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      db.exec(`ALTER TABLE "BotAccount" ADD COLUMN "reviewQueueReminderAtAll" BOOLEAN NOT NULL DEFAULT false`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "BotAccount" ADD COLUMN "reviewQueueReminderAtAll" BOOLEAN NOT NULL DEFAULT false`),
        REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME);
  applied.push(REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME);
  logger.info({ migration: REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * Campaign.adminOnly「仅管理可见」开关的 SQLite 增量迁移。
 * 老库没有该列时补上；新库由刷新后的 baseline 自带，迁移会幂等跳过。
 */
function applyCampaignAdminOnlySqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const campaignTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Campaign'`)
    .get() as { present: number } | null;
  if (!campaignTable) return;

  if (doneNames.has(CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME)) {
    skipped.push(CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME);
    return;
  }

  const adminOnlyColumn = db
    .query(`SELECT 1 AS present FROM pragma_table_info('Campaign') WHERE name = 'adminOnly'`)
    .get() as { present: number } | null;
  const hasColumn = adminOnlyColumn !== null;

  logger.info({ migration: CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      db.exec(`ALTER TABLE "Campaign" ADD COLUMN "adminOnly" BOOLEAN NOT NULL DEFAULT false`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Campaign" ADD COLUMN "adminOnly" BOOLEAN NOT NULL DEFAULT false`),
        CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME);
  applied.push(CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME);
  logger.info({ migration: CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * 竞选表的 SQLite 增量迁移：只补 Tenant 的编号列；Campaign / CampaignOption /
 * CampaignVote 三张全新表由刷新后的 baseline DDL 创建（SQLite 不建 enum，
 * status 为 TEXT 并靠应用层校验取值）。
 */
function applyVotingCampaignsSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  if (!tenantTable) return;

  if (doneNames.has(VOTING_CAMPAIGNS_MIGRATION_NAME)) {
    skipped.push(VOTING_CAMPAIGNS_MIGRATION_NAME);
    return;
  }

  const displayColumn = db
    .query(`SELECT 1 AS present FROM pragma_table_info('Tenant') WHERE name = 'nextCampaignDisplayId'`)
    .get() as { present: number } | null;
  const hasColumn = displayColumn !== null;

  logger.info({ migration: VOTING_CAMPAIGNS_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      db.exec(`ALTER TABLE "Tenant" ADD COLUMN "nextCampaignDisplayId" INTEGER NOT NULL DEFAULT 1`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Tenant" ADD COLUMN "nextCampaignDisplayId" INTEGER NOT NULL DEFAULT 1`),
        VOTING_CAMPAIGNS_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(VOTING_CAMPAIGNS_MIGRATION_NAME);
  applied.push(VOTING_CAMPAIGNS_MIGRATION_NAME);
  logger.info({ migration: VOTING_CAMPAIGNS_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * 广播通知的 SQLite 增量迁移：为老库补 Tenant 编号列与 TenantBroadcast /
 * TenantBroadcastVersion 两张新表（全新库由刷新后的 baseline 自带，迁移会幂等跳过）。
 * 与 Campaign 系列一致：SQLite 不建 enum，TenantRole 仍为 TEXT，由应用层校验取值。
 */
function applyBroadcastNotificationsSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  if (!tenantTable) return;

  if (doneNames.has(BROADCAST_NOTIFICATIONS_MIGRATION_NAME)) {
    skipped.push(BROADCAST_NOTIFICATIONS_MIGRATION_NAME);
    return;
  }

  const hasDisplayColumn =
    db
      .query(`SELECT 1 AS present FROM pragma_table_info('Tenant') WHERE name = 'nextBroadcastDisplayId'`)
      .get() !== null;
  const hasBroadcastTable =
    db
      .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'TenantBroadcast'`)
      .get() !== null;
  const hasVersionTable =
    db
      .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'TenantBroadcastVersion'`)
      .get() !== null;

  logger.info({ migration: BROADCAST_NOTIFICATIONS_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasDisplayColumn) {
      db.exec(`ALTER TABLE "Tenant" ADD COLUMN "nextBroadcastDisplayId" INTEGER NOT NULL DEFAULT 1`);
    }
    if (!hasBroadcastTable) {
      db.exec(
        `CREATE TABLE "TenantBroadcast" (
           "id" TEXT NOT NULL PRIMARY KEY,
           "tenantId" TEXT NOT NULL,
           "displayId" INTEGER NOT NULL,
           "authorId" TEXT NOT NULL,
           "content" TEXT NOT NULL,
           "endsAt" DATETIME NOT NULL,
           "broadcastCount" INTEGER NOT NULL DEFAULT 0,
           "modified" BOOLEAN NOT NULL DEFAULT false,
           "removedAt" DATETIME,
           "removedById" TEXT,
           "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           "updatedAt" DATETIME NOT NULL,
           CONSTRAINT "TenantBroadcast_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
           CONSTRAINT "TenantBroadcast_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
         )`,
      );
      db.exec(`CREATE UNIQUE INDEX "TenantBroadcast_tenantId_displayId_key" ON "TenantBroadcast"("tenantId", "displayId")`);
      db.exec(`CREATE INDEX "TenantBroadcast_tenantId_endsAt_idx" ON "TenantBroadcast"("tenantId", "endsAt")`);
      db.exec(`CREATE INDEX "TenantBroadcast_tenantId_authorId_idx" ON "TenantBroadcast"("tenantId", "authorId")`);
    }
    if (!hasVersionTable) {
      db.exec(
        `CREATE TABLE "TenantBroadcastVersion" (
           "id" TEXT NOT NULL PRIMARY KEY,
           "broadcastId" TEXT NOT NULL,
           "version" INTEGER NOT NULL,
           "content" TEXT NOT NULL,
           "changedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           "endsAt" DATETIME NOT NULL,
           "broadcastCount" INTEGER NOT NULL DEFAULT 0,
           "changedById" TEXT NOT NULL,
           CONSTRAINT "TenantBroadcastVersion_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "TenantBroadcast" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
           CONSTRAINT "TenantBroadcastVersion_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
         )`,
      );
      db.exec(`CREATE UNIQUE INDEX "TenantBroadcastVersion_broadcastId_version_key" ON "TenantBroadcastVersion"("broadcastId", "version")`);
      db.exec(`CREATE INDEX "TenantBroadcastVersion_broadcastId_idx" ON "TenantBroadcastVersion"("broadcastId")`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Tenant" ADD COLUMN "nextBroadcastDisplayId" INTEGER NOT NULL DEFAULT 1`),
        BROADCAST_NOTIFICATIONS_MIGRATION_NAME,
      ],
    );
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(BROADCAST_NOTIFICATIONS_MIGRATION_NAME);
  applied.push(BROADCAST_NOTIFICATIONS_MIGRATION_NAME);
  logger.info({ migration: BROADCAST_NOTIFICATIONS_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * 毕业去向的 SQLite 增量迁移：为老库补 Tenant 编号列与 UserGraduation 表。
 * 与 Campaign / Broadcast 系列一致：SQLite 不建 enum，status 存为 TEXT。
 */
function applyUserGraduationSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  if (!tenantTable) return;

  if (doneNames.has(USER_GRADUATION_MIGRATION_NAME)) {
    skipped.push(USER_GRADUATION_MIGRATION_NAME);
    return;
  }

  const hasDisplayColumn =
    db
      .query(`SELECT 1 AS present FROM pragma_table_info('Tenant') WHERE name = 'nextGraduationDisplayId'`)
      .get() !== null;
  const hasGraduationTable =
    db
      .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'UserGraduation'`)
      .get() !== null;

  logger.info({ migration: USER_GRADUATION_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasDisplayColumn) {
      db.exec(`ALTER TABLE "Tenant" ADD COLUMN "nextGraduationDisplayId" INTEGER NOT NULL DEFAULT 1`);
    }
    if (!hasGraduationTable) {
      db.exec(
        `CREATE TABLE "UserGraduation" (
           "id" TEXT NOT NULL PRIMARY KEY,
           "tenantId" TEXT NOT NULL,
           "displayId" INTEGER NOT NULL,
           "authorId" TEXT NOT NULL,
           "graduationYear" INTEGER NOT NULL,
           "classYear" INTEGER NOT NULL,
           "education" TEXT NOT NULL,
           "destination" TEXT NOT NULL,
           "status" TEXT NOT NULL DEFAULT 'pending_approval',
           "rejectReason" TEXT,
           "reviewedById" TEXT,
           "reviewedAt" DATETIME,
           "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           "updatedAt" DATETIME NOT NULL,
           CONSTRAINT "UserGraduation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
           CONSTRAINT "UserGraduation_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
         )`,
      );
      db.exec(`CREATE UNIQUE INDEX "UserGraduation_tenantId_displayId_key" ON "UserGraduation"("tenantId", "displayId")`);
      db.exec(`CREATE INDEX "UserGraduation_tenantId_status_idx" ON "UserGraduation"("tenantId", "status")`);
      db.exec(`CREATE INDEX "UserGraduation_tenantId_graduationYear_idx" ON "UserGraduation"("tenantId", "graduationYear")`);
      db.exec(`CREATE INDEX "UserGraduation_tenantId_classYear_idx" ON "UserGraduation"("tenantId", "classYear")`);
      db.exec(`CREATE INDEX "UserGraduation_tenantId_destination_idx" ON "UserGraduation"("tenantId", "destination")`);
      db.exec(`CREATE INDEX "UserGraduation_tenantId_authorId_idx" ON "UserGraduation"("tenantId", "authorId")`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Tenant" ADD COLUMN "nextGraduationDisplayId" INTEGER NOT NULL DEFAULT 1`),
        USER_GRADUATION_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(USER_GRADUATION_MIGRATION_NAME);
  applied.push(USER_GRADUATION_MIGRATION_NAME);
  logger.info({ migration: USER_GRADUATION_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * 应用 SQLite baseline 建库脚本及后续增量迁移（幂等）。
 *
 * @param baselineSql 内嵌的建库 DDL（sqlite-baseline.sql 文本）
 * @param databaseUrl 形如 `file:./data/campux.db`
 */

/**
 * TenantFeedback:意见反馈存档表。老库缺表时补建。
 */
function applyTenantFeedbackSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  if (!tenantTable) return;

  if (doneNames.has(TENANT_FEEDBACK_MIGRATION_NAME)) {
    skipped.push(TENANT_FEEDBACK_MIGRATION_NAME);
    return;
  }

  const table = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'TenantFeedback'`)
    .get() as { present: number } | null;
  const hasTable = table !== null;

  logger.info({ migration: TENANT_FEEDBACK_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasTable) {
      db.exec(`CREATE TABLE "TenantFeedback" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "tenantId" TEXT NOT NULL,
        "authorId" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "groupMessageId" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "TenantFeedback_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "TenantFeedback_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )`);
      db.exec(`CREATE INDEX "TenantFeedback_tenantId_createdAt_idx" ON "TenantFeedback"("tenantId", "createdAt")`);
      db.exec(`CREATE INDEX "TenantFeedback_tenantId_authorId_createdAt_idx" ON "TenantFeedback"("tenantId", "authorId", "createdAt")`);
    }
    // 修复已有 TenantFeedback 表：补 groupMessageId 列与索引
    if (hasTable) {
      const groupCol = db
        .query(`SELECT 1 AS present FROM pragma_table_info('TenantFeedback') WHERE name = 'groupMessageId'`)
        .get() as { present: number } | null;
      if (!groupCol) {
        db.exec(`ALTER TABLE "TenantFeedback" ADD COLUMN "groupMessageId" TEXT`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS "TenantFeedback_tenantId_groupMessageId_idx" ON "TenantFeedback"("tenantId", "groupMessageId")`);
    }
    const checksumSeed = hasTable ? "create-tenant-feedback-present" : "create-tenant-feedback-missing";
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [randomUUID(), checksumOf(checksumSeed), TENANT_FEEDBACK_MIGRATION_NAME],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  doneNames.add(TENANT_FEEDBACK_MIGRATION_NAME);
  applied.push(TENANT_FEEDBACK_MIGRATION_NAME);
  logger.info({ migration: TENANT_FEEDBACK_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * TenantFeedback.groupMessageId + TenantFeedbackMessage:意见对话。
 */
function applyTenantFeedbackMessagesSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const feedbackTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'TenantFeedback'`)
    .get() as { present: number } | null;
  if (!feedbackTable) return;

  if (doneNames.has(TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME)) {
    skipped.push(TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME);
    return;
  }

  const messageTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'TenantFeedbackMessage'`)
    .get() as { present: number } | null;
  const hasMessageTable = messageTable !== null;

  logger.info({ migration: TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasMessageTable) {
      db.exec(`CREATE TABLE "TenantFeedbackMessage" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "feedbackId" TEXT NOT NULL,
        "tenantId" TEXT NOT NULL,
        "role" TEXT NOT NULL,
        "authorId" TEXT,
        "authorLabel" TEXT,
        "content" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "TenantFeedbackMessage_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "TenantFeedback" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )`);
      db.exec(`CREATE INDEX "TenantFeedbackMessage_feedbackId_createdAt_idx" ON "TenantFeedbackMessage"("feedbackId", "createdAt")`);
      db.exec(`CREATE INDEX "TenantFeedbackMessage_tenantId_createdAt_idx" ON "TenantFeedbackMessage"("tenantId", "createdAt")`);
    }
    const checksumSeed = hasMessageTable ? "feedback-messages-present" : "feedback-messages-created";
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [randomUUID(), checksumOf(checksumSeed), TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  doneNames.add(TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME);
  applied.push(TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME);
  logger.info({ migration: TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * Post.pendingTags（审核队列标签暂存列）的 SQLite 增量迁移。
 * 老库没有该列时补上；新库由刷新后的 baseline 自带，迁移会幂等跳过。
 */
function applyPostPendingTagsSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const postTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Post'`)
    .get() as { present: number } | null;
  if (!postTable) return;

  if (doneNames.has(POST_PENDING_TAGS_MIGRATION_NAME)) {
    skipped.push(POST_PENDING_TAGS_MIGRATION_NAME);
    return;
  }

  const pendingTagsColumn = db
    .query(`SELECT 1 AS present FROM pragma_table_info('Post') WHERE name = 'pendingTags'`)
    .get() as { present: number } | null;
  const hasColumn = pendingTagsColumn !== null;

  logger.info({ migration: POST_PENDING_TAGS_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      db.exec(`ALTER TABLE "Post" ADD COLUMN "pendingTags" TEXT`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Post" ADD COLUMN "pendingTags" TEXT`),
        POST_PENDING_TAGS_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(POST_PENDING_TAGS_MIGRATION_NAME);
  applied.push(POST_PENDING_TAGS_MIGRATION_NAME);
  logger.info({ migration: POST_PENDING_TAGS_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * Post.manualPublishedAt / manualPublishUrl：无 Bot 模式手动发布留痕。
 * 老库缺列时补齐；新库已包含在 baseline 里。
 */
function applyManualPublishRecordSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const postTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Post'`)
    .get() as { present: number } | null;
  if (!postTable) return;

  if (doneNames.has(MANUAL_PUBLISH_RECORD_MIGRATION_NAME)) {
    skipped.push(MANUAL_PUBLISH_RECORD_MIGRATION_NAME);
    return;
  }

  const hasColumn = (name: string) =>
    (db.query(`SELECT 1 AS present FROM pragma_table_info('Post') WHERE name = ${JSON.stringify(name)}`).get() as { present: number } | null) !== null;
  const missingColumns = (["manualPublishedAt", "manualPublishUrl"] as const).filter((name) => !hasColumn(name));

  logger.info({ migration: MANUAL_PUBLISH_RECORD_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    for (const name of missingColumns) {
      db.exec(`ALTER TABLE "Post" ADD COLUMN "${name}" ${name === "manualPublishedAt" ? "DATETIME" : "TEXT"}`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "Post" ADD COLUMN "manualPublishedAt" DATETIME, "manualPublishUrl" TEXT`),
        MANUAL_PUBLISH_RECORD_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(MANUAL_PUBLISH_RECORD_MIGRATION_NAME);
  applied.push(MANUAL_PUBLISH_RECORD_MIGRATION_NAME);
  logger.info({ migration: MANUAL_PUBLISH_RECORD_MIGRATION_NAME }, "sqlite incremental migration applied");
}

/**
 * User.mergedAt / mergedIntoUserId + UserMerge 表：账号合并留痕。
 * 老库缺列/缺表时补齐；新库已包含在 baseline 里。
 */
function applyEmailVerifyUserMergeSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const userTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'User'`)
    .get() as { present: number } | null;
  if (!userTable) return;

  if (doneNames.has(EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME)) {
    skipped.push(EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME);
    return;
  }

  const hasColumn = (name: string) =>
    (db.query(`SELECT 1 AS present FROM pragma_table_info('User') WHERE name = ${JSON.stringify(name)}`).get() as { present: number } | null) !== null;
  const missingColumns = (["mergedAt", "mergedIntoUserId"] as const).filter((name) => !hasColumn(name));
  const hasMergeTable =
    db.query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'UserMerge'`).get() !== null;

  logger.info({ migration: EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    for (const name of missingColumns) {
      db.exec(`ALTER TABLE "User" ADD COLUMN "${name}" ${name === "mergedAt" ? "DATETIME" : "TEXT"}`);
    }
    if (!hasMergeTable) {
      db.exec(`CREATE TABLE "UserMerge" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "tenantId" TEXT NOT NULL,
        "oldUserId" TEXT NOT NULL,
        "newUserId" TEXT NOT NULL,
        "oldQqUin" BIGINT NOT NULL,
        "newQqUin" BIGINT NOT NULL,
        "oldEmail" TEXT,
        "migratedPosts" INTEGER NOT NULL DEFAULT 0,
        "migratedMemberships" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.exec(`CREATE INDEX "UserMerge_tenantId_createdAt_idx" ON "UserMerge"("tenantId", "createdAt")`);
      db.exec(`CREATE INDEX "UserMerge_oldUserId_idx" ON "UserMerge"("oldUserId")`);
      db.exec(`CREATE INDEX "UserMerge_newUserId_idx" ON "UserMerge"("newUserId")`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "User" ADD COLUMN "mergedAt" DATETIME, "mergedIntoUserId" TEXT; CREATE TABLE "UserMerge"`),
        EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME);
  applied.push(EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME);
  logger.info({ migration: EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyMergePromptDismissedSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const userTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'User'`)
    .get() as { present: number } | null;
  if (!userTable) return;

  if (doneNames.has(MERGE_PROMPT_DISMISSED_MIGRATION_NAME)) {
    skipped.push(MERGE_PROMPT_DISMISSED_MIGRATION_NAME);
    return;
  }

  const hasColumn =
    (db.query(`SELECT 1 AS present FROM pragma_table_info('User') WHERE name = 'accountMergePromptDismissedAt'`).get() as { present: number } | null) !== null;

  logger.info({ migration: MERGE_PROMPT_DISMISSED_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasColumn) {
      try {
        db.exec(`ALTER TABLE "User" ADD COLUMN "accountMergePromptDismissedAt" DATETIME`);
      } catch (error) {
        // 两个进程同时迁移时，另一个可能刚提交完；列已存在就不算失败。
        const message = error instanceof Error ? error.message : String(error);
        if (!/duplicate column name/i.test(message)) throw error;
      }
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "User" ADD COLUMN "accountMergePromptDismissedAt" DATETIME`),
        MERGE_PROMPT_DISMISSED_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(MERGE_PROMPT_DISMISSED_MIGRATION_NAME);
  applied.push(MERGE_PROMPT_DISMISSED_MIGRATION_NAME);
  logger.info({ migration: MERGE_PROMPT_DISMISSED_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyTenantPublishQuotaReservationSqliteMigration(db: Database, doneNames: Set<string>, applied: string[], skipped: string[], logger: SqliteMigrateLogger): void {
  if (doneNames.has(TENANT_PUBLISH_QUOTA_MIGRATION_NAME)) { skipped.push(TENANT_PUBLISH_QUOTA_MIGRATION_NAME); return; }
  const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='TenantPublishQuotaReservation'").get() !== null;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Tenant'").get() || !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Post'").get()) return;
  logger.info({ migration: TENANT_PUBLISH_QUOTA_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasTable) db.exec(`CREATE TABLE "TenantPublishQuotaReservation" (
      "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL, "postId" TEXT NOT NULL,
      "periodType" TEXT NOT NULL CHECK ("periodType" IN ('hourly', 'daily')), "periodStart" DATETIME NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'reserved' CHECK ("status" IN ('reserved', 'consumed', 'released')),
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "TenantPublishQuotaReservation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "TenantPublishQuotaReservation_tenantId_postId_fkey" FOREIGN KEY ("tenantId", "postId") REFERENCES "Post"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE)`);
    else {
      const columns = db.query(`PRAGMA table_info("TenantPublishQuotaReservation")`).all() as Array<{ name: string }>;
      const indexes = db.query(`PRAGMA index_list("TenantPublishQuotaReservation")`).all() as Array<{ name: string; unique: number }>;
      const fks = db.query(`PRAGMA foreign_key_list("TenantPublishQuotaReservation")`).all() as Array<{ table: string; from: string; to: string; seq: number }>;
      const grouped = new Map<string, Array<{ from: string; to: string; seq: number }>>();
      for (const fk of fks) grouped.set(fk.table, [...(grouped.get(fk.table) ?? []), fk]);
      const postFk = (grouped.get("Post") ?? []).sort((a, b) => a.seq - b.seq);
      const tenantFk = (grouped.get("Tenant") ?? []).sort((a, b) => a.seq - b.seq);
      const indexColumns = (name: string) => (db.query(`PRAGMA index_info(${JSON.stringify(name)})`).all() as Array<{ seqno: number; name: string }>).sort((a, b) => a.seqno - b.seqno).map((column) => column.name);
      const required = ["id", "tenantId", "postId", "periodType", "periodStart", "status", "createdAt", "updatedAt"];
      if (required.some((name) => !columns.some((column) => column.name === name)) ||
        !indexes.some((index) => index.unique && index.name === "TenantPublishQuotaReservation_tenantId_postId_periodType_periodStart_key" && indexColumns(index.name).join(",") === "tenantId,postId,periodType,periodStart") ||
        !indexes.some((index) => !index.unique && index.name === "TenantPublishQuotaReservation_tenantId_periodType_periodStart_status_idx" && indexColumns(index.name).join(",") === "tenantId,periodType,periodStart,status") ||
        tenantFk.length !== 1 || tenantFk[0]?.from !== "tenantId" || tenantFk[0]?.to !== "id" ||
        postFk.length !== 2 || postFk[0]?.from !== "tenantId" || postFk[0]?.to !== "tenantId" || postFk[1]?.from !== "postId" || postFk[1]?.to !== "id") {
        throw new Error("Existing TenantPublishQuotaReservation table has an incompatible schema; refusing to mark migration applied");
      }
      const tableSql = (db.query(`SELECT sql FROM sqlite_master WHERE type='table' AND name='TenantPublishQuotaReservation'`).get() as { sql: string }).sql;
      if (!tableSql.includes("'hourly'") || !tableSql.includes("'daily'") || !tableSql.includes("'consumed'") || !tableSql.includes("'released'")) {
        throw new Error("Existing TenantPublishQuotaReservation table lacks period/status CHECK constraints");
      }
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "TenantPublishQuotaReservation_tenantId_postId_periodType_periodStart_key" ON "TenantPublishQuotaReservation"("tenantId", "postId", "periodType", "periodStart")`);
    db.exec(`CREATE INDEX IF NOT EXISTS "TenantPublishQuotaReservation_tenantId_periodType_periodStart_status_idx" ON "TenantPublishQuotaReservation"("tenantId", "periodType", "periodStart", "status")`);
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length) throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    db.run(`INSERT INTO "_prisma_migrations" ("id","checksum","migration_name","started_at","finished_at","applied_steps_count") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`, [randomUUID(), checksumOf("durable tenant publish quota reservations"), TENANT_PUBLISH_QUOTA_MIGRATION_NAME]);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  doneNames.add(TENANT_PUBLISH_QUOTA_MIGRATION_NAME); applied.push(TENANT_PUBLISH_QUOTA_MIGRATION_NAME);
}

function applyAutoModerationScheduleSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  if (doneNames.has(AUTO_MODERATION_SCHEDULE_MIGRATION_NAME)) {
    skipped.push(AUTO_MODERATION_SCHEDULE_MIGRATION_NAME);
    return;
  }

  const hasTable = (name: string): boolean =>
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
  // A database predating these AI tables is not yet eligible for this migration.
  if (!hasTable("Tenant") || !hasTable("PostAiAnalysis") || !hasTable("AiFeedback")) return;

  logger.info({ migration: AUTO_MODERATION_SCHEDULE_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    const analysisColumns = new Set(
      (db.query(`PRAGMA table_info("PostAiAnalysis")`).all() as Array<{ name: string }>).map(({ name }) => name),
    );
    const additions = [
      ["autoDecision", "TEXT"],
      ["autoDecisionReason", "TEXT"],
      ["autoDecisionAt", "DATETIME"],
      ["autoDecisionExecuteAfter", "DATETIME"],
      ["autoDecisionCancelledAt", "DATETIME"],
      ["autoDecisionExecutingAt", "DATETIME"],
      ["autoDecisionLeaseAt", "DATETIME"],
    ] as const;
    for (const [name, type] of additions) {
      if (!analysisColumns.has(name)) db.exec(`ALTER TABLE "PostAiAnalysis" ADD COLUMN "${name}" ${type}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS "PostAiAnalysis_tenantId_autoDecision_autoDecisionExecuteAfter_idx" ON "PostAiAnalysis"("tenantId", "autoDecision", "autoDecisionExecuteAfter")`);

    const feedbackColumns = new Set(
      (db.query(`PRAGMA table_info("AiFeedback")`).all() as Array<{ name: string }>).map(({ name }) => name),
    );
    if (!feedbackColumns.has("categories")) {
      db.exec(`ALTER TABLE "AiFeedback" ADD COLUMN "categories" TEXT NOT NULL DEFAULT '[]'`);
    }

    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);

    db.run(
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "finished_at", "applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [randomUUID(), checksumOf("auto moderation durable schedule"), AUTO_MODERATION_SCHEDULE_MIGRATION_NAME],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  doneNames.add(AUTO_MODERATION_SCHEDULE_MIGRATION_NAME);
  applied.push(AUTO_MODERATION_SCHEDULE_MIGRATION_NAME);
  logger.info({ migration: AUTO_MODERATION_SCHEDULE_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyPrivateForwardGroupSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const botTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'BotAccount'`)
    .get() as { present: number } | null;
  if (!botTable) return;

  if (doneNames.has(PRIVATE_FORWARD_GROUP_MIGRATION_NAME)) {
    skipped.push(PRIVATE_FORWARD_GROUP_MIGRATION_NAME);
    return;
  }

  logger.info({ migration: PRIVATE_FORWARD_GROUP_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    const columns = new Set(
      (db.query(`PRAGMA table_info("BotAccount")`).all() as Array<{ name: string }>).map(({ name }) => name),
    );
    if (!columns.has("privateForwardGroupId")) {
      db.exec(`ALTER TABLE "BotAccount" ADD COLUMN "privateForwardGroupId" TEXT`);
    }
    // 升级前所有墙号的私聊消息都转发到审核群；迁移后沿用同一目标，避免静默丢失转发。
    db.exec(
      `UPDATE "BotAccount"
          SET "privateForwardGroupId" = "reviewGroupId"
        WHERE "privateForwardGroupId" IS NULL
          AND "reviewGroupId" IS NOT NULL`,
    );
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(`ALTER TABLE "BotAccount" ADD COLUMN "privateForwardGroupId" TEXT`),
        PRIVATE_FORWARD_GROUP_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  doneNames.add(PRIVATE_FORWARD_GROUP_MIGRATION_NAME);
  applied.push(PRIVATE_FORWARD_GROUP_MIGRATION_NAME);
  logger.info({ migration: PRIVATE_FORWARD_GROUP_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applySchoolRelationsSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  if (doneNames.has(SCHOOL_RELATIONS_MIGRATION_NAME)) {
    skipped.push(SCHOOL_RELATIONS_MIGRATION_NAME);
    return;
  }
  const hasTenant = db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='Tenant'`).get() !== null;
  const hasPost = db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='Post'`).get() !== null;
  if (!hasTenant || !hasPost) return;

  logger.info({ migration: SCHOOL_RELATIONS_MIGRATION_NAME }, "applying sqlite school relations migration");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS "SchoolRelation" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "tenantId" TEXT NOT NULL,
      "subject" TEXT NOT NULL,
      "predicate" TEXT NOT NULL,
      "object" TEXT NOT NULL,
      "evidence" TEXT NOT NULL,
      "sourcePostId" TEXT NOT NULL,
      "approved" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "SchoolRelation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "SchoolRelation_sourcePostId_tenantId_fkey" FOREIGN KEY ("sourcePostId", "tenantId") REFERENCES "Post" ("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "SchoolRelation_tenantId_subject_predicate_object_sourcePostId_key" ON "SchoolRelation"("tenantId", "subject", "predicate", "object", "sourcePostId")`);
    db.exec(`CREATE INDEX IF NOT EXISTS "SchoolRelation_tenantId_approved_createdAt_idx" ON "SchoolRelation"("tenantId", "approved", "createdAt")`);
    db.exec(`CREATE INDEX IF NOT EXISTS "SchoolRelation_tenantId_sourcePostId_idx" ON "SchoolRelation"("tenantId", "sourcePostId")`);
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length) throw new Error(`school relations sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    db.run(`INSERT INTO "_prisma_migrations" ("id","checksum","migration_name","started_at","finished_at","applied_steps_count") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`, [randomUUID(), checksumOf("create school relations table and indexes"), SCHOOL_RELATIONS_MIGRATION_NAME]);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  doneNames.add(SCHOOL_RELATIONS_MIGRATION_NAME);
  applied.push(SCHOOL_RELATIONS_MIGRATION_NAME);
}

function applySchoolEntityAliasesSqliteMigration(db: Database, doneNames: Set<string>, applied: string[], skipped: string[], logger: SqliteMigrateLogger): void {
  if (doneNames.has(SCHOOL_ENTITY_ALIASES_MIGRATION_NAME)) { skipped.push(SCHOOL_ENTITY_ALIASES_MIGRATION_NAME); return; }
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='SchoolEntity'`).get()) return;
  logger.info({ migration: SCHOOL_ENTITY_ALIASES_MIGRATION_NAME }, "applying sqlite school entity aliases migration");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "SchoolEntity_tenantId_id_key" ON "SchoolEntity"("tenantId", "id")`);
    db.exec(`CREATE TABLE IF NOT EXISTS "SchoolEntityAlias" (
      "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL, "entityId" TEXT NOT NULL,
      "value" TEXT NOT NULL, "normalized" TEXT NOT NULL,
      CONSTRAINT "SchoolEntityAlias_tenantId_entityId_fkey" FOREIGN KEY ("tenantId", "entityId") REFERENCES "SchoolEntity" ("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE
    )`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "SchoolEntityAlias_tenantId_entityId_normalized_key" ON "SchoolEntityAlias"("tenantId", "entityId", "normalized")`);
    db.exec(`CREATE INDEX IF NOT EXISTS "SchoolEntityAlias_tenantId_normalized_idx" ON "SchoolEntityAlias"("tenantId", "normalized")`);
    // json_each is part of SQLite JSON1; aliases has always been JSON in supported SQLite builds.
    db.exec(`INSERT OR IGNORE INTO "SchoolEntityAlias" ("id","tenantId","entityId","value","normalized")
      SELECT lower(hex(randomblob(16))), e."tenantId", e."id", trim(candidate.value), lower(trim(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(candidate.value, char(9), ' '), char(10), ' '), char(13), ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')))
      FROM "SchoolEntity" e, (
        SELECT e2."id" AS entity_id, j.value AS value FROM "SchoolEntity" e2, json_each(e2."aliases") j WHERE j.type='text'
        UNION ALL SELECT "id", "name" FROM "SchoolEntity"
      ) candidate
      WHERE candidate.entity_id=e."id" AND trim(candidate.value) <> ''`);
    db.run(`INSERT INTO "_prisma_migrations" ("id","checksum","migration_name","started_at","finished_at","applied_steps_count") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`, [randomUUID(), checksumOf("create and backfill school entity aliases"), SCHOOL_ENTITY_ALIASES_MIGRATION_NAME]);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  doneNames.add(SCHOOL_ENTITY_ALIASES_MIGRATION_NAME); applied.push(SCHOOL_ENTITY_ALIASES_MIGRATION_NAME);
}

function applySchoolRelationExtractionCursorSqliteMigration(db: Database, doneNames: Set<string>, applied: string[], skipped: string[], logger: SqliteMigrateLogger): void {
  if (doneNames.has(SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME)) { skipped.push(SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME); return; }
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='SchoolRelationExtraction'`).get()) return;
  logger.info({ migration: SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME }, "applying sqlite relation extraction cursor migration");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS "SchoolRelationExtractionCursor" ("tenantId" TEXT NOT NULL PRIMARY KEY, "postId" TEXT, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "SchoolRelationExtractionCursor_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE)`);
    db.run(`INSERT INTO "_prisma_migrations" ("id","checksum","migration_name","started_at","finished_at","applied_steps_count") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`, [randomUUID(), checksumOf("create school relation extraction cursor"), SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME]);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  doneNames.add(SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME); applied.push(SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME);
}

function applySchoolRelationExtractionsSqliteMigration(db: Database, doneNames: Set<string>, applied: string[], skipped: string[], logger: SqliteMigrateLogger): void {
  if (doneNames.has(SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME)) { skipped.push(SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME); return; }
  if (!db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='SchoolRelation'`).get()) return;
  logger.info({ migration: SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME }, "applying sqlite relation extraction migration");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS "SchoolRelationExtraction" ("id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL, "postId" TEXT NOT NULL, "contentHash" TEXT NOT NULL, "status" TEXT NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "attemptedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "SchoolRelationExtraction_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "SchoolRelationExtraction_postId_tenantId_fkey" FOREIGN KEY ("postId", "tenantId") REFERENCES "Post"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE)`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "SchoolRelationExtraction_tenantId_postId_contentHash_key" ON "SchoolRelationExtraction"("tenantId", "postId", "contentHash")`);
    db.exec(`CREATE INDEX IF NOT EXISTS "SchoolRelationExtraction_tenantId_status_attemptedAt_idx" ON "SchoolRelationExtraction"("tenantId", "status", "attemptedAt")`);
    db.run(`INSERT INTO "_prisma_migrations" ("id","checksum","migration_name","started_at","finished_at","applied_steps_count") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`, [randomUUID(), checksumOf("create school relation extraction checkpoints"), SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME]);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  doneNames.add(SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME); applied.push(SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME);
}

/**
 * PlatformFeedback：租户管理员发往平台的「开发意见」存档表。老库缺表时补建。
 * 新库由刷新后的 baseline 自带，迁移会幂等跳过。
 */
function applyPlatformFeedbackSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const tenantTable = db
    .query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'Tenant'`)
    .get() as { present: number } | null;
  if (!tenantTable) return;

  if (doneNames.has(PLATFORM_FEEDBACK_MIGRATION_NAME)) {
    skipped.push(PLATFORM_FEEDBACK_MIGRATION_NAME);
    return;
  }

  const hasTable =
    db.query(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'PlatformFeedback'`).get() !== null;

  logger.info({ migration: PLATFORM_FEEDBACK_MIGRATION_NAME }, "applying sqlite incremental migration");
  db.exec("BEGIN");
  try {
    if (!hasTable) {
      db.exec(`CREATE TABLE "PlatformFeedback" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "tenantId" TEXT NOT NULL,
        "authorId" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "notifiedAt" DATETIME,
        "notifyError" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PlatformFeedback_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "PlatformFeedback_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )`);
      db.exec(`CREATE INDEX "PlatformFeedback_createdAt_idx" ON "PlatformFeedback"("createdAt")`);
      db.exec(`CREATE INDEX "PlatformFeedback_tenantId_createdAt_idx" ON "PlatformFeedback"("tenantId", "createdAt")`);
    }
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [
        randomUUID(),
        checksumOf(hasTable ? "platform-feedback-present" : "platform-feedback-created"),
        PLATFORM_FEEDBACK_MIGRATION_NAME,
      ],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  doneNames.add(PLATFORM_FEEDBACK_MIGRATION_NAME);
  applied.push(PLATFORM_FEEDBACK_MIGRATION_NAME);
  logger.info({ migration: PLATFORM_FEEDBACK_MIGRATION_NAME }, "sqlite incremental migration applied");
}

function applyPlatformLevelOAuthClientSqliteMigration(
  db: Database,
  doneNames: Set<string>,
  applied: string[],
  skipped: string[],
  logger: SqliteMigrateLogger,
): void {
  const clientTable = db
    .query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'OAuthClient'`)
    .get() as { sql: string } | null;
  // 全新 baseline 已把 tenantId 建成可空，本迁移只服务「已存在的老库」。
  if (!clientTable) return;

  if (doneNames.has(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME)) {
    skipped.push(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME);
    return;
  }

  const tenantIdColumn = db
    .query(`SELECT "notnull" AS is_not_null FROM pragma_table_info('OAuthClient') WHERE name = 'tenantId'`)
    .get() as { is_not_null: number } | null;
  const alreadyNullable = tenantIdColumn !== null && tenantIdColumn.is_not_null === 0;

  logger.info({ migration: PLATFORM_OAUTH_CLIENT_MIGRATION_NAME }, "applying sqlite incremental migration");
  // 改列可空必须重建表：SQLite 没有 ALTER COLUMN。重建期间外键随之失效，
  // 所以先关外键、在事务里重建，最后用 foreign_key_check 兜底。
  if (alreadyNullable) {
    db.exec("BEGIN");
    try {
      db.run(
        `INSERT INTO "_prisma_migrations"
           ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
         VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
        [randomUUID(), checksumOf("oauth-client-tenantId-nullable-present"), PLATFORM_OAUTH_CLIENT_MIGRATION_NAME],
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    doneNames.add(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME);
    applied.push(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME);
    logger.info({ migration: PLATFORM_OAUTH_CLIENT_MIGRATION_NAME }, "sqlite incremental migration applied");
    return;
  }

  const schemaObjects = db
    .query(
      `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = 'OAuthClient' AND type IN ('index', 'trigger') AND sql IS NOT NULL
       ORDER BY type, name`,
    )
    .all() as Array<{ type: string; name: string; sql: string }>;

  const temporaryTable = "OAuthClient__platform_level_migration";
  // 只把 tenantId 的 NOT NULL 去掉，其余列定义沿用现有 DDL（可能含后续新增列）。
  const createSql = clientTable.sql
    .replace(/^CREATE TABLE\s+"?OAuthClient"?/i, `CREATE TABLE ${quoteIdentifier(temporaryTable)}`)
    .replace(/"tenantId"\s+TEXT\s+NOT NULL/i, `"tenantId" TEXT`);
  if (createSql === clientTable.sql || !/"tenantId"\s+TEXT\s*,/i.test(createSql)) {
    throw new Error("could not rewrite OAuthClient tenantId as nullable");
  }

  db.exec("PRAGMA foreign_keys=OFF");
  db.exec("BEGIN");
  try {
    const columns = (
      db.query(`SELECT name FROM pragma_table_info('OAuthClient') ORDER BY cid`).all() as Array<{ name: string }>
    ).map((row) => quoteIdentifier(row.name));
    const columnList = columns.join(", ");

    db.exec(createSql);
    db.exec(
      `INSERT INTO ${quoteIdentifier(temporaryTable)} (${columnList}) SELECT ${columnList} FROM "OAuthClient"`,
    );
    db.exec(`DROP TABLE "OAuthClient"`);
    db.exec(`ALTER TABLE ${quoteIdentifier(temporaryTable)} RENAME TO "OAuthClient"`);
    for (const schemaObject of schemaObjects) {
      db.exec(schemaObject.sql);
    }

    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`sqlite migration introduced ${violations.length} foreign-key violation(s)`);
    }
    db.run(
      `INSERT INTO "_prisma_migrations"
         ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
      [randomUUID(), checksumOf("ALTER TABLE \"OAuthClient\" ALTER COLUMN \"tenantId\" DROP NOT NULL"), PLATFORM_OAUTH_CLIENT_MIGRATION_NAME],
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }

  doneNames.add(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME);
  applied.push(PLATFORM_OAUTH_CLIENT_MIGRATION_NAME);
  logger.info({ migration: PLATFORM_OAUTH_CLIENT_MIGRATION_NAME }, "sqlite incremental migration applied");
}

export function applySqliteBaseline(
  baselineSql: string,
  databaseUrl: string,
  logger: SqliteMigrateLogger = console,
): SqliteMigrateResult {
  const filePath = sqliteFilePathFromUrl(databaseUrl);
  if (filePath !== ":memory:") {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const db = new Database(filePath);
  const applied: string[] = [];
  const skipped: string[] = [];
  const doneNames = new Set<string>();
  try {
    db.exec("PRAGMA foreign_keys=ON;");
    // SQLite 默认 journal；WAL 对单文件服务的并发读更友好。
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(PRISMA_MIGRATIONS_DDL_SQLITE);

    const done = db
      .query(`SELECT migration_name FROM "_prisma_migrations" WHERE rolled_back_at IS NULL`)
      .all() as Array<{ migration_name: string }>;
    for (const row of done) {
      doneNames.add(row.migration_name);
    }

    if (doneNames.has(SQLITE_BASELINE_NAME)) {
      skipped.push(SQLITE_BASELINE_NAME);
      logger.info({ skipped: skipped.length }, "sqlite baseline already applied");
    } else {
      const checksum = checksumOf(baselineSql);
      const id = randomUUID();

      logger.info({ migration: SQLITE_BASELINE_NAME }, "applying sqlite baseline schema");

      // bun:sqlite 的 exec 支持多语句；整个 baseline 在一个事务里执行，失败回滚。
      db.exec("BEGIN");
      try {
        db.exec(baselineSql);

        db.run(
          `INSERT INTO "_prisma_migrations"
             ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
          [id, checksum, SQLITE_BASELINE_NAME],
        );
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }

      doneNames.add(SQLITE_BASELINE_NAME);
      applied.push(SQLITE_BASELINE_NAME);
      // When the baseline was just applied fresh, the incremental migrations
      // are already embedded in the baseline schema. Record them as done so
      // they are skipped below.
      for (const name of [FIRST_PRIVATE_MESSAGE_MIGRATION_NAME, LAST_PUBLISH_STARTED_AT_MIGRATION_NAME, REVIEW_QUEUE_REMINDER_AT_ALL_MIGRATION_NAME, VOTING_CAMPAIGNS_MIGRATION_NAME, CAMPAIGN_ADMIN_ONLY_MIGRATION_NAME, BROADCAST_NOTIFICATIONS_MIGRATION_NAME, TENANT_FEEDBACK_MIGRATION_NAME, TENANT_FEEDBACK_MESSAGES_MIGRATION_NAME, PLATFORM_FEEDBACK_MIGRATION_NAME, USER_GRADUATION_MIGRATION_NAME, POST_PENDING_TAGS_MIGRATION_NAME, MANUAL_PUBLISH_RECORD_MIGRATION_NAME, EMAIL_VERIFY_USER_MERGE_MIGRATION_NAME, MERGE_PROMPT_DISMISSED_MIGRATION_NAME, PLATFORM_OAUTH_CLIENT_MIGRATION_NAME, TENANT_PUBLISH_QUOTA_MIGRATION_NAME, SCHOOL_RELATIONS_MIGRATION_NAME, SCHOOL_RELATION_EXTRACTIONS_MIGRATION_NAME, SCHOOL_ENTITY_ALIASES_MIGRATION_NAME, SCHOOL_RELATION_EXTRACTION_CURSOR_MIGRATION_NAME, POST_COMMENT_MIGRATION_NAME]) {
        if (!doneNames.has(name)) {
          doneNames.add(name);
          skipped.push(name);
          db.run(
            `INSERT INTO "_prisma_migrations"
               ("id","checksum","migration_name","started_at","finished_at","applied_steps_count")
             VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`,
            [randomUUID(), checksumOf(`baseline-includes-${name}`), name],
          );
        }
      }
      logger.info({ applied }, "sqlite baseline applied");
    }

    applyFirstPrivateMessageSqliteMigration(db, doneNames, applied, skipped, logger);
    applyLastPublishStartedAtSqliteMigration(db, doneNames, applied, skipped, logger);
    applyReviewQueueReminderAtAllSqliteMigration(db, doneNames, applied, skipped, logger);
    applyReviewQueueReminderClaimSqliteMigration(db, doneNames, applied, skipped, logger);
    applyVotingCampaignsSqliteMigration(db, doneNames, applied, skipped, logger);
    applyCampaignAdminOnlySqliteMigration(db, doneNames, applied, skipped, logger);
    applyTenantFeedbackSqliteMigration(db, doneNames, applied, skipped, logger);
    applyTenantFeedbackMessagesSqliteMigration(db, doneNames, applied, skipped, logger);
    applyPlatformFeedbackSqliteMigration(db, doneNames, applied, skipped, logger);
    applyBroadcastNotificationsSqliteMigration(db, doneNames, applied, skipped, logger);
    applyUserGraduationSqliteMigration(db, doneNames, applied, skipped, logger);
    applyPostPendingTagsSqliteMigration(db, doneNames, applied, skipped, logger);
    applyManualPublishRecordSqliteMigration(db, doneNames, applied, skipped, logger);
    applyEmailVerifyUserMergeSqliteMigration(db, doneNames, applied, skipped, logger);
    applyMergePromptDismissedSqliteMigration(db, doneNames, applied, skipped, logger);
    applyAutoModerationScheduleSqliteMigration(db, doneNames, applied, skipped, logger);
    applyPrivateForwardGroupSqliteMigration(db, doneNames, applied, skipped, logger);
    applyTenantPublishQuotaReservationSqliteMigration(db, doneNames, applied, skipped, logger);
    applySchoolRelationsSqliteMigration(db, doneNames, applied, skipped, logger);
    applySchoolRelationExtractionsSqliteMigration(db, doneNames, applied, skipped, logger);
    applySchoolEntityAliasesSqliteMigration(db, doneNames, applied, skipped, logger);
    applySchoolRelationExtractionCursorSqliteMigration(db, doneNames, applied, skipped, logger);
    applyPlatformLevelOAuthClientSqliteMigration(db, doneNames, applied, skipped, logger);
    applyPostCommentSqliteMigration(db, doneNames, applied, skipped, logger);
    return { applied, skipped };
  } finally {
    db.close();
  }
}
