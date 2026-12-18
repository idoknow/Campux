import { useEffect, useState } from "react";
import {
  MAX_IMAGE_MAX_SIZE_MB,
  MIN_IMAGE_MAX_SIZE_MB,
  PRIVATE_POST_PROMPT_MAX_LENGTH,
  type TenantSummary,
} from "@campux/domain";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CopyIcon,
  GripVerticalIcon,
  KeyRoundIcon,
  MegaphoneIcon,
  MessageSquareTextIcon,
  PlusIcon,
  PuzzleIcon,
  QrCodeIcon,
  RadioTowerIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TestTube2Icon,
  Trash2Icon,
  UserRoundIcon,
  WifiIcon,
  WifiOffIcon,
} from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { normalizeImageMaxSizeDraft } from "@/lib/image-upload-policy";
import { roleLabels, statusLabels } from "@/lib/app-model";
import {
  createEmptyServiceEntryDraft,
  moveServiceEntryDraft,
  prepareServiceEntriesForSave,
  toCustomServiceEntryDrafts,
  type ServiceEntryDraft,
} from "@/lib/service-entry-editor";
import {
  buildMembershipRoleChangeConfirmation,
  refreshMembershipDataAfterRoleChange,
} from "../ops/membership-removal-confirmation";
import { readListPreferences, writeListPreferences } from "@/lib/list-preferences";
import { hasAnyQueryParam, readQueryInt, readQueryParam, writeQueryParams } from "@/lib/url-query";
import type { AdminBanRecord, AdminBotAccount, AdminBotEvent, AdminMember, AdminMemberDetail, AdminTab, AiProviderEndpoint, AiRules, LlmModelOption, OAuthClientItem, OAuthClientSecretResponse, OAuthClientSettingsResponse, OAuthServerSettings, Pagination, PrivatePostKeywordGroup, PublishAttemptItem, PublishTargetItem, PublishTextTemplate, TenantAiSettings, TenantMetadata, TenantRole } from "@/types/app";
import { EmptyCard, LoadingBlock, PaginationControls } from "@/components/app/utility";
import { PluginConfigPage } from "./PluginConfigPage";
import { PlatformFeedbackBanner } from "./PlatformFeedbackBanner";
import { capAiReviewGraph, graphLabel, graphNodePosition, type AiReviewGraph } from "./ai-review-graph";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RegistrationSettingsPanel } from "./RegistrationSettingsPanel";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

type TenantSettingsForm = {
  tenantName: string;
  slug: string;
  themeColor: string;
  brand: string;
  banner: string;
  logoUrl: string;
  pendingPostLimit: number;
  publishRateLimitHourly: number;
  publishRateLimitDaily: number;
  postRulesText: string;
  services: ServiceEntryDraft[];
  imageCompressionEnabled: boolean;
  imageCompressionQuality: number;
  imageCompressionMaxDimension: number;
  imageMaxSizeMb: number;
  publishMode: "single" | "accumulate";
  publishAccumulateMinImages: number;
  publishAccumulateMaxImages: number;
  publishAccumulateStaleMinutes: number;
  publishLlmSummaryEnabled: boolean;
  followedPostCommentNotifyEnabled: boolean;
  // manual = 无 Bot 模式：审核通过的稿件进待发布列表，不再自动入队。
  operateMode: "bot" | "manual";
  // 无 Bot 模式手动发说说用的文案模板与渲染图角落墙号 QQ。
  manualPublishTemplate: { customText: string; suffixText: string; includePostId: boolean; includeAuthorQq: boolean };
  manualWallQq: string;
};

type BanForm = {
  qqUin: string;
  comment: string;
  endsAt: string;
};

type MemberForm = {
  qqUin: string;
  role: TenantRole;
};

type MemberSort = "joined_asc" | "joined_desc" | "qq_asc" | "qq_desc" | "name_asc" | "name_desc" | "role_asc" | "role_desc";
type MemberListPreferences = {
  keyword: string;
  roleFilter: "all" | TenantRole;
  sort: MemberSort;
};
type BanListPreferences = {
  keyword: string;
  onlyActive: boolean;
};

const memberSortLabels: Record<MemberSort, string> = {
  joined_asc: "加入时间 · 最早优先",
  joined_desc: "加入时间 · 最新优先",
  qq_asc: "QQ 号 · 从小到大",
  qq_desc: "QQ 号 · 从大到小",
  name_asc: "显示名 · A-Z",
  name_desc: "显示名 · Z-A",
  role_asc: "身份 · 用户到管理员",
  role_desc: "身份 · 管理员到用户",
};

type BotForm = {
  platform: "onebot" | "personal_qq";
  qqUin: string;
  appId: string;
  appSecret: string;
  displayName: string;
  reviewGroupId: string;
  /** 私聊消息转发群号；留空表示不转发（新建时服务端回落到审核群号）。 */
  privateForwardGroupId: string;
  guildId: string;
  channelId: string;
  createPublishTarget: boolean;
};

type PersonalQqGuildOption = { id: string; name: string; icon: string | null };
type PersonalQqChannelOption = { id: string; guildId: string; name: string };

type PublishTargetForm = {
  botAccountId: string;
  displayName: string;
  publishDelaySeconds: string;
  required: boolean;
  qzoneRefreshMode: "protocol" | "qr";
};

type OAuthClientForm = {
  name: string;
  description: string;
  redirectUrisText: string;
  scopesText: string;
  enabled: boolean;
  pkceRequired: boolean;
};

type OAuthClientSecretModal = {
  open: boolean;
  clientName: string;
  clientId: string;
  clientSecret: string;
};

/** 一个服务商通道的表单态：备用模型写成一行一个，提交时再切成数组。 */
type AiProviderForm = {
  id: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
  /** 空数组表示该通道使用全部密钥 */
  keyIds: string[];
};

/** 密钥表单态：value 留空表示沿用已保存的密钥。 */
type AiKeyForm = {
  id: string;
  label: string;
  value: string;
  masked: string;
};

type AiSettingsForm = {
  enabled: boolean;
  mode: "local" | "llm";
  temperature: number;
  timeoutSeconds: number;
  providers: AiProviderForm[];
  apiKeys: AiKeyForm[];
  privatePostAiEnabled: boolean;
  aiReviewRules: { blockedPatterns: string[]; allowedCategories: string[]; tone: string; strictPrivacy: boolean; ruleBasedReview: boolean };
  aiReviewMode: "off" | "shadow" | "assist" | "auto";
  aiReviewFeedbackEnabled: boolean;
  aiReviewConcurrency: number;
  autoModeration: { enabled: boolean; globalKillSwitch: boolean; autoApproveEnabled: boolean; autoRejectEnabled: boolean; minimumConfidence: number; autoApproveMinimumConfidence: number; autoRejectMinimumConfidence: number; delaySeconds: number };
  postTaggingEnabled: boolean;
  postTagMaintenanceEnabled: boolean;
  privatePostAggregateDelaySeconds: number;
  postTriggerKeywordsText: string;
  privatePostKeywordsText: Record<PrivatePostKeywordGroup, string>;
  privatePostPrompt: string;
};

/**
 * 对话投稿关键词分组：顺序即成表单顺序。
 * 与 apps/server/src/lib/private-posting.ts 的 DEFAULT_PRIVATE_POST_KEYWORDS 一一对应。
 */
const PRIVATE_POST_KEYWORD_FIELDS: { key: PrivatePostKeywordGroup; label: string; placeholder: string }[] = [
  { key: "start", label: "开始投稿", placeholder: "投稿，墙墙，表白" },
  { key: "anonymous", label: "选择匿名", placeholder: "匿名，匿" },
  { key: "realname", label: "选择实名", placeholder: "实名，不匿名" },
  { key: "cancel", label: "取消投稿", placeholder: "取消，算了" },
  { key: "finish", label: "结束并提交", placeholder: "结束，完成" },
  { key: "undo", label: "撤回上一条", placeholder: "撤回" },
  { key: "confirm", label: "确认发布", placeholder: "确认，发，发布" },
];

type LlmTestResult = {
  ok: boolean;
  mode: "local" | "llm";
  provider: string;
  model: string;
  baseUrl: string;
  latencyMs: number | null;
  message: string;
};

type TenantLogoUploadResponse = {
  logoUrl: string;
  metadata: TenantMetadata;
};

const defaultOAuthSettings: OAuthServerSettings = {
  enabled: false,
  authorizationCodeTtlMinutes: 10,
  accessTokenTtlMinutes: 24 * 60,
  refreshTokenTtlDays: 30,
  pkceRequired: true,
  allowPlainPkce: false,
  stateKey: null,
};

const DEFAULT_PUBLISH_INTERVAL_SECONDS = 10;

type PublishTargetPatch = Partial<Pick<PublishTargetItem, "displayName" | "enabled" | "required" | "publishDelaySeconds" | "qzoneRefreshMode">>;

type QZoneLoginState = {
  open: boolean;
  botId: string;
  loginId: string;
  qrImage: string;
  status: string;
  message: string;
};

type CookieViewState = {
  open: boolean;
  loading: boolean;
  botName: string;
  status: string;
  checkedAt: string | null;
  cookieHeader: string;
  cookies: Array<{ name: string; value: string }>;
};

const managementTabsListClassName = "product-tabs-list";
const managementTabsTriggerClassName = "product-tabs-trigger after:hidden";

function readMemberRoleQuery(): "all" | TenantRole {
  const role = readQueryParam("role");
  return role === "submitter" || role === "broadcaster" || role === "reviewer" || role === "admin" ? role : "all";
}

function readMemberSortQuery(): MemberSort {
  const sort = readQueryParam("sort");
  return sort in memberSortLabels ? sort as MemberSort : "joined_asc";
}

function defaultMemberListPreferences(): MemberListPreferences {
  return {
    keyword: "",
    roleFilter: "all",
    sort: "joined_asc",
  };
}

function defaultBanListPreferences(): BanListPreferences {
  return {
    keyword: "",
    onlyActive: true,
  };
}

function memberListPreferencesKey(tenantId: string) {
  return `tenant.${tenantId}.admin.members`;
}

function banListPreferencesKey(tenantId: string) {
  return `tenant.${tenantId}.admin.bans`;
}

function isTenantRoleFilter(value: unknown): value is "all" | TenantRole {
  return value === "all" || value === "submitter" || value === "broadcaster" || value === "reviewer" || value === "admin";
}

function isMemberListPreferences(value: unknown): value is MemberListPreferences {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<MemberListPreferences>;
  return typeof candidate.keyword === "string" && isTenantRoleFilter(candidate.roleFilter) && Boolean(candidate.sort && candidate.sort in memberSortLabels);
}

function isBanListPreferences(value: unknown): value is BanListPreferences {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BanListPreferences>;
  return typeof candidate.keyword === "string" && typeof candidate.onlyActive === "boolean";
}

function readMemberListPreferences(tenantId: string): MemberListPreferences {
  if (hasAnyQueryParam(["member_q", "role", "sort", "member_page", "user"])) {
    return {
      keyword: readQueryParam("member_q"),
      roleFilter: readMemberRoleQuery(),
      sort: readMemberSortQuery(),
    };
  }
  return readListPreferences(memberListPreferencesKey(tenantId), defaultMemberListPreferences(), isMemberListPreferences);
}

function readBanListPreferences(tenantId: string): BanListPreferences {
  if (hasAnyQueryParam(["ban_q", "active", "ban_page"])) {
    return {
      keyword: readQueryParam("ban_q"),
      onlyActive: readQueryParam("active", "1") !== "0",
    };
  }
  return readListPreferences(banListPreferencesKey(tenantId), defaultBanListPreferences(), isBanListPreferences);
}

function writeMemberListPreferences(tenantId: string, preferences: MemberListPreferences) {
  writeListPreferences(memberListPreferencesKey(tenantId), preferences);
}

function writeBanListPreferences(tenantId: string, preferences: BanListPreferences) {
  writeListPreferences(banListPreferencesKey(tenantId), preferences);
}

