import { useEffect, useMemo, useRef, useState } from "react";
import type { TenantSummary } from "@campux/domain";
import { toast } from "sonner";
import { api, createPostWithAttachments, CreatePostError } from "@/lib/api";
import { canAccess, defaultMetadata, navItems } from "@/lib/app-model";
import {
  canAcceptAttachmentSelection,
  runWhenSubmissionIdle,
} from "@/lib/attachment-upload-state";
import { readQueryInt, writeQueryParams } from "@/lib/url-query";
import { clearPostDraft, readLastDraftTenantId, readPostDraft, writeDraftMirrorSync, writePostDraft } from "@/lib/post-draft";
import { buildLoginPathWithReturnTo, readLoginReturnTo, readOAuthAuthorizeSearchFromReturnTo } from "@/lib/oauth-login-return";
import type { ActiveBan, AdminTab, AuthenticatedMe, CurrentMembership, MainTab, MeResponse, OAuthAuthorizeClientResponse, Pagination, PostItem, PostsTab, TenantMetadata } from "@/types/app";
import { usePendingAttachments } from "@/hooks/useUploadImages";
import { LoadingScreen } from "@/features/auth/LoadingScreen";
import { LoginScreen } from "@/features/auth/LoginScreen";
import { BannedScreen } from "@/features/auth/BannedScreen";
import { RequiredPasswordChangeScreen } from "@/features/auth/RequiredPasswordChangeScreen";
import { TenantSelectionScreen } from "@/features/auth/TenantSelectionScreen";
import { OAuthAuthorizeScreen } from "@/features/oauth/OAuthAuthorizeScreen";
import { OpsStandaloneScreen } from "@/features/ops/OpsStandaloneScreen";
import { OnboardingWizard } from "@/features/onboarding/OnboardingWizard";
import {
  AccountMergeDialog,
  AccountMergeDismissedHint,
  clearMergePromptDismissedLocally,
  confirmMergePromptDismissedLocally,
  isMergePromptDismissedLocally,
  isMergePromptDismissedMarkerKey,
  markMergePromptDismissedLocally,
} from "@/features/auth/AccountMergeDialog";
import { SetupWizard } from "@/features/onboarding/SetupWizard";
import { WallStatusScreen } from "@/features/onboarding/WallStatusScreen";
import { AppShell } from "@/features/shell/AppShell";
import { CampaignsPage } from "@/features/services/CampaignsPage";
import { CampaignDetailPage } from "@/features/services/CampaignDetailPage";

type AppRoute =
  | { kind: "tenant"; tab: MainTab; subTab?: AdminTab | PostsTab }
  | { kind: "login"; returnTo?: string }
  | { kind: "tenants" | "ops" }
  | { kind: "oauth"; search: string }
  | { kind: "campaigns"; filter?: string | undefined; keyword?: string | undefined }
  | { kind: "campaign-detail"; campaignId: string }
  | { kind: "broadcasts" }
  | { kind: "graduations" }
  | { kind: "heatboard" }
  | { kind: "about" }
  | { kind: "lingling" };

type SelectTenantResponse = {
  ok: true;
  currentTenant: TenantSummary;
  currentMembership: CurrentMembership | null;
  activeBan: ActiveBan | null;
  /** 服务端按新选的墙重算的合并提示标记（登录时可能还没选墙而给 false）。 */
  shouldPromptAccountMerge?: boolean;
};

const tabPaths: Record<MainTab, string> = {
  post: "/post",
  posts: "/posts",
  ai: "/ai",
  stats: "/stats",
  services: "/services",
  admin: "/admin",
};

const postsTabPaths: Record<PostsTab, string> = {
  mine: "/posts",
  review: "/posts/review",
  published: "/posts/published",
  feedback: "/posts/feedback",
  history: "/posts/history",
  pendingPublish: "/posts/pending-publish",
};

const adminTabPaths: Record<AdminTab, string> = {
  users: "/admin",
  bans: "/admin/bans",
  metadata: "/admin/metadata",
  bots: "/admin/bots",
  publish: "/admin/publish",
  pluginConfig: "/admin/plugin-config",
};

const mainTabTitles: Record<MainTab, string> = {
  post: "投稿",
  posts: "稿件",
  ai: "AI 图谱",
  stats: "统计",
  services: "服务",
  admin: "管理",
};

const postsTabTitles: Record<PostsTab, string> = {
  mine: "你的稿件",
  review: "审核稿件",
  published: "已发布",
  feedback: "意见",
  history: "那年今日",
  pendingPublish: "待发布",
};

const adminTabTitles: Record<AdminTab, string> = {
  users: "用户管理",
  bans: "封禁管理",
  metadata: "墙面设置",
  bots: "机器人管理",
  publish: "发布管理",
  pluginConfig: "插件",
};

/**
 * 回查服务端是否已经记下跳过：用于请求超时后判断到底该说「已保存」还是「没保存」。
 * 必须看显式的 dismissed——shouldPrompt 为 false 可能只是「本来就不需要提示」
 * （例如已绑邮箱、墙没过 manual），不代表跳过写成功了。
 */
