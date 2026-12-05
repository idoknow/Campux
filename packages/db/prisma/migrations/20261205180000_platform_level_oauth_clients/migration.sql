-- OAuth 客户端支持平台级别：tenantId 置空表示平台级（任何校园墙内均可授权）。
-- 租户级客户端继续使用非空 tenantId，行为不变。
ALTER TABLE "OAuthClient" ALTER COLUMN "tenantId" DROP NOT NULL;