export function AdminPage({
  activeTab,
  currentUserId,
  selectedTenant,
  metadata,
  detailTarget,
  onDetailTargetConsumed,
  onTabChange,
  onOpenPostDetail,
  onSaved,
}: {
  activeTab: AdminTab;
  currentUserId: string;
  selectedTenant: TenantSummary;
  metadata: TenantMetadata;
  detailTarget?: { userId: string; nonce: number } | null;
  onDetailTargetConsumed: () => void;
  onTabChange: (tab: AdminTab) => void;
  onOpenPostDetail: (post: { id: string; displayId: number; status: string }) => void;
  onSaved: () => Promise<void>;
}) {
  const [form, setForm] = useState<TenantSettingsForm>(() => toForm(selectedTenant, metadata));
  const [imageMaxSizeDraft, setImageMaxSizeDraft] = useState(() => String(metadata.imageMaxSizeMb));
  const [aiSettings, setAiSettings] = useState<TenantAiSettings | null>(null);
  const [aiForm, setAiForm] = useState<AiSettingsForm | null>(null);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<LlmTestResult | null>(null);
  const [aiModelOptions, setAiModelOptions] = useState<Record<string, LlmModelOption[]>>({});
  const [aiFetchingModels, setAiFetchingModels] = useState<string | null>(null);
  const [oauthSettings, setOAuthSettings] = useState<OAuthServerSettings>(() => defaultOAuthSettings);
  const [oauthClients, setOAuthClients] = useState<OAuthClientItem[]>([]);
  const [members, setMembers] = useState<AdminMember[]>([]);
  const [bots, setBots] = useState<AdminBotAccount[]>([]);
  const [botEvents, setBotEvents] = useState<AdminBotEvent[]>([]);
  const [targets, setTargets] = useState<PublishTargetItem[]>([]);
  const [attempts, setAttempts] = useState<PublishAttemptItem[]>([]);
  const [bans, setBans] = useState<AdminBanRecord[]>([]);
  const [memberKeyword, setMemberKeyword] = useState(() => readMemberListPreferences(selectedTenant.id).keyword);
  const [memberRoleFilter, setMemberRoleFilter] = useState<"all" | TenantRole>(() => readMemberListPreferences(selectedTenant.id).roleFilter);
  const [memberSort, setMemberSort] = useState<MemberSort>(() => readMemberListPreferences(selectedTenant.id).sort);
  const [memberPage, setMemberPage] = useState(() => readQueryInt("member_page", 1, { min: 1 }));
  const [memberPagination, setMemberPagination] = useState<Pagination>(() => defaultPagination());
  const [tenantMemberTotal, setTenantMemberTotal] = useState(0);
  const [membersLoading, setMembersLoading] = useState(false);
  const [banKeyword, setBanKeyword] = useState(() => readBanListPreferences(selectedTenant.id).keyword);
  const [banPage, setBanPage] = useState(() => readQueryInt("ban_page", 1, { min: 1 }));
  const [banPagination, setBanPagination] = useState<Pagination>(() => defaultPagination());
  const [bansLoading, setBansLoading] = useState(false);
  const [onlyActiveBans, setOnlyActiveBans] = useState(() => readBanListPreferences(selectedTenant.id).onlyActive);
  const [memberForm, setMemberForm] = useState<MemberForm>(() => defaultMemberForm());
  const [banForm, setBanForm] = useState<BanForm>(() => defaultBanForm());
  const [botForm, setBotForm] = useState<BotForm>(() => defaultBotForm());
  const [targetForm, setTargetForm] = useState<PublishTargetForm>(() => defaultPublishTargetForm());
  const [qzoneLogin, setQzoneLogin] = useState<QZoneLoginState>(() => ({ open: false, botId: "", loginId: "", qrImage: "", status: "", message: "" }));
  const [cookieView, setCookieView] = useState<CookieViewState>(() => ({
    open: false,
    loading: false,
    botName: "",
    status: "",
    checkedAt: null,
    cookieHeader: "",
    cookies: [],
  }));
  const [busy, setBusy] = useState(false);
  const [adminLoading, setAdminLoading] = useState(false);
  const [aiReviewEntities, setAiReviewEntities] = useState<Array<{ id: string; type: string; name: string; aliases: string[]; sensitivity: string }>>([]);
  const [aiEntityQuery, setAiEntityQuery] = useState("");
  const [aiEntitySearch, setAiEntitySearch] = useState("");
  const [aiEntityPage, setAiEntityPage] = useState(1);
  const [aiEntityTotal, setAiEntityTotal] = useState(0);
  const [aiEntityScanTruncated, setAiEntityScanTruncated] = useState(false);
  const [aiEntityReload, setAiEntityReload] = useState(0);
  const aiEntityPageSize = 100;
  const [aiReviewMetrics, setAiReviewMetrics] = useState<{ total: number; byStatus: Record<string, number>; feedback: Record<string, number> } | null>(null);
  const [aiEntityForm, setAiEntityForm] = useState({ type: "location", name: "", aliases: "", sensitivity: "normal" });
  const [aiReviewLoading, setAiReviewLoading] = useState(false);
  const [aiGraph, setAiGraph] = useState<AiReviewGraph>({ nodes: [], edges: [] });
  const [aiPendingRelations, setAiPendingRelations] = useState<AiReviewGraph["edges"]>([]);
  const [aiPendingPage, setAiPendingPage] = useState(1);
  const [aiPendingTotal, setAiPendingTotal] = useState(0);
  const [aiPendingLoading, setAiPendingLoading] = useState(false);
  const [aiPendingReload, setAiPendingReload] = useState(0);
  const aiPendingPageSize = 20;
  const [aiGraphLoading, setAiGraphLoading] = useState(false);
  const [aiGraphBusy, setAiGraphBusy] = useState(false);
  const [aiGraphSources, setAiGraphSources] = useState<Record<string, string>>({});
  const [memberDetail, setMemberDetail] = useState<AdminMemberDetail | null>(null);
  const [memberDetailOpen, setMemberDetailOpen] = useState(false);
  const [memberDetailLoading, setMemberDetailLoading] = useState(false);

  useEffect(() => {
    const nextForm = toForm(selectedTenant, metadata);
    setForm(nextForm);
    setImageMaxSizeDraft(String(nextForm.imageMaxSizeMb));
  }, [selectedTenant.id, selectedTenant.slug, selectedTenant.name, selectedTenant.themeColor, metadata.brand, metadata.banner, metadata.logoUrl, metadata.pendingPostLimit, metadata.publishRateLimits.hourly, metadata.publishRateLimits.daily, metadata.postRules, metadata.services, metadata.imageCompression.enabled, metadata.imageCompression.quality, metadata.imageCompression.maxDimension, metadata.imageMaxSizeMb, metadata.publishMode, metadata.publishAccumulate.minImages, metadata.publishAccumulate.maxImages, metadata.publishAccumulate.staleMinutes, metadata.publishLlmSummaryEnabled, metadata.followedPostCommentNotifyEnabled, metadata.operateMode]);

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setAiEntitySearch(aiEntityQuery);
      setAiEntityPage(1);
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [aiEntityQuery]);

  useEffect(() => {
    if (activeTab !== "metadata") return;
    let cancelled = false;
    setAiReviewLoading(true);
    api<{ entities: typeof aiReviewEntities; page: number; pageSize: number; total: number; scanTruncated: boolean }>(`/api/admin/ai-review/entities?page=${aiEntityPage}&pageSize=${aiEntityPageSize}&q=${encodeURIComponent(aiEntitySearch)}`)
      .then((entities) => { if (!cancelled) { setAiReviewEntities(entities.entities); setAiEntityTotal(entities.total); setAiEntityScanTruncated(entities.scanTruncated); } })
      .catch((caught) => { if (!cancelled) toast.error(caught instanceof Error ? caught.message : "无法读取 AI 审核数据"); })
      .finally(() => { if (!cancelled) setAiReviewLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, selectedTenant.id, aiEntityPage, aiEntitySearch, aiEntityReload]);

  useEffect(() => {
    if (activeTab !== "metadata") return;
    let cancelled = false;
    setAiPendingLoading(true);
    api<{ relations: AiReviewGraph["edges"]; page: number; pageSize: number; total: number }>(`/api/admin/ai-review/graph/pending?page=${aiPendingPage}&pageSize=${aiPendingPageSize}`)
      .then((data) => {
        if (!cancelled) {
          const lastPage = Math.max(1, Math.ceil(data.total / aiPendingPageSize));
          if (aiPendingPage > lastPage) {
            setAiPendingPage(lastPage);
            return;
          }
          setAiPendingRelations(data.relations);
          setAiPendingTotal(data.total);
        }
      })
      .catch((caught) => { if (!cancelled) toast.error(caught instanceof Error ? caught.message : "待审核关系读取失败"); })
      .finally(() => { if (!cancelled) setAiPendingLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, selectedTenant.id, aiPendingPage, aiPendingPageSize, aiPendingReload]);

  useEffect(() => {
    if (activeTab !== "metadata") return;
    let cancelled = false;
    Promise.all([api<NonNullable<typeof aiReviewMetrics>>("/api/admin/ai-review/metrics"), api<AiReviewGraph>("/api/admin/ai-review/graph")])
      .then(([metrics, graph]) => { if (!cancelled) { setAiReviewMetrics(metrics); setAiGraph(capAiReviewGraph(graph)); } })
      .catch((caught) => { if (!cancelled) toast.error(caught instanceof Error ? caught.message : "无法读取 AI 审核数据"); });
    return () => { cancelled = true; };
  }, [activeTab, selectedTenant.id]);

  useEffect(() => {
    if (activeTab === "users") {
      const preferences = readMemberListPreferences(selectedTenant.id);
      setMemberKeyword(preferences.keyword);
      setMemberRoleFilter(preferences.roleFilter);
      setMemberSort(preferences.sort);
      setMemberPage(readQueryInt("member_page", 1, { min: 1 }));
      return;
    }
    if (activeTab === "bans") {
      const preferences = readBanListPreferences(selectedTenant.id);
      setBanKeyword(preferences.keyword);
      setOnlyActiveBans(preferences.onlyActive);
      setBanPage(readQueryInt("ban_page", 1, { min: 1 }));
    }
  }, [activeTab, selectedTenant.id]);

  useEffect(() => {
    void refreshAdminData().catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取管理数据");
    });
  }, [selectedTenant.id]);

  useEffect(() => {
    void refreshMembers(memberPage).catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取用户列表");
    });
  }, [selectedTenant.id, memberKeyword, memberRoleFilter, memberSort, memberPage]);

  useEffect(() => {
    void refreshBans(banPage).catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取封禁列表");
    });
  }, [selectedTenant.id, banKeyword, onlyActiveBans, banPage]);

  useEffect(() => {
    if (activeTab !== "publish" && activeTab !== "bots") {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshAdminData().catch(() => undefined);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [activeTab, selectedTenant.id]);

  useEffect(() => {
    if (!detailTarget?.userId) {
      return;
    }
    onTabChange("users");
    onDetailTargetConsumed();
    void openMemberDetail(detailTarget.userId);
  }, [detailTarget?.nonce, detailTarget?.userId]);

  useEffect(() => {
    if (activeTab !== "users") {
      return;
    }
    const userId = readQueryParam("user");
    if (!userId || memberDetailOpen || memberDetailLoading || memberDetail?.member.user.id === userId) {
      return;
    }
    void openMemberDetail(userId, { syncQuery: false });
  }, [activeTab, selectedTenant.id]);

  useEffect(() => {
    if (!qzoneLogin.open || qzoneLogin.status !== "pending" || !qzoneLogin.botId || !qzoneLogin.loginId) {
      return;
    }
    const timer = window.setInterval(() => {
      void pollQZoneLogin();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [qzoneLogin.open, qzoneLogin.status, qzoneLogin.botId, qzoneLogin.loginId]);

  async function refreshAdminData() {
    setAdminLoading(true);
    try {
      const [memberData, botData, targetData, attemptData, banData, oauthSettingsData, oauthClientData, aiSettingsData] = await Promise.all([
        fetchMembers(memberPage),
        api<{ bots: AdminBotAccount[]; events: AdminBotEvent[] }>("/api/admin/bots"),
        api<{ targets: PublishTargetItem[] }>("/api/admin/publish-targets"),
        api<{ attempts: PublishAttemptItem[] }>("/api/admin/publish-attempts?limit=20"),
        fetchBanRecords(banPage),
        api<OAuthClientSettingsResponse>("/api/admin/oauth/settings"),
        api<{ clients: OAuthClientItem[] }>("/api/admin/oauth/clients"),
        api<{ settings: TenantAiSettings }>("/api/admin/ai/settings"),
      ]);
      setMembers(memberData.members);
      setMemberPagination(memberData.pagination);
      setBots(botData.bots);
      setBotEvents(botData.events);
      setTargets(targetData.targets);
      setAttempts(attemptData.attempts);
      setBans(banData.bans);
      setBanPagination(banData.pagination);
      setOAuthSettings(oauthSettingsData.settings);
      setOAuthClients(oauthClientData.clients);
      setAiSettings(aiSettingsData.settings);
      setAiForm(aiSettingsToForm(aiSettingsData.settings));
    } finally {
      setAdminLoading(false);
    }
  }

  async function fetchMembers(page = memberPage) {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(memberPagination.limit),
      role: memberRoleFilter,
      sort: memberSort,
    });
    const keyword = memberKeyword.trim();
    if (keyword.length > 0) {
      params.set("q", keyword);
    }
    return api<{ members: AdminMember[]; pagination: Pagination; tenantMemberTotal: number }>(`/api/admin/members?${params}`);
  }

  async function refreshMembers(page = memberPage) {
    setMembersLoading(true);
    try {
      const data = await fetchMembers(page);
      setMembers(data.members);
      setMemberPagination(data.pagination);
      setTenantMemberTotal(data.tenantMemberTotal);
    } finally {
      setMembersLoading(false);
    }
  }

  async function fetchBanRecords(page = banPage) {
    const params = new URLSearchParams({
      onlyActive: String(onlyActiveBans),
      page: String(page),
      limit: String(banPagination.limit),
    });
    const keyword = banKeyword.trim();
    if (keyword.length > 0) {
      params.set("q", keyword);
    }
    return api<{ bans: AdminBanRecord[]; pagination: Pagination }>(`/api/admin/ban-records?${params}`);
  }

  async function refreshBans(page = banPage) {
    setBansLoading(true);
    try {
      const data = await fetchBanRecords(page);
      setBans(data.bans);
      setBanPagination(data.pagination);
    } finally {
      setBansLoading(false);
    }
  }

  async function saveSettings() {
    if (form.publishRateLimitHourly > 0 && form.publishRateLimitDaily > 0 && form.publishRateLimitHourly * 12 > form.publishRateLimitDaily) {
      toast.error("每小时上限 × 12 不能超过每日上限");
      return;
    }
    const imageMaxSizeMb = normalizeImageMaxSizeDraft(imageMaxSizeDraft, form.imageMaxSizeMb);
    setImageMaxSizeDraft(String(imageMaxSizeMb));
    const operateModeChanged = (metadata.operateMode ?? "bot") !== form.operateMode;
    setBusy(true);
    try {
      await api("/api/admin/tenant/metadata", {
        method: "PATCH",
        body: JSON.stringify({
          tenantName: form.tenantName,
          themeColor: form.themeColor,
          brand: form.brand,
          banner: form.banner,
          logoUrl: form.logoUrl.trim(),
          pendingPostLimit: form.pendingPostLimit,
          publishRateLimitHourly: form.publishRateLimitHourly,
          publishRateLimitDaily: form.publishRateLimitDaily,
          postRules: form.postRulesText.split(/\r?\n/).map((rule) => rule.trim()).filter(Boolean),
          services: prepareServiceEntriesForSave(form.services),
          imageCompressionEnabled: form.imageCompressionEnabled,
          imageCompressionQuality: form.imageCompressionQuality,
          imageCompressionMaxDimension: form.imageCompressionMaxDimension,
          imageMaxSizeMb,
          publishMode: form.publishMode,
          publishAccumulateMinImages: form.publishAccumulateMinImages,
          publishAccumulateMaxImages: form.publishAccumulateMaxImages,
          publishAccumulateStaleMinutes: form.publishAccumulateStaleMinutes,
          publishLlmSummaryEnabled: form.publishLlmSummaryEnabled,
          followedPostCommentNotifyEnabled: form.followedPostCommentNotifyEnabled,
          operateMode: form.operateMode,
          manualPublishTemplate: form.manualPublishTemplate,
          manualWallQq: form.manualWallQq,
        }),
      });
      await onSaved();
      toast.success("墙面设置已保存。");
      // 切模式后立刻把待发布/在途发布的状态拉一次，提示「滞留」或「仍在自动发」。
      if (operateModeChanged) {
        notifyAccountMergePrompt();
        await reportOperateModeSideEffects(form.operateMode);
      }
    } catch (caught) {
      // 进站通道未开时服务端返回 409 + NO_USER_INGRESS：引导运营者开启插件后切换，或确认照常切换。
      if (caught instanceof ApiError && caught.code === "NO_USER_INGRESS") {
        await confirmOperateModeWithoutIngress();
      } else {
        toast.error(caught instanceof Error ? caught.message : "保存失败");
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * 没有开启游客投稿时，切换 manual 需要运营者明确选择：
   * 开启游客投稿后切换（推荐），或明知没有进站通道仍要切换。
   * 之前用 window.confirm 只能「继续/取消」，运营者要么手改插件配置再回来，
   * 要么带着「没人能注册」的坑上线；这里把「开启插件」做成一键动作。
   */
  async function confirmOperateModeWithoutIngress(): Promise<"enableAndSwitch" | "switchAnyway" | null> {
    const choice = window.prompt(
      "这个校园墙还没有开启「游客投稿」，这是无 Bot 模式下新同学自助注册的唯一通道。\n"
      + "不开启时普通同学将无法注册进入本墙，管理员也无法代为创建账号。\n\n"
      + "输入 1：开启「游客投稿」并切换到无 Bot 模式（推荐）\n"
      + "输入 2：不开插件，仍切换到无 Bot 模式\n"
      + "输入其他内容或留空：取消切换",
      "1",
    );
    const normalized = (choice ?? "").trim();
    if (normalized === "1") {
      setBusy(true);
      try {
        // 重试必须带上完整表单：只发 operateMode 会把本次其它改动（名称、模板、墙号 QQ…）丢掉。
        await api("/api/admin/tenant/metadata", {
          method: "PATCH",
          body: JSON.stringify({
            tenantName: form.tenantName,
            themeColor: form.themeColor,
            brand: form.brand,
            banner: form.banner,
            logoUrl: form.logoUrl.trim(),
            pendingPostLimit: form.pendingPostLimit,
            publishRateLimitHourly: form.publishRateLimitHourly,
            publishRateLimitDaily: form.publishRateLimitDaily,
            postRules: form.postRulesText.split(/\r?\n/).map((rule) => rule.trim()).filter(Boolean),
            services: prepareServiceEntriesForSave(form.services),
            imageCompressionEnabled: form.imageCompressionEnabled,
            imageCompressionQuality: form.imageCompressionQuality,
            imageCompressionMaxDimension: form.imageCompressionMaxDimension,
            imageMaxSizeMb: normalizeImageMaxSizeDraft(imageMaxSizeDraft, form.imageMaxSizeMb),
            publishMode: form.publishMode,
            publishAccumulateMinImages: form.publishAccumulateMinImages,
            publishAccumulateMaxImages: form.publishAccumulateMaxImages,
            publishAccumulateStaleMinutes: form.publishAccumulateStaleMinutes,
            publishLlmSummaryEnabled: form.publishLlmSummaryEnabled,
            followedPostCommentNotifyEnabled: form.followedPostCommentNotifyEnabled,
            manualPublishTemplate: form.manualPublishTemplate,
            manualWallQq: form.manualWallQq,
            operateMode: "manual",
            enableGuestSubmissionOnManual: true,
          }),
        });
        await onSaved();
        toast.success("已开启「游客投稿」并切换到无 Bot 模式。");
        notifyAccountMergePrompt();
        await reportOperateModeSideEffects("manual");
        return "enableAndSwitch";
      } catch (caught) {
        toast.error(caught instanceof Error ? caught.message : "切换运营模式失败");
        return null;
      } finally {
        setBusy(false);
      }
    }
    if (normalized === "2") {
      setBusy(true);
      try {
        // 重试必须带上完整表单：只发 operateMode 会把本次其它改动（名称、模板、墙号 QQ…）丢掉。
        await api("/api/admin/tenant/metadata", {
          method: "PATCH",
          body: JSON.stringify({
            tenantName: form.tenantName,
            themeColor: form.themeColor,
            brand: form.brand,
            banner: form.banner,
            logoUrl: form.logoUrl.trim(),
            pendingPostLimit: form.pendingPostLimit,
            publishRateLimitHourly: form.publishRateLimitHourly,
            publishRateLimitDaily: form.publishRateLimitDaily,
            postRules: form.postRulesText.split(/\r?\n/).map((rule) => rule.trim()).filter(Boolean),
            services: prepareServiceEntriesForSave(form.services),
            imageCompressionEnabled: form.imageCompressionEnabled,
            imageCompressionQuality: form.imageCompressionQuality,
            imageCompressionMaxDimension: form.imageCompressionMaxDimension,
            imageMaxSizeMb: normalizeImageMaxSizeDraft(imageMaxSizeDraft, form.imageMaxSizeMb),
            publishMode: form.publishMode,
            publishAccumulateMinImages: form.publishAccumulateMinImages,
            publishAccumulateMaxImages: form.publishAccumulateMaxImages,
            publishAccumulateStaleMinutes: form.publishAccumulateStaleMinutes,
            publishLlmSummaryEnabled: form.publishLlmSummaryEnabled,
            followedPostCommentNotifyEnabled: form.followedPostCommentNotifyEnabled,
            manualPublishTemplate: form.manualPublishTemplate,
            manualWallQq: form.manualWallQq,
            operateMode: "manual",
            confirmNoIngress: true,
          }),
        });
        await onSaved();
        toast.success("已切换到无 Bot 模式（未开启进站通道，请尽快到「插件配置」补齐游客投稿）");
        notifyAccountMergePrompt();
        await reportOperateModeSideEffects("manual");
        return "switchAnyway";
      } catch (caught) {
        toast.error(caught instanceof Error ? caught.message : "切换运营模式失败");
        return null;
      } finally {
        setBusy(false);
      }
    }
    return null;
  }

  /** 切换运营模式后的提醒：manual 提示在途自动发布，bot 提示滞留稿件。 */
  async function reportOperateModeSideEffects(nextMode: "bot" | "manual") {
    try {
      const residual = await api<{ operateMode: "bot" | "manual"; residual: number; inFlight: number }>("/api/admin/pending-publish/residual");
      if (nextMode === "manual" && residual.inFlight > 0) {
        toast.warning(`还有 ${residual.inFlight} 条稿件在自动发布队列里，请到「稿件 · 待发布」点「停止在途自动发布」，避免和手动发布重复。`, { duration: 10000 });
      }
      if (nextMode === "bot" && residual.residual > 0) {
        toast.warning(`有 ${residual.residual} 条待发布稿件没有进入自动队列，请到「稿件 · 待发布」一键补投。`, { duration: 10000 });
      }
    } catch {
      // 提示失败不影响保存结果。
    }
  }

  /**
   * 切换运营模式时告诉运营者：普通用户下次登录会被询问是否绑定旧账号。
   * 这是有意的产品行为（模式切换往往伴随账号重复），运营者需要知情。
   */
  function notifyAccountMergePrompt() {
    void api<{ enabled: boolean }>("/api/admin/registration-settings")
      .then(() => {
        toast.info(
          "提醒：切换运营模式后，还没绑定邮箱的普通用户下次登录时会被询问是否绑定「之前的账号」。"
          + "已绑邮箱或已合并过的账号不会再被询问。",
          { duration: 12000 },
        );
      })
      .catch(() => undefined);
  }

  async function saveOAuthSettings(nextSettings: OAuthServerSettings) {
    setBusy(true);
    try {
      await api<OAuthClientSettingsResponse>("/api/admin/oauth/settings", {
        method: "PATCH",
        body: JSON.stringify(nextSettings),
      });
      await refreshAdminData();
      toast.success("OAuth 设置已保存。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存 OAuth 设置失败");
    } finally {
      setBusy(false);
    }
  }

  function buildAiSettingsPayload() {
    if (!aiForm) return null;
    const rules: AiRules = {
      privatePostAiEnabled: aiForm.privatePostAiEnabled,
      aiReviewRules: aiForm.aiReviewRules,
      aiReviewMode: aiForm.aiReviewMode,
      aiReviewFeedbackEnabled: aiForm.aiReviewFeedbackEnabled,
      aiReviewConcurrency: aiForm.aiReviewConcurrency,
      autoModeration: aiForm.autoModeration,
      postTaggingEnabled: aiForm.postTaggingEnabled,
      postTagMaintenanceEnabled: aiForm.postTagMaintenanceEnabled,
      privatePostAggregateDelaySeconds: aiForm.privatePostAggregateDelaySeconds,
      postTriggerKeywords: lines(aiForm.postTriggerKeywordsText),
      privatePostKeywords: Object.fromEntries(
        PRIVATE_POST_KEYWORD_FIELDS.map((field) => [field.key, privatePostKeywordLines(aiForm.privatePostKeywordsText[field.key])]),
      ),
      privatePostPrompt: aiForm.privatePostPrompt.trim(),
    };
    // 完全空白的通道行（点了「添加通道」还没填）直接丢掉，避免一条空 url 让整次保存 400。
    const providers = aiForm.providers
      .filter((provider) => provider.baseUrl.trim() || provider.model.trim() || provider.label.trim())
      .map((provider) => ({
        id: provider.id,
        label: provider.label.trim(),
        provider: provider.provider.trim() || "openai_compatible",
        baseUrl: provider.baseUrl.trim(),
        model: provider.model.trim(),
        fallbackModels: provider.fallbackModels.slice(0, 6),
        keyIds: provider.keyIds,
      }));
    // value 留空表示沿用同 id 的旧密钥；整表提交，删掉的密钥就真的没了。
    const apiKeys = aiForm.apiKeys.map((key) => ({
      id: key.id,
      label: key.label.trim(),
      ...(key.value.trim() ? { value: key.value.trim() } : {}),
    }));
    const primary = providers[0];
    return {
      enabled: aiForm.enabled,
      mode: aiForm.mode,
      // 三列镜像仍按主通道写，兼容只认单通道的旧逻辑（测试连接、导出配置）。
      ...(primary
        ? {
          provider: primary.provider,
          model: primary.model,
          ...(primary.baseUrl ? { baseUrl: primary.baseUrl } : {}),
        }
        : {}),
      providers,
      apiKeys,
      temperature: aiForm.temperature,
      timeoutSeconds: aiForm.timeoutSeconds,
      rules,
    };
  }

  async function saveAiSettings() {
    const payload = buildAiSettingsPayload();
    if (!payload) return;
    setBusy(true);
    try {
      const response = await api<{ settings: TenantAiSettings }>("/api/admin/ai/settings", {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      setAiForm(aiSettingsToForm(response.settings));
      setAiSettings(response.settings);
      await onSaved();
      setAiTestResult(null);
      toast.success("LLM 设置已保存。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存 AI 设置失败");
    } finally {
      setBusy(false);
    }
  }

  async function testAiSettings() {
    const payload = buildAiSettingsPayload();
    if (!payload) return;
    setAiTesting(true);
    try {
      const response = await api<{ result: LlmTestResult }>("/api/admin/ai/settings/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setAiTestResult(response.result);
      if (response.result.ok) {
        toast.success(response.result.message);
      } else {
        toast.error(response.result.message);
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "LLM 测试失败");
    } finally {
      setAiTesting(false);
    }
  }

  async function fetchAiModels(index: number) {
    const provider = aiForm?.providers[index];
    if (!provider) return;
    if (!provider.baseUrl.trim()) {
      toast.error("先填接口地址，再拉取模型列表。");
      return;
    }
    const keyId = provider.keyIds[0] ?? "";
    const keyValue = keyId ? aiForm?.apiKeys.find((key) => key.id === keyId)?.value.trim() : "";
    setAiFetchingModels(provider.id);
    try {
      const response = await api<{ ok: boolean; models: LlmModelOption[]; message: string }>("/api/admin/ai/models", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: provider.baseUrl.trim(),
          keyId: keyId || undefined,
          apiKey: keyValue || undefined,
        }),
      });
      setAiModelOptions((current) => ({ ...current, [provider.id]: response.models }));
      if (response.ok) {
        toast.success(response.message);
      } else {
        toast.error(response.message);
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "拉取模型列表失败");
    } finally {
      setAiFetchingModels(null);
    }
  }

  function pickAiModel(index: number, modelId: string, target: "primary" | "fallback") {
    const picked = modelId.trim();
    if (!picked) return;
    setAiForm((current) => {
      if (!current) return current;
      const providers = current.providers.map((provider, providerIndex) => {
        if (providerIndex !== index) return provider;
        if (target === "primary") return { ...provider, model: picked };
        if (provider.fallbackModels.includes(picked) || provider.model === picked) return provider;
        return { ...provider, fallbackModels: [...provider.fallbackModels, picked].slice(0, 6) };
      });
      return { ...current, providers };
    });
  }

  function removeAiFallbackModel(index: number, modelId: string) {
    setAiForm((current) => {
      if (!current) return current;
      const providers = current.providers.map((provider, providerIndex) => {
        if (providerIndex !== index) return provider;
        return { ...provider, fallbackModels: provider.fallbackModels.filter((item) => item !== modelId) };
      });
      return { ...current, providers };
    });
  }

  async function createOAuthClient(form: OAuthClientForm) {
    setBusy(true);
    try {
      const data = await api<OAuthClientSecretResponse>("/api/admin/oauth/clients", {
        method: "POST",
        body: JSON.stringify({
          name: form.name,
          description: form.description.trim() || null,
          redirectUris: form.redirectUrisText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          scopes: form.scopesText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          enabled: form.enabled,
          pkceRequired: form.pkceRequired,
        }),
      });
      await refreshAdminData();
      toast.success("OAuth 应用已创建。");
      return data;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "创建 OAuth 应用失败");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function updateOAuthClient(id: string, form: OAuthClientForm) {
    setBusy(true);
    try {
      const data = await api<{ client: OAuthClientItem }>(`/api/admin/oauth/clients/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: form.name,
          description: form.description.trim() || null,
          redirectUris: form.redirectUrisText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          scopes: form.scopesText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          enabled: form.enabled,
          pkceRequired: form.pkceRequired,
        }),
      });
      await refreshAdminData();
      toast.success("OAuth 应用已更新。");
      return data;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "更新 OAuth 应用失败");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function rotateOAuthClientSecret(id: string) {
    setBusy(true);
    try {
      const data = await api<OAuthClientSecretResponse>(`/api/admin/oauth/clients/${id}/secret`, {
        method: "POST",
      });
      await refreshAdminData();
      toast.success("OAuth 密钥已重置。");
      return data;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "重置 OAuth 密钥失败");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function deleteOAuthClient(id: string) {
    setBusy(true);
    try {
      await api(`/api/admin/oauth/clients/${id}`, {
        method: "DELETE",
      });
      await refreshAdminData();
      toast.success("OAuth 应用已删除。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除 OAuth 应用失败");
    } finally {
      setBusy(false);
    }
  }

  async function updateMemberRole(member: AdminMember, role: TenantRole) {
    const confirmation = buildMembershipRoleChangeConfirmation({
      actorUserId: currentUserId,
      targetUserId: member.user.id,
      tenantName: selectedTenant.name,
      currentRole: member.role,
      nextRole: role,
    });
    if (confirmation && !window.confirm(confirmation)) {
      return;
    }

    try {
      await api(`/api/admin/members/${member.id}`, {
        method: "PATCH",
        body: JSON.stringify({ role }),
      });
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "更新用户身份失败");
      return;
    }

    try {
      await refreshMembershipDataAfterRoleChange({
        actorUserId: currentUserId,
        targetUserId: member.user.id,
        currentRole: member.role,
        nextRole: role,
        refreshAdminData,
        refreshSessionData: onSaved,
      });
      toast.success("用户身份已更新。");
    } catch {
      toast.error("用户身份已更新，但权限状态刷新失败，请重新加载页面。");
    }
  }

  async function addMember() {
    const qqUin = memberForm.qqUin.trim();
    if (!qqUin) {
      toast.error("请输入 QQ 号。");
      return;
    }
    setBusy(true);
    try {
      await api("/api/admin/members", {
        method: "POST",
        body: JSON.stringify({
          qqUin,
          role: memberForm.role,
        }),
      });
      setMemberForm(defaultMemberForm());
      toast.success("用户已加入当前校园墙。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "添加用户失败");
    } finally {
      setBusy(false);
    }
  }

  async function banUser() {
    setBusy(true);
    try {
      await api("/api/admin/ban-records", {
        method: "POST",
        body: JSON.stringify({
          qqUin: banForm.qqUin,
          comment: banForm.comment,
          endsAt: new Date(banForm.endsAt).toISOString(),
        }),
      });
      setBanForm(defaultBanForm());
      toast.success("用户已封禁。");
      await refreshBans();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "封禁失败");
    } finally {
      setBusy(false);
    }
  }

  async function unban(id: string) {
    await api(`/api/admin/ban-records/${id}/unban`, {
      method: "POST",
    });
    await refreshBans();
  }

  async function addBot() {
    setBusy(true);
    try {
      await api("/api/admin/bots", {
        method: "POST",
        body: JSON.stringify(botForm.platform === "onebot" ? {
          platform: "onebot",
          qqUin: botForm.qqUin.trim(),
          displayName: botForm.displayName.trim(),
          reviewGroupId: botForm.reviewGroupId.trim() || undefined,
          // 显式传值：空串表示不转发；服务端只在字段缺省时才回落到审核群。
          privateForwardGroupId: botForm.privateForwardGroupId.trim(),
          createPublishTarget: botForm.createPublishTarget,
        } : {
          platform: "personal_qq",
          personalQqToken: botForm.appSecret.trim(),
          displayName: botForm.displayName.trim(),
          guildId: botForm.guildId.trim(),
          channelId: botForm.channelId.trim(),
        }),
      });
      setBotForm(defaultBotForm());
      toast.success("机器人已添加。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "添加机器人失败");
    } finally {
      setBusy(false);
    }
  }

  async function deleteBot(id: string) {
    setBusy(true);
    try {
      await api(`/api/admin/bots/${id}`, {
        method: "DELETE",
      });
      toast.success("机器人已删除。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除机器人失败");
    } finally {
      setBusy(false);
    }
  }

  async function updateBotConfig(
    botId: string,
    patch: Partial<Pick<AdminBotAccount, "displayName" | "enabled" | "reviewGroupId" | "privateForwardGroupId" | "personalQqToken" | "reviewNotificationEnabled" | "reviewQueueAutoReminderEnabled" | "reviewQueueReminderThresholdHours" | "autoFriendRequestApprovalEnabled" | "userMessageReply" | "userMessageReplyCooldownSeconds" | "reviewGroupMessageReply">>,
  ) {
    setBusy(true);
    try {
      await api(`/api/admin/bots/${botId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      toast.success("机器人配置已保存。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存机器人配置失败");
    } finally {
      setBusy(false);
    }
  }

  async function saveBotPublishTemplate(botId: string, publishTextTemplate: PublishTextTemplate) {
    setBusy(true);
    try {
      await api(`/api/admin/bots/${botId}`, {
        method: "PATCH",
        body: JSON.stringify({ publishTextTemplate }),
      });
      toast.success("配文模板已保存。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存配文模板失败");
    } finally {
      setBusy(false);
    }
  }

  async function toggleTarget(target: PublishTargetItem) {
    await patchTarget(target, { enabled: !target.enabled });
  }

  async function patchTarget(target: PublishTargetItem, patch: PublishTargetPatch) {
    setBusy(true);
    try {
      await api(`/api/admin/publish-targets/${target.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      toast.success("发布目标配置已保存。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存发布目标失败");
    } finally {
      setBusy(false);
    }
  }

  async function addPublishTarget() {
    const botAccountId = targetForm.botAccountId || bots.find((bot) => bot.platform === "onebot" || bot.platform === "personal_qq")?.id;
    if (!botAccountId) {
      toast.error("需要先添加机器人。");
      return;
    }

    setBusy(true);
    try {
      await api("/api/admin/publish-targets", {
        method: "POST",
        body: JSON.stringify({
          botAccountId,
          displayName: targetForm.displayName.trim(),
          required: targetForm.required,
          publishDelaySeconds: Number(targetForm.publishDelaySeconds || DEFAULT_PUBLISH_INTERVAL_SECONDS),
          qzoneRefreshMode: targetForm.qzoneRefreshMode,
        }),
      });
      setTargetForm(defaultPublishTargetForm());
      toast.success("发布目标已添加。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "添加发布目标失败");
    } finally {
      setBusy(false);
    }
  }

  async function retryAttempt(id: string) {
    await api(`/api/admin/publish-attempts/${id}/retry`, {
      method: "POST",
    });
    await refreshAdminData();
  }

  async function refreshPublishLogs() {
    await refreshAdminData();
    toast.success("发布日志已刷新。");
  }

  async function refreshQZoneCookies(botId: string, mode: "protocol" | "qr") {
    setBusy(true);
    try {
      if (mode === "protocol") {
        const data = await api<{ cookieNames: string[] }>(`/api/admin/bots/${botId}/qzone-cookies/protocol`, { method: "POST" });
        toast.success(`空间登录态已刷新（${data.cookieNames.length} 项）。`);
        await refreshAdminData();
        return;
      }
      const data = await api<{ id: string; qrImage: string; status: string; message: string | null }>(`/api/admin/bots/${botId}/qzone-login`, { method: "POST" });
      setQzoneLogin({ open: true, botId, loginId: data.id, qrImage: data.qrImage, status: data.status, message: data.message ?? "等待扫码" });
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "刷新空间登录态失败");
    } finally {
      setBusy(false);
    }
  }

  async function checkQZoneCookies(botId: string) {
    setBusy(true);
    try {
      const data = await api<{ session: { status: string; message: string | null } | null }>(`/api/admin/bots/${botId}/qzone-cookies/check`, { method: "POST" });
      toast.success(data.session ? `空间登录态检测完成：${sessionStatusLabel(data.session.status)}${data.session.message ? `，${data.session.message}` : ""}` : "这个机器人还没有空间登录态。");
      await refreshAdminData();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "检测空间登录态失败");
    } finally {
      setBusy(false);
    }
  }

  async function viewQZoneCookies(botId: string) {
    setCookieView((current) => ({ ...current, open: true, loading: true, botName: "", status: "", checkedAt: null, cookieHeader: "", cookies: [] }));
    try {
      const data = await api<{
        bot: { displayName: string; qqUin: string };
        session: { status: string; checkedAt: string | null };
        cookieHeader: string;
        cookies: Array<{ name: string; value: string }>;
      }>(`/api/admin/bots/${botId}/qzone-cookies`);
      setCookieView({
        open: true,
        loading: false,
        botName: `${data.bot.displayName} · QQ ${data.bot.qqUin}`,
        status: data.session.status,
        checkedAt: data.session.checkedAt,
        cookieHeader: data.cookieHeader,
        cookies: data.cookies,
      });
    } catch (caught) {
      setCookieView((current) => ({ ...current, loading: false }));
      toast.error(caught instanceof Error ? caught.message : "读取空间登录态失败");
    }
  }

  async function copyCookieHeader() {
    if (!cookieView.cookieHeader) {
      return;
    }
    await navigator.clipboard.writeText(cookieView.cookieHeader);
    toast.success("登录态已复制。");
  }

  async function pollQZoneLogin() {
    if (!qzoneLogin.botId || !qzoneLogin.loginId) return;
    const data = await api<{ status: string; message: string | null; cookieNames: string[] }>(`/api/admin/bots/${qzoneLogin.botId}/qzone-login/${qzoneLogin.loginId}`);
    setQzoneLogin((current) => ({ ...current, status: data.status, message: data.message ?? current.message }));
    if (data.status === "succeeded") {
      toast.success(`扫码登录完成，空间登录态已刷新（${data.cookieNames.length} 项）。`);
      await refreshAdminData();
    }
  }

  async function openMemberDetail(userId: string, options: { syncQuery?: boolean } = {}) {
    if (options.syncQuery !== false) {
      writeQueryParams({ user: userId }, "push");
    }
    setMemberDetailOpen(true);
    setMemberDetailLoading(true);
    try {
      const data = await api<AdminMemberDetail>(`/api/admin/members/users/${userId}`);
      setMemberDetail(data);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "无法读取用户详情");
      writeQueryParams({ user: null });
      setMemberDetailOpen(false);
    } finally {
      setMemberDetailLoading(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col px-4 pt-4">
      <PlatformFeedbackBanner tenantName={selectedTenant.name} />
      <Tabs value={activeTab} onValueChange={(value) => onTabChange(value as AdminTab)} className="min-h-0 flex-1 overflow-hidden">
        <TabsList className={managementTabsListClassName}>
          <TabsTrigger value="users" className={managementTabsTriggerClassName}>
            用户
          </TabsTrigger>
          <TabsTrigger value="bans" className={managementTabsTriggerClassName}>
            封禁
          </TabsTrigger>
          <TabsTrigger value="metadata" className={managementTabsTriggerClassName}>
            墙面设置
          </TabsTrigger>
          <TabsTrigger value="bots" className={managementTabsTriggerClassName}>
            机器人
          </TabsTrigger>
          <TabsTrigger value="publish" className={managementTabsTriggerClassName}>
            发布
          </TabsTrigger>
          <TabsTrigger value="pluginConfig" className={managementTabsTriggerClassName}>
            插件配置
          </TabsTrigger>
        </TabsList>
        {adminLoading ? (
          <div className="mt-3 flex items-center gap-2 rounded-md border border-blue-100 bg-blue-50 px-3 py-2 text-sm font-bold text-blue-700">
            <span className="size-4 animate-spin rounded-full border-2 border-blue-200 border-t-blue-600" />
            正在加载管理数据...
          </div>
        ) : null}

            <TabsContent value="users" className="mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <UsersPanel
                members={members}
                pagination={memberPagination}
                tenantMemberTotal={tenantMemberTotal}
                keyword={memberKeyword}
                roleFilter={memberRoleFilter}
                sort={memberSort}
                form={memberForm}
                busy={busy}
                loading={membersLoading || adminLoading}
                onKeywordChange={(value) => {
                  setMemberKeyword(value);
                  setMemberPage(1);
                  writeMemberListPreferences(selectedTenant.id, { keyword: value, roleFilter: memberRoleFilter, sort: memberSort });
                  writeQueryParams({ member_q: value.trim() || null, member_page: null, q: null, page: null });
                }}
                onRoleFilterChange={(value) => {
                  setMemberRoleFilter(value);
                  setMemberPage(1);
                  writeMemberListPreferences(selectedTenant.id, { keyword: memberKeyword, roleFilter: value, sort: memberSort });
                  writeQueryParams({ role: value === "all" ? null : value, member_page: null, page: null });
                }}
                onSortChange={(value) => {
                  setMemberSort(value);
                  setMemberPage(1);
                  writeMemberListPreferences(selectedTenant.id, { keyword: memberKeyword, roleFilter: memberRoleFilter, sort: value });
                  writeQueryParams({ sort: value === "joined_asc" ? null : value, member_page: null, page: null });
                }}
                onPageChange={(page) => {
                  setMemberPage(page);
                  writeQueryParams({ member_page: page > 1 ? page : null, page: null });
                }}
                currentUserId={currentUserId}
                enableBroadcast={metadata.enableBroadcast}
                onFormChange={setMemberForm}
                onAddMember={() => void addMember()}
                onRoleChange={(member, role) => void updateMemberRole(member, role)}
                onViewMember={(member) => void openMemberDetail(member.user.id)}
                onPrepareBan={(member) => {
                  setBanForm((current) => ({ ...current, qqUin: member.user.qqUin }));
                  onTabChange("bans");
                }}
              />
            </TabsContent>

            <TabsContent value="bans" className="mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <BansPanel
                bans={bans}
                pagination={banPagination}
                form={banForm}
                keyword={banKeyword}
                onlyActive={onlyActiveBans}
                busy={busy}
                loading={bansLoading || adminLoading}
                onFormChange={setBanForm}
                onKeywordChange={(value) => {
                  setBanKeyword(value);
                  setBanPage(1);
                  writeBanListPreferences(selectedTenant.id, { keyword: value, onlyActive: onlyActiveBans });
                  writeQueryParams({ ban_q: value.trim() || null, ban_page: null, q: null, page: null });
                }}
                onOnlyActiveChange={(value) => {
                  setOnlyActiveBans(value);
                  setBanPage(1);
                  writeBanListPreferences(selectedTenant.id, { keyword: banKeyword, onlyActive: value });
                  writeQueryParams({ active: value ? null : "0", ban_page: null, page: null });
                }}
                onPageChange={(page) => {
                  setBanPage(page);
                  writeQueryParams({ ban_page: page > 1 ? page : null, page: null });
                }}
                onRefresh={() => void refreshBans()}
                onSubmit={() => void banUser()}
                onUnban={(id) => void unban(id)}
              />
            </TabsContent>

            <TabsContent value="metadata" className="relative mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <div className="flex flex-col gap-4">
                <MetadataPanel
                  tenantId={selectedTenant.id}
                  form={form}
                  imageMaxSizeDraft={imageMaxSizeDraft}
                  busy={busy}
                  hasIngress={Boolean(metadata.enableGuestSubmission)}
                  onGoToPluginConfig={() => onTabChange("pluginConfig")}
                  onFormChange={setForm}
                  onImageMaxSizeDraftChange={setImageMaxSizeDraft}
                  onImageMaxSizeDraftCommit={() => {
                    const normalized = normalizeImageMaxSizeDraft(imageMaxSizeDraft, form.imageMaxSizeMb);
                    setImageMaxSizeDraft(String(normalized));
                    setForm((current) => ({ ...current, imageMaxSizeMb: normalized }));
                  }}
                  onSave={() => void saveSettings()}
                  onUploaded={onSaved}
                />
                <ExpandableSection
                  title="LLM 设置"
                  description="配置 LLM 能力、模型通道与密钥，并管理依赖 LLM 的 AI 功能（AI 审核、AI 标签、AI 语义收稿）。"
                  badge="AI 服务"
                  tone="amber"
                >
                  <div className="grid gap-4">
                    {aiSettings && aiForm ? (
                      <AdminAiSettingsPanel
                        settings={aiSettings}
                        form={aiForm}
                        busy={busy}
                        testing={aiTesting}
                        testResult={aiTestResult}
                        modelOptions={aiModelOptions}
                        fetchingModels={aiFetchingModels}
                        onFormChange={setAiForm}
                        onFetchModels={(index) => void fetchAiModels(index)}
                        onPickModel={pickAiModel}
                        onRemoveFallbackModel={removeAiFallbackModel}
                        onSave={() => void saveAiSettings()}
                        onTest={() => void testAiSettings()}
                      />
                    ) : (
                      <LoadingBlock title="正在加载 LLM 设置" />
                    )}
                  </div>
                </ExpandableSection>

                <ExpandableSection
                  title="学校实体词典与审核反馈"
                  description="当前租户隔离管理；实体仅用于辅助分析，不会自动成为校园事实或触发审核决定。"
                  badge="AI 数据"
                  tone="sky"
                >
                  <div className="grid gap-3">
                    <p className="text-sm text-slate-700">分析 {aiReviewMetrics?.total ?? 0} 条；人工判断一致 {aiReviewMetrics?.feedback.matched ?? 0} 条，覆盖 {aiReviewMetrics?.feedback.overridden ?? 0} 条。</p>
                    <Button variant="outline" disabled={aiReviewLoading} onClick={() => void (async () => { try { await api("/api/admin/ai-review/snapshots/refresh", { method: "POST", body: JSON.stringify({}) }); toast.success("学校模型快照已更新"); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "快照更新失败"); } })()}>更新学校模型快照</Button>
                    {aiReviewLoading ? <p className="text-sm text-slate-500">读取中…</p> : null}
                    <section className="grid gap-2 border-t border-slate-200 pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div><p className="text-sm font-semibold text-slate-900">校园关系图</p><p className="text-xs text-slate-500">固定网格布局 · 最多 100 个节点 / 150 条关系</p></div>
                        <div className="flex gap-2">
                          <Button size="sm" variant="outline" disabled={aiGraphBusy || aiGraphLoading} onClick={() => void (async () => { setAiGraphLoading(true); try { setAiGraph(capAiReviewGraph(await api<AiReviewGraph>("/api/admin/ai-review/graph"))); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "关系图读取失败"); } finally { setAiGraphLoading(false); } })()}>刷新</Button>
                          <Button size="sm" disabled={aiGraphBusy} onClick={() => void (async () => { setAiGraphBusy(true); try { const result = await api<{ postsRead: number; relationsStored: number; failed?: number }>("/api/admin/ai-review/graph/extract", { method: "POST", body: JSON.stringify({}) }); if ((result.failed ?? 0) > 0) { toast.error(`扫描 ${result.postsRead} 条，新增/更新 ${result.relationsStored} 条关系，${result.failed} 条抽取失败`); } else { toast.success(`扫描 ${result.postsRead} 条，新增/更新 ${result.relationsStored} 条关系`); } setAiPendingReload((revision) => revision + 1); setAiGraph(capAiReviewGraph(await api<AiReviewGraph>("/api/admin/ai-review/graph"))); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "关系抽取失败"); } finally { setAiGraphBusy(false); } })()}>{aiGraphBusy ? "抽取中…" : "从已发布稿件抽取"}</Button>
                        </div>
                      </div>
                      {aiGraphLoading ? <p className="text-sm text-slate-500">读取关系图…</p> : aiGraph.nodes.length === 0 ? <p className="text-sm text-slate-500">暂无关系，运行抽取后可在此审核。</p> : (
                        <div className="overflow-x-auto rounded border border-slate-200 bg-white">
                          <svg role="img" aria-label="校园关系图" viewBox={`0 0 ${Math.max(1, Math.min(10, aiGraph.nodes.length)) * 110 + 20} ${Math.ceil(aiGraph.nodes.length / 10) * 64 + 20}`} className="h-auto min-w-[680px] w-full" style={{ maxHeight: 480 }}>
                            {aiGraph.edges.map((edge) => { const from = aiGraph.nodes.findIndex((node) => node.id === edge.subject); const to = aiGraph.nodes.findIndex((node) => node.id === edge.object); if (from < 0 || to < 0) return null; const a = graphNodePosition(from); const b = graphNodePosition(to); return <g key={edge.id}><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={edge.approved ? "#64748b" : "#f59e0b"} strokeWidth="1.5" /><text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 4} textAnchor="middle" fontSize="9" fill="#475569">{graphLabel(edge.predicate, 12)}</text></g>; })}
                            {aiGraph.nodes.map((node, index) => { const point = graphNodePosition(index); return <g key={node.id}><circle cx={point.x} cy={point.y} r="18" fill="#eff6ff" stroke="#93c5fd" /><text x={point.x} y={point.y + 3} textAnchor="middle" fontSize="9" fill="#1e3a8a">{graphLabel(node.id)}</text></g>; })}
                          </svg>
                        </div>
                      )}
                      <div className="grid gap-2">{aiPendingLoading ? <p className="text-sm text-slate-500">读取待审核关系…</p> : null}<div className="flex items-center justify-between gap-2 text-xs text-slate-600"><span>待审核 {aiPendingTotal} 条 · 第 {aiPendingPage} / {Math.max(1, Math.ceil(aiPendingTotal / aiPendingPageSize))} 页</span><div className="flex gap-2"><Button size="sm" variant="outline" disabled={aiPendingLoading || aiPendingPage <= 1} onClick={() => setAiPendingPage((page) => page - 1)}>上一页</Button><Button size="sm" variant="outline" disabled={aiPendingLoading || aiPendingPage * aiPendingPageSize >= aiPendingTotal} onClick={() => setAiPendingPage((page) => page + 1)}>下一页</Button></div></div>{aiPendingRelations.map((edge) => <div key={edge.id} className="grid gap-2 rounded border border-amber-200 bg-amber-50/50 p-2 text-xs"><span>{edge.subject} —{edge.predicate}→ {edge.object} · 证据：{edge.evidence || "无"}</span><Button size="sm" variant="outline" disabled={aiGraphBusy} onClick={() => void (async () => { setAiGraphBusy(true); try { const source = await api<{ text: string }>(`/api/admin/ai-review/graph/${edge.id}/source`); setAiGraphSources((current) => ({ ...current, [edge.id]: source.text })); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "来源读取失败"); } finally { setAiGraphBusy(false); } })()}>查看来源稿件</Button>{aiGraphSources[edge.id] ? <pre className="whitespace-pre-wrap rounded bg-white p-2 text-xs">{aiGraphSources[edge.id]}</pre> : null}<Button size="sm" variant="outline" disabled={aiGraphBusy || !aiGraphSources[edge.id]} onClick={() => void (async () => { setAiGraphBusy(true); try { await api(`/api/admin/ai-review/graph/${edge.id}/approve`, { method: "POST", body: JSON.stringify({}) }); setAiPendingRelations((current) => current.filter((item) => item.id !== edge.id)); setAiPendingTotal((total) => Math.max(0, total - 1)); setAiPendingReload((revision) => revision + 1); setAiGraph((current) => capAiReviewGraph({ ...current, edges: current.edges.map((item) => item.id === edge.id ? { ...item, approved: true } : item) })); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "审核关系失败"); } finally { setAiGraphBusy(false); } })()}>批准</Button></div>)}</div>
                    </section>
                    <div className="grid gap-2 md:grid-cols-4">
                      <Select value={aiEntityForm.type} onValueChange={(type) => setAiEntityForm({ ...aiEntityForm, type })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{[["location", "地点"], ["class", "班级"], ["person_alias", "人物别名"], ["organization", "组织"], ["topic", "话题"], ["risky_phrase", "风险短语"], ["service", "校园服务"]].map(([value, label]) => <SelectItem key={value ?? label} value={value ?? "location"}>{label}</SelectItem>)}</SelectContent></Select>
                      <Input value={aiEntityForm.name} maxLength={120} placeholder="实体名称" onChange={(event) => setAiEntityForm({ ...aiEntityForm, name: event.target.value })} />
                      <Input value={aiEntityForm.aliases} placeholder="别名，逗号分隔" onChange={(event) => setAiEntityForm({ ...aiEntityForm, aliases: event.target.value })} />
                      <Select value={aiEntityForm.sensitivity} onValueChange={(sensitivity) => setAiEntityForm({ ...aiEntityForm, sensitivity })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="normal">普通</SelectItem><SelectItem value="sensitive">敏感</SelectItem><SelectItem value="blocked">高风险</SelectItem></SelectContent></Select>
                    </div>
                    <Button disabled={busy || !aiEntityForm.name.trim()} onClick={() => void (async () => { try { const result = await api<{ entity: (typeof aiReviewEntities)[number] }>("/api/admin/ai-review/entities", { method: "POST", body: JSON.stringify({ ...aiEntityForm, aliases: aiEntityForm.aliases.split(/[，,]/).map((value) => value.trim()).filter(Boolean).slice(0, 20), confidence: 1 }) }); setAiEntityPage(1); setAiEntityReload((revision) => revision + 1); setAiEntityForm({ ...aiEntityForm, name: "", aliases: "" }); } catch (caught) { toast.error(caught instanceof Error ? caught.message : "保存实体失败"); } })()}>添加或更新实体</Button>
                    <Input aria-label="搜索实体" placeholder="搜索实体名称或别名" value={aiEntityQuery} onChange={(event) => setAiEntityQuery(event.target.value)} />
                    <div className="flex items-center justify-between gap-2 text-sm"><span>共 {aiEntityTotal} 条{aiEntityScanTruncated ? "（仅扫描前 5000 条，结果可能不完整）" : ""} · 第 {aiEntityPage} / {Math.max(1, Math.ceil(aiEntityTotal / aiEntityPageSize))} 页</span><div className="flex gap-2"><Button size="sm" variant="outline" disabled={aiEntityPage <= 1 || aiReviewLoading} onClick={() => setAiEntityPage((page) => page - 1)}>上一页</Button><Button size="sm" variant="outline" disabled={aiEntityPage * aiEntityPageSize >= aiEntityTotal || aiReviewLoading} onClick={() => setAiEntityPage((page) => page + 1)}>下一页</Button></div></div>
                    <div className="grid gap-2">{aiReviewEntities.map((entity) => <div key={entity.id} className="flex items-center justify-between gap-3 rounded border p-2 text-sm"><span>{entity.type} · {entity.name}{entity.aliases.length ? `（${entity.aliases.join("、")}）` : ""} · {entity.sensitivity}</span><Button variant="outline" size="sm" onClick={() => void (async () => { try { await api(`/api/admin/ai-review/entities/${entity.id}`, { method: "DELETE" }); if (aiReviewEntities.length === 1 && aiEntityPage > 1) { setAiEntityPage((page) => page - 1); } else { setAiEntityReload((revision) => revision + 1); } } catch (caught) { toast.error(caught instanceof Error ? caught.message : "删除实体失败"); } })()}>删除</Button></div>)}</div>
                  </div>
                </ExpandableSection>
                <ExpandableSection
                  title="OAuth 服务"
                  description="第三方应用授权、令牌有效期和应用密钥。"
                >
                  <OAuthPanel
                    settings={oauthSettings}
                    clients={oauthClients}
                    busy={busy}
                    loading={adminLoading}
                    onSaveSettings={saveOAuthSettings}
                    onCreateClient={(clientForm) => createOAuthClient(clientForm)}
                    onUpdateClient={(id, clientForm) => updateOAuthClient(id, clientForm)}
                    onRotateSecret={(id) => rotateOAuthClientSecret(id)}
                    onDeleteClient={(id) => deleteOAuthClient(id)}
                  />
                </ExpandableSection>
              </div>
            </TabsContent>

            <TabsContent value="bots" className="mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <BotsPanel
                bots={bots}
                events={botEvents}
                form={botForm}
                busy={busy}
                onFormChange={setBotForm}
                onAdd={() => void addBot()}
                onDelete={(id) => void deleteBot(id)}
                onUpdateConfig={(botId, patch) => void updateBotConfig(botId, patch)}
                onRefresh={() => void refreshAdminData()}
              />
            </TabsContent>

            <TabsContent value="publish" className="mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <PublishPanel
                targets={targets}
                attempts={attempts}
                bots={bots}
                form={targetForm}
                busy={busy}
                onFormChange={setTargetForm}
                onAdd={() => void addPublishTarget()}
                onToggleTarget={(target) => void toggleTarget(target)}
                onPatchTarget={(target, patch) => void patchTarget(target, patch)}
                onRefreshQZone={(botId, mode) => void refreshQZoneCookies(botId, mode)}
                onCheckQZone={(botId) => void checkQZoneCookies(botId)}
                onViewCookies={(botId) => void viewQZoneCookies(botId)}
                onRetry={(id) => void retryAttempt(id)}
                onRefreshLogs={() => void refreshPublishLogs()}
                onSaveTemplate={(botId, template) => void saveBotPublishTemplate(botId, template)}
              />
            </TabsContent>
            <TabsContent value="pluginConfig" className="mt-4 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              <PluginConfigPage tenantId={selectedTenant.id} metadata={metadata} onSaved={onSaved} />
            </TabsContent>
      </Tabs>
      <MemberDetailDialog
        open={memberDetailOpen}
        loading={memberDetailLoading}
        detail={memberDetail}
        onOpenPostDetail={onOpenPostDetail}
        onOpenChange={(open) => {
          setMemberDetailOpen(open);
          if (!open) {
            setMemberDetail(null);
            writeQueryParams({ user: null });
          }
        }}
      />
      <Dialog open={qzoneLogin.open} onOpenChange={(open) => setQzoneLogin((current) => ({ ...current, open }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>QZone 扫码登录</DialogTitle>
            <DialogDescription>使用对应墙号的 QQ 手机端扫码，系统会自动检查登录状态。</DialogDescription>
          </DialogHeader>
          <div className="px-5 pb-5">
            {qzoneLogin.qrImage ? <img src={qzoneLogin.qrImage} alt="QZone 登录二维码" className="mx-auto size-56 rounded-md border border-slate-200" /> : null}
            <p className="mt-3 text-center text-sm font-bold text-slate-600">{qzoneLogin.message || qzoneLogin.status}</p>
            <Button className="mt-4 w-full" variant="outline" onClick={() => void pollQZoneLogin()}>立即检查</Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={cookieView.open} onOpenChange={(open) => setCookieView((current) => ({ ...current, open }))}>
        <DialogContent className="w-[min(720px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>空间登录态</DialogTitle>
            <DialogDescription>{cookieView.botName || "读取当前发布目标的空间登录态"}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto px-5 pb-5">
            {cookieView.loading ? (
              <p className="text-sm font-bold text-slate-500">正在读取...</p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge className={`rounded-full shadow-none ${sessionStatusBadgeClass(cookieView.status || "unchecked")}`}>登录态 {sessionStatusLabel(cookieView.status || "unchecked")}</Badge>
                  <span className="text-xs font-bold text-slate-500">最近检测：{cookieView.checkedAt ? formatDateTime(cookieView.checkedAt) : "未检测"}</span>
                </div>
                <Textarea readOnly value={cookieView.cookieHeader} className="mt-3 min-h-28 resize-none bg-slate-50 font-mono text-xs" />
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => void copyCookieHeader()} disabled={!cookieView.cookieHeader}>
                    <CopyIcon data-icon="inline-start" />
                    复制登录态
                  </Button>
                </div>
                <div className="mt-3 rounded-md border border-slate-200">
                  {cookieView.cookies.map((cookie) => (
                    <div key={cookie.name} className="grid gap-1 border-b border-slate-100 px-3 py-2 text-xs last:border-b-0 md:grid-cols-[140px_minmax(0,1fr)]">
                      <span className="font-bold text-slate-700">{cookie.name}</span>
                      <span className="break-all font-mono text-slate-500">{cookie.value}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function UsersPanel({
  members,
  pagination,
  tenantMemberTotal,
  keyword,
  roleFilter,
  sort,
  form,
  busy,
  loading,
  currentUserId,
  enableBroadcast,
  onKeywordChange,
  onRoleFilterChange,
  onSortChange,
  onPageChange,
  onFormChange,
  onAddMember,
  onRoleChange,
  onViewMember,
  onPrepareBan,
}: {
  members: AdminMember[];
  pagination: Pagination;
  tenantMemberTotal: number;
  keyword: string;
  roleFilter: "all" | TenantRole;
  sort: MemberSort;
  form: MemberForm;
  busy: boolean;
  loading: boolean;
  currentUserId: string;
  enableBroadcast: boolean;
  onKeywordChange: (value: string) => void;
  onRoleFilterChange: (value: "all" | TenantRole) => void;
  onSortChange: (value: MemberSort) => void;
  onPageChange: (page: number) => void;
  onFormChange: (form: MemberForm) => void;
  onAddMember: () => void;
  onRoleChange: (member: AdminMember, role: TenantRole) => void;
  onViewMember: (member: AdminMember) => void;
  onPrepareBan: (member: AdminMember) => void;
}) {
  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle icon={UserRoundIcon} title="用户管理" description="搜索用户、调整角色或准备封禁" color="product-accent-blue" />
        <div className="mt-3 rounded-md border border-blue-100 bg-blue-50 px-3 py-2 text-sm font-bold text-blue-800">
          当前校园墙共有 {tenantMemberTotal} 个用户
        </div>
        <div className="mt-3 grid gap-2 rounded-md border border-slate-200 bg-slate-50 p-3 md:grid-cols-[minmax(0,1fr)_160px_auto]">
          <Input
            className="bg-white"
            inputMode="numeric"
            placeholder="输入 QQ 号添加到当前校园墙"
            value={form.qqUin}
            onChange={(event) => onFormChange({ ...form, qqUin: event.target.value.replace(/\D/g, "") })}
          />
          <Select value={form.role} onValueChange={(role) => onFormChange({ ...form, role: role as TenantRole })}>
            <SelectTrigger className="bg-white font-bold">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="submitter">{roleLabels.submitter}</SelectItem>
              {enableBroadcast ? <SelectItem value="broadcaster">{roleLabels.broadcaster}</SelectItem> : null}
              <SelectItem value="reviewer">{roleLabels.reviewer}</SelectItem>
              <SelectItem value="admin">{roleLabels.admin}</SelectItem>
            </SelectContent>
          </Select>
          <Button disabled={busy || !form.qqUin.trim()} onClick={onAddMember}>
            添加用户
          </Button>
        </div>
        <div className="mt-3 grid gap-2 md:grid-cols-[minmax(0,1fr)_180px_220px]">
          <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
            搜索
            <Input className="bg-white" placeholder="用户 ID、QQ 号或名称" value={keyword} onChange={(event) => onKeywordChange(event.target.value)} />
          </label>
          <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
            身份
            <Select value={roleFilter} onValueChange={(value) => onRoleFilterChange(value as "all" | TenantRole)}>
              <SelectTrigger className="bg-white font-bold">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部身份</SelectItem>
                <SelectItem value="submitter">{roleLabels.submitter}</SelectItem>
                <SelectItem value="broadcaster">{roleLabels.broadcaster}</SelectItem>
                <SelectItem value="reviewer">{roleLabels.reviewer}</SelectItem>
                <SelectItem value="admin">{roleLabels.admin}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
            排序
            <Select value={sort} onValueChange={(value) => onSortChange(value as MemberSort)}>
              <SelectTrigger className="bg-white font-bold">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(memberSortLabels).map(([value, label]) => (
                  <SelectItem key={value} value={value}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>
        <div className="mt-3 flex flex-col gap-2">
          {loading ? <LoadingBlock title="正在加载用户列表..." /> : null}
          {!loading && members.length === 0 ? <EmptyCard title="暂无用户" /> : null}
          {!loading && members.map((member) => (
            <div
              key={member.id}
              role="button"
              tabIndex={0}
              className="product-row-card flex w-full flex-wrap items-center justify-between gap-2 p-3 text-left transition hover:border-blue-200 hover:bg-blue-50/40"
              onClick={() => onViewMember(member)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onViewMember(member);
                }
              }}
            >
              <div className="flex min-w-0 items-center gap-3">
                <QqAvatar qqUin={member.user.qqUin} name={member.user.displayName ?? member.user.qqUin} />
                <div className="min-w-0">
                  <p className="truncate font-semibold">{member.user.displayName ?? member.user.qqUin}</p>
                  <p className="text-xs text-slate-500">QQ {member.user.qqUin} · 加入 {formatDateTime(member.createdAt)}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {member.user.systemRole === "operations_admin" && currentUserId !== member.user.id ? (
                  <Badge variant="outline" title="运营管理员的墙内管理员身份受平台保护，只有系统运维或本人可以变更">运营管理员</Badge>
                ) : null}
                <div onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                  <Select value={member.role} onValueChange={(role) => onRoleChange(member, role as TenantRole)} disabled={member.user.systemRole === "operations_admin" && currentUserId !== member.user.id}>
                    <SelectTrigger className="bg-white font-bold">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="submitter">{roleLabels.submitter}</SelectItem>
                      {enableBroadcast || member.role === "broadcaster" ? <SelectItem value="broadcaster">{roleLabels.broadcaster}</SelectItem> : null}
                      <SelectItem value="reviewer">{roleLabels.reviewer}</SelectItem>
                      <SelectItem value="admin">{roleLabels.admin}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button variant="outline" size="sm" onClick={(event) => {
                  event.stopPropagation();
                  onPrepareBan(member);
                }}>
                  封禁
                </Button>
              </div>
            </div>
          ))}
        </div>
        <PaginationControls pagination={pagination} busy={loading} onPageChange={onPageChange} />
      </CardContent>
    </Card>
  );
}

function MemberDetailDialog({
  open,
  loading,
  detail,
  onOpenPostDetail,
  onOpenChange,
}: {
  open: boolean;
  loading: boolean;
  detail: AdminMemberDetail | null;
  onOpenPostDetail: (post: { id: string; displayId: number; status: string }) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const user = detail?.member.user;
  const title = user ? `${user.displayName ?? user.qqUin} 的用户详情` : "用户详情";
  const postStatusEntries = Object.entries(detail?.stats.postsByStatus ?? {}).filter(([, count]) => count > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>仅展示当前校园墙内的身份、投稿和封禁记录。</DialogDescription>
        </DialogHeader>

        {loading ? <LoadingBlock title="正在加载用户详情..." /> : null}

        {!loading && detail ? (
          <div className="grid gap-4">
            <div className="product-row-card flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="flex min-w-0 items-center gap-3">
                <QqAvatar qqUin={detail.member.user.qqUin} name={detail.member.user.displayName ?? detail.member.user.qqUin} />
                <div className="min-w-0">
                  <p className="truncate font-bold text-slate-950">{detail.member.user.displayName ?? detail.member.user.qqUin}</p>
                  <p className="text-xs font-semibold text-slate-500">QQ {detail.member.user.qqUin} · 用户 ID {detail.member.user.id}</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Badge variant="secondary">{roleLabels[detail.member.role]}</Badge>
                {detail.member.user.systemRole ? <Badge variant="outline">平台身份：{detail.member.user.systemRole}</Badge> : null}
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <MiniStat label="投稿总数" value={detail.stats.postsTotal} />
              <MiniStat label="生效封禁" value={detail.stats.activeBanCount} />
              <MiniStat label="加入时间" value={formatDateTime(detail.member.createdAt)} />
            </div>

            <section className="rounded-md border border-slate-200 bg-white p-3">
              <p className="text-sm font-bold text-slate-900">投稿状态</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {postStatusEntries.length === 0 ? <Badge variant="outline">暂无投稿</Badge> : null}
                {postStatusEntries.map(([status, count]) => (
                  <Badge key={status} variant="outline">
                    {statusLabels[status] ?? status} · {count}
                  </Badge>
                ))}
              </div>
            </section>

            <section className="rounded-md border border-slate-200 bg-white p-3">
              <p className="text-sm font-bold text-slate-900">最近投稿</p>
              <div className="mt-2 grid gap-2">
                {detail.posts.length === 0 ? <EmptyCard title="暂无投稿记录" /> : null}
                {detail.posts.map((post) => (
                  <button
                    key={post.id}
                    type="button"
                    className="rounded-md border border-slate-100 bg-slate-50 p-3 text-left transition hover:border-slate-300 hover:bg-white"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenPostDetail(post);
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">#{post.displayId}</Badge>
                        <Badge variant="secondary">{statusLabels[post.status] ?? post.status}</Badge>
                        {post.anonymous ? <Badge variant="outline">匿名</Badge> : null}
                        {post.imageCount > 0 ? <Badge variant="outline">{post.imageCount} 张图</Badge> : null}
                      </div>
                      <span className="text-xs font-bold text-slate-400">{formatDateTime(post.createdAt)}</span>
                    </div>
                    <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm font-semibold text-slate-700">{post.text}</p>
                    <p className="mt-2 text-xs font-bold text-blue-600">点击跳转到稿件列表并查看详情</p>
                  </button>
                ))}
              </div>
            </section>

            <section className="rounded-md border border-slate-200 bg-white p-3">
              <p className="text-sm font-bold text-slate-900">封禁记录</p>
              <div className="mt-2 grid gap-2">
                {detail.bans.length === 0 ? <EmptyCard title="暂无封禁记录" /> : null}
                {detail.bans.map((ban) => (
                  <div key={ban.id} className="rounded-md border border-slate-100 bg-slate-50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge variant={ban.active ? "destructive" : "outline"}>{ban.active ? "生效中" : "已结束"}</Badge>
                      <span className="text-xs font-bold text-slate-400">{formatDateTime(ban.createdAt)}</span>
                    </div>
                    <p className="mt-2 text-sm font-semibold text-slate-700">{ban.comment}</p>
                    <p className="mt-1 text-xs font-semibold text-slate-500">
                      {formatDateTime(ban.startsAt)} 至 {formatDateTime(ban.endsAt)}
                      {ban.operator ? ` · 操作人 ${ban.operator.displayName ?? ban.operator.qqUin}` : ""}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function MiniStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
      <p className="text-xs font-bold text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-black text-slate-950">{value}</p>
    </div>
  );
}

function BansPanel({
  bans,
  pagination,
  form,
  keyword,
  onlyActive,
  busy,
  loading,
  onFormChange,
  onKeywordChange,
  onOnlyActiveChange,
  onPageChange,
  onRefresh,
  onSubmit,
  onUnban,
}: {
  bans: AdminBanRecord[];
  pagination: Pagination;
  form: BanForm;
  keyword: string;
  onlyActive: boolean;
  busy: boolean;
  loading: boolean;
  onFormChange: (form: BanForm) => void;
  onKeywordChange: (value: string) => void;
  onOnlyActiveChange: (value: boolean) => void;
  onPageChange: (page: number) => void;
  onRefresh: () => void;
  onSubmit: () => void;
  onUnban: (id: string) => void;
}) {
  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle icon={ShieldCheckIcon} title="封禁管理" description="查看封禁记录，或临时封禁用户" color="product-accent-rose" />
        <div className="mt-3 grid gap-2 md:grid-cols-[1fr_1fr_1fr_auto]">
          <Input
            className="bg-white"
            inputMode="numeric"
            placeholder="输入要封禁的 QQ 号"
            value={form.qqUin}
            onChange={(event) => onFormChange({ ...form, qqUin: event.target.value.replace(/\D/g, "") })}
          />
          <Input className="bg-white" placeholder="封禁原因" value={form.comment} onChange={(event) => onFormChange({ ...form, comment: event.target.value })} />
          <Input className="bg-white" type="datetime-local" value={form.endsAt} onChange={(event) => onFormChange({ ...form, endsAt: event.target.value })} />
          <Button className="font-medium" variant="destructive" disabled={busy || !form.qqUin || !form.comment || !form.endsAt} onClick={onSubmit}>
            封禁
          </Button>
        </div>

        <div className="mt-4 grid gap-2 md:grid-cols-[1fr_auto_auto]">
          <Input className="bg-white" placeholder="按用户 ID、QQ 号或名称筛选封禁记录" value={keyword} onChange={(event) => onKeywordChange(event.target.value)} />
          <label className="inline-flex items-center gap-2 rounded-md bg-white px-3 text-sm font-bold text-slate-600">
            <input type="checkbox" checked={onlyActive} onChange={(event) => onOnlyActiveChange(event.target.checked)} />
            仅生效中
          </label>
          <Button variant="outline" onClick={onRefresh}>
            查找
          </Button>
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {loading ? (
            <LoadingBlock title="正在加载封禁记录..." />
          ) : bans.length === 0 ? (
            <EmptyCard title="暂无封禁记录" />
          ) : (
            bans.map((ban) => (
            <div key={ban.id} className="product-row-card flex flex-wrap items-center justify-between gap-2 p-3">
                <div className="flex min-w-0 items-start gap-3">
                  {ban.user ? <QqAvatar qqUin={ban.user.qqUin} name={ban.user.displayName ?? ban.user.qqUin} /> : <div className="size-10 rounded-full bg-slate-100" />}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{ban.user?.displayName ?? ban.user?.qqUin ?? "未知用户"}</p>
                      <Badge className={`rounded-full shadow-none ${ban.active ? "bg-red-50 text-red-700 ring-1 ring-red-200" : "bg-slate-100 text-slate-500"}`}>
                        {ban.active ? "生效中" : "已结束"}
                      </Badge>
                    </div>
                    {ban.user ? <p className="text-xs text-slate-500">QQ {ban.user.qqUin}</p> : null}
                    <p className="mt-1 text-sm text-slate-600">{ban.comment}</p>
                    <p className="text-xs text-slate-500">结束时间：{formatBanDateTime(ban.endsAt)}</p>
                  </div>
                </div>
                {ban.active ? (
                  <Button variant="outline" size="sm" onClick={() => onUnban(ban.id)}>
                    解封
                  </Button>
                ) : null}
              </div>
            ))
          )}
        </div>
        <PaginationControls pagination={pagination} busy={loading} onPageChange={onPageChange} />
      </CardContent>
    </Card>
  );
}

function MetadataPanel({
  tenantId,
  form,
  imageMaxSizeDraft,
  busy,
  hasIngress,
  onFormChange,
  onImageMaxSizeDraftChange,
  onImageMaxSizeDraftCommit,
  onSave,
  onUploaded,
  onGoToPluginConfig,
}: {
  tenantId: string;
  form: TenantSettingsForm;
  imageMaxSizeDraft: string;
  busy: boolean;
  /** 是否已开启游客投稿（唯一可自助注册的进站通道）。 */
  hasIngress: boolean;
  onFormChange: (form: TenantSettingsForm) => void;
  onImageMaxSizeDraftChange: (value: string) => void;
  onImageMaxSizeDraftCommit: () => void;
  onSave: () => void;
  onUploaded: () => Promise<void>;
  /** 跳到「插件配置」页：开启游客投稿（无 Bot 模式唯一进站通道）用。 */
  onGoToPluginConfig: () => void;
}) {
  const [logoUploading, setLogoUploading] = useState(false);
  const [draggedServiceIndex, setDraggedServiceIndex] = useState<number | null>(null);

  function updateServiceEntry(index: number, changes: Partial<ServiceEntryDraft>) {
    onFormChange({
      ...form,
      services: form.services.map((service, serviceIndex) => (
        serviceIndex === index ? { ...service, ...changes } : service
      )),
    });
  }

  function moveServiceEntry(fromIndex: number, toIndex: number) {
    onFormChange({ ...form, services: moveServiceEntryDraft(form.services, fromIndex, toIndex) });
  }

  async function uploadLogo(file: File) {
    const formData = new FormData();
    formData.append("logo", file, file.name);
    setLogoUploading(true);
    try {
      const result = await api<TenantLogoUploadResponse>("/api/admin/tenant/logo", {
        method: "POST",
        body: formData,
      });
      onFormChange({ ...form, logoUrl: result.logoUrl });
      await onUploaded();
      toast.success("Logo 已上传并保存。");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Logo 上传失败");
    } finally {
      setLogoUploading(false);
    }
  }

  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle icon={MegaphoneIcon} title="墙面设置" description="校园墙名称、公告、Logo、投稿规则和服务入口" color="product-accent-green" />
        <div className="mt-4 grid gap-6">
          <SettingsSection title="基本信息" description="前台看到的墙名、品牌、公告和 Logo。">
            <div className="grid gap-3 md:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium">
                校园墙名称
                <Input value={form.tenantName} onChange={(event) => onFormChange({ ...form, tenantName: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                前台品牌名
                <Input value={form.brand} onChange={(event) => onFormChange({ ...form, brand: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                主题色
                <span className="flex items-center gap-2">
                  <span className="h-9 w-9 rounded-md border border-slate-200" style={{ backgroundColor: form.themeColor }} />
                  <Input value={form.themeColor} onChange={(event) => onFormChange({ ...form, themeColor: event.target.value })} />
                </span>
              </label>
            </div>
            <label className="grid gap-1 text-sm font-medium">
              前台公告
              <Textarea
                className="min-h-20 resize-y bg-white text-sm leading-6"
                value={form.banner}
                placeholder="显示在投稿页顶部的公告，可换行。"
                onChange={(event) => onFormChange({ ...form, banner: event.target.value })}
              />
            </label>
            <div className="grid gap-1 text-sm font-medium">
              校园墙 Logo
              <div className="grid gap-2 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center">
                <span className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-2xl border border-slate-200 bg-slate-50">
                  <img src={form.logoUrl.trim() || "/logo.svg"} alt="校园墙 Logo 预览" className="h-full w-full object-contain p-2" />
                </span>
                <div className="grid gap-2">
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input value={form.logoUrl} placeholder="留空则使用 Campux 默认 Logo" onChange={(event) => onFormChange({ ...form, logoUrl: event.target.value })} />
                    <Button asChild variant="outline" disabled={busy || logoUploading} className="shrink-0">
                      <label>
                        {logoUploading ? "上传中..." : "上传图片"}
                        <input
                          type="file"
                          accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif"
                          className="hidden"
                          disabled={busy || logoUploading}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (file) {
                              void uploadLogo(file);
                            }
                          }}
                        />
                      </label>
                    </Button>
                  </div>
                  <span className="text-xs font-normal text-slate-500">可直接上传 5MB 内的 JPG/PNG/GIF/WebP/HEIC 图片，上传后会自动保存为当前校园墙 Logo；也可以继续手动填写 http(s) 或站内图片地址。</span>
                </div>
              </div>
            </div>
            <p className="text-xs leading-5 text-slate-500">
              访问标识：<span className="font-mono text-slate-600">{form.slug}</span> · 创建时确定，用于专属域名和内部标识，创建后不可修改。
            </p>
          </SettingsSection>

          <SettingsSection title="投稿与审核" description="投稿页展示的规则、待审核数量和图片处理方式。">
            <div className="grid gap-3 md:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                投稿规则，每行一条
                <Textarea className="min-h-28" value={form.postRulesText} onChange={(event) => onFormChange({ ...form, postRulesText: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                每个用户同时待审核上限
                <Input
                  type="number"
                  min={0}
                  max={50}
                  value={form.pendingPostLimit}
                  onChange={(event) => onFormChange({ ...form, pendingPostLimit: Number(event.target.value) })}
                />
                <span className="text-xs font-normal leading-5 text-slate-500">0 表示不限制，默认建议 1 条。</span>
              </label>
            </div>
            <div className="grid gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-1 text-sm font-medium">
                  单张投稿图片上限 (MB)
                  <Input
                    type="number"
                    step={1}
                    min={MIN_IMAGE_MAX_SIZE_MB}
                    max={MAX_IMAGE_MAX_SIZE_MB}
                    value={imageMaxSizeDraft}
                    disabled={busy}
                    onChange={(event) => onImageMaxSizeDraftChange(event.target.value)}
                    onBlur={onImageMaxSizeDraftCommit}
                  />
                  <span className="text-xs font-normal text-slate-500">允许 {MIN_IMAGE_MAX_SIZE_MB}-{MAX_IMAGE_MAX_SIZE_MB}MB；自动压缩后仍须小于该上限，默认 10MB。</span>
                </label>
              </div>
              <div className="flex items-start justify-between gap-3 border-t border-slate-200 pt-3">
                <div>
                  <p className="text-sm font-medium text-slate-900">自动压缩投稿图片</p>
                  <p className="mt-0.5 text-xs leading-5 text-slate-500">默认开启；上传原图后立即压缩，关闭后按原图存储并直接校验大小。</p>
                </div>
                <Switch
                  checked={form.imageCompressionEnabled}
                  disabled={busy}
                  onCheckedChange={(value) => onFormChange({ ...form, imageCompressionEnabled: value })}
                  aria-label="启用图片压缩"
                  className="mt-0.5 shrink-0"
                />
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-1 text-sm font-medium">
                  压缩质量 (40-95)
                  <Input
                    type="number"
                    min={40}
                    max={95}
                    value={form.imageCompressionQuality}
                    disabled={!form.imageCompressionEnabled}
                    onChange={(event) => onFormChange({ ...form, imageCompressionQuality: Number(event.target.value) })}
                  />
                  <span className="text-xs font-normal text-slate-500">JPEG/WebP 质量，默认 80。</span>
                </label>
                <label className="grid gap-1 text-sm font-medium">
                  最大边长 (512-4096)
                  <Input
                    type="number"
                    min={512}
                    max={4096}
                    value={form.imageCompressionMaxDimension}
                    disabled={!form.imageCompressionEnabled}
                    onChange={(event) => onFormChange({ ...form, imageCompressionMaxDimension: Number(event.target.value) })}
                  />
                  <span className="text-xs font-normal text-slate-500">宽或高超过该值时按比例缩放，默认 2048。</span>
                </label>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title="注册与邮箱验证"
            description="控制同学怎么注册进墙：是否需要邮箱验证码、接受哪些邮箱后缀、用哪套发件服务。"
          >
            {/* 按 tenantId 重挂载：切墙时彻底丢弃上一个墙的表单与测试状态，
                避免迟到的测试结果写进新墙。 */}
            <RegistrationSettingsPanel key={tenantId} tenantId={tenantId} busy={busy} />
          </SettingsSection>

          <SettingsSection title="发布与通知" description="审核通过后怎么发到 QQ 空间、自动发布节奏和通知开关。">
            <div className="grid gap-3">
              <SettingsField label="运营模式" hint="无 Bot 模式不接入墙号机器人：审核通过的稿件停在「稿件 · 待发布」，由管理员渲染、手动发出后点「确认已发布」。">
                <ChoiceGroup
                  value={form.operateMode}
                  disabled={busy}
                  onChange={(value) => onFormChange({ ...form, operateMode: value })}
                  options={[
                    { value: "bot", label: "墙号机器人发布", hint: "审核通过后由墙号自动发到 QQ 空间。" },
                    { value: "manual", label: "无 Bot 模式运营", hint: "不接入机器人，由管理员手动发布并在待发布页确认。" },
                  ]}
                />
              </SettingsField>
              {form.operateMode === "manual" ? (
                <div className="grid gap-3 rounded-md border border-sky-200 bg-sky-50/60 px-3 py-3 dark:border-sky-900 dark:bg-sky-950/30">
                  <p className="text-xs font-bold leading-5 text-sky-900 dark:text-sky-100">
                    无 Bot 模式补充设置。普通同学靠「游客投稿」自助注册进站，
                    审核通过后管理员在「稿件 · 待发布」渲染图片、复制文案、手动发到 QQ 空间再回来确认。
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-sm font-medium">
                      墙号 QQ（渲染图角落）
                      <Input
                        value={form.manualWallQq}
                        disabled={busy}
                        inputMode="numeric"
                        placeholder="例如 123456789"
                        onChange={(event) => onFormChange({ ...form, manualWallQq: event.target.value.replace(/\D/g, "") })}
                      />
                      <span className="text-xs font-normal text-slate-500">留空则渲染图角落使用默认头像。</span>
                    </label>
                    <label className="grid gap-1 text-sm font-medium">
                      说说文案前缀（可选）
                      <Input
                        value={form.manualPublishTemplate.customText}
                        disabled={busy}
                        maxLength={200}
                        placeholder="例如：#校园墙投稿"
                        onChange={(event) => onFormChange({
                          ...form,
                          manualPublishTemplate: { ...form.manualPublishTemplate, customText: event.target.value },
                        })}
                      />
                    </label>
                    <label className="grid gap-1 text-sm font-medium">
                      说说文案后缀（可选）
                      <Input
                        value={form.manualPublishTemplate.suffixText}
                        disabled={busy}
                        maxLength={200}
                        placeholder="例如：欢迎私信投稿"
                        onChange={(event) => onFormChange({
                          ...form,
                          manualPublishTemplate: { ...form.manualPublishTemplate, suffixText: event.target.value },
                        })}
                      />
                    </label>
                    <div className="grid content-start gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <label className="inline-flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={form.manualPublishTemplate.includePostId}
                          disabled={busy}
                          onChange={(event) => onFormChange({
                            ...form,
                            manualPublishTemplate: { ...form.manualPublishTemplate, includePostId: event.target.checked },
                          })}
                        />
                        文案里带「#稿件编号」
                      </label>
                      <label className="inline-flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={form.manualPublishTemplate.includeAuthorQq}
                          disabled={busy}
                          onChange={(event) => onFormChange({
                            ...form,
                            manualPublishTemplate: { ...form.manualPublishTemplate, includeAuthorQq: event.target.checked },
                          })}
                        />
                        实名稿件文案里带「@作者QQ」（匿名稿件不会带）
                      </label>
                    </div>
                  </div>
                  {!hasIngress ? (
                    <div className="grid gap-2 rounded-md bg-amber-100 px-2 py-1.5 text-xs font-bold text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
                      <p>当前没有开启任何自助进站通道：请开启「游客投稿」插件，否则普通同学无法注册进入本墙。</p>
                      <div>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          className="h-7 px-2 text-xs"
                          onClick={onGoToPluginConfig}
                        >
                          去插件配置开启
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <SettingsField label="发布模式" hint="控制审核通过的稿件如何发到 QQ 空间说说。">
                <ChoiceGroup
                  value={form.publishMode}
                  disabled={busy}
                  onChange={(value) => onFormChange({ ...form, publishMode: value })}
                  options={[
                    { value: "single", label: "逐条发布", hint: "每条稿件单独发一条说说（默认）。" },
                    { value: "accumulate", label: "批量发布", hint: "攒够设定的图片数量，把多条稿件合并成一条说说发出。" },
                  ]}
                />
              </SettingsField>
              {form.publishMode === "accumulate" ? (
                <div className="grid gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
                  <div className="grid gap-3 sm:grid-cols-3">
                  <label className="grid gap-1 text-sm font-medium">
                    图片数量下限
                    <Input
                      type="number"
                      min={1}
                      max={9}
                      value={form.publishAccumulateMinImages}
                      disabled={busy}
                      onChange={(event) => onFormChange({ ...form, publishAccumulateMinImages: Number(event.target.value) })}
                    />
                  </label>
                  <label className="grid gap-1 text-sm font-medium">
                    图片数量上限
                    <Input
                      type="number"
                      min={1}
                      max={9}
                      value={form.publishAccumulateMaxImages}
                      disabled={busy}
                      onChange={(event) => onFormChange({ ...form, publishAccumulateMaxImages: Number(event.target.value) })}
                    />
                  </label>
                  <label className="grid gap-1 text-sm font-medium">
                    停滞自动发出（分钟）
                    <Input
                      type="number"
                      min={1}
                      max={1440}
                      value={form.publishAccumulateStaleMinutes}
                      disabled={busy}
                      onChange={(event) => onFormChange({ ...form, publishAccumulateStaleMinutes: Number(event.target.value) })}
                    />
                  </label>
                </div>
                <p className="text-xs text-slate-500">
                  每条稿件图片数 = 1 张稿件渲染图 + 配图数。攒够下限即可发出；达到上限会尽快发出。停滞超过设定分钟数（默认 30）即使未到批量也会把已达下限的稿件发掉。
                </p>
                {form.publishAccumulateMaxImages < form.publishAccumulateMinImages ? (
                  <p className="text-xs font-semibold text-rose-600">上限不能小于下限，保存时会自动校正为下限值。</p>
                ) : null}
                <p className="text-xs font-semibold text-amber-600">
                  注意：QQ 空间单条说说图片上限约 9 张，下限/上限请勿超过 9；批量模式下的稿件不支持程序撤回。
                </p>
              </div>
            ) : null}
              <div className="grid gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
                <div>
                  <p className="text-sm font-medium text-slate-900">自动发布频率限制</p>
                  <p className="text-xs leading-5 text-slate-500">按校园墙统计成功发布的独立稿件数；批量发布时每篇稿件各计 1 次，多发布目标不会重复计数。触顶后自动等到下一自然小时或自然日继续；0 表示不设该项上限。</p>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="grid gap-1 text-sm font-medium">
                    每小时上限
                    <Input type="number" min={0} max={10000} value={form.publishRateLimitHourly} disabled={busy} onChange={(event) => onFormChange({ ...form, publishRateLimitHourly: Number(event.target.value) })} />
                  </label>
                  <label className="grid gap-1 text-sm font-medium">
                    每日上限
                    <Input type="number" min={0} max={10000} value={form.publishRateLimitDaily} disabled={busy} onChange={(event) => onFormChange({ ...form, publishRateLimitDaily: Number(event.target.value) })} />
                  </label>
                </div>
                {form.publishRateLimitHourly > 0 && form.publishRateLimitDaily > 0 && form.publishRateLimitHourly * 12 > form.publishRateLimitDaily ? (
                  <p className="text-xs font-semibold text-rose-600">每小时上限 × 12 不能超过每日上限。</p>
                ) : null}
              </div>
              <SettingsSwitchRow
                title="说说文字 AI 总结"
                description="开启后，发布说说时在 @原作者 之后追加一句不超过 16 字的 AI 总结（仅说说文字，不影响渲染图）。批量发送时每条子稿件各自生成。需先在下方 LLM 设置中配置并启用，否则不会生成。"
                checked={form.publishLlmSummaryEnabled}
                disabled={busy}
                ariaLabel="启用说说文字 AI 总结"
                onChange={(value) => onFormChange({ ...form, publishLlmSummaryEnabled: value })}
              />
              <SettingsSwitchRow
                title="关注稿件评论通知"
                description="开启后，用户关注的稿件有新评论时，会按计划私信推送评论摘要（每天 10:00 / 22:00）。关闭后停止推送，稿件页的「关注评论」仍可使用。"
                checked={form.followedPostCommentNotifyEnabled}
                disabled={busy}
                ariaLabel="启用关注稿件评论通知"
                onChange={(value) => onFormChange({ ...form, followedPostCommentNotifyEnabled: value })}
              />
            </div>
          </SettingsSection>

          <SettingsSection title="服务入口" description="维护服务页里的校园入口；修改名称、修改密码和投稿规则等账户入口会自动保留。">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs leading-5 text-slate-500">按顺序显示在服务页，拖动左侧手柄可以调整顺序。</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start bg-white sm:self-auto"
                disabled={busy}
                onClick={() => onFormChange({ ...form, services: [...form.services, createEmptyServiceEntryDraft()] })}
              >
                <PlusIcon data-icon="inline-start" />
                添加入口
              </Button>
            </div>
            <div className="overflow-hidden rounded-md border border-slate-200">

            {form.services.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <p className="text-sm font-medium text-slate-600">还没有自定义服务入口</p>
                <p className="mt-1 text-xs text-slate-500">点击“添加入口”，填写名称、说明和跳转链接。</p>
              </div>
            ) : (
              <div className="grid gap-2 p-3">
                {form.services.map((service, index) => (
                  <div
                    key={index}
                    className={`rounded-md border bg-white p-3 transition ${draggedServiceIndex === index ? "border-sky-300 opacity-60" : "border-slate-200"}`}
                    onDragOver={(event) => {
                      if (draggedServiceIndex !== null) event.preventDefault();
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (draggedServiceIndex !== null) moveServiceEntry(draggedServiceIndex, index);
                      setDraggedServiceIndex(null);
                    }}
                  >
                    <div className="mb-3 flex items-center gap-2">
                      <button
                        type="button"
                        draggable={!busy}
                        disabled={busy}
                        className="grid size-7 cursor-grab place-items-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-600 active:cursor-grabbing disabled:cursor-not-allowed"
                        aria-label={`拖动第 ${index + 1} 个服务入口排序`}
                        title="拖动排序"
                        onDragStart={(event) => {
                          setDraggedServiceIndex(index);
                          event.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => setDraggedServiceIndex(null)}
                      >
                        <GripVerticalIcon className="size-4" />
                      </button>
                      <span className="text-xs font-semibold text-slate-500">入口 {index + 1}</span>
                      <div className="ml-auto flex items-center gap-1">
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={busy || index === 0}
                          onClick={() => moveServiceEntry(index, index - 1)}
                          aria-label={`上移第 ${index + 1} 个服务入口`}
                          title="上移"
                        >
                          <ArrowUpIcon />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={busy || index === form.services.length - 1}
                          onClick={() => moveServiceEntry(index, index + 1)}
                          aria-label={`下移第 ${index + 1} 个服务入口`}
                          title="下移"
                        >
                          <ArrowDownIcon />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
                          disabled={busy}
                          onClick={() => onFormChange({ ...form, services: form.services.filter((_, serviceIndex) => serviceIndex !== index) })}
                          aria-label={`删除第 ${index + 1} 个服务入口`}
                          title="删除入口"
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                      <label className="grid gap-1 text-sm font-medium">
                        <span>入口名称 <span className="text-rose-600">*</span></span>
                        <Input
                          value={service.title}
                          placeholder="例如：校园地图"
                          disabled={busy}
                          onChange={(event) => updateServiceEntry(index, { title: event.target.value })}
                        />
                      </label>
                      <label className="grid gap-1 text-sm font-medium">
                        跳转链接
                        <Input
                          type="url"
                          value={service.url}
                          placeholder="https://example.com"
                          disabled={busy}
                          onChange={(event) => updateServiceEntry(index, { url: event.target.value })}
                        />
                      </label>
                      <label className="grid gap-1 text-sm font-medium md:col-span-2">
                        入口说明
                        <Input
                          value={service.description}
                          placeholder="简要说明这个入口的用途"
                          disabled={busy}
                          onChange={(event) => updateServiceEntry(index, { description: event.target.value })}
                        />
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            )}
            </div>
          </SettingsSection>
        </div>
        <SettingsSaveFooter hint="保存后立即对前台生效；Logo 上传会单独保存。" className="mt-5">
          <Button className="font-medium" disabled={busy || logoUploading} onClick={onSave}>
            <SaveIcon data-icon="inline-start" />
            保存墙面设置
          </Button>
        </SettingsSaveFooter>
      </CardContent>
    </Card>
  );
}

function FallbackModelInput({
  disabled,
  onAdd,
}: {
  disabled?: boolean;
  onAdd: (modelId: string) => void;
}) {
  const [value, setValue] = useState("");

  function submit() {
    const picked = value.trim();
    if (!picked) return;
    onAdd(picked);
    setValue("");
  }

  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input
        className="font-mono text-xs"
        value={value}
        placeholder="填写模型名，例如 gpt-4.1-mini"
        disabled={disabled}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          submit();
        }}
      />
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={submit}>
        添加
      </Button>
    </div>
  );
}

function AiReviewFeatureSettings({
  form,
  busy,
  testing,
  onFormChange,
}: {
  form: AiSettingsForm;
  busy: boolean;
  testing: boolean;
  onFormChange: (form: AiSettingsForm) => void;
}) {
  const disabled = busy || testing;
  const mode = form.aiReviewMode;
  return (
    <section className="grid gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
      <div>
        <p className="text-sm font-medium text-slate-900">AI 审核</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">依赖上方 LLM 能力。当前模式：{mode === "auto" ? "自动决策" : mode === "assist" ? "仅人工参考" : mode === "shadow" ? "仅审计记录" : "关闭"}。</p>
      </div>
      <label className="grid max-w-sm gap-1 text-sm font-medium">
        审核模式
        <Select value={mode} disabled={disabled} onValueChange={(value) => onFormChange({ ...form, aiReviewMode: value as AiSettingsForm["aiReviewMode"] })}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="off">关闭</SelectItem>
            <SelectItem value="shadow">仅审计记录</SelectItem>
            <SelectItem value="assist">仅人工参考</SelectItem>
            <SelectItem value="auto">自动决策（有风险）</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-xs font-normal text-slate-500">模型只生成建议，不是最终决定。服务端按自动审核开关、紧急暂停、风险等级、AI 建议动作与置信度门槛处理；不符合条件或无法判断时转人工。</span>
      </label>
      <label className="grid max-w-sm gap-1 text-sm font-medium">
        并发审核数（1-5）
        <Input
          type="number"
          min={1}
          max={5}
          step={1}
          value={form.aiReviewConcurrency}
          disabled={disabled}
          onChange={(event) => onFormChange({ ...form, aiReviewConcurrency: Math.min(5, Math.max(1, Math.trunc(Number(event.target.value) || 1))) })}
        />
        <span className="text-xs font-normal text-slate-500">同时进行的 AI 审核请求上限。短时间内超过该数量时会自动排队等待，不会跳过分析。</span>
      </label>
      <p className="text-xs leading-5 text-slate-600">建议与执行分开：AI 生成审核建议；是否自动执行由服务端安全门控决定。无法自动判断或未通过置信度门槛时，仍由审核员处理。</p>
      <div className="grid gap-3 rounded-md border border-slate-200 bg-white p-3">
        <p className="text-sm font-medium text-slate-900">自动决策参数 · {mode === "auto" ? "当前模式生效" : "仅在自动决策模式生效"}</p>
        {mode === "auto" ? <p className="text-xs text-amber-800">自动决策可能自动通过或拒绝投稿；保存前请确认下方策略、校准门槛和延迟设置。</p> : null}
        <label className="flex items-center justify-between text-sm">启用自动审核<Switch checked={form.autoModeration.enabled} disabled={disabled || mode !== "auto"} onCheckedChange={(checked) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, enabled: checked } })} /></label>
        <label className="flex items-center justify-between text-sm">墙内紧急暂停<Switch checked={form.autoModeration.globalKillSwitch} disabled={disabled || mode !== "auto"} onCheckedChange={(checked) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, globalKillSwitch: checked } })} /></label>
        <label className="flex items-center justify-between text-sm">启用低风险自动通过<Switch checked={form.autoModeration.autoApproveEnabled} disabled={disabled || mode !== "auto"} onCheckedChange={(checked) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, autoApproveEnabled: checked } })} /></label>
        <label className="flex items-center justify-between text-sm">启用 AI 建议自动拒绝<Switch checked={form.autoModeration.autoRejectEnabled} disabled={disabled || mode !== "auto"} onCheckedChange={(checked) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, autoRejectEnabled: checked } })} /></label>
        <div className="grid gap-2 md:grid-cols-2">
          <label className="grid gap-1 text-sm">自动通过最低置信度<Input type="number" min={0.9} max={1} step={0.01} value={form.autoModeration.autoApproveMinimumConfidence} disabled={disabled || mode !== "auto"} onChange={(event) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, autoApproveMinimumConfidence: Number(event.target.value) } })} /></label>
          <label className="grid gap-1 text-sm">自动拒绝最低置信度<Input type="number" min={0.9} max={1} step={0.01} value={form.autoModeration.autoRejectMinimumConfidence} disabled={disabled || mode !== "auto"} onChange={(event) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, autoRejectMinimumConfidence: Number(event.target.value) } })} /></label>
          <label className="grid gap-1 text-sm">延迟执行秒数<Input type="number" min={30} max={120} value={form.autoModeration.delaySeconds} disabled={disabled || mode !== "auto"} onChange={(event) => onFormChange({ ...form, autoModeration: { ...form.autoModeration, delaySeconds: Number(event.target.value) } })} /></label>
        </div>
      </div>
      <div className="grid gap-2 border-t border-slate-200 pt-3">
        <label className="flex items-center justify-between gap-3 text-sm font-medium">
          人工审核反馈（用于训练 AI）
          <Switch
            checked={form.aiReviewFeedbackEnabled}
            disabled={disabled}
            onCheckedChange={(checked) => onFormChange({ ...form, aiReviewFeedbackEnabled: checked })}
            aria-label="启用人工审核反馈用于训练 AI"
          />
        </label>
        <p className="text-xs leading-5 text-slate-500">开启后，审核员完成人工审核时可记录「AI 判断正确 / 人工纠正」反馈，并用于自动审核校准和校园模型快照；关闭后审核页隐藏反馈入口，服务端不再收集，也不再使用历史反馈训练。</p>
      </div>
      <div className="grid gap-3 border-t border-slate-200 pt-3">
        <p className="text-sm font-medium text-slate-900">审核规则</p>
        <label className="flex items-center justify-between gap-3 text-sm font-medium">
          根据规则审核
          <Switch checked={form.aiReviewRules.ruleBasedReview} disabled={disabled} onCheckedChange={(checked) => onFormChange({ ...form, aiReviewRules: { ...form.aiReviewRules, ruleBasedReview: checked } })} />
        </label>
        {form.aiReviewRules.ruleBasedReview ? <p className="text-xs leading-5 text-slate-600">开启后 AI 审核会读取本墙「墙面设置 → 投稿规则」，逐条对照并在审核意见中写明违反的规则条目。</p> : null}
        <label className="grid gap-1 text-sm font-medium">
          墙号风格/审核原则
          <Textarea value={form.aiReviewRules.tone} maxLength={500} disabled={disabled} onChange={(event) => onFormChange({ ...form, aiReviewRules: { ...form.aiReviewRules, tone: event.target.value } })} placeholder="例如：保护未成年人隐私；表达轻松，不放大未经证实的校园纠纷。" />
        </label>
        <label className="mt-3 grid max-w-sm gap-1 text-sm font-medium">
          需重点检查的内容（每行一条）
          <Textarea value={form.aiReviewRules.blockedPatterns.join("\n")} disabled={disabled} onChange={(event) => onFormChange({ ...form, aiReviewRules: { ...form.aiReviewRules, blockedPatterns: lines(event.target.value).slice(0, 100) } })} placeholder="泄露联系方式\n针对个人挂人" />
        </label>
        <label className="mt-3 grid max-w-sm gap-1 text-sm font-medium">
          允许的投稿类别（每行一条）
          <Textarea value={form.aiReviewRules.allowedCategories.join("\n")} disabled={disabled} onChange={(event) => onFormChange({ ...form, aiReviewRules: { ...form.aiReviewRules, allowedCategories: lines(event.target.value).slice(0, 40) } })} placeholder="表白\n失物招领\n树洞" />
        </label>
        <label className="mt-3 flex items-center justify-between gap-3 text-sm font-medium">
          严格检查个人隐私
          <Switch checked={form.aiReviewRules.strictPrivacy} disabled={disabled} onCheckedChange={(checked) => onFormChange({ ...form, aiReviewRules: { ...form.aiReviewRules, strictPrivacy: checked } })} />
        </label>
      </div>
    </section>
  );
}

function AdminAiSettingsPanel({
  settings,
  form,
  busy,
  testing,
  testResult,
  modelOptions,
  fetchingModels,
  onFormChange,
  onFetchModels,
  onPickModel,
  onRemoveFallbackModel,
  onSave,
  onTest,
}: {
  settings: TenantAiSettings;
  form: AiSettingsForm;
  busy: boolean;
  testing: boolean;
  testResult: LlmTestResult | null;
  modelOptions: Record<string, LlmModelOption[]>;
  fetchingModels: string | null;
  onFormChange: (form: AiSettingsForm) => void;
  onFetchModels: (index: number) => void;
  onPickModel: (index: number, modelId: string, target: "primary" | "fallback") => void;
  onRemoveFallbackModel: (index: number, modelId: string) => void;
  onSave: () => void;
  onTest: () => void;
}) {
  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle
          icon={SparklesIcon}
          title="LLM 能力"
          description="发布短总结和私聊智能收稿共用这组大模型配置"
          color="product-accent-violet"
          action={<Badge className="rounded-full bg-blue-50 text-blue-700 ring-1 ring-blue-200 shadow-none">可选</Badge>}
        />

        <form className="mt-4 grid gap-4" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
          <div className="flex items-center justify-between gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
            <div>
              <p className="text-sm font-semibold text-slate-950">启用 LLM 能力</p>
              <p className="mt-1 text-xs text-slate-500">关闭后，发布短总结和私聊智能收稿都会跳过大模型调用。</p>
            </div>
            <Switch checked={form.enabled} disabled={busy || testing} onCheckedChange={(enabled) => onFormChange({ ...form, enabled })} />
          </div>

          <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
            <p className="text-sm font-medium text-slate-900">模式与预算</p>
            <p className="mt-1 text-xs text-slate-500">LLM 模式下按通道顺序降级：先换备用模型，再换下一把密钥，最后换下一个通道。</p>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              <label className="grid gap-1 text-sm font-medium">
                模式
                <Select value={form.mode} disabled={busy || testing} onValueChange={(mode) => onFormChange({ ...form, mode: mode as "local" | "llm" })}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="local">本地规则</SelectItem>
                    <SelectItem value="llm">LLM</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <label className="grid gap-1 text-sm font-medium">
                随机度
                <Input type="number" step="0.1" min={0} max={1} value={form.temperature} disabled={busy || testing} onChange={(event) => onFormChange({ ...form, temperature: Number(event.target.value) })} />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                超时秒数
                <Input type="number" min={5} max={120} value={form.timeoutSeconds} disabled={busy || testing} onChange={(event) => onFormChange({ ...form, timeoutSeconds: Number(event.target.value) })} />
              </label>
            </div>
          </div>

          <div className="grid gap-3">
            {form.providers.map((provider, index) => {
              const models = modelOptions[provider.id] ?? [];
              return (
                <div key={provider.id} className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium text-slate-900">
                      通道 {index + 1}
                      {index === 0 ? <span className="ml-2 text-xs font-normal text-slate-500">主通道</span> : null}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy || testing || fetchingModels === provider.id || !provider.baseUrl.trim()}
                        onClick={() => onFetchModels(index)}
                      >
                        {fetchingModels === provider.id ? "拉取中…" : "拉取模型"}
                      </Button>
                      {form.providers.length > 1 ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy || testing}
                          onClick={() => onFormChange({ ...form, providers: form.providers.filter((_, removeIndex) => removeIndex !== index) })}
                        >
                          删除
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-1 text-sm font-medium">
                      备注
                      <Input
                        value={provider.label}
                        placeholder="如 DeepSeek / 校园网关"
                        disabled={busy || testing}
                        onChange={(event) => onFormChange({ ...form, providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, label: event.target.value } : item) })}
                      />
                    </label>
                    <label className="grid gap-1 text-sm font-medium">
                      服务商标识
                      <Input
                        value={provider.provider}
                        placeholder="openai_compatible"
                        disabled={busy || testing}
                        onChange={(event) => onFormChange({ ...form, providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, provider: event.target.value } : item) })}
                      />
                    </label>
                    <label className="grid gap-1 text-sm font-medium md:col-span-2">
                      接口地址
                      <Input
                        value={provider.baseUrl}
                        placeholder="https://api.openai.com/v1"
                        disabled={busy || testing}
                        onChange={(event) => onFormChange({ ...form, providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, baseUrl: event.target.value } : item) })}
                      />
                    </label>
                    <div className="grid gap-1 text-sm font-medium">
                      <span>主模型</span>
                      {models.length > 0 ? (
                        <Select
                          value={provider.model}
                          disabled={busy || testing}
                          onValueChange={(value) => onFormChange({ ...form, providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, model: value } : item) })}
                        >
                          <SelectTrigger className="w-full font-mono text-xs"><SelectValue placeholder="选择主模型" /></SelectTrigger>
                          <SelectContent className="max-h-72">
                            {(models.some((model) => model.id === provider.model) || !provider.model.trim()
                              ? models
                              : [{ id: provider.model, ownedBy: null }, ...models]
                            ).map((model) => (
                              <SelectItem key={model.id} value={model.id} className="font-mono text-xs">{model.id}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Input
                          value={provider.model}
                          placeholder="gpt-4.1-mini"
                          disabled={busy || testing}
                          onChange={(event) => onFormChange({ ...form, providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, model: event.target.value } : item) })}
                        />
                      )}
                      <span className="text-xs font-normal text-slate-500">
                        {models.length > 0 ? "从拉取到的模型列表中选择。" : "先点上方的「拉取模型」获取列表，未拉取时可直接填写模型名。"}
                      </span>
                    </div>
                    <label className="grid gap-1 text-sm font-medium">
                      使用密钥
                      <Select
                        value={provider.keyIds[0] ?? ""}
                        disabled={busy || testing}
                        onValueChange={(value) => onFormChange({
                          ...form,
                          providers: form.providers.map((item, itemIndex) => itemIndex === index ? { ...item, keyIds: value ? [value] : [] } : item),
                        })}
                      >
                        <SelectTrigger className="w-full"><SelectValue placeholder="全部密钥" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="">全部密钥</SelectItem>
                          {form.apiKeys.map((key) => (
                            <SelectItem key={key.id} value={key.id}>{key.label.trim() || key.masked || key.id}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                    <div className="grid gap-2 text-sm font-medium md:col-span-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span>备用模型</span>
                        <span className="text-xs font-normal text-slate-500">主模型失败或限流时按顺序再试，最多 6 个。</span>
                      </div>
                      {provider.fallbackModels.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {provider.fallbackModels.map((model) => (
                            <span key={model} className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white py-0.5 pl-2 pr-1 font-mono text-xs text-slate-700">
                              {model}
                              <button
                                type="button"
                                aria-label={`移除备用模型 ${model}`}
                                disabled={busy || testing}
                                className="rounded-full px-1 text-slate-400 transition hover:text-slate-700 disabled:opacity-50"
                                onClick={() => onRemoveFallbackModel(index, model)}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs font-normal text-slate-500">还没有备用模型。</span>
                      )}
                      {models.length > 0 ? (
                        <Select
                          value=""
                          disabled={busy || testing || provider.fallbackModels.length >= 6}
                          onValueChange={(value) => onPickModel(index, value, "fallback")}
                        >
                          <SelectTrigger className="w-full sm:max-w-sm"><SelectValue placeholder="选择备用模型…" /></SelectTrigger>
                          <SelectContent className="max-h-72">
                            {models
                              .filter((model) => model.id !== provider.model && !provider.fallbackModels.includes(model.id))
                              .map((model) => (
                                <SelectItem key={model.id} value={model.id} className="font-mono text-xs">{model.id}</SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <FallbackModelInput
                          disabled={busy || testing || provider.fallbackModels.length >= 6}
                          onAdd={(modelId) => onPickModel(index, modelId, "fallback")}
                        />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || testing || form.providers.length >= 4}
                onClick={() => onFormChange({ ...form, providers: [...form.providers, emptyAiProviderForm()] })}
              >
                添加通道
              </Button>
              <span className="ml-2 text-xs text-slate-500">最多 4 个通道，按顺序降级。</span>
            </div>
          </div>

          <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-slate-900">API 密钥</p>
                <p className="mt-1 text-xs text-slate-500">
                  同一通道可挂多把密钥，失效或限流时自动换下一把。{settings.apiKeyConfigured ? "" : "当前还没有保存任何密钥。"}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || testing || form.apiKeys.length >= 6}
                onClick={() => onFormChange({
                  ...form,
                  apiKeys: [...form.apiKeys, { id: `key_${Math.random().toString(36).slice(2, 8)}`, label: "", value: "", masked: "" }],
                })}
              >
                添加密钥
              </Button>
            </div>
            <div className="mt-3 grid gap-2">
              {form.apiKeys.length === 0 ? (
                <p className="text-xs text-slate-500">至少配置一把密钥才能调用 LLM。</p>
              ) : null}
              {form.apiKeys.map((key, index) => (
                <div key={key.id} className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] md:items-end">
                  <label className="grid gap-1 text-sm font-medium">
                    备注
                    <Input
                      value={key.label}
                      placeholder="如 主账号"
                      disabled={busy || testing}
                      onChange={(event) => onFormChange({ ...form, apiKeys: form.apiKeys.map((item, itemIndex) => itemIndex === index ? { ...item, label: event.target.value } : item) })}
                    />
                  </label>
                  <label className="grid gap-1 text-sm font-medium">
                    密钥
                    <Input
                      type="password"
                      autoComplete="off"
                      value={key.value}
                      placeholder={key.masked ? `已保存 ${key.masked}，留空保持不变` : "sk-..."}
                      disabled={busy || testing}
                      onChange={(event) => onFormChange({ ...form, apiKeys: form.apiKeys.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item) })}
                    />
                  </label>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy || testing}
                    onClick={() => onFormChange({ ...form, apiKeys: form.apiKeys.filter((_, removeIndex) => removeIndex !== index) })}
                  >
                    删除
                  </Button>
                </div>
              ))}
            </div>
          </div>

          <div className="grid gap-3">
            <AiReviewFeatureSettings form={form} busy={busy} testing={testing} onFormChange={onFormChange} />
            <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-slate-900">AI 标签</p>
                  <p className="text-xs text-slate-500">用于投稿后自动打标，并定期按近期稿件维护标签库。</p>
                </div>
                <div className="grid gap-2">
                  <label className="flex items-center justify-end gap-2 text-xs font-semibold text-slate-600">
                    自动打标
                    <Switch checked={form.postTaggingEnabled} disabled={busy || testing} onCheckedChange={(checked) => onFormChange({ ...form, postTaggingEnabled: checked })} aria-label="启用 AI 自动打标" />
                  </label>
                  <label className="flex items-center justify-end gap-2 text-xs font-semibold text-slate-600">
                    自动维护
                    <Switch checked={form.postTagMaintenanceEnabled} disabled={busy || testing} onCheckedChange={(checked) => onFormChange({ ...form, postTagMaintenanceEnabled: checked })} aria-label="启用 AI 标签维护" />
                  </label>
                </div>
              </div>
            </div>

            <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-slate-900">AI 语义收稿</p>
                  <p className="text-xs text-slate-500">开启后，私聊可由 AI 自动判断投稿内容、匿名意图、分段和是否提交；关闭时只按下面的对话投稿关键词响应。</p>
                </div>
                <Switch checked={form.privatePostAiEnabled} disabled={busy || testing} onCheckedChange={(checked) => onFormChange({ ...form, privatePostAiEnabled: checked })} aria-label="启用 AI 语义收稿" />
              </div>
              <label className="mt-3 grid gap-1 text-sm font-medium">
                聚合等待时间（秒）
                <Input
                  type="number"
                  min={0}
                  max={120}
                  value={form.privatePostAggregateDelaySeconds}
                  disabled={busy || testing || !form.privatePostAiEnabled}
                  onChange={(event) => onFormChange({ ...form, privatePostAggregateDelaySeconds: Math.max(0, Math.min(120, Number(event.target.value) || 0)) })}
                />
                <span className="text-xs text-muted-foreground">用户停顿达到该时间后，将同一会话合并交给 AI 判断；设为 0 则关闭聚合。</span>
              </label>
              <label className="mt-3 grid gap-1 text-sm font-medium">
                收稿判断提示词
                <Textarea
                  className="min-h-28 font-mono text-xs"
                  value={form.privatePostPrompt}
                  disabled={busy || testing || !form.privatePostAiEnabled}
                  maxLength={PRIVATE_POST_PROMPT_MAX_LENGTH}
                  onChange={(event) => onFormChange({ ...form, privatePostPrompt: event.target.value })}
                  placeholder="留空使用内置默认提示词。填写后将作为完整系统提示词，请要求模型只返回指定 JSON。"
                />
                <span className="text-xs text-muted-foreground">保存后作为完整系统提示词发送给大模型，最多 {PRIVATE_POST_PROMPT_MAX_LENGTH} 字；必须要求模型只返回指定 JSON。</span>
              </label>
            </div>
            <label className="grid gap-1 text-sm font-medium">
              投稿触发关键词（AI 语义收稿）
              <Textarea
                className="min-h-24"
                value={form.postTriggerKeywordsText}
                disabled={busy || testing}
                onChange={(event) => onFormChange({ ...form, postTriggerKeywordsText: event.target.value })}
                placeholder="每行一个关键词，如 发帖、吐槽、表白"
              />
              <span className="text-xs text-muted-foreground">仅开启 AI 语义收稿时使用，作为额外线索交给模型；不开启时请看下面的对话投稿关键词。</span>
            </label>

            <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
              <div>
                <p className="text-sm font-medium text-slate-900">对话投稿关键词</p>
                <p className="text-xs text-slate-500">墙友私聊发这些词就能完成对应操作，不需要带 #。一组里多个词用逗号分隔；某组留空表示关闭该操作。</p>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {PRIVATE_POST_KEYWORD_FIELDS.map((field) => (
                  <label key={field.key} className="grid gap-1 text-sm font-medium">
                    {field.label}
                    <Input
                      value={form.privatePostKeywordsText[field.key]}
                      disabled={busy || testing}
                      onChange={(event) => onFormChange({
                        ...form,
                        privatePostKeywordsText: { ...form.privatePostKeywordsText, [field.key]: event.target.value },
                      })}
                      placeholder={field.placeholder}
                    />
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">「开始投稿」后面直接写正文即可，例如「表白 今天食堂的番茄炒蛋」；带 # 的旧写法仍然可用。</p>
            </div>
          </div>

          {testResult ? (
            <div className={`rounded-md border p-3 text-sm font-semibold leading-6 ${testResult.ok ? "border-green-200 bg-green-50 text-green-700" : "border-rose-200 bg-rose-50 text-rose-700"}`}>
              <div>{testResult.message}</div>
              <div className="mt-1 text-xs opacity-80">{testResult.model} · {testResult.latencyMs === null ? "本地模式" : `${testResult.latencyMs}ms`}</div>
            </div>
          ) : null}

          <SettingsSaveFooter hint="保存会同时应用 LLM 通道配置与下方启用的 AI 功能（含 AI 审核）。">
            {settings.apiKeyConfigured ? (
              <Button type="button" variant="outline" disabled={busy || testing} onClick={() => onFormChange({ ...form, apiKeys: [] })}>
                <KeyRoundIcon data-icon="inline-start" />
                清除全部密钥
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={busy || testing} onClick={onTest}>
              <TestTube2Icon data-icon="inline-start" />
              {testing ? "测试中" : "测试连接"}
            </Button>
            <Button type="submit" disabled={busy || testing}>
              <SaveIcon data-icon="inline-start" />
              保存 LLM 设置
            </Button>
          </SettingsSaveFooter>
        </form>
      </CardContent>
    </Card>
  );
}

function OAuthPanel({
  settings,
  clients,
  busy,
  loading,
  onSaveSettings,
  onCreateClient,
  onUpdateClient,
  onRotateSecret,
  onDeleteClient,
}: {
  settings: OAuthServerSettings;
  clients: OAuthClientItem[];
  busy: boolean;
  loading: boolean;
  onSaveSettings: (settings: OAuthServerSettings) => Promise<void>;
  onCreateClient: (form: OAuthClientForm) => Promise<OAuthClientSecretResponse | null>;
  onUpdateClient: (id: string, form: OAuthClientForm) => Promise<{ client: OAuthClientItem } | null>;
  onRotateSecret: (id: string) => Promise<OAuthClientSecretResponse | null>;
  onDeleteClient: (id: string) => Promise<void>;
}) {
  const [settingsForm, setSettingsForm] = useState<OAuthServerSettings>(settings);
  const [clientDialogOpen, setClientDialogOpen] = useState(false);
  const [editingClient, setEditingClient] = useState<OAuthClientItem | null>(null);
  const [clientForm, setClientForm] = useState<OAuthClientForm>(() => defaultOAuthClientForm());
  const [secretModal, setSecretModal] = useState<OAuthClientSecretModal>({ open: false, clientId: "", clientName: "", clientSecret: "" });

  useEffect(() => {
    setSettingsForm(settings);
  }, [settings]);

  useEffect(() => {
    if (!clientDialogOpen) {
      setEditingClient(null);
      setClientForm(defaultOAuthClientForm());
    }
  }, [clientDialogOpen]);

  function openCreateDialog() {
    setEditingClient(null);
    setClientForm(defaultOAuthClientForm());
    setClientDialogOpen(true);
  }

  function openEditDialog(client: OAuthClientItem) {
    setEditingClient(client);
    setClientForm(oauthClientToForm(client));
    setClientDialogOpen(true);
  }

  async function saveClient() {
    const payload = {
      ...clientForm,
      description: clientForm.description.trim(),
    };

    if (editingClient) {
      const result = await onUpdateClient(editingClient.id, payload);
      if (result) {
        setClientDialogOpen(false);
      }
      return;
    }

    const created = await onCreateClient(payload);
    if (created) {
      setClientDialogOpen(false);
      setSecretModal({ open: true, clientId: created.client.id, clientName: created.client.name, clientSecret: created.clientSecret });
    }
  }

  async function rotateSecret(client: OAuthClientItem) {
    const rotated = await onRotateSecret(client.id);
    if (rotated) {
      setSecretModal({ open: true, clientId: rotated.client.id, clientName: rotated.client.name, clientSecret: rotated.clientSecret });
    }
  }

  async function copySecret() {
    await navigator.clipboard.writeText(secretModal.clientSecret);
    toast.success("密钥已复制。");
  }

  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle
          icon={ShieldCheckIcon}
          title="OAuth 服务"
          description="管理授权服务器开关、令牌生命周期和 OAuth 应用"
          color="product-accent-violet"
          action={
            <Button variant="outline" size="sm" onClick={openCreateDialog} disabled={busy}>
              新建应用
            </Button>
          }
        />

        <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-slate-950">OAuth 服务器设置</p>
              <p className="mt-1 text-xs text-slate-500">控制是否允许授权、令牌和 PKCE 行为。</p>
            </div>
            <Badge className={`rounded-full shadow-none ${settingsForm.enabled ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
              {settingsForm.enabled ? "已启用" : "已停用"}
            </Badge>
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-sm font-medium">
              <span className="inline-flex items-center gap-2">
                <input type="checkbox" checked={settingsForm.enabled} onChange={(event) => setSettingsForm({ ...settingsForm, enabled: event.target.checked })} />
                启用 OAuth 服务
              </span>
            </label>
            <label className="grid gap-1 text-sm font-medium">
              授权码有效期（分钟）
              <Input type="number" min={1} max={1440} value={settingsForm.authorizationCodeTtlMinutes} onChange={(event) => setSettingsForm({ ...settingsForm, authorizationCodeTtlMinutes: Number(event.target.value) || 0 })} />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              Access Token 有效期（分钟）
              <Input type="number" min={5} max={10080} value={settingsForm.accessTokenTtlMinutes} onChange={(event) => setSettingsForm({ ...settingsForm, accessTokenTtlMinutes: Number(event.target.value) || 0 })} />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              Refresh Token 有效期（天）
              <Input type="number" min={1} max={3650} value={settingsForm.refreshTokenTtlDays} onChange={(event) => setSettingsForm({ ...settingsForm, refreshTokenTtlDays: Number(event.target.value) || 0 })} />
            </label>
            <label className="grid gap-1 text-sm font-medium md:col-span-2">
              <span className="inline-flex items-center gap-2">
                <input type="checkbox" checked={settingsForm.pkceRequired} onChange={(event) => setSettingsForm({ ...settingsForm, pkceRequired: event.target.checked })} />
                强制 PKCE
              </span>
            </label>
            <label className="grid gap-1 text-sm font-medium md:col-span-2">
              <span className="inline-flex items-center gap-2">
                <input type="checkbox" checked={settingsForm.allowPlainPkce} onChange={(event) => setSettingsForm({ ...settingsForm, allowPlainPkce: event.target.checked })} />
                允许 plain PKCE（不推荐）
              </span>
            </label>
            <label className="grid gap-1 text-sm font-medium md:col-span-2">
              <span className="inline-flex items-center gap-2">
                OAuth 状态加密密钥（可选）
              </span>
              <div className="flex gap-2">
                <Input className="font-mono" value={settingsForm.stateKey ?? ""} onChange={(event) => setSettingsForm({ ...settingsForm, stateKey: event.target.value || null })} />
                <Button size="sm" onClick={() => {
                  const arr = new Uint8Array(32);
                  crypto.getRandomValues(arr);
                  const bin = String.fromCharCode(...Array.from(arr));
                  const b64 = btoa(bin);
                  setSettingsForm((s) => ({ ...s, stateKey: b64 }));
                  toast.success("已生成 stateKey，请保存设置。");
                }}>
                  生成密钥
                </Button>
                <Button size="sm" variant="outline" onClick={() => setSettingsForm((s) => ({ ...s, stateKey: null }))}>
                  清除
                </Button>
              </div>
              <p className="text-xs text-slate-500">用于可选地加密/解密 `state` 参数（Base64，32 字节）。</p>
            </label>
          </div>
          <SettingsSaveFooter hint="保存后立即生效。" className="mt-4">
            <Button className="font-medium" disabled={busy} onClick={() => void onSaveSettings(settingsForm)}>
              <SaveIcon data-icon="inline-start" />
              保存 OAuth 设置
            </Button>
          </SettingsSaveFooter>
        </div>

        <div className="mt-4 flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-slate-950">OAuth 应用</p>
            <p className="mt-1 text-xs text-slate-500">注册第三方应用，保存后只展示一次密钥。</p>
          </div>
          <span className="text-xs font-medium text-slate-500">共 {clients.length} 个应用</span>
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {loading ? <LoadingBlock title="正在加载 OAuth 应用..." /> : null}
          {!loading && clients.length === 0 ? <EmptyCard title="暂无 OAuth 应用" /> : null}
          {!loading && clients.map((client) => (
            <div key={client.id} className="product-row-card flex flex-col gap-3 p-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate font-semibold text-slate-950">{client.name}</p>
                    <Badge className={`rounded-full shadow-none ${client.enabled ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
                      {client.enabled ? "启用" : "停用"}
                    </Badge>
                    {client.pkceRequired ? <Badge className="rounded-full bg-blue-50 text-blue-700 shadow-none">PKCE</Badge> : null}
                  </div>
                  <p className="mt-1 break-all text-xs font-mono text-slate-500">Client ID: {client.clientId}</p>
                  {client.description ? <p className="mt-1 text-sm text-slate-600">{client.description}</p> : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => openEditDialog(client)}>编辑</Button>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void rotateSecret(client)}>重置密钥</Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`确定要删除 OAuth 应用“${client.name}”吗？`)) {
                        return;
                      }
                      void onDeleteClient(client.id);
                    }}
                  >
                    删除
                  </Button>
                </div>
              </div>
              <div className="grid gap-3 text-xs text-slate-500 md:grid-cols-2">
                <div>
                  <p className="font-medium text-slate-500">回调地址</p>
                  <p className="mt-1 whitespace-pre-wrap break-words font-mono text-slate-600">{client.redirectUris.join("\n")}</p>
                </div>
                <div>
                  <p className="font-medium text-slate-500">Scopes</p>
                  <p className="mt-1 whitespace-pre-wrap break-words font-mono text-slate-600">{client.scopes.join("\n")}</p>
                </div>
              </div>
            </div>
          ))}
        </div>

        <Dialog open={clientDialogOpen} onOpenChange={setClientDialogOpen}>
          <DialogContent className="w-[min(720px,calc(100vw-32px))]">
            <DialogHeader>
              <DialogTitle>{editingClient ? "编辑 OAuth 应用" : "新建 OAuth 应用"}</DialogTitle>
              <DialogDescription>填写应用信息、回调地址和允许的权限范围。</DialogDescription>
            </DialogHeader>
            <div className="grid gap-3 px-5 pb-5 md:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                应用名称
                <Input value={clientForm.name} onChange={(event) => setClientForm({ ...clientForm, name: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                应用说明
                <Input value={clientForm.description} onChange={(event) => setClientForm({ ...clientForm, description: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                回调地址，每行一个
                <Textarea className="min-h-28" value={clientForm.redirectUrisText} onChange={(event) => setClientForm({ ...clientForm, redirectUrisText: event.target.value })} />
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                允许的 Scope，每行一个
                <Textarea className="min-h-28" value={clientForm.scopesText} onChange={(event) => setClientForm({ ...clientForm, scopesText: event.target.value })} />
              </label>
              <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
                <input type="checkbox" checked={clientForm.enabled} onChange={(event) => setClientForm({ ...clientForm, enabled: event.target.checked })} />
                启用应用
              </label>
              <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
                <input type="checkbox" checked={clientForm.pkceRequired} onChange={(event) => setClientForm({ ...clientForm, pkceRequired: event.target.checked })} />
                强制 PKCE
              </label>
              <div className="md:col-span-2 flex justify-end gap-2">
                <Button variant="outline" onClick={() => setClientDialogOpen(false)}>取消</Button>
                <Button disabled={busy || !clientForm.name.trim() || !clientForm.redirectUrisText.trim()} onClick={() => void saveClient()}>
                  {editingClient ? "保存应用" : "创建应用"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={secretModal.open} onOpenChange={(open) => setSecretModal((current) => ({ ...current, open }))}>
          <DialogContent className="w-[min(720px,calc(100vw-32px))]">
            <DialogHeader>
              <DialogTitle>{secretModal.clientName} 的密钥</DialogTitle>
              <DialogDescription>这个密钥只会完整显示一次，请尽快保存到你的应用配置中。</DialogDescription>
            </DialogHeader>
            <div className="px-5 pb-5">
              <Textarea readOnly value={secretModal.clientSecret} className="min-h-24 resize-none bg-slate-50 font-mono text-xs" />
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void copySecret()} disabled={!secretModal.clientSecret}>
                  复制密钥
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

function BotsPanel({
  bots,
  events,
  form,
  busy,
  onFormChange,
  onAdd,
  onDelete,
  onUpdateConfig,
  onRefresh,
}: {
  bots: AdminBotAccount[];
  events: AdminBotEvent[];
  form: BotForm;
  busy: boolean;
  onFormChange: (form: BotForm) => void;
  onAdd: () => void;
  onDelete: (id: string) => void;
  onUpdateConfig: (
    botId: string,
    patch: Partial<Pick<AdminBotAccount, "displayName" | "enabled" | "reviewGroupId" | "privateForwardGroupId" | "personalQqToken" | "reviewNotificationEnabled" | "reviewQueueAutoReminderEnabled" | "reviewQueueReminderThresholdHours" | "autoFriendRequestApprovalEnabled" | "userMessageReply" | "userMessageReplyCooldownSeconds" | "reviewGroupMessageReply">>,
  ) => void;
  onRefresh: () => void;
}) {
  const [guilds, setGuilds] = useState<PersonalQqGuildOption[]>([]);
  const [channels, setChannels] = useState<PersonalQqChannelOption[]>([]);
  const [discoveryBusy, setDiscoveryBusy] = useState(false);

  async function loadGuilds() {
    if (!form.appSecret.trim()) {
      toast.error("请先填写 QQ 频道机器人 token。");
      return;
    }
    setDiscoveryBusy(true);
    try {
      const result = await api<{ guilds: PersonalQqGuildOption[] }>("/api/admin/personal-qq/discovery", {
        method: "POST",
        body: JSON.stringify({ personalQqToken: form.appSecret.trim() }),
      });
      setGuilds(result.guilds);
      setChannels([]);
      onFormChange({ ...form, guildId: "", channelId: "" });
      if (result.guilds.length === 0) toast.info("机器人当前没有加入任何 QQ 频道。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "获取 QQ 频道失败");
    } finally {
      setDiscoveryBusy(false);
    }
  }

  async function selectGuild(guildId: string) {
    onFormChange({ ...form, guildId, channelId: "" });
    setChannels([]);
    setDiscoveryBusy(true);
    try {
      const result = await api<{ channels: PersonalQqChannelOption[] }>("/api/admin/personal-qq/discovery", {
        method: "POST",
        body: JSON.stringify({ personalQqToken: form.appSecret.trim(), guildId }),
      });
      setChannels(result.channels);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "获取子频道失败");
    } finally {
      setDiscoveryBusy(false);
    }
  }

  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle
          icon={BotIcon}
          title="机器人"
          description="管理当前校园墙的 Bot、连接状态和事件"
          color="product-accent-violet"
          action={<Button variant="outline" size="sm" onClick={onRefresh}>刷新</Button>}
        />

        <BotSetupGuide />

        <details className="product-subsection mt-4 overflow-hidden" open={bots.length === 0}>
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
            <div>
              <p className="text-sm font-semibold text-slate-950">添加机器人</p>
              <p className="mt-0.5 text-xs font-semibold text-slate-500">只在接入新墙号时展开填写。</p>
            </div>
            <Badge variant="outline">{bots.length === 0 ? "需要添加" : "展开"}</Badge>
          </summary>
          <div className="grid gap-3 border-t border-slate-200 p-3">
            <div className="grid gap-3">
              <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                接入方式
                <Select value={form.platform} onValueChange={(value) => onFormChange({ ...form, platform: value as BotForm["platform"] })}>
                  <SelectTrigger className="bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="onebot">QQ 空间机器人</SelectItem>
                    <SelectItem value="personal_qq">QQ 频道机器人</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              {form.platform === "onebot" ? (
                <>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    墙号 QQ
                    <Input className="bg-white" value={form.qqUin} onChange={(event) => onFormChange({ ...form, qqUin: event.target.value.replace(/\D/g, "") })} />
                  </label>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    显示名
                    <Input className="bg-white" value={form.displayName} onChange={(event) => onFormChange({ ...form, displayName: event.target.value })} />
                  </label>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    审核群号 <span className="font-normal text-slate-400">可选</span>
                    <Input
                      className="bg-white"
                      value={form.reviewGroupId}
                      onChange={(event) => {
                        const nextReviewGroupId = event.target.value.replace(/\D/g, "");
                        // 转发群默认跟随审核群；管理员手动改过转发群后不再覆盖。
                        const followsReviewGroup = !form.privateForwardGroupId || form.privateForwardGroupId === form.reviewGroupId;
                        onFormChange({
                          ...form,
                          reviewGroupId: nextReviewGroupId,
                          ...(followsReviewGroup ? { privateForwardGroupId: nextReviewGroupId } : {}),
                        });
                      }}
                    />
                  </label>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    私聊转发群号 <span className="font-normal text-slate-400">留空则不转发</span>
                    <Input
                      className="bg-white"
                      value={form.privateForwardGroupId}
                      placeholder={form.reviewGroupId ? `默认 ${form.reviewGroupId}（审核群）` : "留空则不转发私聊消息"}
                      onChange={(event) => onFormChange({ ...form, privateForwardGroupId: event.target.value.replace(/\D/g, "") })}
                    />
                    <span className="text-[11px] font-normal text-slate-400">默认跟随上方审核群号；改成其他群号则只转发到该群，#回复 也改在该群使用；清空后不再转发。</span>
                  </label>
                </>
              ) : (
                <>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    QQ 频道机器人 token
                    <Input className="bg-white" type="password" value={form.appSecret} placeholder="connect.qq.com/ai 扫码产出的 bot: token" onChange={(event) => {
                      setGuilds([]);
                      setChannels([]);
                      onFormChange({ ...form, appSecret: event.target.value, guildId: "", channelId: "" });
                    }} />
                  </label>
                  <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                    显示名
                    <Input className="bg-white" value={form.displayName} onChange={(event) => onFormChange({ ...form, displayName: event.target.value })} />
                  </label>
                  <div className="grid gap-2 rounded-md border border-sky-100 bg-sky-50/50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-slate-700">选择 QQ 频道与论坛子频道</p>
                        <p className="mt-0.5 text-xs font-normal text-slate-500">自动读取 guild_id 和 channel_id；稿件将推送到所选论坛子频道。</p>
                      </div>
                      <Button type="button" variant="outline" size="sm" disabled={discoveryBusy || !form.appSecret.trim()} onClick={() => void loadGuilds()}>
                        {discoveryBusy ? "读取中…" : "获取频道列表"}
                      </Button>
                    </div>
                    <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                      QQ 频道 <span className="font-normal text-slate-400">guild_id</span>
                      <Select value={form.guildId} onValueChange={(value) => void selectGuild(value)} disabled={guilds.length === 0 || discoveryBusy}>
                        <SelectTrigger className="bg-white"><SelectValue placeholder="请先获取并选择 QQ 频道" /></SelectTrigger>
                        <SelectContent>{guilds.map((guild) => <SelectItem key={guild.id} value={guild.id}>{guild.name} · {guild.id}</SelectItem>)}</SelectContent>
                      </Select>
                    </label>
                    <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                      论坛子频道 <span className="font-normal text-slate-400">channel_id</span>
                      <Select value={form.channelId} onValueChange={(value) => onFormChange({ ...form, channelId: value })} disabled={!form.guildId || channels.length === 0 || discoveryBusy}>
                        <SelectTrigger className="bg-white"><SelectValue placeholder="选择用于稿件推送的论坛子频道" /></SelectTrigger>
                        <SelectContent>{channels.map((channel) => <SelectItem key={channel.id} value={channel.id}>{channel.name} · {channel.id}</SelectItem>)}</SelectContent>
                      </Select>
                    </label>
                    {form.channelId ? <p className="text-xs font-semibold text-sky-700">已选择 channel_id：{form.channelId}</p> : null}
                  </div>
                </>
              )}
              <Button className="font-medium" disabled={busy || !form.displayName.trim() || (form.platform === "onebot" ? !form.qqUin.trim() : !form.appSecret.trim() || !form.guildId.trim() || !form.channelId.trim())} onClick={onAdd}>
                <PlusIcon data-icon="inline-start" />
                添加
              </Button>
            </div>
            {form.platform === "onebot" ? (
              <label className="flex items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
                <span>
                  同时创建发布目标
                  <span className="block text-xs font-normal text-slate-500">添加墙号后自动创建一个对应的空间发布目标。</span>
                </span>
                <Switch checked={form.createPublishTarget} onCheckedChange={(checked) => onFormChange({ ...form, createPublishTarget: checked })} aria-label="同时创建发布目标" />
              </label>
            ) : null}
          </div>
        </details>

        <div className="mt-3 grid gap-3">
          {bots.length === 0 ? (
            <p className="text-sm font-bold text-slate-500">还没有绑定机器人。</p>
          ) : (
            bots.map((bot) => (
              <div key={bot.id} className="product-row-card p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="mt-0.5 flex flex-wrap items-center gap-2">
                      <p className="truncate text-base font-semibold text-slate-950">{bot.displayName}</p>
                      <Badge className={`rounded-full shadow-none ${bot.connection.online ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
                        {bot.connection.online ? "在线" : "离线"}
                      </Badge>
                      {!bot.enabled ? <Badge className="rounded-full bg-red-50 text-red-700 ring-1 ring-red-200 shadow-none">停用</Badge> : null}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm text-slate-600">
                      {bot.platform === "personal_qq" ? (
                        <>
                          <span><span className="mr-1 text-xs font-semibold text-slate-400">guild_id</span><span className="font-semibold">{bot.qqUin}</span></span>
                          <span><span className="mr-1 text-xs font-semibold text-slate-400">channel_id</span><span className="font-semibold">{bot.reviewGroupId ?? "未设置"}</span></span>
                        </>
                      ) : (
                        <>
                          <span><span className="mr-1 text-xs font-semibold text-slate-400">QQ</span><span className="font-semibold">{bot.qqUin}</span></span>
                          <span><span className="mr-1 text-xs font-semibold text-slate-400">审核群</span><span className="font-semibold">{bot.reviewGroupId ?? "未设置"}</span></span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {bot.platform === "onebot" ? <CopyBotUrlButton bot={bot} /> : null}
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => onDelete(bot.id)}>
                      <Trash2Icon data-icon="inline-start" />
                      删除
                    </Button>
                  </div>
                </div>

                <div className="mt-3 grid gap-2 text-sm">
                  {bot.platform === "onebot" ? (
                    <BotMetric icon={bot.connection.online ? WifiIcon : WifiOffIcon} label="连接" value={bot.connection.online ? `${bot.connection.connectionCount} 条` : "未连接"} />
                  ) : (
                    <BotMetric icon={bot.enabled ? WifiIcon : WifiOffIcon} label="状态" value={bot.enabled ? "已启用" : "已停用"} />
                  )}
                  <BotMetric label="最近心跳" value={bot.lastSeenAt ? formatDateTime(bot.lastSeenAt) : "暂无"} />
                  {bot.platform === "onebot" ? <BotMetric label="发布目标" value={`${bot.publishTargets.length} 个`} /> : null}
                </div>

                <BotConfigEditor bot={bot} busy={busy} onSave={(patch) => onUpdateConfig(bot.id, patch)} />
                {bot.platform === "onebot" ? <OneBotConnectionBox bot={bot} /> : null}
              </div>
            ))
          )}
        </div>

        <div className="product-subsection mt-4 p-3">
          <p className="font-semibold text-slate-950">最近事件</p>
          <div className="mt-2 flex flex-col gap-2">
            {events.length === 0 ? (
              <p className="text-sm font-bold text-slate-500">暂无 Bot 事件。</p>
            ) : (
              events.slice(0, 12).map((event) => (
                <div key={event.id} className="product-row-card flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <span className="font-semibold text-slate-700">{formatBotEventAction(event.action)}</span>
                  <span className="text-slate-500">{event.actor?.displayName ?? event.actor?.qqUin ?? "系统"}</span>
                  <span className="text-xs font-bold text-slate-400">{formatDateTime(event.createdAt)}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function CopyBotUrlButton({ bot }: { bot: AdminBotAccount }) {
  const url = buildOneBotConnectionUrl(bot);

  async function copyUrl() {
    await navigator.clipboard.writeText(url);
    toast.success("OneBot 连接 URL 已复制。");
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void copyUrl()}>
      <CopyIcon data-icon="inline-start" />
      复制连接
    </Button>
  );
}

function OneBotConnectionBox({ bot }: { bot: AdminBotAccount }) {
  const url = buildOneBotConnectionUrl(bot);

  return (
    <details className="mt-2 rounded-md border border-slate-200 bg-slate-50">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div>
          <p className="text-sm font-semibold text-slate-800">协议连接</p>
          <p className="mt-0.5 text-xs font-semibold text-slate-500">只有接入或排查 NapCat 时需要查看。</p>
        </div>
        <Badge variant="outline">高级</Badge>
      </summary>
      <div className="border-t border-slate-200 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-slate-500">OneBot 反向 WebSocket 地址</p>
          <CopyBotUrlButton bot={bot} />
        </div>
        <div className="mt-2 rounded-md border border-slate-200 bg-white px-2 py-1.5">
          <p className="break-all font-mono text-xs leading-5 text-slate-700">{url}</p>
        </div>
        <p className="mt-2 text-xs font-semibold text-slate-500">
          每个机器人都有独立 token，协议端用这个地址连接后会自动归属到当前校园墙。
        </p>
        <div className="mt-2 grid gap-1.5 text-xs font-semibold text-slate-500">
          <p className="rounded-md bg-white px-2 py-1.5 ring-1 ring-slate-200">NapCat：添加反向 WebSocket 客户端。</p>
          <p className="rounded-md bg-white px-2 py-1.5 ring-1 ring-slate-200">地址：粘贴上方完整 URL。</p>
          <p className="rounded-md bg-white px-2 py-1.5 ring-1 ring-slate-200">QQ：协议端登录 QQ 必须是 {bot.qqUin}。</p>
        </div>
      </div>
    </details>
  );
}

function BotSetupGuide() {
  const steps = [
    {
      icon: BotIcon,
      title: "选择接入方式",
      detail: "QQ 空间机器人使用 NapCat / OneBot；QQ 频道机器人填写 connect.qq.com MCP token 后可直接读取已加入的 QQ 频道和子频道。",
    },
    {
      icon: RadioTowerIcon,
      title: "完成连接",
      detail: "QQ 空间机器人复制 OneBot URL 到 NapCat；QQ 频道机器人使用 QQ 互联 MCP 网关（HTTP 直连）发帖。",
    },
    {
      icon: MessageSquareTextIcon,
      title: "确认消息流",
      detail: "QQ 频道机器人在后台直接读取已加入的 QQ 频道，并选择对应论坛子频道。",
    },
  ];

  return (
    <details className="mt-4 rounded-md border border-violet-100 bg-violet-50/35">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div>
          <p className="text-sm font-bold text-slate-950">机器人接入步骤</p>
          <p className="mt-0.5 text-xs font-semibold text-slate-500">首次接入时展开查看。</p>
        </div>
        <Badge className="rounded-full bg-white text-violet-700 ring-1 ring-violet-200 shadow-none">帮助</Badge>
      </summary>
      <div className="grid gap-2 border-t border-violet-100 p-3">
        {steps.map((step) => {
          const Icon = step.icon;
          return (
            <div key={step.title} className="rounded-md bg-white p-3 ring-1 ring-violet-100">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-950">
                <Icon className="size-4 text-violet-600" />
                {step.title}
              </div>
              <p className="mt-1 text-xs font-semibold leading-5 text-slate-500">{step.detail}</p>
            </div>
          );
        })}
      </div>
    </details>
  );
}

function BotConfigEditor({
  bot,
  busy,
  onSave,
}: {
  bot: AdminBotAccount;
  busy: boolean;
  onSave: (patch: Partial<Pick<AdminBotAccount, "displayName" | "enabled" | "reviewGroupId" | "privateForwardGroupId" | "personalQqToken" | "reviewNotificationEnabled" | "reviewQueueAutoReminderEnabled" | "reviewQueueReminderAtAll" | "reviewQueueReminderThresholdHours" | "autoFriendRequestApprovalEnabled" | "userMessageReply" | "userMessageReplyCooldownSeconds" | "reviewGroupMessageReply">>) => void;
}) {
  const [displayName, setDisplayName] = useState(bot.displayName);
  const [reviewGroupId, setReviewGroupId] = useState(bot.reviewGroupId ?? "");
  const [privateForwardGroupId, setPrivateForwardGroupId] = useState(bot.privateForwardGroupId ?? "");
  const [personalQqToken, setPersonalQqToken] = useState("");
  const [userMessageReply, setUserMessageReply] = useState(bot.userMessageReply);
  const [userMessageReplyCooldownSeconds, setUserMessageReplyCooldownSeconds] = useState(String(bot.userMessageReplyCooldownSeconds));
  const [reviewGroupMessageReply, setReviewGroupMessageReply] = useState(bot.reviewGroupMessageReply);
  const [reviewNotificationEnabled, setReviewNotificationEnabled] = useState(bot.reviewNotificationEnabled);
  const [reviewQueueAutoReminderEnabled, setReviewQueueAutoReminderEnabled] = useState(bot.reviewQueueAutoReminderEnabled);
  const [reviewQueueReminderThresholdHours, setReviewQueueReminderThresholdHours] = useState(String(bot.reviewQueueReminderThresholdHours));
  const [reviewQueueReminderAtAll, setReviewQueueReminderAtAll] = useState(bot.reviewQueueReminderAtAll);
  const [autoFriendRequestApprovalEnabled, setAutoFriendRequestApprovalEnabled] = useState(bot.autoFriendRequestApprovalEnabled);
  const [enabled, setEnabled] = useState(bot.enabled);
  const [officialGuilds, setOfficialGuilds] = useState<PersonalQqGuildOption[]>([]);
  const [officialChannels, setOfficialChannels] = useState<PersonalQqChannelOption[]>([]);
  const [officialGuildId, setOfficialGuildId] = useState("");
  const [officialDiscoveryBusy, setOfficialDiscoveryBusy] = useState(false);

  useEffect(() => {
    setDisplayName(bot.displayName);
    setReviewGroupId(bot.reviewGroupId ?? "");
    setPrivateForwardGroupId(bot.privateForwardGroupId ?? "");
    setPersonalQqToken("");
    setUserMessageReply(bot.userMessageReply);
    setUserMessageReplyCooldownSeconds(String(bot.userMessageReplyCooldownSeconds));
    setReviewGroupMessageReply(bot.reviewGroupMessageReply);
    setReviewNotificationEnabled(bot.reviewNotificationEnabled);
    setReviewQueueAutoReminderEnabled(bot.reviewQueueAutoReminderEnabled);
    setReviewQueueReminderThresholdHours(String(bot.reviewQueueReminderThresholdHours));
    setReviewQueueReminderAtAll(bot.reviewQueueReminderAtAll);
    setAutoFriendRequestApprovalEnabled(bot.autoFriendRequestApprovalEnabled);
    setEnabled(bot.enabled);
  }, [bot.displayName, bot.reviewGroupId, bot.privateForwardGroupId, bot.userMessageReply, bot.userMessageReplyCooldownSeconds, bot.reviewGroupMessageReply, bot.reviewNotificationEnabled, bot.reviewQueueAutoReminderEnabled, bot.reviewQueueReminderThresholdHours, bot.reviewQueueReminderAtAll, bot.autoFriendRequestApprovalEnabled, bot.enabled]);

  const trimmedDisplayName = displayName.trim();
  const trimmedReviewGroupId = reviewGroupId.trim();
  const trimmedPrivateForwardGroupId = privateForwardGroupId.trim();
  const trimmedPersonalQqToken = personalQqToken.trim();
  const trimmedUserMessageReply = userMessageReply.trim();
  const trimmedReviewGroupMessageReply = reviewGroupMessageReply.trim();
  const normalizedCooldownSeconds = Math.max(0, Number(userMessageReplyCooldownSeconds || 0));
  const normalizedReviewQueueReminderThresholdHours = Math.min(168, Math.max(1, Number(reviewQueueReminderThresholdHours || 6)));
  const changed = trimmedDisplayName !== bot.displayName
    || trimmedReviewGroupId !== (bot.reviewGroupId ?? "")
    || (bot.platform === "onebot" && trimmedPrivateForwardGroupId !== (bot.privateForwardGroupId ?? ""))
    || (bot.platform === "personal_qq" && Boolean(trimmedPersonalQqToken))
    || (bot.platform === "onebot" && trimmedUserMessageReply !== bot.userMessageReply)
    || (bot.platform === "onebot" && normalizedCooldownSeconds !== bot.userMessageReplyCooldownSeconds)
    || (bot.platform === "onebot" && trimmedReviewGroupMessageReply !== bot.reviewGroupMessageReply)
    || (bot.platform === "onebot" && reviewNotificationEnabled !== bot.reviewNotificationEnabled)
    || (bot.platform === "onebot" && reviewQueueAutoReminderEnabled !== bot.reviewQueueAutoReminderEnabled)
    || (bot.platform === "onebot" && reviewQueueReminderAtAll !== bot.reviewQueueReminderAtAll)
    || (bot.platform === "onebot" && normalizedReviewQueueReminderThresholdHours !== bot.reviewQueueReminderThresholdHours)
    || (bot.platform === "onebot" && autoFriendRequestApprovalEnabled !== bot.autoFriendRequestApprovalEnabled)
    || enabled !== bot.enabled;
  const canSave = !busy && Boolean(trimmedDisplayName) && (bot.platform === "personal_qq" ? Boolean(trimmedReviewGroupId) : Boolean(trimmedUserMessageReply) && Boolean(trimmedReviewGroupMessageReply)) && changed;

  function saveConfig() {
    if (bot.platform === "personal_qq") {
      onSave({
        displayName: trimmedDisplayName,
        reviewGroupId: trimmedReviewGroupId || null,
        ...(trimmedPersonalQqToken ? { personalQqToken: trimmedPersonalQqToken } : {}),
        enabled,
      });
      return;
    }
    onSave({
      displayName: trimmedDisplayName,
      reviewGroupId: trimmedReviewGroupId || null,
      ...(trimmedPrivateForwardGroupId === (bot.privateForwardGroupId ?? "")
        ? {}
        : { privateForwardGroupId: trimmedPrivateForwardGroupId || null }),
      userMessageReply: trimmedUserMessageReply,
      userMessageReplyCooldownSeconds: normalizedCooldownSeconds,
      reviewGroupMessageReply: trimmedReviewGroupMessageReply,
      reviewNotificationEnabled,
      reviewQueueAutoReminderEnabled,
      reviewQueueReminderAtAll,
      reviewQueueReminderThresholdHours: normalizedReviewQueueReminderThresholdHours,
      autoFriendRequestApprovalEnabled,
      enabled,
    });
  }

  async function loadExistingPersonalQqGuilds() {
    setOfficialDiscoveryBusy(true);
    try {
      const result = await api<{ guilds: PersonalQqGuildOption[] }>(`/api/admin/bots/${bot.id}/personal-qq/guilds`);
      setOfficialGuilds(result.guilds);
      setOfficialChannels([]);
      setOfficialGuildId("");
      if (result.guilds.length === 0) toast.info("机器人当前没有加入任何 QQ 频道。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "获取 QQ 频道失败");
    } finally {
      setOfficialDiscoveryBusy(false);
    }
  }

  async function loadExistingPersonalQqChannels(guildId: string) {
    setOfficialGuildId(guildId);
    setOfficialChannels([]);
    setOfficialDiscoveryBusy(true);
    try {
      const result = await api<{ channels: PersonalQqChannelOption[] }>(`/api/admin/bots/${bot.id}/personal-qq/channels?guildId=${encodeURIComponent(guildId)}`);
      setOfficialChannels(result.channels);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "获取子频道失败");
    } finally {
      setOfficialDiscoveryBusy(false);
    }
  }

  return (
    <div className="mt-2 grid gap-2">
      <details className="rounded-md border border-slate-200 bg-slate-50">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
          <div>
            <p className="text-sm font-semibold text-slate-800">基础设置</p>
            <p className="mt-0.5 text-xs font-semibold text-slate-500">{bot.platform === "personal_qq" ? "显示名、稿件推送论坛子频道、凭证和启用状态。" : "显示名、审核群、启用状态。"}</p>
          </div>
          <Badge variant={changed ? "secondary" : "outline"}>{changed ? "有改动" : "设置"}</Badge>
        </summary>
        <div className="grid gap-3 border-t border-slate-200 p-3">
          <div className="grid gap-3">
            {bot.platform === "personal_qq" ? (
              <>
                <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                  QQ 频道机器人 token <span className="font-normal text-slate-400">留空则不修改</span>
                  <Input className="bg-white" type="password" value={personalQqToken} onChange={(event) => setPersonalQqToken(event.target.value)} placeholder={bot.personalQqTokenConfigured ? "已配置，输入新值可替换" : "未配置"} />
                </label>
                <div className="grid gap-2 rounded-md border border-sky-100 bg-sky-50/50 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-slate-700">稿件推送论坛子频道</p>
                      <p className="mt-0.5 text-xs font-normal text-slate-500">当前 channel_id：{reviewGroupId || "未设置"}</p>
                    </div>
                    <Button type="button" variant="outline" size="sm" disabled={officialDiscoveryBusy} onClick={() => void loadExistingPersonalQqGuilds()}>
                      {officialDiscoveryBusy ? "读取中…" : "重新获取频道"}
                    </Button>
                  </div>
                  <Select value={officialGuildId} onValueChange={(value) => void loadExistingPersonalQqChannels(value)} disabled={officialGuilds.length === 0 || officialDiscoveryBusy}>
                    <SelectTrigger className="bg-white"><SelectValue placeholder="选择 QQ 频道（guild_id）" /></SelectTrigger>
                    <SelectContent>{officialGuilds.map((guild) => <SelectItem key={guild.id} value={guild.id}>{guild.name} · {guild.id}</SelectItem>)}</SelectContent>
                  </Select>
                  <Select value={reviewGroupId} onValueChange={setReviewGroupId} disabled={!officialGuildId || officialChannels.length === 0 || officialDiscoveryBusy}>
                    <SelectTrigger className="bg-white"><SelectValue placeholder="选择论坛子频道（channel_id）" /></SelectTrigger>
                    <SelectContent>{officialChannels.map((channel) => <SelectItem key={channel.id} value={channel.id}>{channel.name} · {channel.id}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </>
            ) : (
              <>
                <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                  墙号 QQ
                  <Input className="bg-slate-50 text-slate-500" value={bot.qqUin} readOnly />
                </label>
                <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                  审核群号 <span className="font-normal text-slate-400">可留空</span>
                  <Input className="bg-white" value={reviewGroupId} onChange={(event) => setReviewGroupId(event.target.value.replace(/\D/g, ""))} />
                </label>
                <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
                  私聊转发群号 <span className="font-normal text-slate-400">留空则不转发</span>
                  <Input
                    className="bg-white"
                    value={privateForwardGroupId}
                    placeholder={reviewGroupId ? `默认 ${reviewGroupId}（审核群）` : "留空则不转发私聊消息"}
                    onChange={(event) => setPrivateForwardGroupId(event.target.value.replace(/\D/g, ""))}
                  />
                  <span className="text-[11px] font-normal text-slate-400">用户私聊消息 1 分钟合并转发到这个群；默认沿用审核群，填其他群号则只转发到该群，清空后不再转发。转发到其他群时 #回复 也在该群使用，审核群不再显示该指令。</span>
                </label>
              </>
            )}
            <label className="grid gap-1.5 text-xs font-semibold text-slate-500">
              显示名
              <Input className="bg-white" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
              <span className="text-[11px] font-normal text-slate-400">建议填「1 号墙」这类名称。</span>
            </label>
          </div>
          <div className="grid gap-2">
            <label className="flex min-h-14 items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
              <span>
                启用机器人
                <span className="block text-xs font-normal text-slate-500">关闭后不处理连接和消息。</span>
              </span>
              <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用机器人" />
            </label>
            {bot.platform === "onebot" ? (
              <>
                <label className="flex min-h-14 items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
                  <span>
                    发送审核通知
                    <span className="block text-xs font-normal leading-5 text-slate-500">新稿件、撤回等通知由这个墙号发送。</span>
                  </span>
                  <Switch checked={reviewNotificationEnabled} onCheckedChange={setReviewNotificationEnabled} aria-label="发送稿件审核通知" />
                </label>
                <label className="flex min-h-14 items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
                  <span>
                    超时自动催审
                    <span className="block text-xs font-normal leading-5 text-slate-500">待审核稿件超过阈值后在审核群发送提醒。</span>
                  </span>
                  <Switch checked={reviewQueueAutoReminderEnabled} onCheckedChange={setReviewQueueAutoReminderEnabled} aria-label="超时自动催审" />
                </label>
                <div className="flex min-h-14 items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700" style={{ opacity: reviewQueueAutoReminderEnabled ? 1 : 0.5 }}>
                  <span>
                    催审 @全体成员
                    <span className="block text-xs font-normal leading-5 text-slate-500">⚠️ 仅当机器人是审核群管理员时开启；非管理员发送 @all 可能导致封号。</span>
                  </span>
                  <Switch checked={reviewQueueReminderAtAll} onCheckedChange={setReviewQueueReminderAtAll} aria-label="催审 @全体成员" disabled={!reviewQueueAutoReminderEnabled} />
                </div>
                <div className="grid gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-500" style={{ opacity: reviewQueueAutoReminderEnabled ? 1 : 0.5 }}>
                  催审阈值（小时）
                  <Input
                    className="bg-white"
                    inputMode="numeric"
                    disabled={!reviewQueueAutoReminderEnabled}
                    value={reviewQueueReminderThresholdHours}
                    onChange={(event) => setReviewQueueReminderThresholdHours(event.target.value.replace(/\D/g, ""))}
                  />
                  <span className="text-[11px] font-normal text-slate-400">支持 1-168 小时；关闭自动催审后不会推送。</span>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </details>

      {bot.platform === "onebot" ? (
        <details className="rounded-md border border-slate-200 bg-slate-50">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
          <div>
            <p className="text-sm font-semibold text-slate-800">自动回复</p>
            <p className="mt-0.5 text-xs font-semibold text-slate-500">私聊提示、审核群提示和限速。</p>
          </div>
          <Badge variant="outline">低频</Badge>
        </summary>
        <div className="grid gap-3 border-t border-slate-200 p-3">
          <div className="grid gap-3">
            <label className="text-xs font-semibold text-slate-500">
              私聊非命令自动回复
              <Textarea
                className="mt-1 min-h-28 bg-white"
                value={userMessageReply}
                onChange={(event) => setUserMessageReply(event.target.value)}
                placeholder="用户没有发送命令时自动回复的消息"
              />
            </label>
            <label className="text-xs font-semibold text-slate-500">
              审核群 @ 非指令提示
              <Textarea
                className="mt-1 min-h-28 bg-white"
                value={reviewGroupMessageReply}
                onChange={(event) => setReviewGroupMessageReply(event.target.value)}
                placeholder="审核群里 @ 机器人但没有发送指令时回复的提示"
              />
            </label>
          </div>
          <label className="flex min-h-14 items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700">
            <span>
              自动通过好友申请
              <span className="block text-xs font-normal leading-5 text-slate-500">收到好友申请后随机延时通过，降低 QQ 风控概率；每个墙号独立控制。</span>
            </span>
            <Switch checked={autoFriendRequestApprovalEnabled} onCheckedChange={setAutoFriendRequestApprovalEnabled} aria-label="自动通过好友申请" />
          </label>
          <div className="rounded-md border border-slate-200 bg-white p-2">
            <p className="text-xs font-semibold text-slate-500">自动回复限速</p>
            <Input
              className="mt-2 bg-white"
              inputMode="numeric"
              value={userMessageReplyCooldownSeconds}
              onChange={(event) => setUserMessageReplyCooldownSeconds(event.target.value.replace(/\D/g, ""))}

            />
            <p className="mt-1 text-xs font-semibold text-slate-400">秒内不重复回复；填 0 表示不限速。</p>
          </div>
        </div>
      </details>
      ) : null}
      <SettingsSaveFooter hint="基础设置、审核通知与自动回复会一起保存。" className="mt-2">
        <Button className="font-medium" disabled={!canSave} onClick={saveConfig}>
          <SaveIcon data-icon="inline-start" />
          保存机器人设置
        </Button>
      </SettingsSaveFooter>
    </div>
  );
}

function BotPublishTemplateEditor({ bot, qzoneBots = [], busy, onSave }: { bot: Pick<AdminBotAccount, "id" | "platform" | "publishTextTemplate">; qzoneBots?: Array<Pick<AdminBotAccount, "id" | "displayName" | "qqUin">>; busy: boolean; onSave: (template: PublishTextTemplate) => void }) {
  const [template, setTemplate] = useState<PublishTextTemplate>(() => normalizePublishTemplate(bot.publishTextTemplate));
  const [dirty, setDirty] = useState(false);
  const persistedTemplate = normalizePublishTemplate(bot.publishTextTemplate);
  const persistedTemplateKey = stringifyPublishTemplate(persistedTemplate);
  const currentTemplateKey = stringifyPublishTemplate(template);

  useEffect(() => {
    if (!dirty) {
      setTemplate(persistedTemplate);
    }
  }, [bot.id, persistedTemplateKey, dirty]);

  useEffect(() => {
    if (dirty && currentTemplateKey === persistedTemplateKey) {
      setDirty(false);
    }
  }, [dirty, currentTemplateKey, persistedTemplateKey]);

  function updateTemplate(patch: Partial<PublishTextTemplate>) {
    setDirty(true);
    setTemplate((current) => ({ ...current, ...patch }));
  }

  function saveTemplate() {
    setDirty(false);
    onSave(template);
  }

  const previewParts = [];
  if (template.customText.trim()) previewParts.push(template.customText.trim());
  if (template.includePostId) previewParts.push("#12");
  if (template.includeAuthorMention) previewParts.push(bot.platform === "personal_qq" ? "10000" : "@{uin:10000,nick:,who:1}");
  const preview = [
    previewParts.join(" ").trim(),
    ...(template.includeLinks ? ["https://example.com/activity"] : []),
    ...(bot.platform === "personal_qq" && template.includeQZoneLink ? ["https://user.qzone.qq.com/123456789/mood/example_tid"] : []),
    template.suffixText.trim(),
  ]
    .filter(Boolean)
    .join("\n") || "#12";

  return (
    <details className="mt-2 rounded-md border border-slate-200 bg-slate-50">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div>
          <p className="text-sm font-semibold text-slate-800">{bot.platform === "personal_qq" ? "频道帖子配文模板" : "说说配文模板"}</p>
          <p className="mt-0.5 text-xs font-semibold text-slate-500">正文在渲染图里，这里只改发布配文。</p>
        </div>
        <Badge variant={dirty ? "secondary" : "outline"}>{dirty ? "有改动" : "低频"}</Badge>
      </summary>
      <div className="border-t border-slate-200 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold leading-5 text-slate-500">按目标长期配置，日常发布无需调整。</p>
          <Button variant="outline" size="sm" disabled={busy || !dirty} onClick={saveTemplate}>
            保存模板
          </Button>
        </div>
        <div className="mt-3 grid gap-2 md:grid-cols-2">
          <label className="text-xs font-semibold text-slate-500">
            固定前缀，可留空
            <Textarea
              className="mt-1 min-h-20 resize-y bg-white text-sm"
              value={template.customText}
              onChange={(event) => updateTemplate({ customText: event.target.value })}
              placeholder={bot.platform === "personal_qq" ? "会显示在稿件编号和投稿人 QQ 之前" : "会显示在稿件编号和 @ 用户之前"}
            />
          </label>
          <label className="text-xs font-semibold text-slate-500">
            固定后缀，可留空
            <Textarea
              className="mt-1 min-h-20 resize-y bg-white text-sm"
              value={template.suffixText}
              onChange={(event) => updateTemplate({ suffixText: event.target.value })}
              placeholder="会另起一行显示在发布配文之后"
            />
          </label>
        </div>
        <div className="mt-2 grid gap-2 text-xs font-bold text-slate-600 md:grid-cols-3">
          <label className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-2">
            <input type="checkbox" checked={template.includePostId} onChange={(event) => updateTemplate({ includePostId: event.target.checked })} />
            稿件编号
          </label>
          <label className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-2">
            <input type="checkbox" checked={template.includeAuthorMention} onChange={(event) => updateTemplate({ includeAuthorMention: event.target.checked })} />
            {bot.platform === "personal_qq" ? "非匿名时显示投稿人 QQ" : "非匿名时 @ 用户"}
          </label>
          <label className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-2">
            <input type="checkbox" checked={template.includeLinks} onChange={(event) => updateTemplate({ includeLinks: event.target.checked })} />
            {bot.platform === "personal_qq" ? "附上正文中的链接" : "提取正文链接"}
          </label>
        </div>
        {bot.platform === "personal_qq" ? (
          <div className="mt-2 grid gap-2 rounded-md border border-sky-100 bg-sky-50 p-2 text-xs font-semibold text-sky-800 md:grid-cols-[minmax(0,1fr)_minmax(180px,260px)] md:items-center">
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={template.includeQZoneLink} onChange={(event) => updateTemplate({ includeQZoneLink: event.target.checked })} />
              频道正文附带对应 QQ 空间说说链接
            </label>
            <Select value={template.qzoneLinkBotAccountId || "auto"} onValueChange={(qzoneLinkBotAccountId) => updateTemplate({ qzoneLinkBotAccountId: qzoneLinkBotAccountId === "auto" ? "" : qzoneLinkBotAccountId })} disabled={!template.includeQZoneLink || qzoneBots.length === 0}>
              <SelectTrigger className="h-8 bg-white text-xs font-bold"><SelectValue placeholder="选择空间墙号" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">当前校园墙首选 QQ 机器人</SelectItem>
                {qzoneBots.map((qzoneBot) => (
                  <SelectItem key={qzoneBot.id} value={qzoneBot.id}>{qzoneBot.displayName} · QQ {qzoneBot.qqUin}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] leading-5 text-sky-700 md:col-span-2">开启后会等待所选 QQ 机器人对应的 QZone 发布成功，再在频道帖子正文追加说说链接；未指定时按当前校园墙发布目标排序选择首个成功的 QZone 链接。</p>
          </div>
        ) : null}
        <div className="mt-2 rounded-md border border-slate-200 bg-white p-2">
          <p className="text-[11px] font-bold text-slate-400">预览</p>
          <p className="mt-1 whitespace-pre-wrap text-xs font-semibold text-slate-700">{preview}</p>
        </div>
      </div>
    </details>
  );
}

function normalizePublishTemplate(template: PublishTextTemplate): PublishTextTemplate {
  return {
    customText: template.customText ?? "",
    suffixText: template.suffixText ?? "",
    includePostId: template.includePostId,
    includeAuthorMention: template.includeAuthorMention,
    includeLinks: template.includeLinks,
    includeQZoneLink: template.includeQZoneLink ?? false,
    qzoneLinkBotAccountId: template.qzoneLinkBotAccountId ?? "",
  };
}

function stringifyPublishTemplate(template: PublishTextTemplate) {
  return JSON.stringify(normalizePublishTemplate(template));
}

function BotMetric({ label, value, icon: Icon }: { label: string; value: string; icon?: LucideIcon }) {
  return (
    <div className="rounded-md bg-slate-50 p-2">
      <p className="flex items-center gap-1 text-xs font-semibold text-slate-500">
        {Icon ? <Icon className="size-3.5" /> : null}
        {label}
      </p>
      <p className="mt-1 font-semibold text-slate-900">{value}</p>
    </div>
  );
}

function PublishPanel({
  targets,
  attempts,
  bots,
  form,
  busy,
  onFormChange,
  onAdd,
  onToggleTarget,
  onPatchTarget,
  onRefreshQZone,
  onCheckQZone,
  onViewCookies,
  onRetry,
  onRefreshLogs,
  onSaveTemplate,
}: {
  targets: PublishTargetItem[];
  attempts: PublishAttemptItem[];
  bots: AdminBotAccount[];
  form: PublishTargetForm;
  busy: boolean;
  onFormChange: (form: PublishTargetForm) => void;
  onAdd: () => void;
  onToggleTarget: (target: PublishTargetItem) => void;
  onPatchTarget: (target: PublishTargetItem, patch: PublishTargetPatch) => void;
  onRefreshQZone: (botId: string, mode: "protocol" | "qr") => void;
  onCheckQZone: (botId: string) => void;
  onViewCookies: (botId: string) => void;
  onRetry: (id: string) => void;
  onRefreshLogs: () => void;
  onSaveTemplate: (botId: string, template: PublishTextTemplate) => void;
}) {
  const attemptGroups = groupPublishAttempts(attempts);
  const publishBots = bots.filter((bot) => bot.platform === "onebot" || bot.platform === "personal_qq");

  return (
    <Card className="rounded-md border-slate-200 bg-white shadow-none">
      <CardContent className="p-4">
        <PanelTitle icon={ShieldCheckIcon} title="发布目标" description="管理墙号发布目标和失败重试" color="product-accent-rose" />

        <PublishSetupGuide hasBots={bots.length > 0} hasTargets={targets.length > 0} />

        <div className="product-subsection mt-4 grid gap-3 p-3">
          <div className="grid gap-2 md:grid-cols-[minmax(180px,1fr)_minmax(180px,1fr)_auto]">
            <Select value={form.botAccountId || "none"} onValueChange={(botAccountId) => onFormChange({ ...form, botAccountId: botAccountId === "none" ? "" : botAccountId })}>
              <SelectTrigger className="h-10 w-full bg-white font-bold"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">选择机器人</SelectItem>
                {publishBots.map((bot) => (
                  <SelectItem key={bot.id} value={bot.id}>{bot.displayName} · {bot.platform === "personal_qq" ? `QQ 频道 ${bot.reviewGroupId ?? "未设置"}` : `QQ ${bot.qqUin}`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input placeholder="目标名称，例如 1 号墙 QZone" value={form.displayName} onChange={(event) => onFormChange({ ...form, displayName: event.target.value })} />
            <Button className="font-medium" disabled={busy || publishBots.length === 0 || form.displayName.trim().length === 0} onClick={onAdd}>
              <PlusIcon data-icon="inline-start" />
              添加发布目标
            </Button>
          </div>
          <details>
            <summary className="cursor-pointer text-xs font-bold text-slate-500">高级选项：风控间隔、登录刷新方式、必需目标</summary>
            <div className="mt-2 grid gap-2 md:grid-cols-[150px_220px_minmax(0,1fr)] md:items-center">
              <Input
                inputMode="numeric"
                placeholder="风控间隔秒"
                value={form.publishDelaySeconds}
                onChange={(event) => onFormChange({ ...form, publishDelaySeconds: event.target.value.replace(/\D/g, "") })}
              />
              <Select value={form.qzoneRefreshMode} onValueChange={(qzoneRefreshMode) => onFormChange({ ...form, qzoneRefreshMode: qzoneRefreshMode as "protocol" | "qr" })}>
                <SelectTrigger className="h-10 w-full bg-white font-bold"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="protocol">协议自动获取登录态</SelectItem>
                  <SelectItem value="qr">扫码登录刷新登录态</SelectItem>
                </SelectContent>
              </Select>
              <label className="inline-flex items-center gap-2 text-sm font-bold text-slate-600">
                <input type="checkbox" checked={form.required} onChange={(event) => onFormChange({ ...form, required: event.target.checked })} />
                作为必需发布目标，失败时阻塞稿件完成
              </label>
            </div>
          </details>
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {targets.length === 0 ? (
            <EmptyCard title="还没有发布目标，添加后审核通过的稿件会自动进入发布队列" />
          ) : (
            targets.map((target) => {
              const isPersonalQqTarget = target.botAccount.platform === "personal_qq" || target.type === "qq_channel_forum";
              return (
              <details key={target.id} className="product-row-card group overflow-hidden p-0">
                <summary className="flex cursor-pointer list-none flex-wrap items-start justify-between gap-3 p-3 [&::-webkit-details-marker]:hidden">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{target.displayName}</p>
                      <Badge className={`rounded-full shadow-none ${target.required ? "bg-rose-50 text-rose-700 ring-1 ring-rose-200" : "bg-slate-100 text-slate-600"}`}>{target.required ? "必需" : "可选"}</Badge>
                      <Badge className={`rounded-full shadow-none ${target.botAccount.enabled ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>{target.botAccount.enabled ? "机器人启用" : "机器人停用"}</Badge>
                      {isPersonalQqTarget ? (
                        <Badge className="rounded-full bg-sky-50 text-sky-700 ring-1 ring-sky-200 shadow-none">无需登录态</Badge>
                      ) : (
                        <Badge className={`rounded-full shadow-none ${sessionStatusBadgeClass(target.botAccount.qzoneSession?.status ?? "unchecked")}`}>登录态 {sessionStatusLabel(target.botAccount.qzoneSession?.status ?? "unchecked")}</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {target.botAccount.displayName} · {isPersonalQqTarget ? "QQ 频道机器人" : `QQ ${target.botAccount.qqUin}`}
                    </p>
                    <p className="mt-1 text-xs font-semibold text-slate-500">
                      {isPersonalQqTarget ? "发布到 QQ 频道论坛，不需要 QZone 登录态。" : `最近检测：${target.botAccount.qzoneSession?.checkedAt ? formatDateTime(target.botAccount.qzoneSession.checkedAt) : "未检测"}`}
                    </p>
                  </div>
                  <span className="rounded-md border border-slate-200 px-2 py-1 text-xs font-bold text-slate-500 group-open:bg-slate-100">详情</span>
                </summary>
                <div className="border-t border-slate-100 bg-slate-50/70 p-3">
                <div className="grid gap-2 text-xs font-semibold text-slate-600 md:grid-cols-4">
                  {isPersonalQqTarget ? (
                    <>
                      <InfoPill label="发布方式" value="QQ 频道论坛" />
                      <InfoPill label="登录态" value="无需登录" />
                      <InfoPill label="风控间隔" value={`${target.publishDelaySeconds}s`} />
                      <InfoPill label="认证方式" value="QQ 互联 MCP Token" />
                      <p className="rounded-md border border-sky-100 bg-sky-50 px-2 py-1.5 text-sky-700 md:col-span-4">QQ 频道机器人通过 QQ 互联 MCP 网关（HTTP 直连）发布，无需 QZone cookies 或协议登录；发帖任务仍会按风控间隔排队。</p>
                    </>
                  ) : (
                    <>
                      <InfoPill label="刷新模式" value={target.qzoneRefreshMode === "qr" ? "扫码登录" : "协议获取"} />
                      <InfoPill label="风控间隔" value={`${target.publishDelaySeconds}s`} />
                      <InfoPill label="最近刷新" value={target.botAccount.qzoneSession?.refreshedAt ? formatDateTime(target.botAccount.qzoneSession.refreshedAt) : "还没有登录态"} />
                      <InfoPill label="最近检测" value={target.botAccount.qzoneSession?.checkedAt ? formatDateTime(target.botAccount.qzoneSession.checkedAt) : "未检测"} />
                      <p className="rounded-md border border-slate-200 bg-white px-2 py-1.5 md:col-span-4">检测结果：{target.botAccount.qzoneSession?.message ?? "尚未检测空间登录态可用性"}</p>
                    </>
                  )}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant={target.enabled ? "secondary" : "outline"} size="sm" onClick={() => onToggleTarget(target)}>
                    {target.enabled ? "启用中" : "已停用"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => onPatchTarget(target, { required: !target.required })}>
                    {target.required ? "改为可选" : "设为必需"}
                  </Button>
                  {isPersonalQqTarget ? null : (
                    <>
                      <Button variant="outline" size="sm" onClick={() => onPatchTarget(target, { qzoneRefreshMode: target.qzoneRefreshMode === "qr" ? "protocol" : "qr" })}>
                        切换登录模式
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => onCheckQZone(target.botAccount.id)}>
                        检测登录态
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => onRefreshQZone(target.botAccount.id, target.qzoneRefreshMode)}>
                        重新登录
                      </Button>
                      <Button variant="outline" size="sm" disabled={!target.botAccount.qzoneSession} onClick={() => onViewCookies(target.botAccount.id)}>
                        查看登录态
                      </Button>
                    </>
                  )}
                </div>
                <PublishTargetConfigEditor target={target} busy={busy} onSave={(patch) => onPatchTarget(target, patch)} />
                <BotPublishTemplateEditor
                  bot={{
                    id: target.botAccount.id,
                    platform: target.botAccount.platform,
                    publishTextTemplate: target.botAccount.publishTextTemplate,
                  }}
                  qzoneBots={bots.filter((bot) => bot.platform === "onebot")}
                  busy={busy}
                  onSave={(template) => onSaveTemplate(target.botAccount.id, template)}
                />
                </div>
              </details>
              );
            })
          )}
        </div>

        <div className="product-subsection mt-4 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">最近发布详情</p>
            <Button variant="outline" size="sm" onClick={onRefreshLogs}>
              <RotateCcwIcon data-icon="inline-start" />
              刷新日志
            </Button>
          </div>
          {attemptGroups.length === 0 ? (
            <p className="mt-2 text-sm font-bold text-slate-500">还没有发布记录。</p>
          ) : (
            <div className="mt-2 flex flex-col gap-2">
              {attemptGroups.map((group) => (
                <details key={group.post.id} className="product-row-card group overflow-hidden p-0 text-sm">
                  <summary className="flex cursor-pointer list-none flex-wrap items-start justify-between gap-3 p-3 [&::-webkit-details-marker]:hidden">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">稿件 #{group.post.displayId}</span>
                        <Badge className={`rounded-full shadow-none ${publishAttemptBadgeClass(group.primaryStatus)}`}>{statusLabels[group.primaryStatus] ?? group.primaryStatus}</Badge>
                        <span className="text-xs font-bold text-slate-500">{group.attempts.length} 个发布目标</span>
                        <span className="text-xs font-bold text-slate-500">最近 {formatDateTime(group.updatedAt)}</span>
                      </div>
                      <p className="mt-1 line-clamp-1 text-sm font-semibold text-slate-800">{group.post.text || "无正文"}</p>
                    </div>
                    <span className="rounded-md border border-slate-200 px-2 py-1 text-xs font-bold text-slate-500 group-open:bg-slate-100">详情</span>
                  </summary>
                  <div className="border-t border-slate-100 bg-slate-50/70 p-3">
                    <div className="grid gap-1 text-xs font-semibold text-slate-500 md:grid-cols-2">
                      <p>作者：{group.post.anonymous ? "匿名投稿" : group.post.author.displayName ?? `QQ ${group.post.author.qqUin}`}</p>
                      <p>稿件状态：{statusLabels[group.post.status] ?? group.post.status}</p>
                    </div>
                    <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{group.post.text || "无正文"}</p>
                    <div className="mt-3 flex flex-col gap-2">
                      {group.attempts.map((attempt) => (
                        <PublishAttemptDetail key={attempt.id} attempt={attempt} onRetry={onRetry} />
                      ))}
                    </div>
                  </div>
                </details>
              ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function PublishSetupGuide({ hasBots, hasTargets }: { hasBots: boolean; hasTargets: boolean }) {
  const steps = [
    {
      icon: BotIcon,
      title: "选择执行 Bot",
      detail: hasBots ? "选择已经接入 NapCat 的墙号机器人。" : "先到机器人页添加 Bot 并连接 NapCat。",
      done: hasBots,
    },
    {
      icon: ShieldCheckIcon,
      title: "创建发布目标",
      detail: "设置目标名称、必发策略和风控间隔。多个目标会按各自墙号排队发布。",
      done: hasTargets,
    },
    {
      icon: QrCodeIcon,
      title: "登录 QZone",
      detail: "优先使用扫码登录；协议获取登录态只在协议端支持时使用。登录后点击检测确认是否可用。",
      done: false,
    },
    {
      icon: CheckCircle2Icon,
      title: "观察发布日志",
      detail: "审核通过后发布日志会按稿件分组，展开可看每个目标的 HTTP 返回和错误。",
      done: false,
    },
  ];

  return (
    <details className="mt-4 rounded-md border border-rose-100 bg-rose-50/35">
      <summary className="flex cursor-pointer list-none flex-wrap items-start justify-between gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div>
          <p className="text-sm font-bold text-slate-950">从审核到发空间的配置顺序</p>
          <p className="mt-0.5 text-xs font-semibold leading-5 text-slate-500">首次配置发布目标时展开查看。</p>
        </div>
        <Badge className="rounded-full bg-white text-rose-700 ring-1 ring-rose-200 shadow-none">帮助</Badge>
      </summary>
      <div className="grid gap-2 border-t border-rose-100 p-3 md:grid-cols-4">
        {steps.map((step) => {
          const Icon = step.icon;
          return (
            <div key={step.title} className="rounded-md bg-white p-2 ring-1 ring-rose-100">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-950">
                <Icon className={`size-4 ${step.done ? "text-green-600" : "text-rose-500"}`} />
                {step.title}
              </div>
              <p className="mt-1 text-xs font-semibold leading-5 text-slate-500">{step.detail}</p>
            </div>
          );
        })}
      </div>
    </details>
  );
}

function PublishTargetConfigEditor({
  target,
  busy,
  onSave,
}: {
  target: PublishTargetItem;
  busy: boolean;
  onSave: (patch: PublishTargetPatch) => void;
}) {
  const [displayName, setDisplayName] = useState(target.displayName);
  const [enabled, setEnabled] = useState(target.enabled);
  const [required, setRequired] = useState(target.required);
  const [publishDelaySeconds, setPublishDelaySeconds] = useState(String(target.publishDelaySeconds));
  const [qzoneRefreshMode, setQzoneRefreshMode] = useState<"protocol" | "qr">(target.qzoneRefreshMode);

  useEffect(() => {
    setDisplayName(target.displayName);
    setEnabled(target.enabled);
    setRequired(target.required);
    setPublishDelaySeconds(String(target.publishDelaySeconds));
    setQzoneRefreshMode(target.qzoneRefreshMode);
  }, [target.displayName, target.enabled, target.required, target.publishDelaySeconds, target.qzoneRefreshMode]);

  const isPersonalQqTarget = target.botAccount.platform === "personal_qq" || target.type === "qq_channel_forum";
  const normalizedDelay = Math.max(Number(publishDelaySeconds || DEFAULT_PUBLISH_INTERVAL_SECONDS), 0);
  const normalizedName = displayName.trim();
  const changed = normalizedName !== target.displayName
    || enabled !== target.enabled
    || required !== target.required
    || normalizedDelay !== target.publishDelaySeconds
    || (!isPersonalQqTarget && qzoneRefreshMode !== target.qzoneRefreshMode);

  function saveConfig() {
    onSave({
      displayName: normalizedName,
      enabled,
      required,
      publishDelaySeconds: normalizedDelay,
      ...(isPersonalQqTarget ? {} : { qzoneRefreshMode }),
    });
  }

  return (
    <details className="mt-2 rounded-md border border-slate-200 bg-slate-50">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div>
          <p className="text-sm font-semibold text-slate-800">目标设置</p>
          <p className="mt-0.5 text-xs font-semibold text-slate-500">{isPersonalQqTarget ? "名称、启用状态、风控间隔和必发策略。QQ 频道机器人发布无需登录态。" : "名称、启用状态、风控间隔、登录方式。"}</p>
        </div>
        <Badge variant={changed ? "secondary" : "outline"}>{changed ? "有改动" : "设置"}</Badge>
      </summary>
      <div className="border-t border-slate-200 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold leading-5 text-slate-500">这些参数通常在首次配置后很少改动。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !changed || normalizedName.length === 0}
            onClick={saveConfig}
          >
            <SaveIcon data-icon="inline-start" />
            保存目标设置
          </Button>
        </div>
        <div className={`mt-3 grid gap-2 ${isPersonalQqTarget ? "md:grid-cols-[minmax(180px,1fr)_150px]" : "md:grid-cols-[minmax(180px,1fr)_150px_180px]"}`}>
          <Input className="bg-white" placeholder="发布目标名称" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
          <Input
            className="bg-white"
            inputMode="numeric"
            placeholder="风控间隔秒"
            value={publishDelaySeconds}
            onChange={(event) => setPublishDelaySeconds(event.target.value.replace(/\D/g, ""))}
          />
          {isPersonalQqTarget ? null : (
            <Select value={qzoneRefreshMode} onValueChange={(value) => setQzoneRefreshMode(value as "protocol" | "qr")}>
              <SelectTrigger className="h-10 w-full bg-white font-bold"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="protocol">协议自动获取登录态</SelectItem>
                <SelectItem value="qr">扫码登录刷新登录态</SelectItem>
              </SelectContent>
            </Select>
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-2 text-xs font-bold text-slate-600">
          <label className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-2">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            启用这个发布目标
          </label>
          <label className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-2">
            <input type="checkbox" checked={required} onChange={(event) => setRequired(event.target.checked)} />
            失败时阻塞稿件完成
          </label>
        </div>
      </div>
    </details>
  );
}

function PublishAttemptDetail({ attempt, onRetry }: { attempt: PublishAttemptItem; onRetry: (id: string) => void }) {
  const isPersonalQq = attempt.platform === "personal_qq" || attempt.publishTarget.botAccount.platform === "personal_qq";
  const botIdentity = isPersonalQq
    ? `频道 ${attempt.publishTarget.botAccount.reviewGroupId ?? "无"}`
    : `QQ ${attempt.publishTarget.botAccount.qqUin}`;
  return (
    <details className="rounded-md border border-slate-200 bg-white">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <Badge className={`rounded-full shadow-none ${publishAttemptBadgeClass(attempt.status)}`}>{statusLabels[attempt.status] ?? attempt.status}</Badge>
          <span className="font-semibold text-slate-700">{attempt.publishTarget.displayName}</span>
          <span className="text-xs font-bold text-slate-500">第 {attempt.attempt} 次</span>
          <span className="text-xs font-bold text-slate-500">更新 {formatDateTime(attempt.updatedAt)}</span>
        </div>
        {attempt.status === "failed" ? (
          <Button size="sm" variant="outline" onClick={(event) => {
            event.preventDefault();
            onRetry(attempt.id);
          }}>
            <RotateCcwIcon data-icon="inline-start" />
            重试
          </Button>
        ) : <span className="text-xs font-bold text-slate-400">日志</span>}
      </summary>
      <div className="border-t border-slate-100 p-3">
        <div className="grid gap-1 text-xs font-semibold text-slate-500 md:grid-cols-2">
          <p>目标：{attempt.publishTarget.displayName}</p>
          <p>Bot：{attempt.publishTarget.botAccount.displayName} · {botIdentity}</p>
          <p className="break-all md:col-span-2">{attempt.destinationLabel}：{attempt.destinationId || "未记录"}</p>
          {attempt.qzoneTid ? <p className="break-all md:col-span-2">{attempt.qzoneTidLabel}：{attempt.qzoneTid}</p> : null}
          {attempt.externalId ? <p className="break-all md:col-span-2">{attempt.externalIdLabel}：{attempt.externalId}</p> : null}
          {attempt.nextRunAt ? <p className="font-bold text-amber-700 md:col-span-2">下次执行：{formatDateTime(attempt.nextRunAt)}</p> : null}
        </div>
        {attempt.lastError ? <p className="mt-2 break-all rounded-md bg-red-50 px-2 py-1 text-xs font-bold text-red-700">{attempt.lastError}</p> : null}
        {attempt.verbose ? <PublishVerboseLog verbose={attempt.verbose} isPersonalQq={isPersonalQq} /> : null}
      </div>
    </details>
  );
}

function PublishVerboseLog({ verbose, isPersonalQq }: { verbose: NonNullable<PublishAttemptItem["verbose"]>; isPersonalQq?: boolean }) {
  const httpLogs = Array.isArray(verbose.http) ? verbose.http : [];

  return (
    <div className="mt-3 rounded-md border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="rounded-full bg-slate-100 text-slate-700 shadow-none">模式 {String(verbose.mode ?? "unknown")}</Badge>
        {isPersonalQq ? (
          <Badge className="rounded-full bg-violet-50 text-violet-700 shadow-none ring-1 ring-violet-200">QQ 频道论坛</Badge>
        ) : (
          <Badge className="rounded-full bg-blue-50 text-blue-700 shadow-none ring-1 ring-blue-200">登录态 {String(verbose.cookieStatus ?? "unknown")}</Badge>
        )}
        <span className="text-xs font-bold text-slate-500">
          {isPersonalQq ? `正文 ${typeof verbose.contentLength === "number" ? verbose.contentLength : 0} 字 · 图片 ${typeof verbose.imageCount === "number" ? verbose.imageCount : 0} 张` : `渲染图 ${formatBytes(verbose.renderedBytes)} · 图片 ${typeof verbose.imageCount === "number" ? verbose.imageCount : 0} 张`}
        </span>
        {verbose.publishedAt ? <span className="text-xs font-bold text-slate-500">发布 {formatDateTime(verbose.publishedAt)}</span> : null}
      </div>
      {verbose.note ? <p className="mt-2 text-xs font-semibold leading-5 text-amber-700">{verbose.note}</p> : null}
      <div className="mt-2 grid gap-2 text-xs font-semibold text-slate-500 md:grid-cols-2">
        {isPersonalQq ? (
          <>
            <p className="break-all">guild_id：{verbose.guildId ?? "未知"}</p>
            <p className="break-all">channel_id：{verbose.channelId ?? "未知"}</p>
            {verbose.feedId ? <p className="break-all md:col-span-2">feed_id：{verbose.feedId}</p> : null}
            {verbose.shareUrl ? <p className="break-all md:col-span-2">链接：{verbose.shareUrl}</p> : null}
          </>
        ) : (
          <>
            <p>QQ：{verbose.uin ?? "未知"}</p>
            <p className="break-all">Cookie 名称：{verbose.cookieNames?.length ? verbose.cookieNames.join(", ") : "无"}</p>
          </>
        )}
      </div>

      {httpLogs.length === 0 ? (
        <p className="mt-3 text-xs font-bold text-slate-500">这条记录没有 HTTP 明细。</p>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          {httpLogs.map((entry, index) => (
            <details key={`${entry.label}-${index}`} className="rounded-md border border-slate-200 bg-slate-50">
              <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
                <span className="font-bold text-slate-700">{entry.label}</span>
                <span className="text-xs font-bold text-slate-500">
                  {entry.response ? `HTTP ${entry.response.status}` : entry.error ? "请求失败" : "无响应"}{entry.durationMs ? ` · ${entry.durationMs}ms` : ""}
                </span>
              </summary>
              <div className="border-t border-slate-200 p-3">
                <p className="break-all text-xs font-bold text-slate-600">
                  {entry.request.method} {entry.request.url}
                </p>
                <LogBlock title="请求头" value={entry.request.headers} />
                {entry.request.body ? <LogBlock title="请求参数" value={entry.request.body} /> : null}
                {entry.response ? (
                  <>
                    <LogBlock title="响应头" value={entry.response.headers ?? {}} />
                    {entry.response.parsed ? <LogBlock title="解析结果" value={entry.response.parsed} /> : null}
                    <LogBlock title="响应体" value={entry.response.body} />
                  </>
                ) : null}
                {entry.error ? <p className="mt-2 break-all rounded-md bg-red-50 px-2 py-1 text-xs font-bold text-red-700">{entry.error}</p> : null}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

function LogBlock({ title, value }: { title: string; value: unknown }) {
  return (
    <div className="mt-2">
      <p className="text-[11px] font-bold text-slate-400">{title}</p>
      <pre className="mt-1 max-h-56 overflow-auto rounded-md border border-slate-200 bg-white p-2 text-[11px] leading-5 text-slate-700">{formatLogValue(value)}</pre>
    </div>
  );
}

/** 管理页里统一的折叠分区：标题 + 说明 + 可选角标 + 右侧箭头。 */
function ExpandableSection({
  title,
  description,
  badge,
  tone = "slate",
  defaultOpen = false,
  children,
}: {
  title: string;
  description?: string;
  badge?: string;
  tone?: "slate" | "violet" | "sky" | "amber";
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const toneClass = {
    slate: "bg-slate-100 text-slate-600",
    violet: "bg-violet-50 text-violet-700",
    sky: "bg-sky-50 text-sky-700",
    amber: "bg-amber-50 text-amber-700",
  }[tone];
  return (
    <section className="rounded-md border border-slate-200 bg-white">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-start justify-between gap-3 px-3 py-3 text-left"
      >
        <div>
          <p className="text-sm font-semibold text-slate-900">{title}</p>
          {description ? <p className="mt-1 text-xs leading-5 text-slate-500">{description}</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {badge ? <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${toneClass}`}>{badge}</span> : null}
          <ChevronDownIcon className={`size-4 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
        </div>
      </button>
      {open ? <div className="border-t border-slate-200 px-3 py-3">{children}</div> : null}
    </section>
  );
}

function SettingsSaveFooter({
  hint,
  className = "",
  children,
}: {
  hint?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-2 border-t border-slate-200 pt-3 sm:flex-row sm:items-center sm:justify-between ${className}`}>
      {hint ? <p className="text-xs leading-5 text-slate-500">{hint}</p> : <span aria-hidden="true" />}
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">{children}</div>
    </div>
  );
}

/** 设置页的安静分组：标题 + 一句说明 + 字段，用细线分隔而不是嵌套卡片。 */
function SettingsSection({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 border-t border-slate-200 pt-5 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
        {description ? <p className="mt-1 text-xs leading-5 text-slate-500">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function SettingsField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-2">
      <div>
        <p className="text-sm font-medium text-slate-900">{label}</p>
        {hint ? <p className="mt-1 text-xs leading-5 text-slate-500">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function ChoiceGroup<T extends string>({
  value,
  options,
  disabled,
  onChange,
}: {
  value: T;
  options: { value: T; label: string; hint: string }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`rounded-md border px-3 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
            value === option.value
              ? "border-sky-500 bg-sky-50 ring-1 ring-sky-200"
              : "border-slate-200 bg-white hover:border-slate-300"
          }`}
        >
          <p className="text-sm font-semibold text-slate-900">{option.label}</p>
          <p className="mt-0.5 text-xs leading-5 text-slate-500">{option.hint}</p>
        </button>
      ))}
    </div>
  );
}

function SettingsSwitchRow({
  title,
  description,
  checked,
  disabled,
  ariaLabel,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-3">
      <div>
        <p className="text-sm font-medium text-slate-900">{title}</p>
        <p className="mt-0.5 text-xs leading-5 text-slate-500">{description}</p>
      </div>
      <Switch checked={checked} disabled={disabled} aria-label={ariaLabel} onCheckedChange={onChange} className="mt-0.5 shrink-0" />
    </div>
  );
}

function PanelTitle({ icon: Icon, title, description, color, action }: { icon: LucideIcon; title: string; description: string; color: string; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <span className={`grid size-10 place-items-center rounded-md border ${color}`}>
          <Icon className="size-5" />
        </span>
        <div>
          <p className="text-base font-semibold text-slate-950">{title}</p>
          <p className="text-sm text-slate-600">{description}</p>
        </div>
      </div>
      {action}
    </div>
  );
}

function InfoPill({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white px-2 py-1.5">
      <p className="text-[11px] font-bold text-slate-400">{label}</p>
      <p className="mt-0.5 truncate text-xs font-bold text-slate-700">{value}</p>
    </div>
  );
}

function groupPublishAttempts(attempts: PublishAttemptItem[]) {
  const groups = new Map<string, { post: PublishAttemptItem["post"]; attempts: PublishAttemptItem[]; updatedAt: string; primaryStatus: string }>();
  for (const attempt of attempts) {
    const current = groups.get(attempt.post.id);
    if (!current) {
      groups.set(attempt.post.id, {
        post: attempt.post,
        attempts: [attempt],
        updatedAt: attempt.updatedAt,
        primaryStatus: attempt.status,
      });
      continue;
    }
    current.attempts.push(attempt);
    if (new Date(attempt.updatedAt).getTime() > new Date(current.updatedAt).getTime()) {
      current.updatedAt = attempt.updatedAt;
    }
    current.primaryStatus = summarizePublishAttemptStatus(current.attempts);
  }
  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      attempts: group.attempts.sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime()),
      primaryStatus: summarizePublishAttemptStatus(group.attempts),
    }))
    .sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime());
}

function summarizePublishAttemptStatus(attempts: PublishAttemptItem[]) {
  if (attempts.some((attempt) => attempt.status === "failed")) return "failed";
  if (attempts.some((attempt) => attempt.status === "running")) return "running";
  if (attempts.some((attempt) => attempt.status === "waiting_cookies")) return "waiting_cookies";
  if (attempts.some((attempt) => attempt.status === "queued")) return "queued";
  if (attempts.every((attempt) => attempt.status === "succeeded")) return "succeeded";
  if (attempts.every((attempt) => attempt.status === "skipped")) return "skipped";
  return attempts[0]?.status ?? "queued";
}

function toForm(selectedTenant: TenantSummary, metadata: TenantMetadata): TenantSettingsForm {
  return {
    tenantName: selectedTenant.name,
    slug: selectedTenant.slug,
    themeColor: selectedTenant.themeColor,
    brand: metadata.brand,
    banner: metadata.banner,
    logoUrl: metadata.logoUrl,
    pendingPostLimit: metadata.pendingPostLimit,
    publishRateLimitHourly: metadata.publishRateLimits.hourly,
    publishRateLimitDaily: metadata.publishRateLimits.daily,
    postRulesText: metadata.postRules.join("\n"),
    services: toCustomServiceEntryDrafts(metadata.services),
    imageCompressionEnabled: metadata.imageCompression.enabled,
    imageCompressionQuality: metadata.imageCompression.quality,
    imageCompressionMaxDimension: metadata.imageCompression.maxDimension,
    imageMaxSizeMb: metadata.imageMaxSizeMb,
    publishMode: metadata.publishMode,
    publishAccumulateMinImages: metadata.publishAccumulate.minImages,
    publishAccumulateMaxImages: metadata.publishAccumulate.maxImages,
    publishAccumulateStaleMinutes: metadata.publishAccumulate.staleMinutes,
    publishLlmSummaryEnabled: metadata.publishLlmSummaryEnabled,
    followedPostCommentNotifyEnabled: metadata.followedPostCommentNotifyEnabled,
    operateMode: metadata.operateMode ?? "bot",
    manualPublishTemplate: metadata.manualPublishTemplate ?? { customText: "", suffixText: "", includePostId: true, includeAuthorQq: false },
    manualWallQq: metadata.manualWallQq ?? "",
  };
}

function aiProviderToForm(provider: AiProviderEndpoint): AiProviderForm {
  return {
    id: provider.id,
    label: provider.label,
    provider: provider.provider,
    baseUrl: provider.baseUrl,
    model: provider.model,
    fallbackModels: provider.fallbackModels,
    keyIds: provider.keyIds,
  };
}

function emptyAiProviderForm(): AiProviderForm {
  return {
    id: `ep_${Math.random().toString(36).slice(2, 8)}`,
    label: "",
    provider: "openai_compatible",
    baseUrl: "",
    model: "",
    fallbackModels: [],
    keyIds: [],
  };
}

function aiSettingsToForm(settings: TenantAiSettings): AiSettingsForm {
  const providers = settings.providers?.length
    ? settings.providers
    : [{
      id: "default",
      label: "",
      provider: settings.provider,
      baseUrl: settings.baseUrl ?? "",
      model: settings.model ?? "",
      fallbackModels: [],
      keyIds: [],
    }];
  return {
    enabled: settings.enabled,
    mode: settings.mode,
    temperature: settings.temperature,
    timeoutSeconds: settings.timeoutSeconds,
    providers: providers.map(aiProviderToForm),
    apiKeys: (settings.apiKeys ?? []).map((key) => ({ id: key.id, label: key.label, value: "", masked: key.masked })),
    privatePostAiEnabled: Boolean(settings.rules.privatePostAiEnabled),
    aiReviewRules: {
      blockedPatterns: settings.rules.aiReviewRules?.blockedPatterns ?? [],
      allowedCategories: settings.rules.aiReviewRules?.allowedCategories ?? [],
      tone: settings.rules.aiReviewRules?.tone ?? "",
      strictPrivacy: settings.rules.aiReviewRules?.strictPrivacy ?? true,
      ruleBasedReview: settings.rules.aiReviewRules?.ruleBasedReview ?? false,
    },
    aiReviewMode: settings.rules.aiReviewMode ?? "off",
    aiReviewFeedbackEnabled: settings.rules.aiReviewFeedbackEnabled ?? true,
    aiReviewConcurrency: settings.rules.aiReviewConcurrency ?? 2,
    autoModeration: {
      enabled: settings.rules.autoModeration?.enabled ?? false,
      globalKillSwitch: settings.rules.autoModeration?.globalKillSwitch ?? false,
      autoApproveEnabled: settings.rules.autoModeration?.autoApproveEnabled ?? false,
      autoRejectEnabled: settings.rules.autoModeration?.autoRejectEnabled ?? false,
      minimumConfidence: settings.rules.autoModeration?.minimumConfidence ?? 0.98,
      autoApproveMinimumConfidence: settings.rules.autoModeration?.autoApproveMinimumConfidence ?? 0.98,
      autoRejectMinimumConfidence: settings.rules.autoModeration?.autoRejectMinimumConfidence ?? 0.99,
      delaySeconds: settings.rules.autoModeration?.delaySeconds ?? 60,
    },
    postTaggingEnabled: settings.rules.postTaggingEnabled ?? true,
    postTagMaintenanceEnabled: settings.rules.postTagMaintenanceEnabled ?? true,
    privatePostAggregateDelaySeconds: settings.rules.privatePostAggregateDelaySeconds ?? 8,
    postTriggerKeywordsText: (settings.rules.postTriggerKeywords ?? []).join("\n"),
    privatePostKeywordsText: Object.fromEntries(
      PRIVATE_POST_KEYWORD_FIELDS.map((field) => [field.key, (settings.rules.privatePostKeywords?.[field.key] ?? []).join("，")]),
    ) as Record<PrivatePostKeywordGroup, string>,
    privatePostPrompt: settings.rules.privatePostPrompt ?? "",
  };
}

function lines(value: string) {
  return value.split(/\r?\n|,/).map((item) => item.trim()).filter(Boolean);
}

/** 一行里用逗号/顿号/空白分隔多个关键词，去掉 # 前缀与超长词。 */
function privatePostKeywordLines(value: string): string[] {
  return value
    .split(/[,，、\s]+/)
    .map((item) => item.replace(/^[#＃]+/, "").trim().slice(0, 12))
    .filter(Boolean)
    .slice(0, 20);
}

function defaultOAuthClientForm(): OAuthClientForm {
  return {
    name: "",
    description: "",
    redirectUrisText: "",
    scopesText: "profile",
    enabled: true,
    pkceRequired: true,
  };
}

function oauthClientToForm(client: OAuthClientItem): OAuthClientForm {
  return {
    name: client.name,
    description: client.description ?? "",
    redirectUrisText: client.redirectUris.join("\n"),
    scopesText: client.scopes.join("\n"),
    enabled: client.enabled,
    pkceRequired: client.pkceRequired,
  };
}

function defaultBanForm(): BanForm {
  const endsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return {
    qqUin: "",
    comment: "",
    endsAt: toLocalDateTimeValue(endsAt),
  };
}

function defaultMemberForm(): MemberForm {
  return {
    qqUin: "",
    role: "submitter",
  };
}

function defaultBotForm(): BotForm {
  return {
    platform: "onebot",
    qqUin: "",
    appId: "",
    appSecret: "",
    displayName: "",
    reviewGroupId: "",
    privateForwardGroupId: "",
    guildId: "",
    channelId: "",
    createPublishTarget: true,
  };
}

function defaultPublishTargetForm(): PublishTargetForm {
  return {
    botAccountId: "",
    displayName: "",
    publishDelaySeconds: String(DEFAULT_PUBLISH_INTERVAL_SECONDS),
    required: true,
    qzoneRefreshMode: "protocol",
  };
}

function defaultPagination(): Pagination {
  return {
    page: 1,
    limit: 10,
    total: 0,
    pageCount: 1,
  };
}

function QqAvatar({ qqUin, name }: { qqUin: string; name: string }) {
  return (
    <img
      src={qqAvatarUrl(qqUin)}
      alt={name}
      className="size-10 shrink-0 rounded-full border border-slate-200 bg-slate-50 object-cover"
      loading="lazy"
      referrerPolicy="no-referrer"
    />
  );
}

function qqAvatarUrl(qqUin: string) {
  return `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(qqUin)}&s=100`;
}

function toLocalDateTimeValue(date: Date) {
  const offset = date.getTimezoneOffset();
  const local = new Date(date.getTime() - offset * 60 * 1000);
  return local.toISOString().slice(0, 16);
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatBanDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function buildOneBotConnectionUrl(bot: AdminBotAccount) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL("/onebot/v11/ws", `${protocol}//${window.location.host}`);
  url.searchParams.set("bot_id", bot.id);
  url.searchParams.set("token", bot.connectionToken);
  return url.toString();
}

function formatBytes(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "0 B";
  }
  if (value < 1024) {
    return `${value} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatLogValue(value: unknown) {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatBotEventAction(action: string) {
  const labels: Record<string, string> = {
    "bot_account.create": "添加机器人",
    "bot_account.delete": "删除机器人",
    "bot.register": "Bot 注册账号",
    "bot.membership.update": "Bot 更新授权",
    "bot.password.reset": "Bot 重置密码",
    "bot.review.approve": "群内通过",
    "bot.review.reject": "群内拒绝",
    "bot.qzone.cookies.refresh": "刷新空间登录态",
    "bot.qzone.cookies.auto_refresh": "自动刷新空间登录态",
    "bot.qzone.cookies.auto_refresh_failed": "自动刷新空间登录态失败",
    "publish_target.create": "创建发布目标",
    "publish_target.update": "更新发布目标",
    "publish_attempt.retry": "重试发布",
  };
  return labels[action] ?? action;
}

function publishAttemptBadgeClass(status: string) {
  const classes: Record<string, string> = {
    queued: "bg-blue-50 text-blue-700 ring-1 ring-blue-200",
    running: "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
    waiting_cookies: "bg-violet-50 text-violet-700 ring-1 ring-violet-200",
    succeeded: "bg-green-50 text-green-800 ring-1 ring-green-200",
    failed: "bg-red-50 text-red-700 ring-1 ring-red-200",
    skipped: "bg-slate-100 text-slate-600",
  };
  return classes[status] ?? "bg-slate-100 text-slate-600";
}

function sessionStatusLabel(status: string) {
  const labels: Record<string, string> = {
    unchecked: "未检测",
    available: "可用",
    invalid: "不可用",
    expired: "已过期",
  };
  return labels[status] ?? status;
}

function sessionStatusBadgeClass(status: string) {
  const classes: Record<string, string> = {
    unchecked: "bg-slate-100 text-slate-600",
    available: "bg-green-50 text-green-800 ring-1 ring-green-200",
    invalid: "bg-red-50 text-red-700 ring-1 ring-red-200",
    expired: "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
  };
  return classes[status] ?? "bg-slate-100 text-slate-600";
}