async function isMergePromptDismissedOnServer() {
  try {
    const data = await api<{ dismissed?: boolean }>("/api/me/account-merge", {
      signal: AbortSignal.timeout(5_000),
    });
    return data.dismissed === true;
  } catch {
    return false;
  }
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [authContext, setAuthContext] = useState<{ managementHost: boolean; currentTenant: TenantSummary | null; deployMode: "single" | "multi" }>({ managementHost: false, currentTenant: null, deployMode: "multi" });
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [route, setRoute] = useState<AppRoute>(() => routeFromPath(window.location.pathname));
  const [activeTab, setActiveTabState] = useState<MainTab>(() => {
    const initialRoute = routeFromPath(window.location.pathname);
    if (initialRoute.kind === "tenant") return initialRoute.tab;
    if (initialRoute.kind === "campaigns" || initialRoute.kind === "campaign-detail" || initialRoute.kind === "broadcasts" || initialRoute.kind === "graduations" || initialRoute.kind === "about") return "services";
    return "post";
  });
  const [metadata, setMetadata] = useState<TenantMetadata>(defaultMetadata);
  const [oauthClientResponse, setOAuthClientResponse] = useState<OAuthAuthorizeClientResponse | null>(null);
  const [posts, setPosts] = useState<PostItem[]>([]);
  const [postsPagination, setPostsPagination] = useState<Pagination>(() => defaultPagination());
  const [postsPage, setPostsPageState] = useState(() => readQueryInt("page", 1, { min: 1 }));
  const [tenantDataLoading, setTenantDataLoading] = useState(false);
  const [postText, setPostText] = useState(() => {
    // 从本地存储同步回填最近一份草稿，避免刷新后先看到空表单再跳变。
    return readPostDraft(readLastDraftTenantId())?.text ?? "";
  });
  const [anonymous, setAnonymous] = useState(false);
  const [anonymousAvatar, setAnonymousAvatar] = useState<string>("");
  const [postBgColor, setPostBgColor] = useState<string>("");
  const [postTextColor, setPostTextColor] = useState<string>("");
  const [postFont, setPostFont] = useState<string>("");
  const [selectedPostTags, setSelectedPostTags] = useState<Array<{ name: string; color?: string }>>([]);
  const [topicQuery, setTopicQuery] = useState("");
  const [topicSuggestions, setTopicSuggestions] = useState<Array<{ id: string; name: string; color: string; postCount: number }>>([]);
  const [adminUserDetailTarget, setAdminUserDetailTarget] = useState<{ userId: string; nonce: number } | null>(null);
  // 账号合并引导：登录/刷新后按 /api/me 的标记弹出一次；关闭后本会话不再打扰。
  const [accountMergeOpen, setAccountMergeOpen] = useState(false);
  const [accountMergeHintOpen, setAccountMergeHintOpen] = useState(false);
  // 跳过记录的保存状态：等待/成功/失败三态，提示文案据此变化。
  const [accountMergeHintSaveState, setAccountMergeHintSaveState] = useState<"pending" | "saved" | "failed">("pending");
  const [accountMergeDismissed, setAccountMergeDismissed] = useState(false);
  const [locationKey, setLocationKey] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submissionBusyRef = useRef(false);
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topicTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { pending: pendingAttachments, add: addAttachments, remove: removeAttachment, validateBeforeUpload, markUploading, setProgress, markFailed, clearAll: clearAttachments } = usePendingAttachments({
    maxSizeMb: metadata.imageMaxSizeMb,
    compressionEnabled: metadata.imageCompression.enabled,
  });

  const hostTenant = authContext.currentTenant;
  // In single-wall deployments tenant mechanics are hidden: no ops-panel entry,
  // no wall switcher. The operator just uses their one wall like a normal admin.
  const singleMode = authContext.deployMode === "single";
  const showOpsUi = !singleMode;
  const selectedTenant = me?.authenticated ? me.currentTenant : (hostTenant ?? tenants[0]);
  const currentRole = me?.authenticated ? me.currentMembership?.role : undefined;
  const defaultPostsTab: PostsTab = currentRole && canAccess(currentRole, "reviewer") ? "review" : "mine";
  const documentTenantName = route.kind === "tenant" ? selectedTenant?.name : undefined;
  const activeLogoUrl = (me?.authenticated ? selectedTenant?.logoUrl : hostTenant?.logoUrl)?.trim() || "/logo.svg";
  const availableNavItems = useMemo(() => {
    const visibleNavItems = navItems.filter((item) => item.value !== "ai" || selectedTenant?.aiEnabled !== false);
    if (!currentRole) {
      return visibleNavItems.filter((item) => item.value !== "admin");
    }
    return visibleNavItems.filter((item) => canAccess(currentRole, item.minRole));
  }, [currentRole, selectedTenant?.aiEnabled]);

  async function refreshMe() {
    const data = await api<MeResponse>("/api/me");
    setMe(data);
  }

  // 登录/刷新后：服务端标记了「该提示绑定旧账号」就弹一次。
  // 依赖 me 的存在与标记；用户关掉后本会话不再弹（accountMergeDismissed）。
  // 弹窗前向服务端复核一次：另一个标签页刚点过「以后再说」时，本地 me 是旧快照，
  // 直接用它会再弹一次（复核走 /api/me/account-merge，它读的是实时会话状态）。
  useEffect(() => {
    if (!me?.authenticated) return;
    if (accountMergeDismissed) return;
    if (!me.shouldPromptAccountMerge) return;
    if (!me.currentTenant || !me.currentMembership) return;
    // 同一浏览器的另一个标签页刚点过「以后再说」时，先看本地标记，连请求都不发。
    if (isMergePromptDismissedLocally(me.user.id)) return;
    let cancelled = false;
    void (async () => {
      // 5 秒超时 + 一次重试：网络抖动不该把这次登录的提示整个吞掉。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const data = await api<{ shouldPrompt: boolean }>("/api/me/account-merge", {
            signal: AbortSignal.timeout(5_000),
          });
          if (!cancelled && data.shouldPrompt) setAccountMergeOpen(true);
          return;
        } catch {
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1_200));
        }
      }
      // 两次都失败：提示是可选的引导，宁可不打扰。
    })();
    return () => {
      cancelled = true;
    };
  }, [me, accountMergeDismissed]);

  // 换账号（登出后重新登录）时要重置本次会话的跳过标记，
  // 否则「保存跳过失败」的账号重新登录后仍会被压掉提示。
  const lastPromptUserIdRef = useRef<string | null>(null);
  const promptUserId = me?.authenticated ? me.user.id : null;
  useEffect(() => {
    if (lastPromptUserIdRef.current === promptUserId) return;
    lastPromptUserIdRef.current = promptUserId;
    setAccountMergeDismissed(false);
  }, [promptUserId]);

  // 另一个标签页点了「以后再说」：立刻收起本页可能还开着的合并弹窗。
  useEffect(() => {
    function handleStorage(event: StorageEvent) {
      if (!isMergePromptDismissedMarkerKey(event.key)) return;
      // 只认当前账号且仍有效的标记：别人账号跳过、或临时标记已过期，都不该影响本账号。
      if (!promptUserId) return;
      if (!isMergePromptDismissedLocally(promptUserId)) return;
      setAccountMergeDismissed(true);
      setAccountMergeOpen(false);
    }
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [promptUserId]);

  function dismissAccountMerge() {
    setAccountMergeOpen(false);
    setAccountMergeDismissed(true);
  }

  // 「以后再说」：持久化跳过（下次登录不再弹），并单独提示以后去哪里绑定。
  // 提示要立刻弹出，不能等在请求后面——请求卡住时用户就看不到入口了。
  // 写入失败也要给出入口提示——这次跳过仍在本会话生效，只是下次登录还会弹一次。
  async function skipAccountMergeForGood() {
    setAccountMergeOpen(false);
    setAccountMergeDismissed(true);
    const userId = me?.authenticated ? me.user.id : null;
    if (userId) markMergePromptDismissedLocally(userId);
    setAccountMergeHintSaveState("pending");
    setAccountMergeHintOpen(true);
    try {
      await api("/api/me/account-merge/dismiss", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
      });
      if (userId) confirmMergePromptDismissedLocally(userId);
      setAccountMergeHintSaveState("saved");
    } catch {
      // 超时/响应丢失时服务端可能已经写成功，先回查再决定要不要说「没保存」。
      const persisted = await isMergePromptDismissedOnServer();
      setAccountMergeHintSaveState(persisted ? "saved" : "failed");
      if (!persisted) {
        // 没确认存上就撤掉本地标记：否则下次登录会被这个标记压掉提示。
        if (userId) clearMergePromptDismissedLocally(userId);
        toast.warning("这次跳过的记录没能保存，下次登录可能还会提示一次。");
      }
    }
  }

  function navigate(nextRoute: AppRoute, mode: "push" | "replace" = "push") {
    const path = pathFromRoute(nextRoute);
    const currentPath = `${window.location.pathname}${window.location.search}`;
    if (currentPath !== path) {
      window.history[mode === "replace" ? "replaceState" : "pushState"](null, "", path);
    }
    setRoute(nextRoute);
    if (nextRoute.kind === "tenant") {
      setActiveTabState(nextRoute.tab);
    } else if (nextRoute.kind === "broadcasts" || nextRoute.kind === "graduations" || nextRoute.kind === "about" || nextRoute.kind === "heatboard" || nextRoute.kind === "lingling") {
      setActiveTabState("services");
    }
  }

  function setActiveTab(tab: MainTab) {
    navigate({ kind: "tenant", tab });
  }

  function setPostsSubTab(tab: PostsTab) {
    navigate({ kind: "tenant", tab: "posts", subTab: tab });
  }

  function setAdminSubTab(tab: AdminTab) {
    navigate({ kind: "tenant", tab: "admin", subTab: tab });
  }

  function openAdminUserDetail(userId: string) {
    const params = new URLSearchParams(window.location.pathname === "/admin" ? window.location.search : "");
    params.set("user", userId);
    const path = `/admin?${params}`;
    window.history.pushState(null, "", path);
    setRoute({ kind: "tenant", tab: "admin", subTab: "users" });
    setActiveTabState("admin");
    setAdminUserDetailTarget({ userId, nonce: Date.now() });
  }

  function consumeAdminUserDetailTarget() {
    setAdminUserDetailTarget(null);
  }

  function openPostDetailFromAdmin(post: { id: string; displayId: number; status: string }) {
    const params = new URLSearchParams({
      status: "all",
      review_q: String(post.displayId),
      post: post.id,
    });
    const path = `/posts/review?${params}`;
    window.history.pushState(null, "", path);
    setRoute({ kind: "tenant", tab: "posts", subTab: "review" });
    setActiveTabState("posts");
  }

  function setPostsPage(page: number) {
    setPostsPageState(page);
    if (window.location.pathname === "/posts" || window.location.pathname === "/posts/mine") {
      writeQueryParams({ page: page > 1 ? page : null });
    }
  }

  useEffect(() => {
    if (route.kind !== "oauth" || !me?.authenticated || !me.currentTenant || !me.currentMembership) {
      setOAuthClientResponse(null);
      return;
    }

    const searchParams = new URLSearchParams(route.search);
    const clientId = searchParams.get("client_id");
    if (!clientId) {
      setOAuthClientResponse(null);
      return;
    }

    let ignore = false;
    void api<OAuthAuthorizeClientResponse>(`/api/oauth/clients/${encodeURIComponent(clientId)}`)
      .then((data) => {
        if (!ignore) {
          setOAuthClientResponse(data);
        }
      })
      .catch((caught) => {
        if (!ignore) {
          setOAuthClientResponse(null);
          toast.error(caught instanceof Error ? caught.message : "无法读取 OAuth 应用信息");
        }
      });

    return () => {
      ignore = true;
    };
  }, [me, route]);

  async function loadTenantData(page = postsPage) {
    setTenantDataLoading(true);
    try {
      const [metadataData, postsData] = await Promise.all([
        api<TenantMetadata>("/api/tenant/metadata"),
        api<{ posts: PostItem[]; pagination: Pagination }>(`/api/posts/mine?page=${page}&limit=${postsPagination.limit}`),
      ]);
      setMetadata(metadataData);
      // 管理员可能删除了草稿里选中的颜色/字体预设：metadata 一到就清掉失效值，
      // 避免投稿时反复 400「请刷新页面后重试」而刷新又恢复同一个失效值。
      const validBgColors = new Set((metadataData.availableBgColors ?? []).map((preset) => preset.value));
      const validTextColors = new Set((metadataData.availableTextColors ?? []).map((preset) => preset.value));
      const validFonts = new Set(metadataData.availableFonts ?? []);
      setPostBgColor((current) => current && !validBgColors.has(current) ? "" : current);
      setPostTextColor((current) => current && !validTextColors.has(current) ? "" : current);
      setPostFont((current) => current && !validFonts.has(current) ? "" : current);
      setPosts(postsData.posts);
      setPostsPagination(postsData.pagination);
      setPostsPage(postsData.pagination.page);
    } finally {
      setTenantDataLoading(false);
    }
  }

  async function refreshTenantData(page = postsPage) {
    if (!me?.authenticated || !me.currentTenant || me.activeBan) {
      return;
    }

    await loadTenantData(page);
  }

  useEffect(() => {
    let ignore = false;
    async function boot() {
      try {
        // Probe first-run setup before anything else. On a fresh instance this
        // short-circuits to the SetupWizard and we skip the authed bootstrap.
        const setupStatus = await api<{ needsSetup: boolean }>("/api/setup/status").catch(() => ({ needsSetup: false }));
        if (!ignore) setNeedsSetup(setupStatus.needsSetup);
        if (setupStatus.needsSetup) {
          if (!ignore) setMe({ authenticated: false });
          return;
        }

        const [meData, tenantData] = await Promise.all([
          api<MeResponse>("/api/me"),
          api<{ tenants: TenantSummary[] }>("/api/tenants"),
          api<{ managementHost: boolean; currentTenant: TenantSummary | null; deployMode: "single" | "multi" }>("/api/auth/context").then((data) => {
            if (!ignore) setAuthContext(data);
            return data;
          }),
        ]);
        if (!ignore) {
          setMe(meData);
          setTenants(tenantData.tenants);
        }
      } catch (caught) {
        if (!ignore) {
          setError(caught instanceof Error ? caught.message : "暂时无法连接服务，请稍后再试");
          setMe({ authenticated: false });
        }
      }
    }

    void boot();
    return () => {
      ignore = true;
    };
  }, []);

  useEffect(() => {
    const syncRoute = () => {
      const nextRoute = routeFromPath(window.location.pathname);
      setRoute(nextRoute);
      setLocationKey((key) => key + 1);
      if (nextRoute.kind === "tenant") {
        setActiveTabState(nextRoute.tab);
      } else if (nextRoute.kind === "broadcasts" || nextRoute.kind === "graduations" || nextRoute.kind === "about" || nextRoute.kind === "lingling") {
        setActiveTabState("services");
      }
    };
    window.addEventListener("popstate", syncRoute);
    return () => window.removeEventListener("popstate", syncRoute);
  }, []);

  useEffect(() => {
    void refreshTenantData().catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取校园墙数据");
    });
  }, [me?.authenticated ? me.currentTenant?.id : null, me?.authenticated ? me.activeBan?.id : null]);

  useEffect(() => {
    if (!me?.authenticated || !me.currentTenant || me.activeBan) {
      return;
    }
    void refreshTenantData(postsPage).catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取稿件列表");
    });
  }, [postsPage]);

  // 草稿自动保存：正文/匿名/样式变化即写入浏览器本地数据库，按租户隔离。
  // 切墙或登出时清理，避免恢复出上一个校园墙的草稿。
  const draftTenantId = me?.authenticated && me.currentTenant ? me.currentTenant.id : null;
  const draftKeyRef = useRef(draftTenantId);
  useEffect(() => {
    if (draftTenantId === draftKeyRef.current) {
      return;
    }
    const previousTenantId = draftKeyRef.current;
    draftKeyRef.current = draftTenantId;
    if (previousTenantId) {
      void clearPostDraft(previousTenantId).catch(() => undefined);
    }
    const restored = readPostDraft(draftTenantId ?? "");
    if (!restored) {
      setPostText("");
      setAnonymous(false);
      setAnonymousAvatar("");
      setPostBgColor("");
      setPostTextColor("");
      setPostFont("");
      return;
    }
    setPostText(restored.text);
    setAnonymous(restored.anonymous);
    setAnonymousAvatar(restored.anonymousAvatar);
    setPostBgColor(restored.bgColor);
    setPostTextColor(restored.textColor);
    setPostFont(restored.font);
  }, [draftTenantId]);

  useEffect(() => {
    if (!draftTenantId) {
      return;
    }
    const state = { text: postText, anonymous, anonymousAvatar, bgColor: postBgColor, textColor: postTextColor, font: postFont };
    // 镜像随每次变化同步落盘，保证任何时候刷新都能回填。
    writeDraftMirrorSync(draftTenantId, state);
    // IndexedDB 提交去抖 250ms，避免每字一次事务。
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
    }
    draftSaveTimerRef.current = setTimeout(() => {
      draftSaveTimerRef.current = null;
      void writePostDraft(draftTenantId, state).catch(() => undefined);
    }, 250);
    const handleUnload = () => {
      // 关闭页面前取消未完成的提交：镜像已同步写入，正文不会丢。
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => window.removeEventListener("beforeunload", handleUnload);
  }, [draftTenantId, postText, anonymous, anonymousAvatar, postBgColor, postTextColor, postFont]);

  useEffect(() => {
    if (!me?.authenticated || !me.currentMembership) {
      return;
    }

    if (!availableNavItems.some((item) => item.value === activeTab)) {
      setActiveTab(availableNavItems[0]?.value ?? "post");
    }
  }, [activeTab, availableNavItems, me]);

  useEffect(() => {
    if (!me) {
      return;
    }

    if (!me.authenticated) {
      if (route.kind === "oauth") {
        const returnTo = `${window.location.pathname}${window.location.search}`;
        const path = buildLoginPathWithReturnTo(returnTo);
        window.history.replaceState(null, "", path);
        setRoute({ kind: "login", returnTo });
      } else if (route.kind !== "login") {
        navigate({ kind: "login" }, "replace");
      }
      return;
    }

    if (route.kind === "login") {
      const oauthSearch = readOAuthAuthorizeSearchFromRoute(route);
      if (oauthSearch !== null) {
        navigate({ kind: "oauth", search: oauthSearch }, "replace");
      } else {
        navigate(me.needsTenantSelection || !me.currentTenant ? { kind: "tenants" } : { kind: "tenant", tab: activeTab }, "replace");
      }
      return;
    }

    if (route.kind === "ops" && !canOpenOps(me)) {
      navigate(me.needsTenantSelection || !me.currentTenant ? { kind: "tenants" } : { kind: "tenant", tab: activeTab }, "replace");
      return;
    }

    if ((me.needsTenantSelection || !me.currentTenant || !me.currentMembership) && route.kind !== "tenants" && route.kind !== "ops" && route.kind !== "oauth") {
      navigate({ kind: "tenants" }, "replace");
      return;
    }

    if (route.kind === "tenant" && window.location.pathname !== pathFromRoute(route)) {
      navigate(route, "replace");
    }
  }, [me, route.kind, route.kind === "login" ? route.returnTo : undefined, route.kind === "tenant" ? route.tab : undefined, route.kind === "tenant" ? route.subTab : undefined]);

  useEffect(() => {
    document.title = buildDocumentTitle(route, documentTenantName, me?.authenticated ? me.user.systemRole : null);
  }, [route, documentTenantName, me]);

  useEffect(() => {
    setDocumentIcon(activeLogoUrl);
  }, [activeLogoUrl]);

  async function login(account: string, password: string): Promise<MeResponse> {
    setError("");
    const data = await api<MeResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ account, password }),
    });
    setMe(data);
    if (data.authenticated) {
      // 用已合并旧号的凭据登录：已解析到主账号，明确告知用户。
      if (data.mergedAccount) {
        toast.info(data.mergedAccount.message, { duration: 8000 });
      }
      if (data.user.passwordChangeRequired) {
        if (route.kind !== "login") {
          navigate({ kind: "login" }, "replace");
        }
        return data;
      }
      const oauthSearch = readOAuthAuthorizeSearchFromRoute(route);
      if (oauthSearch !== null) {
        navigate({ kind: "oauth", search: oauthSearch }, "replace");
        return data;
      }
      navigate(data.needsTenantSelection ? { kind: "tenants" } : { kind: "tenant", tab: activeTab });
    }
    return data;
  }

  function completeRegistration(data: MeResponse) {
    setMe(data);
    setError("");
    if (data.authenticated) {
      navigate(canOpenOps(data) ? { kind: "ops" } : data.needsTenantSelection ? { kind: "tenants" } : { kind: "tenant", tab: activeTab }, "replace");
    }
  }

  async function completeRequiredPasswordChange(newPassword: string) {
    setBusy(true);
    setError("");
    try {
      await api("/api/auth/password/required", {
        method: "POST",
        body: JSON.stringify({ newPassword }),
      });
      const data = await api<MeResponse>("/api/me");
      setMe(data);
      if (data.authenticated) {
        navigate(data.needsTenantSelection ? { kind: "tenants" } : { kind: "tenant", tab: activeTab }, "replace");
      }
      toast.success("密码已更新。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "修改密码失败");
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await api<{ ok: true }>("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    if (draftTenantId) {
      void clearPostDraft(draftTenantId).catch(() => undefined);
    }
    setMe({ authenticated: false });
    setPostText("");
    clearAttachments();
    setPosts([]);
    navigate({ kind: "login" }, "replace");
  }

  async function selectTenant(tenantId: string) {
    const data = await api<SelectTenantResponse>("/api/session/tenant", {
      method: "POST",
      body: JSON.stringify({ tenantId }),
    });
    setMetadata(defaultMetadata);
    setPosts([]);
    setPostsPagination(defaultPagination());
    setPostsPage(1);
    clearAttachments();
    setPostText("");
    setAnonymous(false);
    setAnonymousAvatar("");
    setMe((current) => current?.authenticated ? {
      ...current,
      currentTenant: data.currentTenant,
      currentMembership: data.currentMembership,
      activeBan: data.activeBan,
      needsTenantSelection: false,
      // 选墙后服务端按该墙重算了合并提示：覆盖登录时「未选墙→false」的旧值。
      shouldPromptAccountMerge: data.shouldPromptAccountMerge ?? false,
    } : current);
    if (route.kind === "oauth") {
      return;
    }
    navigate({ kind: "tenant", tab: activeTab });
    await loadTenantData(1);
  }

  function mutateSubmissionForm(mutation: () => void): boolean {
    return runWhenSubmissionIdle(submissionBusyRef.current, mutation);
  }

  async function handleUploadFiles(files: ArrayLike<File> | null) {
    if (!canAcceptAttachmentSelection(submissionBusyRef.current, files?.length ?? 0)) {
      return;
    }
    addAttachments(files);
  }

  function handleRemoveAttachment(attachmentId: string) {
    mutateSubmissionForm(() => removeAttachment(attachmentId));
  }

  useEffect(() => {
    if (!metadata.enableHeatBoard) {
      setTopicSuggestions([]);
      return;
    }
    if (topicTimerRef.current) clearTimeout(topicTimerRef.current);
    topicTimerRef.current = setTimeout(async () => {
      const q = topicQuery.trim();
      try {
        const data = await api<{ tags: Array<{ id: string; name: string; color: string; postCount: number }> }>(`/api/post-tags/search?${new URLSearchParams(q ? { q } : {})}`);
        setTopicSuggestions(data.tags);
      } catch {
        setTopicSuggestions([]);
      }
    }, 180);
    return () => { if (topicTimerRef.current) clearTimeout(topicTimerRef.current); };
  }, [metadata.enableHeatBoard, topicQuery]);

  async function addTopicName(name: string) {
    const q = name.trim().replace(/^#+/, "");
    if (!q) return;
    setSelectedPostTags((current) => current.some((tag) => tag.name === q) ? current : current.length >= 5 ? current : [...current, { name: q }]);
  }

  async function submitPost() {
    if (submissionBusyRef.current) {
      return;
    }
    if (pendingAttachments.some((p) => p.status === "converting")) {
      toast.error("请等待视频转换完成后再投稿");
      return;
    }
    if (!validateBeforeUpload()) {
      return;
    }
    if (pendingAttachments.some((p) => p.status === "failed")) {
      toast.error("请移除上传失败的附件后再投稿");
      return;
    }
    if (postText.trim().length === 0) {
      toast.error("正文不能为空");
      return;
    }
    const submissionAttachments = [...pendingAttachments];
    const submissionAttachmentIds = new Set(submissionAttachments.map((attachment) => attachment.id));
    submissionBusyRef.current = true;
    setBusy(true);
    markUploading(submissionAttachmentIds);
    try {
      // Local image files only; claimed remote GIFs are sent separately.
      const files = submissionAttachments
        .filter((p) => !p.remoteGifUrl)
        .map((p) => p.file);
      const remoteGifClaims = submissionAttachments
        .filter((p) => p.remoteGifUrl)
        .map((p) => ({ url: p.remoteGifUrl!, proof: p.remoteGifProof ?? "" }));
      const attachmentOrder = submissionAttachments.map((p) => (
        p.remoteGifUrl ? "remote" as const : "local" as const
      ));
      await createPostWithAttachments(
        postText,
        anonymous,
        files,
        (totalPercent) => {
          setProgress(totalPercent);
        },
        remoteGifClaims.length > 0 ? remoteGifClaims : undefined,
        attachmentOrder,
        postBgColor || undefined,
        postTextColor || undefined,
        postFont || undefined,
        anonymousAvatar || undefined,
        selectedPostTags.map((tag) => tag.name),
      );
      clearAttachments(submissionAttachmentIds);
      // 取消尚未落盘的 IndexedDB 提交，避免提交后 250ms 内又把旧草稿写回去。
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
      setPostText("");
      setAnonymous(false);
      setAnonymousAvatar("");
      setPostBgColor("");
      setPostTextColor("");
      setPostFont("");
      if (draftTenantId) {
        void clearPostDraft(draftTenantId).catch(() => undefined);
      }
      toast.success("投稿已提交，等待审核。");
      const data = await api<{ posts: PostItem[]; pagination: Pagination }>("/api/posts/mine?page=1&limit=10");
      setPosts(data.posts);
      setPostsPagination(data.pagination);
      setPostsPage(1);
      setActiveTab("posts");
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "投稿失败";
      if (caught instanceof CreatePostError) {
        markFailed(
          caught.fileIndex,
          caught.remoteGifIndexes,
          message,
          submissionAttachments,
        );
      } else {
        markFailed(undefined, undefined, message, submissionAttachments);
      }
      toast.error(message);
    } finally {
      submissionBusyRef.current = false;
      setBusy(false);
    }
  }

  if (!me) {
    return <LoadingScreen />;
  }

  if (needsSetup) {
    return (
      <SetupWizard
        onComplete={(data, mode) => {
          setNeedsSetup(false);
          setAuthContext((current) => ({ ...current, deployMode: mode }));
          setMe(data);
          if (data.authenticated) {
            navigate(canOpenOps(data) && mode === "multi" ? { kind: "ops" } : data.needsTenantSelection ? { kind: "tenants" } : { kind: "tenant", tab: "post" }, "replace");
          }
        }}
      />
    );
  }

  if (!me.authenticated) {
    return <LoginScreen hostTenant={hostTenant ?? undefined} logoUrl={activeLogoUrl} error={error} managementHost={authContext.managementHost} onLogin={login} onRegistered={completeRegistration} />;
  }

  if (me.user.passwordChangeRequired) {
    return <RequiredPasswordChangeScreen busy={busy} error={error} onChangePassword={completeRequiredPasswordChange} onLogout={logout} />;
  }

  if (me.currentTenant && me.currentMembership && me.activeBan) {
    return <BannedScreen ban={me.activeBan} me={me} selectedTenant={me.currentTenant} onLogout={logout} />;
  }

  if (route.kind === "tenants") {
    if (canOpenOps(me)) {
      return <TenantSelectionScreen me={me} onSelectTenant={selectTenant} onOpenOps={() => navigate({ kind: "ops" })} onLogout={logout} />;
    }

    return <TenantSelectionScreen me={me} onSelectTenant={selectTenant} onLogout={logout} />;
  }

  if (canOpenOps(me) && (route.kind === "ops" || me.memberships.length === 0)) {
    if (me.memberships.length > 0) {
      return <OpsStandaloneScreen me={me} multiTenant={!singleMode} onBackToTenants={() => navigate({ kind: "tenants" })} onTenantCreated={refreshMe} onEnterTenant={selectTenant} onLogout={logout} />;
    }

    return <OpsStandaloneScreen me={me} multiTenant={!singleMode} onTenantCreated={refreshMe} onEnterTenant={selectTenant} onLogout={logout} />;
  }

  if (me.needsTenantSelection || !me.currentTenant || !me.currentMembership) {
    if (canOpenOps(me)) {
      return <TenantSelectionScreen me={me} onSelectTenant={selectTenant} onOpenOps={() => navigate({ kind: "ops" })} onLogout={logout} />;
    }

    return (
      <TenantSelectionScreen
        me={me}
        onSelectTenant={selectTenant}
        onLogout={logout}
      />
    );
  }

  if (route.kind === "oauth") {
    return (
      <OAuthAuthorizeScreen
        me={me as AuthenticatedMe & { currentTenant: NonNullable<AuthenticatedMe["currentTenant"]>; currentMembership: NonNullable<AuthenticatedMe["currentMembership"]> }}
        search={route.search}
        clientResponse={oauthClientResponse}
        onLogout={logout}
        onRequireTenantSelection={() => navigate({ kind: "tenants" })}
      />
    );
  }

  // Archived walls are dormant: show a notice instead of the workspace.
  if (me.currentTenant.status === "archived") {
    return (
      <WallStatusScreen
        variant="archived"
        wallName={me.currentTenant.name}
        onBackToTenants={me.memberships.length > 1 || (showOpsUi && canOpenOps(me)) ? () => navigate({ kind: "tenants" }) : undefined}
        onLogout={logout}
      />
    );
  }

  // A wall is only operable once its bot has connected at least once. Until then
  // route the operating admin through the guided setup wizard; other members see
  // a short pending notice.
  if (!me.currentTenant.ready) {
    if (me.currentMembership.role === "admin") {
      return (
        <OnboardingWizard
          tenant={me.currentTenant}
          operatorName={me.user.displayName}
          onRefreshMe={refreshMe}
          onEnterWorkspace={() => setActiveTab("post")}
          onBackToTenants={me.memberships.length > 1 || (showOpsUi && canOpenOps(me)) ? () => navigate({ kind: "tenants" }) : undefined}
          onLogout={logout}
        />
      );
    }
    return (
      <WallStatusScreen
        variant="pending"
        wallName={me.currentTenant.name}
        onBackToTenants={me.memberships.length > 1 || (showOpsUi && canOpenOps(me)) ? () => navigate({ kind: "tenants" }) : undefined}
        onLogout={logout}
      />
    );
  }

  return (
    <>
      <AppShell
        onMergePromptSkipped={() => {
          setAccountMergeDismissed(true);
          setAccountMergeOpen(false);
        }}
        activeTab={activeTab}
      adminTab={route.kind === "tenant" && route.tab === "admin" ? (route.subTab as AdminTab | undefined) ?? "users" : "users"}
      me={me as AuthenticatedMe & { currentTenant: NonNullable<AuthenticatedMe["currentTenant"]>; currentMembership: NonNullable<AuthenticatedMe["currentMembership"]> }}
      navItems={availableNavItems}
      metadata={metadata}
      posts={posts}
      busy={busy}
      dataLoading={tenantDataLoading}
      postText={postText}
      postBgColor={postBgColor}
      postTextColor={postTextColor}
      postFont={postFont}
      postsTab={route.kind === "tenant" && route.tab === "posts" ? (route.subTab as PostsTab | undefined) ?? defaultPostsTab : defaultPostsTab}
      postsPagination={postsPagination}
      anonymous={anonymous}
      anonymousAvatar={anonymousAvatar}
      pendingAttachments={pendingAttachments}
      topicQuery={topicQuery}
      topicSuggestions={topicSuggestions}
      selectedPostTags={selectedPostTags}
      onTopicQueryChange={setTopicQuery}
      onTopicAdd={(name: string) => setSelectedPostTags((current) => current.some((tag) => tag.name === name) ? current : current.length >= 5 ? current : [...current, { name }])}
      onTopicClearAll={() => setSelectedPostTags([])}
      onTopicRemove={(name: string) => setSelectedPostTags((current) => current.filter((tag) => tag.name !== name))}
      onActiveTabChange={setActiveTab}
      onAdminTabChange={setAdminSubTab}
      onAnonymousChange={(value) => mutateSubmissionForm(() => setAnonymous(value))}
      onAnonymousAvatarChange={(value) => mutateSubmissionForm(() => setAnonymousAvatar(value))}
      onBgColorChange={(value) => mutateSubmissionForm(() => setPostBgColor(value))}
      onTextColorChange={(value) => mutateSubmissionForm(() => setPostTextColor(value))}
      onFontChange={(value) => mutateSubmissionForm(() => setPostFont(value))}
      onFilesSelected={handleUploadFiles}
      onLogout={logout}
      onOpenOps={showOpsUi && canOpenOps(me) ? () => navigate({ kind: "ops" }) : undefined}
      onSelectTenant={selectTenant}
      onPostTextChange={(value) => mutateSubmissionForm(() => setPostText(value))}
      onPostsTabChange={setPostsSubTab}
      onRefreshMe={refreshMe}
      adminUserDetailTarget={adminUserDetailTarget}
      onOpenAdminUserDetail={openAdminUserDetail}
      onAdminUserDetailTargetConsumed={consumeAdminUserDetailTarget}
      onOpenPostDetailFromAdmin={openPostDetailFromAdmin}
      onPostsPageChange={setPostsPage}
      onRefreshTenantData={() => refreshTenantData(postsPage)}
      onRemoveAttachment={handleRemoveAttachment}
      onSubmitPost={submitPost}
      />
      {/* 切换运营模式后首次登录：提示把之前的网页账号绑过来（可跳过，服务页仍可操作）。 */}
      <AccountMergeDialog
        open={accountMergeOpen}
        currentQqUin={me.user.qqUin}
        onClose={() => dismissAccountMerge()}
        onSkip={() => void skipAccountMergeForGood()}
        onMerged={async () => {
          // 合并会把旧号稿件迁到当前账号，因此「我的稿件」列表必须一起刷新。
          await refreshMe();
          await refreshTenantData(postsPage);
        }}
      />
      {/* 「以后再说」之后的单独提示：明确告知以后的绑定入口。 */}
      <AccountMergeDismissedHint
        // 两个弹窗互斥：从入口重新打开合并弹窗时，不再叠一个提示在上面。
        open={accountMergeHintOpen && !accountMergeOpen}
        saveState={accountMergeHintSaveState}
        onClose={() => setAccountMergeHintOpen(false)}
      />
    </>
  );
}

function readOAuthAuthorizeSearchFromRoute(route: AppRoute) {
  return route.kind === "login" ? readOAuthAuthorizeSearchFromReturnTo(route.returnTo) : null;
}

function defaultPagination(): Pagination {
  return {
    page: 1,
    limit: 10,
    total: 0,
    pageCount: 1,
  };
}

function canOpenOps(me: AuthenticatedMe) {
  return me.user.systemRole === "system_operator" || me.user.systemRole === "operations_admin";
}

function routeFromPath(pathname: string): AppRoute {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (normalized === "/login") {
    const returnTo = readLoginReturnTo(window.location.search);
    return returnTo ? { kind: "login", returnTo } : { kind: "login" };
  }
  if (normalized === "/tenants") {
    return { kind: "tenants" };
  }
  if (normalized === "/ops") {
    return { kind: "ops" };
  }
  if (normalized === "/oauth/authorize") {
    return { kind: "oauth", search: window.location.search };
  }
  if (normalized.startsWith("/services/campaigns")) {
    const suffix = normalized.slice("/services/campaigns".length);
    const detailMatch = /^\/([^/?#]+)$/.exec(suffix);
    if (detailMatch) {
      return { kind: "campaign-detail", campaignId: decodeURIComponent(detailMatch[1] as string) };
    }
    const params = new URLSearchParams(window.location.search);
    const filter = params.get("filter") ?? undefined;
    const keyword = params.get("q") ?? undefined;
    return filter || keyword
      ? { kind: "campaigns", filter, keyword }
      : { kind: "campaigns" };
  }
  if (normalized === "/services/broadcasts") {
    return { kind: "broadcasts" };
  }
  if (normalized === "/services/graduations") {
    return { kind: "graduations" };
  }
  if (normalized === "/services/heatboard") {
    return { kind: "heatboard" };
  }
  if (normalized === "/services/about") {
    return { kind: "about" };
  }
  if (normalized === "/services/lingling") {
    return { kind: "lingling" };
  }

  // Note: "/posts" (the bare posts path) intentionally resolves without an
  // explicit subTab so the default tab can be role-aware (reviewers land on the
  // review tab). Only the explicit "/posts/review" deep link forces a subTab.
  const matchedPostsTab = (Object.entries(postsTabPaths) as Array<[PostsTab, string]>).find(([tab, path]) => path === normalized && tab !== "mine")?.[0];
  if (matchedPostsTab) {
    return { kind: "tenant", tab: "posts", subTab: matchedPostsTab };
  }

  const matchedAdminTab = (Object.entries(adminTabPaths) as Array<[AdminTab, string]>).find(([, path]) => path === normalized)?.[0];
  if (matchedAdminTab) {
    return { kind: "tenant", tab: "admin", subTab: matchedAdminTab };
  }

  if (normalized === "/posts/mine") {
    return { kind: "tenant", tab: "posts", subTab: "mine" };
  }
  if (normalized === "/admin/users") {
    return { kind: "tenant", tab: "admin", subTab: "users" };
  }
  if (normalized === "/admin/review") {
    return { kind: "tenant", tab: "posts", subTab: "review" };
  }

  const matchedTab = (Object.entries(tabPaths) as Array<[MainTab, string]>).find(([, path]) => path === normalized)?.[0];
  return {
    kind: "tenant",
    tab: matchedTab ?? "post",
  };
}

function pathFromRoute(route: AppRoute) {
  if (route.kind === "tenant") {
    if (route.tab === "posts" && route.subTab) {
      return postsTabPaths[route.subTab as PostsTab] ?? tabPaths.posts;
    }
    if (route.tab === "admin" && route.subTab) {
      return adminTabPaths[route.subTab as AdminTab] ?? tabPaths.admin;
    }
    return tabPaths[route.tab];
  }
  if (route.kind === "oauth") {
    return `/oauth/authorize${route.search}`;
  }
  if (route.kind === "campaigns") {
    const params = new URLSearchParams();
    if (route.filter) params.set("filter", route.filter);
    if (route.keyword) params.set("q", route.keyword);
    const qs = params.toString();
    return `/services/campaigns${qs ? `?${qs}` : ""}`;
  }
  if (route.kind === "campaign-detail") {
    return `/services/campaigns/${encodeURIComponent(route.campaignId)}`;
  }
  if (route.kind === "broadcasts") {
    return "/services/broadcasts";
  }
  if (route.kind === "graduations") {
    return "/services/graduations";
  }
  if (route.kind === "heatboard") {
    return "/services/heatboard";
  }
  if (route.kind === "about") {
    return "/services/about";
  }
  if (route.kind === "lingling") {
    return "/services/lingling";
  }
  if (route.kind === "login") {
    return route.returnTo ? buildLoginPathWithReturnTo(route.returnTo) : "/login";
  }
  return `/${route.kind}`;
}

function buildDocumentTitle(route: AppRoute, tenantName?: string, systemRole?: AuthenticatedMe["user"]["systemRole"] | null) {
  const pageTitle = pageTitleFromRoute(route, systemRole);
  const titleParts = route.kind === "tenant" ? [pageTitle, tenantName, "Campux"] : [pageTitle, "Campux"];
  return titleParts.filter(Boolean).join(" - ");
}

function pageTitleFromRoute(route: AppRoute, systemRole?: AuthenticatedMe["user"]["systemRole"] | null) {
  if (route.kind === "login") {
    return "登录";
  }
  if (route.kind === "tenants") {
    return "选择校园墙";
  }
  if (route.kind === "ops") {
    return systemRole === "operations_admin" ? "运营管理" : "运维面板";
  }
  if (route.kind === "oauth") {
    return "OAuth 授权";
  }
  if (route.kind === "broadcasts") {
    return "广播通知";
  }
  if (route.kind === "graduations") {
    return "毕业生去向";
  }
  if (route.kind === "about") {
    return "关于";
  }
  if (route.kind === "lingling") {
    return "吉祥萌宠";
  }
  if (route.kind !== "tenant") {
    return "Campux";
  }
  if (route.tab === "posts" && route.subTab) {
    return postsTabTitles[route.subTab as PostsTab] ?? mainTabTitles.posts;
  }
  if (route.tab === "admin" && route.subTab) {
    return adminTabTitles[route.subTab as AdminTab] ?? mainTabTitles.admin;
  }
  return mainTabTitles[route.tab];
}

function setDocumentIcon(href: string) {
  const selectors = ['link[rel="icon"]', 'link[rel="apple-touch-icon"]'];
  for (const selector of selectors) {
    let link = document.head.querySelector<HTMLLinkElement>(selector);
    if (!link) {
      link = document.createElement("link");
      link.rel = selector.includes("apple") ? "apple-touch-icon" : "icon";
      if (link.rel === "icon") {
        link.type = "image/svg+xml";
      }
      document.head.appendChild(link);
    }
    link.href = href;
  }
}
