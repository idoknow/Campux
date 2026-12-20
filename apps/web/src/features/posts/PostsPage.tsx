import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { postCardBgStyle, postCardSurfaceStyle, postCardTextColor } from "./post-card-colors";
import type { LucideIcon } from "lucide-react";
import {
  AlertCircleIcon,
  BellIcon,
  BellRingIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  ExternalLinkIcon,
  FileTextIcon,
  HashIcon,
  HeartIcon,
  ImageIcon,
  LoaderIcon,
  MessageCircleIcon,
  ChevronDownIcon,
  RotateCcwIcon,
  SearchIcon,
  Share2Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
  PlusIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { GraduationItem } from "@/features/graduation/GraduationReview";
import { GraduationCapIcon } from "lucide-react";
import { GraduationPendingReview, GraduationRejectDialog, useGraduationReviewQueue } from "@/features/graduation/GraduationReview";
import { TodayInHistoryPanel } from "./TodayInHistoryPanel";
import { CommentsPanel } from "./CommentsPanel";
import { ImageLightboxContext, QZoneCommentImages, type PostImage } from "./qzone-comment-images";
import { api } from "@/lib/api";
import { renderMarkdown } from "@/lib/markdown";
import { statusBadge } from "@/features/services/campaign-types";
import type { Campaign } from "@/features/services/campaign-types";
import type { AssignedPostTag, AutoModerationTrace, FeedbackItem, FeedbackMessageItem, Pagination, PendingPublishContext, PendingPublishItem, PluginColorPreset, PostItem, PostTag, PostsTab, PostTimelineEntry, PublishedFeedItem, ReviewPostItem, TenantRole } from "@/types/app";
import { canAccess, statusLabels } from "@/lib/app-model";
import { readListPreferences, writeListPreferences } from "@/lib/list-preferences";
import { hasAnyQueryParam, readQueryInt, readQueryParam, writeQueryParams } from "@/lib/url-query";
import { EmptyCard, LoadingBlock, PaginationControls } from "@/components/app/utility";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

type RenderPreviewState = {
  open: boolean;
  loading: boolean;
  error: string;
  url: string;
  title: string;
};

type RejectDialogState = {
  open: boolean;
  postId: string;
  displayId: number | null;
  reason: string;
};

type RecallConfirmState =
  | {
      open: false;
      mode: null;
      post: null;
    }
  | {
      open: true;
      mode: "request";
      post: PostItem;
    }
  | {
      open: true;
      mode: "approve" | "reject" | "admin" | "admin-silent";
      post: ReviewPostItem;
    };

type ImagePreviewState = {
  open: boolean;
  images: PostImage[];
  index: number;
  title: string;
};

// 让深层嵌套的评论配图也能复用顶层看图浮窗，避免逐层透传回调
const MarkdownContext = createContext(false);

const postCardPalettes = [
  "border-slate-200 bg-white",
  "border-slate-200 bg-white",
  "border-slate-200 bg-white",
  "border-slate-200 bg-white",
];
const defaultPostCardPalette = "border-slate-200 bg-white";

// 多彩投稿预设由 AppShell 从 metadata 注入，卡片组件通过 context 取用。
type PostColorPresets = {
  bgColorPresets: readonly PluginColorPreset[];
  textColorPresets: readonly PluginColorPreset[];
};

const PostColorPresetsContext = createContext<PostColorPresets>({
  bgColorPresets: [],
  textColorPresets: [],
});

export function PostColorPresetsProvider({
  bgColorPresets,
  textColorPresets,
  children,
}: {
  bgColorPresets: readonly PluginColorPreset[];
  textColorPresets: readonly PluginColorPreset[];
  children: ReactNode;
}) {
  const value = useMemo(() => ({ bgColorPresets, textColorPresets }), [bgColorPresets, textColorPresets]);
  return <PostColorPresetsContext.Provider value={value}>{children}</PostColorPresetsContext.Provider>;
}

// ── 颜色解析由 ./post-card-colors 提供（与 packages/render 共用 @campux/domain） ──

const statusStyles: Record<string, string> = {
  pending_approval: "bg-amber-100 text-amber-900 ring-1 ring-amber-300",
  approved: "bg-green-100 text-green-900 ring-1 ring-green-300",
  rejected: "bg-red-100 text-red-800 ring-1 ring-red-300",
  cancelled: "bg-zinc-100 text-zinc-700 ring-1 ring-zinc-300",
  publishing: "bg-blue-100 text-blue-900 ring-1 ring-blue-300",
  waiting_batch: "bg-cyan-100 text-cyan-900 ring-1 ring-cyan-300",
  partially_failed: "bg-orange-100 text-orange-900 ring-1 ring-orange-300",
  failed: "bg-red-100 text-red-800 ring-1 ring-red-300",
  waiting_cookies: "bg-amber-100 text-amber-900 ring-1 ring-amber-300",
  published: "bg-emerald-100 text-emerald-900 ring-1 ring-emerald-400",
  pending_recall: "bg-violet-100 text-violet-900 ring-1 ring-violet-300",
  recalled: "bg-zinc-200 text-zinc-700 ring-1 ring-zinc-300",
};

const statusDotStyles: Record<string, string> = {
  pending_approval: "bg-amber-500",
  approved: "bg-green-500",
  rejected: "bg-red-500",
  cancelled: "bg-zinc-400",
  publishing: "bg-blue-500 animate-pulse",
  waiting_batch: "bg-cyan-500",
  partially_failed: "bg-orange-500",
  failed: "bg-red-500",
  waiting_cookies: "bg-amber-500 animate-pulse",
  published: "bg-emerald-500",
  pending_recall: "bg-violet-500 animate-pulse",
  recalled: "bg-zinc-400",
};

// 批量收集中的稿件后端复用 publishing 状态，前端派生为"等待批次"以区别于真正发布中。
const WAITING_BATCH_STATUS = "waiting_batch";
const waitingBatchLabel = "等待批次";

function displayStatusLabel(status: string): string {
  return status === WAITING_BATCH_STATUS ? waitingBatchLabel : statusLabels[status] ?? status;
}

const postTabsListClassName = "product-tabs-list";
const postTabsTriggerClassName = "product-tabs-trigger after:hidden";
const reviewStatusOptions = [
  { value: "pending_approval", label: "待审核" },
  { value: "approved", label: "已通过" },
  { value: "rejected", label: "已拒绝" },
  { value: "publishing", label: "发布中" },
  { value: "published", label: "已发布" },
  { value: "pending_recall", label: "待撤回" },
  { value: "pending_recall_ignored", label: "已忽略撤回" },
  { value: "recalled", label: "已撤回" },
  { value: "failed", label: "发布失败" },
  { value: "all", label: "全部" },
] as const;

// bot 模式专用：审核板块筛选里的「待发布」（approved 且从未进过发布队列的滞留稿件）。
const pendingPublishReviewOption = { value: "pending_publish", label: "待发布" } as const;

const publishedTagMaintenanceOptions = [
  { value: "14", label: "近 14 天" },
  { value: "30", label: "近 30 天" },
  { value: "60", label: "近 60 天" },
  { value: "90", label: "近 90 天" },
] as const;

type ReviewStatusFilter = (typeof reviewStatusOptions)[number]["value"] | (typeof pendingPublishReviewOption)["value"];
type ReviewListPreferences = {
  status: ReviewStatusFilter;
  keyword: string;
};

const defaultReviewListPreferences: ReviewListPreferences = {
  status: "pending_approval",
  keyword: "",
};

function isReviewStatusFilterValue(value: unknown): value is ReviewStatusFilter {
  return value === pendingPublishReviewOption.value || reviewStatusOptions.some((option) => option.value === value);
}

function readReviewStatusQuery(): ReviewStatusFilter {
  const status = readQueryParam("status");
  return isReviewStatusFilterValue(status) ? status : "pending_approval";
}

function reviewPreferencesKey(tenantId: string) {
  return `tenant.${tenantId}.posts.review`;
}

function isReviewListPreferences(value: unknown): value is ReviewListPreferences {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ReviewListPreferences>;
  return typeof candidate.keyword === "string" && isReviewStatusFilterValue(candidate.status);
}

function readReviewListPreferences(tenantId: string): ReviewListPreferences {
  if (hasAnyQueryParam(["status", "review_q", "review_page", "post"])) {
    return {
      status: readReviewStatusQuery(),
      keyword: readQueryParam("review_q"),
    };
  }
  return readListPreferences(reviewPreferencesKey(tenantId), defaultReviewListPreferences, isReviewListPreferences);
}

function writeReviewListPreferences(tenantId: string, preferences: ReviewListPreferences) {
  writeListPreferences(reviewPreferencesKey(tenantId), preferences);
}

export function PostsPage({
  tenantId,
  posts,
  currentRole,
  activeTab,
  visible = true,
  minePagination,
  mineLoading,
  autoFollowOwnPosts,
  enableMarkdownRender,
  enableFeedback,
  enableGraduation,
  enableCampaigns,
  enableTodayInHistory,
  enableCommentManagement,
  allowUserDeleteOwnPostComments,
  enableWebComments,
  enableCommentQzoneSync,
  onMinePageChange,
  onTabChange,
  onRefresh,
  onRefreshMe,
}: {
  tenantId: string;
  posts: PostItem[];
  currentRole: TenantRole;
  activeTab: PostsTab;
  visible?: boolean;
  minePagination: Pagination;
  mineLoading: boolean;
  autoFollowOwnPosts: boolean;
  enableMarkdownRender?: boolean;
  enableFeedback?: boolean;
  enableGraduation?: boolean;
  enableCampaigns?: boolean;
  enableTodayInHistory?: boolean;
  enableCommentManagement?: boolean;
  allowUserDeleteOwnPostComments?: boolean;
  enableWebComments?: boolean;
  enableCommentQzoneSync?: boolean;
  onMinePageChange: (page: number) => void;
  onTabChange: (tab: PostsTab) => void;
  onRefresh: () => Promise<void>;
  onRefreshMe: () => Promise<void>;
}) {
  const canReview = canAccess(currentRole, "reviewer");
  const isAdmin = canAccess(currentRole, "admin");
  const showFeedbackTab = Boolean(enableFeedback);
  const showHistoryTab = Boolean(enableTodayInHistory);
  const [pendingRecallPosts, setPendingRecallPosts] = useState<ReviewPostItem[]>([]);
  const [reviewPosts, setReviewPosts] = useState<ReviewPostItem[]>([]);
  const [reviewPagination, setReviewPagination] = useState<Pagination>(() => defaultPagination());
  const [aiFeedbackEnabled, setAiFeedbackEnabled] = useState(true);
  const aiFeedbackEnabledRef = useRef(true);
  const aiFeedbackAvailabilitySeqRef = useRef(0);
  const [aiReviewEnabled, setAiReviewEnabled] = useState(false);
  const applyAiFeedbackAvailability = (next: boolean, seq: number, reviewEnabled: boolean) => {
    if (seq !== aiFeedbackAvailabilitySeqRef.current) return;
    aiFeedbackEnabledRef.current = next;
    setAiFeedbackEnabled(next);
    setAiReviewEnabled(reviewEnabled);
  };
  const [reviewLoading, setReviewLoading] = useState(false);
  const [pendingRecallLoading, setPendingRecallLoading] = useState(false);
  const [reviewStatus, setReviewStatus] = useState<ReviewStatusFilter>(() => readReviewListPreferences(tenantId).status);
  const graduationReview = useGraduationReviewQueue(Boolean(enableGraduation) && canReview);
  const [graduationRejectTarget, setGraduationRejectTarget] = useState<GraduationItem | null>(null);
  const [reviewKeyword, setReviewKeyword] = useState(() => readReviewListPreferences(tenantId).keyword);
  const [reviewPage, setReviewPage] = useState(() => readQueryInt("review_page", 1, { min: 1 }));
  const [publishedItems, setPublishedItems] = useState<PublishedFeedItem[]>([]);
  // 轮询等异步流程里读取最新列表用：渲染闭包里的数组是旧快照。
  const publishedItemsRef = useRef<PublishedFeedItem[]>([]);
  useEffect(() => {
    publishedItemsRef.current = publishedItems;
  }, [publishedItems]);
  const [publishedTags, setPublishedTags] = useState<PostTag[]>([]);
  const [publishedTagFilter, setPublishedTagFilter] = useState("all");
  const [publishedPagination, setPublishedPagination] = useState<Pagination>(() => defaultPagination());
  const [publishedLoading, setPublishedLoading] = useState(false);
  const [publishedPage, setPublishedPage] = useState(1);
  const [publishedKeyword, setPublishedKeyword] = useState("");
  // 轮询静默刷新时始终按当前页面/筛选/关键词拉取，避免点击刷新后切页被旧闭包覆盖。
  const publishedQueryRef = useRef({ page: publishedPage, tagFilter: publishedTagFilter, keyword: publishedKeyword, limit: publishedPagination.limit });
  publishedQueryRef.current = { page: publishedPage, tagFilter: publishedTagFilter, keyword: publishedKeyword, limit: publishedPagination.limit };
  // 前台/静默/搜索共用请求序号：只有最新请求可以写入列表，避免过期响应覆盖当前分页。
  const publishedRequestSeqRef = useRef(0);
  // 仅前台请求管理加载态，静默刷新不改变加载态但会使较旧的列表写入失效。
  const publishedForegroundSeqRef = useRef(0);
  const [mineKeyword, setMineKeyword] = useState("");
  const [mineSearchPosts, setMineSearchPosts] = useState<PostItem[] | null>(null);
  const [mineSearchPagination, setMineSearchPagination] = useState<Pagination | null>(null);
  const [mineSearchLoading, setMineSearchLoading] = useState(false);
  const [feedbackItems, setFeedbackItems] = useState<FeedbackItem[]>([]);
  const [feedbackPagination, setFeedbackPagination] = useState<Pagination>(() => defaultPagination());
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackPage, setFeedbackPage] = useState(1);
  const [campaignBusyId, setCampaignBusyId] = useState<string | null>(null);
  const [campaignRejectReason, setCampaignRejectReason] = useState("");
  const [campaignRejectBusy, setCampaignRejectBusy] = useState(false);
  const [campaignItems, setCampaignItems] = useState<Campaign[]>([]);
  const [campaignLoading, setCampaignLoading] = useState(false);
  const [campaignRejectTarget, setCampaignRejectTarget] = useState<Campaign | null>(null);
  const [feedbackScope, setFeedbackScope] = useState<"all" | "mine">("mine");
  const [feedbackNonce, setFeedbackNonce] = useState(0);
  const [feedbackReplyDrafts, setFeedbackReplyDrafts] = useState<Record<string, string>>({});
  const [feedbackReplyBusyId, setFeedbackReplyBusyId] = useState("");
  const [feedbackDeleteTarget, setFeedbackDeleteTarget] = useState<FeedbackItem | null>(null);
  const [feedbackDeleteBusy, setFeedbackDeleteBusy] = useState(false);
  const [pendingPublishItems, setPendingPublishItems] = useState<PendingPublishItem[]>([]);
  const [pendingPublishPagination, setPendingPublishPagination] = useState<Pagination>(() => defaultPagination());
  const [pendingPublishPage, setPendingPublishPage] = useState(1);
  const [pendingPublishLimit, setPendingPublishLimit] = useState(10);
  const [pendingPublishKeyword, setPendingPublishKeyword] = useState("");
  // 关键词搜索按「回车/点搜索」提交，用 applied 值参与请求，避免逐字打接口。
  const [pendingPublishKeywordApplied, setPendingPublishKeywordApplied] = useState("");
  const [pendingPublishAnonymous, setPendingPublishAnonymous] = useState<"all" | "anonymous" | "named">("all");
  const [pendingPublishWithImages, setPendingPublishWithImages] = useState<"all" | "images" | "text">("all");
  const [pendingPublishSort, setPendingPublishSort] = useState<"oldest" | "newest" | "images">("oldest");
  const [pendingPublishSelected, setPendingPublishSelected] = useState<Set<string>>(() => new Set());
  const [pendingPublishBatchBusy, setPendingPublishBatchBusy] = useState(false);
  const [pendingPublishFailures, setPendingPublishFailures] = useState<Array<{ id: string; displayId: number | null; reason: string }>>([]);
  const [pendingResidual, setPendingResidual] = useState<{ operateMode: "bot" | "manual"; residual: number; inFlight?: number } | null>(null);
  // 审核员不是管理员，拿不到 /api/admin/pending-publish/context；单独从公开 metadata 读取运营模式。
  const [tenantOperateMode, setTenantOperateMode] = useState<"bot" | "manual">("bot");
  const [pendingPublishContext, setPendingPublishContext] = useState<PendingPublishContext | null>(null);
  const [pendingPublishCaptionBusyId, setPendingPublishCaptionBusyId] = useState("");
  const [pendingRequeueBusy, setPendingRequeueBusy] = useState(false);
  const [pendingHaltBusy, setPendingHaltBusy] = useState(false);
  const [pendingPublishLoading, setPendingPublishLoading] = useState(false);
  const [pendingPublishBusyId, setPendingPublishBusyId] = useState("");
  /** 待发布列表的请求序号：只有最新一次刷新允许写状态。 */
  const pendingPublishRequestRef = useRef(0);
  // 确认发布后记一笔说说链接：批量场景复用同一个输入框，避免每张卡片各填一次。
  const [pendingPublishUrl, setPendingPublishUrl] = useState("");
  const [pendingConfirmAllOpen, setPendingConfirmAllOpen] = useState(false);
  // 批量确认的强制知悉勾选：未勾选不能提交（系统无法验证说说是否真的发出去了）。
  const [confirmAllAck, setConfirmAllAck] = useState(false);
  const [pendingRevertBusyId, setPendingRevertBusyId] = useState("");
  // bot 模式下「待发布」不再是独立页签，并入审核板块的「待发布」筛选；
  // manual 模式保留独立页签作为主工作队列。
  const showPendingPublishTab = isAdmin && pendingResidual?.operateMode !== "bot";
  // 当前运营模式：无 Bot 模式下拒绝必须写理由（用户没有私聊通道可解释）。
  // 管理员优先用工作台 context 的最新值，审核员回退到公开 metadata。
  const operateMode = pendingResidual?.operateMode ?? tenantOperateMode;
  // 是否处于任何筛选状态：确认弹窗据此说明「只作用于当前筛选」。
  const hasPendingFilter = pendingPublishKeywordApplied.trim().length > 0
    || pendingPublishAnonymous !== "all"
    || pendingPublishWithImages !== "all";
  const reviewPendingPublishActive = isAdmin && pendingResidual?.operateMode === "bot";
  // 角标在没进过「待发布」页时也要有值（滞留量从 context 预取，列表加载后再用更精确的 total）。
  const pendingPublishBadgeCount = pendingResidual?.residual ?? pendingPublishPagination.total;
  const [tagMaintenanceDays, setTagMaintenanceDays] = useState("14");
  const [tagMaintenanceBusy, setTagMaintenanceBusy] = useState(false);
  const [tagCreateOpen, setTagCreateOpen] = useState(false);
  const [tagCreateName, setTagCreateName] = useState("");
  const [tagCreateDesc, setTagCreateDesc] = useState("");
  const [tagCreateDays, setTagCreateDays] = useState("30");
  const [tagCreateBusy, setTagCreateBusy] = useState(false);
  const [tagDeleteTarget, setTagDeleteTarget] = useState<PostTag | null>(null);
  const [tagDeleteBusy, setTagDeleteBusy] = useState(false);
  const [detailPostId, setDetailPostId] = useState(() => readQueryParam("post"));
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [busyPostId, setBusyPostId] = useState("");
  const [aiRetryBusyId, setAiRetryBusyId] = useState("");
  const [busyCancelPostId, setBusyCancelPostId] = useState("");
  const [busyRecallPostId, setBusyRecallPostId] = useState("");
  const [busyFollowPostId, setBusyFollowPostId] = useState("");
  const [busyCommentKey, setBusyCommentKey] = useState("");
  const [busyMetricRefreshKey, setBusyMetricRefreshKey] = useState("");
  const busyMetricRefreshRef = useRef(false);
  // 无 Bot 模式：「已在空间手动删除」确认中的稿件 id，避免重复点。
  const [busyManualRecallKey, setBusyManualRecallKey] = useState("");
  // 无 Bot 模式：「退回待发布」处理中的稿件 id。
  const [busyManualRevertKey, setBusyManualRevertKey] = useState("");
  // 「那年今日」面板通过 reloadKey 后台重拉数据（不重挂载），删除评论 / 指标刷新后保留评论草稿。
  const [historyPanelReloadKey, setHistoryPanelReloadKey] = useState(0);
  const [autoFollowBusy, setAutoFollowBusy] = useState(false);
  const [approveAllOpen, setApproveAllOpen] = useState(false);
  const [approveAllBusy, setApproveAllBusy] = useState(false);
  const [rejectDialog, setRejectDialog] = useState<RejectDialogState>(() => ({
    open: false,
    postId: "",
    displayId: null,
    reason: "",
  }));
  const [recallConfirm, setRecallConfirm] = useState<RecallConfirmState>(() => ({
    open: false,
    mode: null,
    post: null,
  }));
  const [recallReason, setRecallReason] = useState("");
  const [preview, setPreview] = useState<RenderPreviewState>(() => ({
    open: false,
    loading: false,
    error: "",
    url: "",
    title: "",
  }));
  const [imagePreview, setImagePreview] = useState<ImagePreviewState>(() => ({
    open: false,
    images: [],
    index: 0,
    title: "",
  }));

  useEffect(() => {
    return () => {
      if (preview.url) {
        URL.revokeObjectURL(preview.url);
      }
    };
  }, [preview.url]);

  useEffect(() => {
    const allowed: PostsTab[] = ["mine", "published"];
    if (canReview) allowed.push("review");
    if (showFeedbackTab) allowed.push("feedback");
    if (showHistoryTab) allowed.push("history");
    if (showPendingPublishTab) allowed.push("pendingPublish");
    if (!allowed.includes(activeTab)) {
      onTabChange(canReview ? "review" : "mine");
    }
  }, [activeTab, canReview, showPendingPublishTab, showFeedbackTab, showHistoryTab, onTabChange]);

  useEffect(() => {
    // Tenant switch invalidates any in-flight feedback list for the old wall.
    setFeedbackPage(1);
    setFeedbackItems([]);
  }, [tenantId]);

  useEffect(() => {
    // bot 模式下面板挂在审核板块的「待发布」筛选下；manual 模式挂在独立页签下。
    const mergedViewActive = reviewPendingPublishActive && activeTab === "review" && reviewStatus === "pending_publish";
    if (!showPendingPublishTab && !mergedViewActive) {
      return;
    }
    void refreshPendingPublish();
  }, [
    showPendingPublishTab,
    reviewPendingPublishActive,
    activeTab,
    reviewStatus,
    pendingPublishPage,
    pendingPublishLimit,
    pendingPublishAnonymous,
    pendingPublishWithImages,
    pendingPublishSort,
    // 关键词通过 pendingPublishKeywordApplied 触发（回车/点搜索），避免逐字打请求。
    pendingPublishKeywordApplied,
    tenantId,
  ]);

  useEffect(() => {
    // 审核员（非管理员）也要知道运营模式：手动模式下拒绝理由必填，否则可提交默认文案绕过校验。
    // 管理员由下面的 pending-publish context 提供，无需重复请求。
    if (isAdmin) {
      return;
    }
    let cancelled = false;
    void api<{ operateMode?: "bot" | "manual" }>("/api/tenant/metadata")
      .then((data) => {
        if (!cancelled && data.operateMode) {
          setTenantOperateMode(data.operateMode);
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [isAdmin, tenantId]);

  useEffect(() => {
    if (!isAdmin) {
      return;
    }
    // 独立读取运营模式：决定「待发布」是独立页签还是审核筛选，不能等面板刷新才拿到。
    let cancelled = false;
    void loadPendingPublishContext().then((context) => {
      if (cancelled) return;
      if (!context) {
        setPendingPublishContext(null);
        return;
      }
      setPendingPublishContext(context);
      setPendingResidual({ operateMode: context.operateMode, residual: context.residual, inFlight: context.inFlight });
    });
    return () => { cancelled = true; };
  }, [isAdmin, tenantId]);

  useEffect(() => {
    // 「待发布」筛选只在 bot 模式管理员下有效：模式切换或权限不足时把持久化的筛选值归位，
    // 避免审核列表请求失效或在 manual 模式下渲染出不该有的面板。
    if (reviewStatus === "pending_publish" && (!isAdmin || pendingResidual?.operateMode === "manual")) {
      setReviewStatusWithQuery("pending_approval");
    }
  }, [reviewStatus, isAdmin, pendingResidual]);

  async function loadPendingPublishContext() {
    try {
      // 只负责取数，状态由调用方在确认请求归属后写入，避免旧响应覆盖新模式的页签/计数。
      return await api<PendingPublishContext>("/api/admin/pending-publish/context");
    } catch {
      return null;
    }
  }

  async function confirmManualRecallDone(displayId: number, postId: string) {
    // 二次确认：这个操作无法被系统验证，也不可撤销。
    const confirmed = window.confirm(
      `确认已经到 QQ 空间把稿件 #${displayId} 的说说删除 / 隐藏了吗？\n\n`
      + "系统无法核对空间里的实际状态。如果并没删除，用户会看到「已撤回」但说说仍在。\n"
      + "此操作不可撤销。",
    );
    if (!confirmed) return;
    setBusyManualRecallKey(postId);
    try {
      await api(`/api/review/posts/${postId}/recall/manual-complete`, { method: "POST" });
      toast.success(`稿件 #${displayId} 已标记为撤回`);
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "标记撤回失败");
    } finally {
      setBusyManualRecallKey("");
    }
  }

  /** 无 Bot 模式：管理员手动确认发布的稿件，发现发错时可退回待发布重来。 */
  async function revertManualPublishByPostId(postId: string, displayId: number) {
    setBusyManualRevertKey(postId);
    try {
      const result = await api<{ ok: boolean; reverted: number; failures: Array<{ reason: string }> }>(
        "/api/admin/pending-publish/revert",
        { method: "POST", body: JSON.stringify({ ids: [postId] }) },
      );
      if (result.reverted > 0) {
        toast.success(`稿件 #${displayId} 已退回待发布`);
      } else {
        toast.error(result.failures[0]?.reason ?? "退回失败");
      }
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "退回失败");
    } finally {
      setBusyManualRevertKey("");
    }
  }

  async function refreshPendingPublish() {
    // 请求序号：筛选变化后旧响应可能后到，若不丢弃会用旧条件的结果覆盖新列表。
    const requestId = ++pendingPublishRequestRef.current;
    setPendingPublishLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(pendingPublishPage),
        limit: String(pendingPublishLimit),
        anonymous: pendingPublishAnonymous,
        withImages: pendingPublishWithImages,
        sort: pendingPublishSort,
      });
      if (pendingPublishKeywordApplied.trim()) {
        params.set("q", pendingPublishKeywordApplied.trim());
      }
      const data = await api<{ posts: PendingPublishItem[]; pagination: Pagination }>(
        `/api/admin/pending-publish?${params.toString()}`,
      );
      if (requestId !== pendingPublishRequestRef.current) {
        return;
      }
      setPendingPublishItems(data.posts);
      setPendingPublishPagination(data.pagination);
      setPendingPublishSelected(new Set());
      // 滞留量与在途发布量、进站通道一起刷新：切回 bot 模式后要提示补队列。
      const context = await loadPendingPublishContext();
      if (requestId === pendingPublishRequestRef.current) {
        setPendingPublishContext(context);
        if (context) {
          setPendingResidual({ operateMode: context.operateMode, residual: context.residual, inFlight: context.inFlight });
        }
      }
    } catch (caught) {
      if (requestId === pendingPublishRequestRef.current) {
        toast.error(caught instanceof Error ? caught.message : "无法读取待发布稿件");
      }
    } finally {
      if (requestId === pendingPublishRequestRef.current) {
        setPendingPublishLoading(false);
      }
    }
  }

  async function requeueResidualPosts() {
    setPendingRequeueBusy(true);
    try {
      const result = await api<{ ok: boolean; enqueued: number; total: number }>("/api/admin/pending-publish/requeue", { method: "POST" });
      toast.success(`已补入自动发布队列 ${result.enqueued} 条`);
      setPendingPublishPage(1);
      await refreshPendingPublish();
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "补入发布队列失败");
    } finally {
      setPendingRequeueBusy(false);
    }
  }

  /** 切到无 Bot 模式后停止仍在自动队列里的稿件，避免和手动发布重复发说说。 */
  async function haltInFlightPublishes() {
    setPendingHaltBusy(true);
    try {
      const result = await api<{
        ok: boolean;
        halted: number;
        haltedDisplayIds?: number[];
        alreadyPublishing?: number;
        alreadyPublishingDisplayIds?: number[];
        total: number;
      }>("/api/admin/pending-publish/halt-in-flight", { method: "POST" });

      if (result.halted > 0) {
        toast.success(`已停止 ${result.halted} 条在途自动发布，稿件回到待发布`);
      }
      // 正在发送中的稿件停不下来：必须明确告诉运营者，否则他会手动再发一遍造成重复说说。
      const stillPublishing = result.alreadyPublishing ?? 0;
      if (stillPublishing > 0) {
        const ids = (result.alreadyPublishingDisplayIds ?? []).slice(0, 10).map((id) => `#${id}`).join("、");
        toast.warning(
          `另外 ${stillPublishing} 条稿件正在发送中，无法中止${ids ? `（${ids}）` : ""}。`
          + "请等它们发完再决定是否手动处理，避免重复发说说。",
          { duration: 15000 },
        );
      }
      if (result.halted === 0 && stillPublishing === 0) {
        toast.info("没有可停止的在途发布");
      }
      setPendingPublishPage(1);
      await refreshPendingPublish();
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "停止在途发布失败");
    } finally {
      setPendingHaltBusy(false);
    }
  }

  /** 一键确认全部：先弹二次确认（误点会让整批稿件直接变已发布）。 */
  async function confirmAllPendingPublish() {
    setPendingConfirmAllOpen(false);
    // 与取消路径一致地清空“已阅读”勾选，避免下一批打开时默认勾选直接可提交。
    setConfirmAllAck(false);
    await confirmPendingPublishBulk([]);
  }

  /** 误点「确认已发布」后的回退：把管理员手动确认的稿件退回待发布。 */
  async function revertManualPublish(item: PendingPublishItem) {
    setPendingRevertBusyId(item.id);
    try {
      const result = await api<{ ok: boolean; reverted: number; failures: Array<{ reason: string }> }>(
        "/api/admin/pending-publish/revert",
        { method: "POST", body: JSON.stringify({ ids: [item.id] }) },
      );
      if (result.reverted > 0) {
        toast.success(`稿件 #${item.displayId} 已退回待发布`);
        await refreshPendingPublish();
        void onRefresh();
      } else {
        toast.error(result.failures[0]?.reason ?? "退回失败");
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "退回失败");
    } finally {
      setPendingRevertBusyId("");
    }
  }

  /** 复制这条稿件的说说文案（模板由墙面设置里的「无 Bot 发布文案」决定）。 */
  async function copyPendingPublishCaption(item: PendingPublishItem) {
    setPendingPublishCaptionBusyId(item.id);
    try {
      const data = await api<{ caption: string }>(`/api/admin/pending-publish/${item.id}/caption`);
      await navigator.clipboard.writeText(data.caption);
      toast.success("说说文案已复制");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "复制文案失败");
    } finally {
      setPendingPublishCaptionBusyId("");
    }
  }

  /** 批量确认：ids 为空时确认「当前筛选条件下」的全部待发布稿件；部分失败时保留成功结果并列出失败明细。 */
  async function confirmPendingPublishBulk(ids: string[]) {
    setPendingPublishBatchBusy(true);
    setPendingPublishFailures([]);
    try {
      const result = await api<{
        ok: boolean;
        confirmed: number;
        confirmedDisplayIds: number[];
        failed: number;
        failures: Array<{ id: string; displayId: number | null; reason: string; code: string }>;
        publishUrlIgnored?: boolean;
      }>("/api/admin/pending-publish/confirm", {
        method: "POST",
        body: JSON.stringify({
          ...(ids.length > 0 ? { ids } : {}),
          ...(pendingPublishUrl.trim() ? { publishUrl: pendingPublishUrl.trim() } : {}),
          // 带上筛选，避免「一键确认全部」改到屏幕外的稿件。
          ...(pendingPublishKeywordApplied.trim() ? { q: pendingPublishKeywordApplied.trim() } : {}),
          anonymous: pendingPublishAnonymous,
          withImages: pendingPublishWithImages,
        }),
      });
      setPendingPublishFailures(result.failures ?? []);
      if (result.confirmed > 0) {
        toast.success(`已确认 ${result.confirmed} 条稿件`);
        setPendingPublishUrl("");
      }
      // 填了但不是 http(s) 链接：状态已推进，只是链接没记上，如实说明。
      if (result.publishUrlIgnored) {
        toast.warning("稿件已确认发布，但说说链接格式不合法（需以 http:// 或 https:// 开头），未记录。");
      }
      if (result.failed > 0) {
        toast.warning(`${result.failed} 条未能确认，详见下方失败列表`);
      }
      if (result.confirmed === 0 && result.failed === 0) {
        toast.info("没有可确认的待发布稿件");
      }

      // 成功后的稿件从当前页移除；若整页已清空则回退一页。
      const confirmedSet = new Set(result.confirmedDisplayIds ?? []);
      const remainingOnPage = pendingPublishItems.filter((item) => !confirmedSet.has(item.displayId));
      setPendingPublishItems(remainingOnPage);
      setPendingPublishSelected((selected) => {
        const confirmedIds = new Set(pendingPublishItems.filter((item) => confirmedSet.has(item.displayId)).map((item) => item.id));
        return new Set([...selected].filter((id) => !confirmedIds.has(id)));
      });
      if (remainingOnPage.length === 0) {
        setPendingPublishPage(pendingPublishPage > 1 ? pendingPublishPage - 1 : 1);
      } else {
        await refreshPendingPublish();
      }
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "批量确认失败");
    } finally {
      setPendingPublishBatchBusy(false);
    }
  }

  async function confirmManualPublish(item: PendingPublishItem) {
    setPendingPublishBusyId(item.id);
    try {
      const result = await api<{ ok: boolean; manualPublishUrl?: string | null; publishUrlIgnored?: boolean }>(
        `/api/admin/pending-publish/${item.id}/confirm`,
        {
          method: "POST",
          body: JSON.stringify(pendingPublishUrl.trim() ? { publishUrl: pendingPublishUrl.trim() } : {}),
        },
      );
      toast.success(`稿件 #${item.displayId} 已归入已发布`);
      // 填了但不是 http(s) 链接：状态已推进，只是链接没记上，如实说明。
      if (result.publishUrlIgnored) {
        toast.warning("稿件已确认发布，但说说链接格式不合法（需以 http:// 或 https:// 开头），未记录。");
      }
      setPendingPublishItems((items) => items.filter((entry) => entry.id !== item.id));
      setPendingPublishPagination((pagination) => ({ ...pagination, total: Math.max(0, pagination.total - 1) }));
      if (pendingPublishItems.length === 1 && pendingPublishPage > 1) {
        setPendingPublishPage(pendingPublishPage - 1);
      } else {
        await refreshPendingPublish();
      }
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "确认发布失败");
    } finally {
      setPendingPublishBusyId("");
    }
  }

  /**
   * 待发布面板：manual 模式挂在独立页签下作为主工作队列；
   * bot 模式并入审核板块的「待发布」筛选，用于滞留稿件查看与补投。
   */
  function renderPendingPublishPanel() {
    const botMode = pendingResidual?.operateMode === "bot";
    const ingressMissing = pendingPublishContext?.operateMode === "manual" && pendingPublishContext.ingress.available === false;
    const inFlight = pendingResidual?.inFlight ?? 0;
    return (
      <>
        <div className="mb-3 flex items-center justify-between gap-2">
          <p className="text-xs font-semibold text-slate-500">
            {botMode
              ? "这里只显示审核通过但未进入发布队列的滞留稿件，不会自动发布；可一键补入队列。"
              : "审核通过的稿件会在这里排队；渲染保存后手动发到 QQ 空间，再回来点「确认已发布」。"}
            {pendingPublishPagination.total > 0 ? ` · 共 ${pendingPublishPagination.total} 条` : ""}
          </p>
          <Button variant="outline" size="sm" disabled={pendingPublishLoading} onClick={() => void refreshPendingPublish()}>
            刷新
          </Button>
        </div>
        {ingressMissing ? (
          <div className="mb-3 rounded-md border border-sky-300 bg-sky-50 p-3 text-xs font-semibold text-sky-900 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-100">
            <p className="font-black">这个墙还没有开启游客投稿，普通同学注册不进来。</p>
            <p className="mt-1 leading-5">
              无 Bot 模式没有「私聊墙号自动建号」这条路，请到「管理 · 插件配置」开启「游客投稿」
              （QQ 号 + 用户名 + 密码自助注册）。聚合登录只是给已有账号加一种登录方式，不能注册新账号。
            </p>
          </div>
        ) : null}
        {botMode && pendingResidual && pendingResidual.residual > 0 ? (
          <div className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            <p>
              切回机器人发布后，有 {pendingResidual.residual} 条审核通过的稿件仍滞留在这里，不会自动发布。
            </p>
            <Button
              className="mt-2"
              size="sm"
              disabled={pendingRequeueBusy}
              onClick={() => void requeueResidualPosts()}
            >
              {pendingRequeueBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
              一键补入自动发布队列
            </Button>
          </div>
        ) : null}
        {!botMode && inFlight > 0 ? (
          <div className="mb-3 rounded-md border border-rose-300 bg-rose-50 p-3 text-xs font-semibold text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            <p>
              还有 {inFlight} 条稿件在自动发布队列里。无 Bot 模式下它们不应该继续自动发出，否则可能和你手动发布重复。
            </p>
            <Button
              className="mt-2"
              size="sm"
              variant="outline"
              disabled={pendingHaltBusy}
              onClick={() => void haltInFlightPublishes()}
            >
              {pendingHaltBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
              停止在途自动发布
            </Button>
          </div>
        ) : null}
        {/* 筛选栏：关键词 / 匿名 / 配图 / 排序 / 每页条数 */}
        <div className="mb-3 grid gap-2 rounded-md border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/40 md:grid-cols-[minmax(180px,1fr)_auto_auto_auto_auto]">
          <input
            value={pendingPublishKeyword}
            className="h-9 min-w-0 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
            placeholder="按内容、编号或作者搜索"
            onChange={(event) => setPendingPublishKeyword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              setPendingPublishPage(1);
              setPendingPublishKeywordApplied(pendingPublishKeyword);
            }}
          />
          <Select value={pendingPublishAnonymous} onValueChange={(value) => { setPendingPublishPage(1); setPendingPublishAnonymous(value as typeof pendingPublishAnonymous); }}>
            <SelectTrigger className="h-9 w-full bg-white text-xs font-bold"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部稿件</SelectItem>
              <SelectItem value="anonymous">只看匿名</SelectItem>
              <SelectItem value="named">只看实名</SelectItem>
            </SelectContent>
          </Select>
          <Select value={pendingPublishWithImages} onValueChange={(value) => { setPendingPublishPage(1); setPendingPublishWithImages(value as typeof pendingPublishWithImages); }}>
            <SelectTrigger className="h-9 w-full bg-white text-xs font-bold"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">不限配图</SelectItem>
              <SelectItem value="images">只看有配图</SelectItem>
              <SelectItem value="text">只看纯文字</SelectItem>
            </SelectContent>
          </Select>
          <Select value={pendingPublishSort} onValueChange={(value) => { setPendingPublishPage(1); setPendingPublishSort(value as typeof pendingPublishSort); }}>
            <SelectTrigger className="h-9 w-full bg-white text-xs font-bold"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="oldest">最早投稿优先</SelectItem>
              <SelectItem value="newest">最新投稿优先</SelectItem>
              <SelectItem value="images">优先多图稿件</SelectItem>
            </SelectContent>
          </Select>
          <div className="flex items-center gap-2">
            <Select value={String(pendingPublishLimit)} onValueChange={(value) => { setPendingPublishPage(1); setPendingPublishLimit(Number(value)); }}>
              <SelectTrigger className="h-9 w-24 bg-white text-xs font-bold"><SelectValue /></SelectTrigger>
              <SelectContent>
                {[10, 20, 30, 50].map((size) => (
                  <SelectItem key={size} value={String(size)}>{size} 条/页</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              className="h-9 shrink-0 font-bold"
              onClick={() => {
                setPendingPublishPage(1);
                setPendingPublishKeywordApplied(pendingPublishKeyword);
              }}
            >
              搜索
            </Button>
          </div>
        </div>
        {!botMode ? (
          <div className="mb-3 grid gap-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
            <p className="font-bold text-slate-600 dark:text-slate-300">
              说说链接（可不填）：填了会记在这批稿件上，之后可在「已发布」里点开对照；留空直接确认也不影响状态推进。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={pendingPublishUrl}
                className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium outline-none focus:border-slate-400 dark:border-slate-700 dark:bg-slate-950"
                placeholder="可不填。要记录请粘贴完整链接，需以 http:// 或 https:// 开头"
                onChange={(event) => setPendingPublishUrl(event.target.value)}
              />
              {pendingPublishContext?.template ? (
                <span className="rounded-full bg-slate-100 px-2 py-1 font-semibold text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                  文案模板：{pendingPublishContext.template.includePostId ? "#编号" : "无编号"}
                  {pendingPublishContext.template.customText ? " · 有前缀" : ""}
                  {pendingPublishContext.template.suffixText ? " · 有后缀" : ""}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
        {pendingPublishItems.length > 0 && !botMode ? (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/40">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                className="size-4 accent-sky-600"
                checked={pendingPublishItems.every((item) => pendingPublishSelected.has(item.id))}
                onChange={(event) => {
                  setPendingPublishSelected(event.target.checked
                    ? new Set(pendingPublishItems.map((item) => item.id))
                    : new Set());
                }}
              />
              全选本页
            </label>
            <span className="text-xs text-slate-500">已选 {pendingPublishSelected.size} 条</span>
            <div className="ml-auto flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={pendingPublishBatchBusy || pendingPublishSelected.size === 0}
                onClick={() => void confirmPendingPublishBulk([...pendingPublishSelected])}
              >
                确认选中
              </Button>
              <Button
                size="sm"
                disabled={pendingPublishBatchBusy || pendingPublishPagination.total === 0}
                onClick={() => setPendingConfirmAllOpen(true)}
              >
                {pendingPublishBatchBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <CheckIcon className="mr-1 size-4" />}
                一键确认全部已发布（{pendingPublishPagination.total}）
              </Button>
            </div>
          </div>
        ) : null}
        {pendingPublishFailures.length > 0 ? (
          <div className="mb-3 rounded-md border border-red-300 bg-red-50 p-3 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">
            <div className="flex items-center justify-between gap-2">
              <p className="font-bold">有 {pendingPublishFailures.length} 条稿件未能确认发布</p>
              <button type="button" className="shrink-0 font-semibold underline-offset-4 hover:underline" onClick={() => setPendingPublishFailures([])}>
                关闭
              </button>
            </div>
            <ul className="mt-2 space-y-1">
              {pendingPublishFailures.map((failure) => (
                <li key={failure.id}>
                  <span className="font-semibold">{failure.displayId === null ? failure.id : `#${failure.displayId}`}</span>
                  {" · "}
                  {failure.reason}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {pendingPublishLoading && pendingPublishItems.length === 0 ? (
          <LoadingBlock title="正在加载待发布稿件..." />
        ) : pendingPublishItems.length === 0 ? (
          <EmptyCard title="没有待发布的稿件" />
        ) : (
          <div className="space-y-3">
            {pendingPublishItems.map((item) => (
              <Card key={item.id} className={`border-amber-200 bg-white shadow-none dark:border-amber-900 dark:bg-slate-900 ${pendingPublishSelected.has(item.id) ? "ring-2 ring-sky-400" : ""}`}>
                <CardContent className="space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                    <div className="flex min-w-0 items-center gap-2">
                      {!botMode ? (
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-sky-600"
                          checked={pendingPublishSelected.has(item.id)}
                          aria-label={`选择稿件 #${item.displayId}`}
                          onChange={(event) => {
                            setPendingPublishSelected((selected) => {
                              const next = new Set(selected);
                              if (event.target.checked) {
                                next.add(item.id);
                              } else {
                                next.delete(item.id);
                              }
                              return next;
                            });
                          }}
                        />
                      ) : null}
                      <span className="font-semibold text-slate-700 dark:text-slate-200">
                        #{item.displayId}
                        {" · "}
                        {item.anonymous
                          ? "匿名投稿"
                          : `${item.author.displayName || "未设置昵称"} · QQ ${item.author.qqUin}`}
                      </span>
                    </div>
                    <span>{new Date(item.createdAt).toLocaleString("zh-CN")}</span>
                  </div>
                  <p className="line-clamp-4 whitespace-pre-wrap break-words text-sm leading-6 text-slate-900 dark:text-slate-100">
                    {item.text}
                  </p>
                  <a
                    href={`/api/posts/${item.id}/render-preview`}
                    target="_blank"
                    rel="noreferrer"
                    className="block overflow-hidden rounded-md border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950"
                    title="点击查看大图"
                  >
                    <img
                      src={`/api/posts/${item.id}/render-preview`}
                      alt={`稿件 #${item.displayId} 渲染图`}
                      className="max-h-64 w-full object-contain"
                      loading="lazy"
                    />
                  </a>
                  {/* 原图：手动发说说时要连同配图一起发，之前只能看到「附件 N 个」文字。 */}
                  {item.attachments.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {item.attachments.map((attachment, index) => (
                        <a
                          key={`${item.id}-${index}`}
                          href={attachment.url ?? "#"}
                          target="_blank"
                          rel="noreferrer"
                          download={attachment.fileName ?? undefined}
                          className="block size-16 overflow-hidden rounded-md border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950"
                          title={attachment.fileName ? `查看/保存原图：${attachment.fileName}` : "查看原图"}
                        >
                          <img
                            src={attachment.url ?? ""}
                            alt={attachment.fileName ?? `配图 ${index + 1}`}
                            className="size-full object-cover"
                            loading="lazy"
                            referrerPolicy="no-referrer"
                          />
                        </a>
                      ))}
                    </div>
                  ) : null}
                  <p className="text-xs text-slate-500">附件 {item.attachmentCount} 个（点上方缩略图可查看原图并另存）</p>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <a href={`/api/posts/${item.id}/render-preview`} target="_blank" rel="noreferrer">
                        <EyeIcon className="mr-1 size-4" />
                        查看渲染图
                      </a>
                    </Button>
                    <Button variant="outline" size="sm" asChild>
                      <a href={`/api/posts/${item.id}/render-preview`} download={`campux-post-${item.displayId}.jpg`}>
                        <FileTextIcon className="mr-1 size-4" />
                        保存图片
                      </a>
                    </Button>
                    {!botMode ? (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={pendingPublishCaptionBusyId === item.id}
                          onClick={() => void copyPendingPublishCaption(item)}
                        >
                          {pendingPublishCaptionBusyId === item.id ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <CopyIcon className="mr-1 size-4" />}
                          复制文案
                        </Button>
                        <Button
                          size="sm"
                          disabled={pendingPublishBusyId === item.id}
                          onClick={() => void confirmManualPublish(item)}
                        >
                          {pendingPublishBusyId === item.id ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <CheckIcon className="mr-1 size-4" />}
                          确认已发布
                        </Button>
                      </>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
        {pendingPublishPagination.total > 0 ? (
          <PaginationControls
            pagination={pendingPublishPagination}
            busy={pendingPublishLoading || pendingPublishBatchBusy}
            onPageChange={setPendingPublishPage}
          />
        ) : null}
      </>
    );
  }

  useEffect(() => {
    if (activeTab !== "feedback" || !showFeedbackTab) {
      return;
    }
    let cancelled = false;
    setFeedbackLoading(true);
    api<{ items: FeedbackItem[]; pagination: Pagination; scope: "all" | "mine" }>(`/api/feedback?page=${feedbackPage}&limit=20`)
      .then((data) => {
        if (cancelled) return;
        setFeedbackItems(data.items);
        setFeedbackPagination(data.pagination);
        setFeedbackScope(data.scope);
      })
      .catch((caught) => {
        if (cancelled) return;
        toast.error(caught instanceof Error ? caught.message : "无法读取意见列表");
      })
      .finally(() => {
        if (!cancelled) setFeedbackLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, showFeedbackTab, feedbackPage, feedbackNonce, tenantId]);

  async function submitFeedbackReply(feedbackId: string) {
    const content = (feedbackReplyDrafts[feedbackId] ?? "").trim();
    if (!content) {
      toast.error("请输入回复内容");
      return;
    }
    setFeedbackReplyBusyId(feedbackId);
    try {
      const result = await api<{ ok: boolean; role?: string; message?: string }>(`/api/feedback/${feedbackId}/reply`, {
        method: "POST",
        body: JSON.stringify({ content }),
      });
      if (result.message) {
        toast.warning(result.message);
      } else {
        toast.success("已回复");
      }
      setFeedbackReplyDrafts((drafts) => ({ ...drafts, [feedbackId]: "" }));
      setFeedbackNonce((n) => n + 1);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "回复失败");
    } finally {
      setFeedbackReplyBusyId("");
    }
  }

  async function deleteFeedback(item: FeedbackItem) {
    setFeedbackDeleteBusy(true);
    try {
      await api<{ ok: boolean }>(`/api/feedback/${item.id}`, { method: "DELETE" });
      toast.success("意见已删除");
      setFeedbackDeleteTarget(null);
      // 当前页只剩这一条时回退一页，避免删完后停留在空白页。
      if (feedbackItems.length === 1 && feedbackPage > 1) {
        setFeedbackPage(feedbackPage - 1);
      } else {
        setFeedbackNonce((n) => n + 1);
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除失败");
    } finally {
      setFeedbackDeleteBusy(false);
    }
  }

  useEffect(() => {
    if (activeTab !== "review") {
      return;
    }
    const preferences = readReviewListPreferences(tenantId);
    setReviewStatus(preferences.status);
    setReviewKeyword(preferences.keyword);
    setReviewPage(readQueryInt("review_page", 1, { min: 1 }));
    setDetailPostId(readQueryParam("post"));
  }, [activeTab, tenantId]);

  useEffect(() => {
    if (!visible || activeTab !== "review" || !canReview) return;
    const availabilitySeq = ++aiFeedbackAvailabilitySeqRef.current;
    let cancelled = false;
    void api<{ enabled: boolean; aiReviewEnabled?: boolean }>("/api/review/ai-feedback/availability")
      .then((data) => { if (!cancelled) applyAiFeedbackAvailability(data.enabled !== false, availabilitySeq, data.aiReviewEnabled === true); })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      aiFeedbackAvailabilitySeqRef.current += 1;
    };
  }, [visible, activeTab, canReview, tenantId]);

  useEffect(() => {
    if (!canReview) {
      setPendingRecallPosts([]);
      setReviewPosts([]);
      return;
    }

    setReviewPosts([]);
    void Promise.all([refreshPendingRecallPosts(), refreshReviewPosts(reviewPage)]).catch((caught) => {
      toast.error(caught instanceof Error ? caught.message : "无法读取审核列表");
    });
  }, [canReview, reviewStatus, reviewPage, tenantId]);

  useEffect(() => {
    if (!canReview || reviewStatus !== "pending_approval") {
      setCampaignItems([]);
      setCampaignLoading(false);
      return;
    }
    let cancelled = false;
    setCampaignLoading(true);
    void api<{ items: Campaign[]; pagination: { total: number } }>("/api/campaigns?filter=pending&page=1&limit=20")
      .then((res) => { if (!cancelled) setCampaignItems(res.items ?? []); })
      .catch((caught) => { if (!cancelled) toast.error(caught instanceof Error ? caught.message : "无法读取待审核投票竞选"); })
      .finally(() => { if (!cancelled) setCampaignLoading(false); });
    return () => { cancelled = true; };
  }, [canReview, reviewStatus, tenantId]);

  async function refreshPendingCampaigns() {
    if (!canReview || reviewStatus !== "pending_approval") return;
    setCampaignLoading(true);
    try {
      const res = await api<{ items: Campaign[]; pagination: { total: number } }>("/api/campaigns?filter=pending&page=1&limit=20");
      setCampaignItems(res.items ?? []);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "无法读取待审核投票竞选");
    } finally {
      setCampaignLoading(false);
    }
  }

  async function approveCampaign(target: Campaign) {
    setCampaignBusyId(target.id);
    try {
      await api(`/api/campaigns/${encodeURIComponent(target.id)}/approve`, { method: "POST" });
      toast.success("已通过该竞选");
      await refreshPendingCampaigns();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "操作失败");
    } finally {
      setCampaignBusyId(null);
    }
  }

  async function submitCampaignReject(target: Campaign, reason: string) {
    await api(`/api/campaigns/${encodeURIComponent(target.id)}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
    toast.success("已拒绝该竞选");
    await refreshPendingCampaigns();
  }

  useEffect(() => {
    if (activeTab !== "published") {
      return;
    }
    if (publishedKeyword.trim()) {
      void Promise.all([refreshPublishedTags(), searchPublishedFeed(publishedPage)]).catch((caught) => {
        toast.error(caught instanceof Error ? caught.message : "无法搜索已发布稿件");
      });
    } else {
      void Promise.all([refreshPublishedTags(), refreshPublishedFeed(publishedPage)]).catch((caught) => {
        toast.error(caught instanceof Error ? caught.message : "无法读取已发布稿件");
      });
    }
  }, [activeTab, publishedPage, publishedTagFilter, tenantId, publishedKeyword]);

  async function refreshAll() {
    await onRefresh();
    if (canReview) {
      await Promise.all([refreshPendingRecallPosts(), refreshReviewPosts(reviewPage)]);
    }
    if (activeTab === "published") {
      // 有搜索关键词时走关键词感知的请求，避免删除评论 / 延迟刷新后把搜索结果冲掉。
      if (publishedKeyword.trim()) {
        await Promise.all([refreshPublishedTags(), searchPublishedFeed(publishedPage)]);
      } else {
        await Promise.all([refreshPublishedTags(), refreshPublishedFeed(publishedPage)]);
      }
    }
    if (activeTab === "pendingPublish" && showPendingPublishTab) {
      await refreshPendingPublish();
    }
    // bot 模式下「待发布」面板挂在审核板块的筛选下，全局刷新时同样要更新它。
    if (reviewPendingPublishActive && activeTab === "review" && reviewStatus === "pending_publish") {
      await refreshPendingPublish();
    }
  }

  async function refreshPendingRecallPosts() {
    const params = new URLSearchParams({
      status: "pending_recall",
      page: "1",
      limit: "50",
    });
    const availabilitySeq = ++aiFeedbackAvailabilitySeqRef.current;
    setPendingRecallLoading(true);
    try {
      const data = await api<{ posts: ReviewPostItem[]; pagination: Pagination; aiFeedbackEnabled?: boolean; aiReviewEnabled?: boolean }>(`/api/review/posts?${params}`);
      setPendingRecallPosts(data.posts);
      applyAiFeedbackAvailability(data.aiFeedbackEnabled !== false, availabilitySeq, data.aiReviewEnabled === true);
    } finally {
      setPendingRecallLoading(false);
    }
  }

  async function refreshReviewPosts(page = reviewPage) {
    // bot 模式的「待发布」筛选不走审核列表接口（服务端不认识这个值），所有调用方在此统一拦截。
    if (reviewStatus === "pending_publish") {
      return;
    }
    const params = new URLSearchParams({
      status: reviewStatus,
      page: String(page),
      limit: String(reviewPagination.limit),
    });
    const keyword = reviewKeyword.trim();
    if (keyword.length > 0) {
      params.set("q", keyword);
    }
    const availabilitySeq = ++aiFeedbackAvailabilitySeqRef.current;
    setReviewLoading(true);
    try {
      const data = await api<{ posts: ReviewPostItem[]; pagination: Pagination; aiFeedbackEnabled?: boolean; aiReviewEnabled?: boolean }>(`/api/review/posts?${params}`);
      setReviewPosts(data.posts);
      setReviewPagination(data.pagination);
      applyAiFeedbackAvailability(data.aiFeedbackEnabled !== false, availabilitySeq, data.aiReviewEnabled === true);
    } finally {
      setReviewLoading(false);
    }
  }

  async function refreshPublishedFeed(page = publishedPage, tagFilter = publishedTagFilter) {
    const requestSeq = ++publishedRequestSeqRef.current;
    const foregroundSeq = ++publishedForegroundSeqRef.current;
    const params = new URLSearchParams({
      page: String(page),
      limit: String(publishedPagination.limit),
    });
    if (tagFilter !== "all") {
      params.set("tag", tagFilter);
    }
    setPublishedLoading(true);
    try {
      const data = await api<{ items: PublishedFeedItem[]; pagination: Pagination }>(`/api/posts/published?${params}`);
      if (requestSeq !== publishedRequestSeqRef.current) return;
      publishedItemsRef.current = data.items;
      setPublishedItems(data.items);
      setPublishedPagination(data.pagination);
    } finally {
      if (foregroundSeq === publishedForegroundSeqRef.current) {
        setPublishedLoading(false);
      }
    }
  }

  // 指标刷新轮询专用：只静默拉取当前已发布列表（带当前筛选/关键词），不触发整页刷新加载态。
  async function refreshPublishedFeedSilently() {
    const query = publishedQueryRef.current;
    const requestSeq = ++publishedRequestSeqRef.current;
    const params = new URLSearchParams({
      page: String(query.page),
      limit: String(query.limit),
    });
    if (query.tagFilter !== "all") {
      params.set("tag", query.tagFilter);
    }
    const keyword = query.keyword.trim();
    if (keyword) {
      params.set("q", keyword);
    }
    const data = await api<{ items: PublishedFeedItem[]; pagination: Pagination }>(`/api/posts/published?${params}`);
    const currentQuery = publishedQueryRef.current;
    if (
      requestSeq !== publishedRequestSeqRef.current
      || currentQuery.page !== query.page
      || currentQuery.tagFilter !== query.tagFilter
      || currentQuery.keyword !== query.keyword
      || currentQuery.limit !== query.limit
    ) {
      return;
    }
    publishedItemsRef.current = data.items;
    setPublishedItems(data.items);
    setPublishedPagination(data.pagination);
  }

  async function refreshPublishedTags() {
    const data = await api<{ tags: PostTag[] }>("/api/post-tags");
    setPublishedTags(data.tags);
    let nextFilter = publishedTagFilter;
    if (publishedTagFilter !== "all" && !data.tags.some((tag) => tag.id === publishedTagFilter)) {
      nextFilter = "all";
      setPublishedTagFilter(nextFilter);
      setPublishedPage(1);
    }
    return nextFilter;
  }

  function changePublishedTagFilter(value: string) {
    setPublishedTagFilter(value);
    setPublishedPage(1);
  }

  async function runPublishedTagMaintenance() {
    const lookbackDays = Number(tagMaintenanceDays);
    setTagMaintenanceBusy(true);
    try {
      // 整理含 LLM 重试、耗时可达数分钟（超过网关超时）：后端改为后台执行，这里只负责发起。
      await api<{ ok: true; started: true }>("/api/post-tags/maintain", {
        method: "POST",
        body: JSON.stringify({ lookbackDays }),
      });
      toast.success(`标签整理已在后台开始（近 ${lookbackDays} 天）：完成后刷新页面即可看到新标签与归类，失败会自动重试。`);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "标签整理发起失败");
    } finally {
      setTagMaintenanceBusy(false);
    }
  }

  // 手动删除标签：级联移除所有稿件上的该标签；当前筛选若正停在被删标签上则回到「全部」。
  async function submitDeleteTag() {
    const tag = tagDeleteTarget;
    if (!tag) {
      return;
    }
    setTagDeleteBusy(true);
    try {
      await api(`/api/post-tags/${tag.id}`, { method: "DELETE" });
      toast.success(`已删除标签「${tag.name}」`);
      setTagDeleteTarget(null);
      const nextFilter = publishedTagFilter === tag.id ? "all" : publishedTagFilter;
      if (publishedTagFilter === tag.id) {
        setPublishedTagFilter("all");
      }
      await refreshPublishedTags();
      await refreshPublishedFeed(1, nextFilter);
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除标签失败");
    } finally {
      setTagDeleteBusy(false);
    }
  }

  // 手动新建标签 + AI 回溯打标。同名标签已存在时不挡路：定位现有标签继续回溯，
  // 因此「再次输入同名标签」就是存量稿件未处理完时的续跑入口。
  async function submitCreateTagWithBackfill() {
    const tagName = tagCreateName.trim();
    if (!tagName) {
      return;
    }
    setTagCreateBusy(true);
    try {
      let tag = publishedTags.find((t) => t.name === tagName);
      let existed = Boolean(tag);
      if (!tag) {
        try {
          tag = (await api<{ tag: PostTag }>("/api/post-tags/create", {
            method: "POST",
            body: JSON.stringify({ tagName, description: tagCreateDesc.trim() || undefined }),
          })).tag;
        } catch (createError) {
          // 并发竞态或列表过期导致 409：从标签列表定位现有标签后继续回溯。
          const tags = await api<{ tags: PostTag[] }>("/api/post-tags").catch(() => null);
          tag = tags?.tags.find((t) => t.name === tagName);
          if (!tag) {
            throw createError;
          }
          existed = true;
        }
      }
      try {
        const backfill = await api<{ result: { scannedCount: number; assignedCount: number; skippedCount: number; failedChunks: number; completed: boolean } }>(
          `/api/post-tags/${tag.id}/backfill`,
          { method: "POST", body: JSON.stringify({ lookbackDays: Number(tagCreateDays) }) },
        );
        toast.success(
          (existed ? `标签「${tagName}」已存在，继续回溯打标：` : `标签「${tagName}」已创建：`)
            + `AI 扫描近 ${tagCreateDays} 天 ${backfill.result.scannedCount} 条稿件，归类 ${backfill.result.assignedCount} 条`
            + (backfill.result.skippedCount > 0 ? `，${backfill.result.skippedCount} 条因标签数已达上限跳过` : "")
            + (backfill.result.failedChunks > 0 ? `；${backfill.result.failedChunks} 批次归类失败，可稍后重试` : "")
            + (!backfill.result.completed ? "；本次触达处理预算，剩余稿件可再次回溯续跑" : ""),
        );
      } catch (backfillError) {
        toast.warning(`标签「${tagName}」${existed ? "回溯打标未完成" : "已创建，但回溯打标未完成"}：${backfillError instanceof Error ? backfillError.message : "可稍后重试"}`);
      }
      setTagCreateOpen(false);
      setTagCreateName("");
      setTagCreateDesc("");
      // 回溯打标会给存量稿件打上新标签：标签列表和已发布列表都要刷新才反映最新归类。
      await refreshPublishedTags();
      await refreshPublishedFeed(1, publishedTagFilter);
      void onRefresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "创建标签失败");
    } finally {
      setTagCreateBusy(false);
    }
  }

  async function cancelAutoDecision(post: ReviewPostItem) {
    const analysisId = post.aiAutoDecision?.analysisId;
    if (!analysisId || busyPostId) return;
    setBusyPostId(post.id);
    try {
      await api(`/api/review/ai-auto-decision/${analysisId}/revert`, { method: "POST" });
      toast.success("自动决定已拦截，稿件保留在人工审核队列。");
      await refreshReviewPosts(reviewPagination.page);
    } catch (caught) { toast.error(caught instanceof Error ? caught.message : "拦截自动决定失败"); }
    finally { setBusyPostId(""); }
  }

  async function submitAiFeedback(post: ReviewPostItem, humanAction: "approve" | "reject", matched: boolean) {
    if (!aiFeedbackEnabledRef.current) {
      toast.error("人工审核反馈已关闭");
      return;
    }
    const analysisId = post.aiReview?.analysisId;
    if (post.status === "pending_approval") {
      toast.error("请先完成人工审核，再评价 AI 判断");
      return;
    }
    if (!analysisId || !post.aiReview?.assessment) return;
    try {
      await api(`/api/review/ai-feedback/${analysisId}`, { method: "POST", body: JSON.stringify({ matched, humanAction, analysisMode: post.aiReview.mode }) });
      toast.success(matched ? "已记录 AI 判断正确" : "已记录人工纠正，作为后续改进样本");
    } catch (error) { toast.error(error instanceof Error ? error.message : "AI 反馈保存失败"); }
  }

  async function retryAiReview(post: ReviewPostItem) {
    if (aiRetryBusyId) return;
    setAiRetryBusyId(post.id);
    try {
      await api(`/api/review/posts/${post.id}/ai-reassess`, { method: "POST" });
      toast.success("已重新发起 AI 分析，完成后刷新页面即可看到结果");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "重新发起 AI 分析失败");
    } finally {
      setAiRetryBusyId("");
    }
  }

  async function reviewPost(id: string, action: "approve" | "reject", comment?: string) {
    setBusyPostId(id);
    const reviewed = detailPostId === id ? detailPost : reviewPosts.find((post) => post.id === id);
    try {
      const result = await api<{ ok: boolean; operateMode?: "bot" | "manual" }>(`/api/review/posts/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify(comment ? { comment } : {}),
      });
      toast.success(
        action === "approve"
          ? (result.operateMode === "manual"
            ? "已通过，稿件已进入「待发布」，请到待发布页手动发到 QQ 空间。"
            : "已通过，正在生成发布任务。")
          : "已拒绝。",
      );
      if (aiFeedbackEnabledRef.current && reviewed?.aiReview?.analysisId) {
        const wantsFeedback = window.confirm("是否记录本次 AI 审核反馈？取消表示暂不反馈，不影响已完成的人工审核。");
        if (wantsFeedback) {
          const matched = window.confirm("人工结论与 AI 建议一致吗？确定为一致，取消为人工覆盖。");
          try {
            await api(`/api/review/ai-feedback/${reviewed.aiReview.analysisId}`, { method: "POST", body: JSON.stringify({ matched, humanAction: action, analysisMode: reviewed.aiReview.mode, humanComment: comment ?? null }) });
          } catch (feedbackError) {
            toast.error(feedbackError instanceof Error ? `反馈未保存；稿件审核已完成：${feedbackError.message}` : "反馈未保存；稿件审核已完成");
          }
        }
      }
      try { await refreshAll(); } catch (refreshError) { toast.error(refreshError instanceof Error ? `审核已完成，但列表刷新失败：${refreshError.message}` : "审核已完成，但列表刷新失败"); }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "审核失败");
    } finally {
      setBusyPostId("");
    }
  }

  async function approveAllPosts() {
    setApproveAllBusy(true);
    try {
      const data = await api<{ ok: boolean; approved: number; operateMode?: "bot" | "manual" }>("/api/review/posts/approve-all", {
        method: "POST",
        body: JSON.stringify({}),
      });
      toast.success(
        data.approved > 0
          ? (data.operateMode === "manual"
            ? `已通过 ${data.approved} 条稿件，它们已进入「待发布」，请手动发到 QQ 空间。`
            : `已通过 ${data.approved} 条稿件，正在生成发布任务。`)
          : "当前没有待审核稿件。",
      );
      setApproveAllOpen(false);
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "一键通过失败");
    } finally {
      setApproveAllBusy(false);
    }
  }

  async function approveGraduation(target: GraduationItem) {
    try {
      await api(`/api/graduations/${encodeURIComponent(target.id)}/approve`, { method: "POST" });
      toast.success(`已通过毕业去向 #${target.displayId}`);
      graduationReview.reload();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "操作失败");
    }
  }

  async function submitGraduationReject(target: GraduationItem, reason: string) {
    await api(`/api/graduations/${encodeURIComponent(target.id)}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
    toast.success(`已驳回毕业去向 #${target.displayId}`);
    graduationReview.reload();
  }

  async function cancelPost(id: string) {
    setBusyCancelPostId(id);
    try {
      await api(`/api/posts/${id}/cancel`, {
        method: "POST",
      });
      toast.success("稿件已取消。");
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "取消失败");
    } finally {
      setBusyCancelPostId("");
    }
  }

  async function toggleFollowPost(post: PostItem) {
    const next = !post.following;
    setBusyFollowPostId(post.id);
    try {
      await api(`/api/posts/${post.id}/follow`, {
        method: next ? "POST" : "DELETE",
      });
      toast.success(next ? "已关注，有新评论会每 12 小时私信提醒你。" : "已取消关注。");
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "操作失败");
    } finally {
      setBusyFollowPostId("");
    }
  }

  async function setAutoFollowOwnPosts(enabled: boolean) {
    setAutoFollowBusy(true);
    try {
      await api("/api/me/settings", {
        method: "PATCH",
        body: JSON.stringify({ autoFollowOwnPosts: enabled }),
      });
      toast.success(enabled ? "已开启：新稿件发出后会自动关注评论。" : "已关闭自动关注。");
      await onRefreshMe();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "设置失败");
    } finally {
      setAutoFollowBusy(false);
    }
  }

  async function deletePostComment(postId: string, commentId: string, attemptId: string | null): Promise<boolean> {
    if (!window.confirm("确定删除这条评论吗？删除后不可恢复。")) {
      return false;
    }
    setBusyCommentKey(`${postId}:${commentId}`);
    let response: { ok?: boolean; results?: Array<{ localOnly?: boolean; message?: string }> } | null = null;
    try {
      response = await api<{ ok?: boolean; results?: Array<{ localOnly?: boolean; message?: string }> }>(`/api/posts/${postId}/comments/${commentId}`, {
        method: "DELETE",
        ...(attemptId ? { body: JSON.stringify({ attemptId }) } : {}),
      });
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除失败");
      setBusyCommentKey("");
      return false;
    }
    const localOnlyResult = Array.isArray(response?.results)
      ? response.results.find((item) => item.localOnly)
      : undefined;
    if (localOnlyResult) {
      toast.warning(localOnlyResult.message || "站内评论已删除；空间楼中楼回复暂不支持从网页删除，请到 QQ 空间手动删除");
    } else {
      toast.success("评论已删除。");
    }
    // 删除已经成功：只做静默刷新，避免进入加载态卸载评论面板而丢失未发送草稿与回复目标。
    try {
      if (activeTab === "published") {
        await refreshPublishedFeedSilently();
      }
    } catch {
      // 忽略静默刷新失败，评论区会在本地重新拉取。
    }
    // 「那年今日」面板改为后台重拉（不重挂载），保留已挂载评论区的草稿。
    setHistoryPanelReloadKey((key) => key + 1);
    setBusyCommentKey("");
    return true;
  }

  // 手动刷新一条（或一批）稿件的 QZone 指标与评论：入队刷新任务后轮询队列状态。
  // 不以 metric.checkedAt 判断完成：服务端 claim 会提前改写它，此时 QZone 请求还没返回；
  // 改为查询任务是否仍在队列/处理中，完成后静默拉取列表；CommentsPanel 随快照时间变化自动重拉评论。
  async function refreshPostQzoneMetrics(itemKey: string, postIds: string[]) {
    if (postIds.length === 0 || busyMetricRefreshRef.current) {
      return;
    }
    busyMetricRefreshRef.current = true;
    setBusyMetricRefreshKey(itemKey);
    try {
      const result = await api<{ enqueued: number; total: number; attemptIds?: string[] }>("/api/posts/qzone-metrics/refresh", {
        method: "POST",
        body: JSON.stringify({ postIds }),
      });
      const attemptIds = Array.isArray(result.attemptIds) ? result.attemptIds : [];
      toast.success(result.enqueued > 0 ? "已加入刷新队列，稍候自动更新。" : "刷新任务已在队列中，请稍候。");
      let completed = attemptIds.length === 0;
      if (!completed) {
        const attemptIdChunks: string[][] = [];
        for (let index = 0; index < attemptIds.length; index += 40) {
          attemptIdChunks.push(attemptIds.slice(index, index + 40));
        }
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 2_000));
          try {
            await refreshPublishedFeedSilently();
          } catch {
            // 单次轮询拉取失败不打断整体流程，下一轮继续尝试。
          }
          try {
            const pendingIds: string[] = [];
            let allQueriesSucceeded = true;
            for (const chunk of attemptIdChunks) {
              const statusUrl = `/api/posts/qzone-metrics/refresh-status?attemptIds=${encodeURIComponent(chunk.join(","))}`;
              try {
                const status = await api<{ pendingAttemptIds: string[] }>(statusUrl);
                pendingIds.push(...status.pendingAttemptIds);
              } catch {
                allQueriesSucceeded = false;
              }
            }
            if (allQueriesSucceeded && pendingIds.length === 0) {
              completed = true;
              break;
            }
          } catch {
            // 状态查询偶发失败时继续下一轮，直到轮询上限。
          }
        }
      }
      // 任务完成（或轮询窗口结束）后再拉一次，把最终指标与快照时间写回界面。
      try {
        await refreshPublishedFeedSilently();
      } catch {
        // 最终拉取失败时保留上一轮结果，不额外报错打断关闭加载态。
      }
      if (!completed) {
        toast.info("刷新任务仍在后台处理，完成后可再点一次刷新查看。");
      }
      setHistoryPanelReloadKey((key) => key + 1);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "刷新失败");
    } finally {
      busyMetricRefreshRef.current = false;
      setBusyMetricRefreshKey("");
    }
  }

  async function requestRecallPost(post: PostItem, reason: string) {
    setBusyRecallPostId(post.id);
    try {
      await api(`/api/posts/${post.id}/recall/request`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      toast.success("已提交撤回申请，等待审核处理。");
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "申请撤回失败");
    } finally {
      setBusyRecallPostId("");
    }
  }

  async function approveRecallPost(post: ReviewPostItem) {
    setBusyPostId(post.id);
    try {
      await api(`/api/review/posts/${post.id}/recall/approve`, {
        method: "POST",
      });
      toast.success("已执行撤回。");
      await refreshAll();
    } catch (caught) {
      // 无 Bot 模式没有发帖记录：引导去已发布页点「已在空间手动删除」。
      if (caught instanceof Error && caught.message.includes("没有可撤回的发布记录")) {
        toast.warning(`${caught.message}。请到 QQ 空间手动删除说说，再在「已发布」里点「已在空间手动删除」完成撤回。`, { duration: 10000 });
      } else {
        toast.error(caught instanceof Error ? caught.message : "撤回失败");
      }
      await refreshAll();
    } finally {
      setBusyPostId("");
    }
  }

  async function rejectRecallPost(post: ReviewPostItem) {
    setBusyPostId(post.id);
    try {
      await api(`/api/review/posts/${post.id}/recall/reject`, {
        method: "POST",
      });
      toast.success("已拒绝撤回申请，稿件恢复为已发表。");
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "拒绝撤回失败");
      await refreshAll();
    } finally {
      setBusyPostId("");
    }
  }

  async function ignoreRecallPost(post: ReviewPostItem) {
    setBusyPostId(post.id);
    try {
      await api(`/api/review/posts/${post.id}/recall/ignore`, {
        method: "POST",
      });
      toast.success("已忽略撤回申请，可在“已忽略撤回”筛选中找回。");
      await refreshAll();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "忽略撤回失败");
    } finally {
      setBusyPostId("");
    }
  }

  async function adminRecallPost(post: ReviewPostItem, options: { silent?: boolean } = {}) {
    setBusyPostId(post.id);
    try {
      await api(`/api/review/posts/${post.id}/recall/admin`, {
        method: "POST",
        body: JSON.stringify(options.silent ? { silent: true } : {}),
      });
      toast.success(options.silent ? "已静默撤回稿件，未通知作者。" : "已撤回稿件。");
      await refreshAll();
    } catch (caught) {
      if (caught instanceof Error && caught.message.includes("没有可撤回的发布记录")) {
        toast.warning(`${caught.message}。请到 QQ 空间手动删除说说，再在「已发布」里点「已在空间手动删除」完成撤回。`, { duration: 10000 });
      } else {
        toast.error(caught instanceof Error ? caught.message : "撤回失败");
      }
      await refreshAll();
    } finally {
      setBusyPostId("");
    }
  }

  async function confirmRecallAction() {
    if (!recallConfirm.open || !recallConfirm.post) {
      return;
    }
    const { mode, post } = recallConfirm;
    const reason = recallReason.trim();
    if (mode === "request" && reason.length === 0) {
      toast.error("请填写撤回理由。");
      return;
    }
    setRecallConfirm({ open: false, mode: null, post: null });
    setRecallReason("");
    if (mode === "request") {
      await requestRecallPost(post, reason);
      return;
    }
    if (mode === "reject") {
      await rejectRecallPost(post);
      return;
    }
    if (mode === "admin") {
      await adminRecallPost(post);
      return;
    }
    if (mode === "admin-silent") {
      await adminRecallPost(post, { silent: true });
      return;
    }
    await approveRecallPost(post);
  }

  async function submitReject() {
    const reason = rejectDialog.reason.trim();
    if (!rejectDialog.postId || reason.length === 0) {
      toast.error("请填写拒绝理由。");
      return;
    }
    await reviewPost(rejectDialog.postId, "reject", reason);
    setRejectDialog({ open: false, postId: "", displayId: null, reason: "" });
  }

  async function rejectWithoutReason() {
    if (!rejectDialog.postId) {
      return;
    }
    await reviewPost(rejectDialog.postId, "reject", "未填写具体理由");
    setRejectDialog({ open: false, postId: "", displayId: null, reason: "" });
  }

  async function openRenderPreview(post: PostItem) {
    setPreview((current) => {
      if (current.url) {
        URL.revokeObjectURL(current.url);
      }
      return {
        open: true,
        loading: true,
        error: "",
        url: "",
        title: `稿件 ${post.displayId} 渲染预览`,
      };
    });

    try {
      const response = await fetch(`/api/posts/${post.id}/render-preview`, {
        credentials: "include",
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || `预览失败：${response.status}`);
      }
      const url = URL.createObjectURL(await response.blob());
      setPreview((current) => ({
        ...current,
        loading: false,
        url,
      }));
    } catch (caught) {
      setPreview((current) => ({
        ...current,
        loading: false,
        error: caught instanceof Error ? caught.message : "渲染预览失败",
      }));
    }
  }

  function openImagePreview(images: PostImage[], index: number, title: string) {
    setImagePreview({
      open: true,
      images,
      index,
      title,
    });
  }

  function shiftImagePreview(offset: number) {
    setImagePreview((current) => {
      if (current.images.length === 0) {
        return current;
      }
      return {
        ...current,
        index: (current.index + offset + current.images.length) % current.images.length,
      };
    });
  }

  const activePreviewImage = imagePreview.images[imagePreview.index] ?? null;
  const reviewStatusFilterOptions = reviewPendingPublishActive
    ? [...reviewStatusOptions, pendingPublishReviewOption]
    : reviewStatusOptions;
  const reviewStatusLabel = reviewStatusFilterOptions.find((option) => option.value === reviewStatus)?.label ?? "筛选";
  const filteredReviewPosts = reviewPosts.filter((post) => !pendingRecallPosts.some((recallPost) => recallPost.id === post.id));
  const detailPost = detailPostId ? pendingRecallPosts.find((post) => post.id === detailPostId) ?? reviewPosts.find((post) => post.id === detailPostId) ?? null : null;

  function setReviewPageWithQuery(page: number) {
    setReviewPage(page);
    writeQueryParams({ review_page: page > 1 ? page : null, page: null });
  }

  function setReviewStatusWithQuery(value: ReviewStatusFilter) {
    setReviewStatus(value);
    setReviewPage(1);
    writeReviewListPreferences(tenantId, { status: value, keyword: reviewKeyword });
    writeQueryParams({ status: value === "pending_approval" ? null : value, review_page: null, page: null, post: null });
    setDetailPostId("");
  }

  function applyReviewFilters() {
    const keyword = reviewKeyword.trim();
    setReviewPage(1);
    setDetailPostId("");
    writeReviewListPreferences(tenantId, { status: reviewStatus, keyword });
    writeQueryParams({ review_q: keyword || null, q: null, status: reviewStatus === "pending_approval" ? null : reviewStatus, review_page: null, page: null, post: null });
    void refreshReviewPosts(1);
  }

  function openPostDetail(postId: string) {
    setDetailPostId(postId);
    writeQueryParams({ post: postId }, "push");
  }

  function closePostDetail() {
    setDetailPostId("");
    writeQueryParams({ post: null });
  }

  async function searchMinePosts(page = 1) {
    const keyword = mineKeyword.trim();
    if (!keyword) {
      setMineSearchPosts(null);
      setMineSearchPagination(null);
      return;
    }
    setMineSearchLoading(true);
    try {
      const data = await api<{ posts: PostItem[]; pagination: Pagination }>(`/api/posts/mine?q=${encodeURIComponent(keyword)}&page=${page}&limit=${minePagination.limit}`);
      setMineSearchPosts(data.posts);
      setMineSearchPagination(data.pagination);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "搜索失败");
    } finally {
      setMineSearchLoading(false);
    }
  }

  function clearMineSearch() {
    setMineKeyword("");
    setMineSearchPosts(null);
    setMineSearchPagination(null);
  }

  function searchMinePostsPage(page: number) {
    void searchMinePosts(page);
  }

  async function searchPublishedFeed(page = 1) {
    const keyword = publishedKeyword.trim();
    const requestSeq = ++publishedRequestSeqRef.current;
    const foregroundSeq = ++publishedForegroundSeqRef.current;
    const params = new URLSearchParams({
      page: String(page),
      limit: String(publishedPagination.limit),
    });
    if (publishedTagFilter !== "all") {
      params.set("tag", publishedTagFilter);
    }
    if (keyword) {
      params.set("q", keyword);
    }
    setPublishedLoading(true);
    try {
      const data = await api<{ items: PublishedFeedItem[]; pagination: Pagination }>(`/api/posts/published?${params}`);
      if (requestSeq !== publishedRequestSeqRef.current) return;
      publishedItemsRef.current = data.items;
      setPublishedItems(data.items);
      setPublishedPagination(data.pagination);
    } catch (caught) {
      if (requestSeq === publishedRequestSeqRef.current) {
        toast.error(caught instanceof Error ? caught.message : "搜索失败");
      }
    } finally {
      if (foregroundSeq === publishedForegroundSeqRef.current) {
        setPublishedLoading(false);
      }
    }
  }

  function clearPublishedSearch() {
    setPublishedKeyword("");
    setPublishedPage(1);
    void refreshPublishedFeed(1);
  }

  return (
    <MarkdownContext.Provider value={Boolean(enableMarkdownRender)}>
    <ImageLightboxContext.Provider value={openImagePreview}>
    <div className="flex h-full min-h-0 flex-col px-4 pt-4">
      <Tabs value={activeTab} onValueChange={(value) => onTabChange(value as PostsTab)} className="min-h-0 flex-1">
        <div className="flex items-center justify-between gap-3">
          <TabsList className={postTabsListClassName}>
            {canReview ? (
              <TabsTrigger value="review" className={postTabsTriggerClassName}>
                审核稿件
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="mine" className={postTabsTriggerClassName}>
              你的稿件
            </TabsTrigger>
            <TabsTrigger value="published" className={postTabsTriggerClassName}>
              已发布
            </TabsTrigger>
            {showPendingPublishTab ? (
              <TabsTrigger value="pendingPublish" className={postTabsTriggerClassName}>
                待发布
                {pendingPublishBadgeCount > 0 ? (
                  <span className="ml-1 rounded-full bg-amber-500/15 px-1.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                    {pendingPublishBadgeCount}
                  </span>
                ) : null}
              </TabsTrigger>
            ) : null}
            {showFeedbackTab ? (
              <TabsTrigger value="feedback" className={postTabsTriggerClassName}>
                意见
              </TabsTrigger>
            ) : null}
            {showHistoryTab ? (
              <TabsTrigger value="history" className={postTabsTriggerClassName}>
                那年今日
              </TabsTrigger>
            ) : null}
          </TabsList>
          <div className="flex shrink-0 items-center gap-3">
            <label className="flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap text-xs font-bold text-slate-500" title="开启后，你的每条稿件发布成功时会自动关注其评论，新评论每 12 小时私信提醒你">
              <Switch checked={autoFollowOwnPosts} disabled={autoFollowBusy} onCheckedChange={(value) => void setAutoFollowOwnPosts(value)} />
              <span className="hidden sm:inline">自动关注对我的稿件评论</span>
              <span className="sm:hidden">自动关注</span>
            </label>
            <Button variant="outline" size="sm" disabled={mineLoading || reviewLoading || pendingRecallLoading} onClick={() => void refreshAll()}>
              刷新
            </Button>
          </div>
        </div>
        <TabsContent value="mine" className="mt-3 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
          <div className="mb-3 flex items-center gap-2">
            <input
              value={mineKeyword}
              className="h-9 flex-1 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
              placeholder="按内容或编号搜索你的稿件"
              onChange={(event) => setMineKeyword(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  void searchMinePosts();
                }
              }}
            />
            <Button variant="outline" size="sm" className="h-9 shrink-0 font-bold" disabled={mineSearchLoading} onClick={() => void searchMinePosts()}>
              <SearchIcon className="mr-1 size-4" />
              搜索
            </Button>
            {mineKeyword ? (
              <Button variant="ghost" size="sm" className="h-9 shrink-0 text-slate-500" onClick={clearMineSearch}>
                清除
              </Button>
            ) : null}
          </div>
          {mineSearchLoading ? (
            <LoadingBlock title="正在搜索你的稿件..." />
          ) : mineSearchPosts !== null ? (
            <>
              <div className="mb-2 text-xs font-semibold text-slate-500">
                搜索 "{mineKeyword}" 的结果（共 {mineSearchPagination?.total ?? 0} 条）
              </div>
              <PostList
                posts={mineSearchPosts}
                busyCancelPostId={busyCancelPostId}
                busyRecallPostId={busyRecallPostId}
                busyFollowPostId={busyFollowPostId}
                onPreview={(post) => void openRenderPreview(post)}
                onImagePreview={(post, images, index) => openImagePreview(images, index, `稿件 ${post.displayId} 上传图片`)}
                onCancel={(post) => void cancelPost(post.id)}
                onRecall={(post) => {
                  setRecallReason("");
                  setRecallConfirm({ open: true, mode: "request", post });
                }}
                onToggleFollow={(post) => void toggleFollowPost(post)}
              />
              {mineSearchPagination ? (
                <PaginationControls pagination={mineSearchPagination} busy={mineSearchLoading} onPageChange={searchMinePostsPage} />
              ) : null}
            </>
          ) : mineLoading ? (
            <LoadingBlock title="正在加载你的稿件..." />
          ) : (
            <>
              <PostList
                posts={posts}
                busyCancelPostId={busyCancelPostId}
                busyRecallPostId={busyRecallPostId}
                busyFollowPostId={busyFollowPostId}
                onPreview={(post) => void openRenderPreview(post)}
                onImagePreview={(post, images, index) => openImagePreview(images, index, `稿件 ${post.displayId} 上传图片`)}
                onCancel={(post) => void cancelPost(post.id)}
                onRecall={(post) => {
                  setRecallReason("");
                  setRecallConfirm({ open: true, mode: "request", post });
                }}
                onToggleFollow={(post) => void toggleFollowPost(post)}
              />
              <PaginationControls pagination={minePagination} busy={mineLoading} onPageChange={onMinePageChange} />
            </>
          )}
        </TabsContent>
        <TabsContent value="published" className="mt-3 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
          <div className="mb-3 flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
            <PublishedTagFilter
              tags={publishedTags}
              value={publishedTagFilter}
              onChange={changePublishedTagFilter}
              canDelete={isAdmin}
              onDeleteTag={(tag) => setTagDeleteTarget(tag)}
            />
            <div className="flex items-center gap-2">
              <input
                value={publishedKeyword}
                className="h-8 flex-1 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400 md:w-48"
                placeholder="搜索已发布稿件..."
                onChange={(event) => setPublishedKeyword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    setPublishedPage(1);
                    void searchPublishedFeed(1);
                  }
                }}
              />
              <Button variant="outline" size="sm" className="h-8 shrink-0 font-bold" disabled={publishedLoading} onClick={() => { setPublishedPage(1); void searchPublishedFeed(1); }}>
                <SearchIcon className="size-4" />
              </Button>
              {publishedKeyword ? (
                <Button variant="ghost" size="sm" className="h-8 shrink-0 text-xs text-slate-500" onClick={clearPublishedSearch}>
                  清除
                </Button>
              ) : null}
            </div>
            {isAdmin ? (
              <div className="flex flex-wrap items-center gap-2">
                <PublishedTagMaintenanceToolbar
                  value={tagMaintenanceDays}
                  busy={tagMaintenanceBusy}
                  onChange={setTagMaintenanceDays}
                  onRun={() => void runPublishedTagMaintenance()}
                />
                <Button variant="outline" size="sm" className="h-8 shrink-0 font-bold" disabled={tagCreateBusy} onClick={() => setTagCreateOpen(true)}>
                  <PlusIcon className="mr-1 size-4" />
                  新建标签
                </Button>
              </div>
            ) : null}
          </div>
          {publishedLoading ? (
            <LoadingBlock title="正在加载已发布稿件..." />
          ) : publishedItems.length === 0 ? (
            <EmptyCard title={publishedTagFilter === "all" ? "还没有已发布的稿件" : "这个标签下还没有已发布稿件"} />
          ) : (
            <>
              <div className="space-y-3">
                {publishedItems.map((item) => (
                  <PublishedFeedCard
                    key={item.key}
                    item={item}
                    canViewIdentity={canReview}
                    canViewDeleted={canReview}
                    onImagePreview={(images, index, title) => openImagePreview(images, index, title)}
                    commentModeration={enableCommentManagement ? {
                      canDeleteAny: isAdmin,
                      canDeleteOwn: Boolean(allowUserDeleteOwnPostComments),
                      busyKey: busyCommentKey,
                      onDelete: (postId, commentId, attemptId) => void deletePostComment(postId, commentId, attemptId),
                    } : null}
                    metricRefresh={isAdmin && item.posts.length > 0 ? {
                      busy: busyMetricRefreshKey === item.key,
                      onRefresh: () => void refreshPostQzoneMetrics(item.key, item.posts.map((post) => post.id)),
                    } : null}
                    enableWebComments={Boolean(enableWebComments)}
                    enableCommentQzoneSync={Boolean(enableCommentQzoneSync)}
                    onDeleteComment={deletePostComment}
                    recallAction={isAdmin && item.kind === "single" && item.posts[0] && (item.manualPublishedAt || item.manualPublishUrl || !item.hasPublishRecord) ? {
                      busy: busyManualRecallKey === item.posts[0]!.id,
                      onConfirmDeleted: () => void confirmManualRecallDone(item.posts[0]!.displayId, item.posts[0]!.id),
                    } : null}
                    revertAction={isAdmin && item.manualPublishedAt && item.kind === "single" && item.posts[0] ? {
                      busy: busyManualRevertKey === item.posts[0]!.id,
                      onRevert: () => void revertManualPublishByPostId(item.posts[0]!.id, item.posts[0]!.displayId),
                    } : null}
                  />
                ))}
              </div>
              <PaginationControls pagination={publishedPagination} busy={publishedLoading} onPageChange={setPublishedPage} />
            </>
          )}
        </TabsContent>
        {showHistoryTab ? (
          <TabsContent value="history" className="mt-3 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
            {/* 递增 reloadKey 让面板后台重拉数据，不重挂载评论面板（保留草稿）。 */}
            <TodayInHistoryPanel
                reloadKey={historyPanelReloadKey}
                renderItem={(item) => (
                  <PublishedFeedCard
                    item={item}
                    canViewIdentity={canReview}
                    canViewDeleted={canReview}
                    onImagePreview={(images, index, title) => openImagePreview(images, index, title)}
                    commentModeration={enableCommentManagement ? {
                      canDeleteAny: isAdmin,
                      canDeleteOwn: Boolean(allowUserDeleteOwnPostComments),
                      busyKey: busyCommentKey,
                      onDelete: (postId, commentId, attemptId) => void deletePostComment(postId, commentId, attemptId),
                    } : null}
                    metricRefresh={isAdmin && item.posts.length > 0 ? {
                      busy: busyMetricRefreshKey === item.key,
                      onRefresh: () => void refreshPostQzoneMetrics(item.key, item.posts.map((post) => post.id)),
                    } : null}
                    enableWebComments={Boolean(enableWebComments)}
                    enableCommentQzoneSync={Boolean(enableCommentQzoneSync)}
                    onDeleteComment={deletePostComment}
                  />
                )}
              />
          </TabsContent>
        ) : null}
        {showPendingPublishTab ? (
          <TabsContent value="pendingPublish" className="mt-3 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
            {renderPendingPublishPanel()}
          </TabsContent>
        ) : null}
        {showFeedbackTab ? (
          <TabsContent value="feedback" className="mt-3 min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
            <div className="mb-3 flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-500">
                {feedbackScope === "all" ? "本墙全部意见" : "你提交的意见"}
                {feedbackPagination.total > 0 ? ` · 共 ${feedbackPagination.total} 条` : ""}
              </p>
              <Button variant="outline" size="sm" disabled={feedbackLoading} onClick={() => setFeedbackNonce((n) => n + 1)}>
                刷新
              </Button>
            </div>
            {feedbackLoading && feedbackItems.length === 0 ? (
              <LoadingBlock title="正在加载意见..." />
            ) : feedbackItems.length === 0 ? (
              <EmptyCard title="还没有意见反馈" />
            ) : (
              <>
                <div className="space-y-3">
                  {feedbackItems.map((item) => (
                    <Card key={item.id} className="border-sky-200 bg-white shadow-none dark:border-sky-900 dark:bg-slate-900">
                      <CardContent className="space-y-3 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                          <span className="font-semibold text-slate-700 dark:text-slate-200">
                            {item.canViewIdentity || feedbackScope === "mine"
                              ? `${item.author.displayName || "未设置昵称"} · QQ ${item.author.qqUin}`
                              : "匿名用户"}
                          </span>
                          <div className="flex items-center gap-2">
                            <span>{new Date(item.createdAt).toLocaleString("zh-CN")}</span>
                            {isAdmin ? (
                              <Button
                                size="xs"
                                variant="destructive"
                                disabled={feedbackDeleteBusy}
                                onClick={() => setFeedbackDeleteTarget(item)}
                              >
                                <Trash2Icon />
                                删除
                              </Button>
                            ) : null}
                          </div>
                        </div>
                        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-900 dark:text-slate-100">
                          {item.content}
                        </p>
                        {(() => {
                          const thread = item.messages.slice(1);
                          if (thread.length === 0) return null;
                          return (
                            <div className="space-y-2 rounded-md border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                              {thread.map((message: FeedbackMessageItem) => (
                                <div key={message.id} className="space-y-1">
                                  <p className="text-[11px] font-semibold text-slate-500">
                                    {message.role === "admin" ? "管理员" : "用户"}
                                    {message.authorLabel ? ` · ${message.authorLabel}` : ""}
                                    {" · "}
                                    {new Date(message.createdAt).toLocaleString("zh-CN")}
                                  </p>
                                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-800 dark:text-slate-100">
                                    {message.content}
                                  </p>
                                </div>
                              ))}
                            </div>
                          );
                        })()}
                        <div className="space-y-2">
                          <Textarea
                            value={feedbackReplyDrafts[item.id] ?? ""}
                            maxLength={500}
                            placeholder="回复这条意见…"
                            className="min-h-16 resize-none"
                            disabled={feedbackReplyBusyId === item.id}
                            onChange={(event) =>
                              setFeedbackReplyDrafts((drafts) => ({
                                ...drafts,
                                [item.id]: event.target.value,
                              }))
                            }
                          />
                          <div className="flex justify-end">
                            <Button
                              size="sm"
                              disabled={feedbackReplyBusyId === item.id || !(feedbackReplyDrafts[item.id] ?? "").trim()}
                              onClick={() => void submitFeedbackReply(item.id)}
                            >
                              {feedbackReplyBusyId === item.id ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
                              回复
                            </Button>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
                <PaginationControls pagination={feedbackPagination} busy={feedbackLoading} onPageChange={setFeedbackPage} />
              </>
            )}
          </TabsContent>
        ) : null}
        {canReview ? (
          <TabsContent value="review" className="mt-3 flex min-h-0 flex-1 flex-col">
            <div className="mb-2 flex md:hidden">
              <button
                type="button"
                className="flex min-h-9 w-full items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-3 text-left text-sm font-semibold text-slate-800 shadow-sm"
                onClick={() => setMobileFilterOpen(true)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <SlidersHorizontalIcon className="size-4 shrink-0 text-slate-500" />
                  <span className="shrink-0">{reviewStatusLabel}</span>
                  <span className="min-w-0 truncate text-xs font-medium text-slate-500">{reviewKeyword.trim() ? reviewKeyword.trim() : "全部稿件"}</span>
                </span>
                <SearchIcon className="size-4 shrink-0 text-slate-400" />
              </button>
            </div>
            <div className="product-subsection mb-3 hidden gap-2 p-3 md:grid md:grid-cols-[160px_minmax(0,1fr)_auto]">
              <Select value={reviewStatus} onValueChange={(value) => setReviewStatusWithQuery(value as ReviewStatusFilter)}>
                <SelectTrigger className="h-10 w-full bg-white font-bold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {reviewStatusFilterOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <input
                value={reviewKeyword}
                className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
                placeholder="按内容或编号搜索"
                onChange={(event) => setReviewKeyword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    applyReviewFilters();
                  }
                }}
              />
              <Button variant="outline" className="h-10 font-bold" disabled={reviewLoading} onClick={() => {
                applyReviewFilters();
              }}>
                筛选
              </Button>
            </div>
            {reviewStatus === "pending_approval" && reviewKeyword.trim().length === 0 && filteredReviewPosts.length > 0 ? (
              <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-green-200 bg-green-50 px-3 py-2">
                <p className="min-w-0 text-xs font-medium text-green-800">
                  确认本墙待审核稿件均已逐个审核后，可一键全部通过。
                </p>
                <Button
                  className="h-9 shrink-0 bg-green-600 font-bold text-white hover:bg-green-700"
                  disabled={reviewLoading || approveAllBusy}
                  onClick={() => setApproveAllOpen(true)}
                >
                  <CheckIcon className="mr-1 size-4" />
                  一键通过全部
                </Button>
              </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto pb-24 pr-1 md:pb-6">
              {enableGraduation && reviewStatus === "pending_approval" ? (
                <section className="mb-6 rounded-xl border border-violet-200 bg-violet-50/40 p-4 dark:border-violet-500/30 dark:bg-violet-500/10">
                  <div className="mb-3 flex items-center gap-2">
                    <GraduationCapIcon className="size-4 text-violet-600 dark:text-violet-300" />
                    <h3 className="text-sm font-bold text-violet-950 dark:text-violet-100">待审核毕业去向</h3>
                    <span className="ml-auto text-xs font-medium text-violet-700 dark:text-violet-300">共 {graduationReview.items.length} 条</span>
                  </div>
                  {graduationReview.loading && graduationReview.items.length === 0 ? (
                    <p className="py-6 text-center text-xs font-medium text-slate-500">正在加载待审核毕业去向…</p>
                  ) : (
                    <GraduationPendingReview
                      items={graduationReview.items}
                      onApprove={(target) => void approveGraduation(target)}
                      onReject={(target) => setGraduationRejectTarget(target)}
                    />
                  )}
                </section>
              ) : null}
              {reviewStatus === "pending_approval" && enableCampaigns ? (
                <section className="mb-6 rounded-xl border border-amber-200 bg-amber-50/40 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
                  <div className="mb-3 flex items-center gap-2">
                    <UserIcon className="size-4 text-amber-600 dark:text-amber-300" />
                    <h3 className="text-sm font-bold text-amber-950 dark:text-amber-100">待审核投票竞选</h3>
                    <span className="ml-auto text-xs font-medium text-amber-700 dark:text-amber-300">共 {campaignItems.length} 条</span>
                  </div>
                  {campaignLoading && campaignItems.length === 0 ? (
                    <p className="py-6 text-center text-xs font-medium text-slate-500">正在加载待审核投票竞选…</p>
                  ) : campaignItems.length === 0 ? (
                    <p className="py-6 text-center text-xs font-medium text-slate-500">暂无待审核投票竞选。</p>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {campaignItems.map((item) => {
                        const badge = statusBadge(item.status);
                        return (
                          <div key={item.id} className="rounded-lg border border-amber-200 bg-white p-4 dark:border-amber-500/30 dark:bg-white/5">
                            <div className="flex items-start gap-3">
                              {item.coverAttachment ? (
                                <img src={item.coverAttachment.url} alt="" className="h-14 w-12 shrink-0 rounded-md border border-amber-200 object-cover" />
                              ) : (
                                <span className="grid h-14 w-12 shrink-0 place-items-center rounded-md bg-amber-100 text-xs font-semibold text-amber-600">投票竞选</span>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs text-slate-500">#{item.displayId}</span>
                                  <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${badge.className}`}>{badge.text}</span>
                                  {item.adminOnly ? <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-xs font-medium text-indigo-700">仅管理可见</span> : null}
                                  {item.anonymous ? <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-500">匿名</span> : null}
                                </div>
                                <p className="mt-1 line-clamp-2 text-sm font-medium text-slate-900">{item.title}</p>
                                <p className="mt-1 text-xs text-slate-500">{item.options.length} 个选项</p>
                                <div className="mt-3 flex items-center justify-end gap-2">
                                  <Button size="sm" variant="outline" className="border-emerald-200 text-emerald-700 hover:bg-emerald-50" disabled={campaignBusyId === item.id} onClick={() => void approveCampaign(item)}>
                                    {campaignBusyId === item.id ? "通过中..." : "通过"}
                                  </Button>
                                  <Button size="sm" variant="outline" className="border-rose-200 text-rose-600 hover:bg-rose-50" disabled={campaignBusyId === item.id} onClick={() => setCampaignRejectTarget(item)} >拒绝</Button>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              ) : null}
              {reviewPendingPublishActive && reviewStatus === "pending_publish" ? (
                renderPendingPublishPanel()
              ) : (
                <>
                  <PendingRecallQueue
                    posts={pendingRecallPosts}
                    loading={pendingRecallLoading}
                    busyPostId={busyPostId}
                    onPreview={(post) => void openRenderPreview(post)}
                    onImagePreview={(post, images, index) => openImagePreview(images, index, `稿件 ${post.displayId} 上传图片`)}
                    onRecallApprove={(post) => setRecallConfirm({ open: true, mode: "approve", post })}
                    onRecallReject={(post) => setRecallConfirm({ open: true, mode: "reject", post })}
                    onRecallIgnore={(post) => void ignoreRecallPost(post)}
                    onRecallManualComplete={(post) => void confirmManualRecallDone(post.displayId, post.id)}
                    onDetail={(post) => openPostDetail(post.id)}
                  />
                  {reviewLoading ? (
                    <LoadingBlock title="正在加载审核稿件..." />
                  ) : (
                    <>
                      <ReviewList
                        posts={filteredReviewPosts}
                        busyPostId={busyPostId}
                        isAdmin={isAdmin}
                        onPreview={(post) => void openRenderPreview(post)}
                        onImagePreview={(post, images, index) => openImagePreview(images, index, `稿件 ${post.displayId} 上传图片`)}
                        onApprove={(id) => void reviewPost(id, "approve")}
                        onReject={(post) => setRejectDialog({ open: true, postId: post.id, displayId: post.displayId, reason: "" })}
                        onRecallApprove={(post) => setRecallConfirm({ open: true, mode: "approve", post })}
                        onRecallReject={(post) => setRecallConfirm({ open: true, mode: "reject", post })}
                        onRecallDirect={(post) => setRecallConfirm({ open: true, mode: "admin", post })}
                        onRecallDirectSilent={(post) => setRecallConfirm({ open: true, mode: "admin-silent", post })}
                        onRecallManualComplete={(post) => void confirmManualRecallDone(post.displayId, post.id)}
                        onDetail={(post) => openPostDetail(post.id)}
                        onCancelAutoDecision={(post) => void cancelAutoDecision(post)}
                        emptyTitle={pendingRecallPosts.length > 0 ? "当前筛选下没有其他稿件" : "当前筛选下没有稿件"}
                      />
                      <PaginationControls pagination={reviewPagination} busy={reviewLoading} onPageChange={setReviewPageWithQuery} />
                    </>
                  )}
                </>
              )}
            </div>
          </TabsContent>
        ) : null}
      </Tabs>
                <GraduationRejectDialog
                  target={graduationRejectTarget}
                  onClose={() => setGraduationRejectTarget(null)}
                  onSubmit={async (target, reason) => { await submitGraduationReject(target, reason); }}
                />
      <Dialog open={preview.open} onOpenChange={(open) => setPreview((current) => ({ ...current, open }))}>
        <DialogContent className="w-[min(720px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>{preview.title}</DialogTitle>
            <DialogDescription>这里展示实际发布前生成的稿件渲染图。</DialogDescription>
          </DialogHeader>
          <div className="min-h-48 overflow-auto px-5 pb-5">
            {preview.loading ? <p className="py-12 text-center text-sm font-bold text-slate-500">正在渲染...</p> : null}
            {preview.error ? <p className="rounded-md bg-red-50 px-3 py-2 text-sm font-bold text-red-700">{preview.error}</p> : null}
            {preview.url ? <img src={preview.url} alt={preview.title} className="mx-auto w-full max-w-[560px] rounded-md border border-slate-200 bg-white" /> : null}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={mobileFilterOpen} onOpenChange={setMobileFilterOpen}>
        <DialogContent className="w-[min(420px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>筛选审核稿件</DialogTitle>
            <DialogDescription>选择状态，或按内容和编号搜索。</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 px-5 pb-5">
            <label className="grid gap-1 text-sm font-semibold text-slate-800">
              状态
              <Select value={reviewStatus} onValueChange={(value) => setReviewStatusWithQuery(value as ReviewStatusFilter)}>
                <SelectTrigger className="h-10 w-full bg-white font-bold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {reviewStatusFilterOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid gap-1 text-sm font-semibold text-slate-800">
              搜索
              <input
                value={reviewKeyword}
                className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
                placeholder="按内容或编号搜索"
                onChange={(event) => setReviewKeyword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    setMobileFilterOpen(false);
                    applyReviewFilters();
                  }
                }}
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setReviewStatus("pending_approval");
                  setReviewKeyword("");
                  setReviewPage(1);
                  setDetailPostId("");
                  writeReviewListPreferences(tenantId, defaultReviewListPreferences);
                  writeQueryParams({ status: null, q: null, page: null, post: null });
                }}
              >
                重置
              </Button>
              <Button
                disabled={reviewLoading}
                onClick={() => {
                  setMobileFilterOpen(false);
                  applyReviewFilters();
                }}
              >
                应用筛选
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <PostDetailDialog
        post={detailPost}
        open={Boolean(detailPostId)}
        canDirectRecall={isAdmin}
        recallBusy={detailPost ? busyPostId === detailPost.id : false}
        {...(detailPost ? { onCancelAutoDecision: (post: ReviewPostItem) => cancelAutoDecision(post) } : {})}
        onAiFeedback={submitAiFeedback}
        aiFeedbackEnabled={aiFeedbackEnabled}
        aiReviewEnabled={aiReviewEnabled}
        onTagsChanged={() => void onRefresh()}
        onRetryAiReview={retryAiReview}
        isAdmin={isAdmin}
        onOpenChange={(open) => {
          if (!open) {
            closePostDetail();
          }
        }}
        onPreview={(post) => void openRenderPreview(post)}
        onImagePreview={(post, images, index) => openImagePreview(images, index, `稿件 ${post.displayId} 上传图片`)}
        onRecallDirect={(post) => {
          closePostDetail();
          setRecallConfirm({ open: true, mode: "admin", post });
        }}
        onRecallDirectSilent={(post) => {
          closePostDetail();
          setRecallConfirm({ open: true, mode: "admin-silent", post });
        }}
      />
      <Dialog open={tagCreateOpen} onOpenChange={(open) => { if (!tagCreateBusy) setTagCreateOpen(open); }}>
        <DialogContent className="w-[min(440px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>新建标签并回溯打标</DialogTitle>
            <DialogDescription>
              创建标签后 AI 会把回溯范围内的存量稿件归类到这个标签，之后的新稿件由自动打标即时处理；标签已存在时会对其继续回溯打标。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 px-5 pb-5">
            <label className="grid gap-1 text-sm font-semibold text-slate-800">
              标签名
              <input
                value={tagCreateName}
                maxLength={16}
                autoFocus
                className="h-9 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
                placeholder="如：高考志愿（2-8 个字最佳）"
                onChange={(event) => setTagCreateName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !tagCreateBusy && tagCreateName.trim()) {
                    void submitCreateTagWithBackfill();
                  }
                }}
              />
            </label>
            <label className="grid gap-1 text-sm font-semibold text-slate-800">
              标签描述（可选，帮助 AI 判断归属）
              <input
                value={tagCreateDesc}
                maxLength={100}
                className="h-9 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium outline-none focus:border-slate-400"
                placeholder="如：志愿填报、分数线、招生政策相关"
                onChange={(event) => setTagCreateDesc(event.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm font-semibold text-slate-800">
              回溯范围
              <Select value={tagCreateDays} onValueChange={setTagCreateDays}>
                <SelectTrigger className="h-9 w-full bg-white font-bold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {["7", "14", "30", "60", "90"].map((days) => (
                    <SelectItem key={days} value={days}>最近 {days} 天</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button
              className="font-bold"
              disabled={tagCreateBusy || tagCreateName.trim().length === 0}
              onClick={() => void submitCreateTagWithBackfill()}
            >
              {tagCreateBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <PlusIcon className="mr-1 size-4" />}
              {tagCreateBusy ? "创建中，AI 回溯打标可能需要一些时间..." : "创建并开始回溯打标"}
            </Button>
            <p className="text-xs leading-5 text-slate-500">AI 从严判断，宁可少打；最多扫描 300 条，标签数已达上限（5 个/稿）的稿件会跳过。</p>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(tagDeleteTarget)} onOpenChange={(open) => { if (!open) setTagDeleteTarget(null); }}>
        <DialogContent className="w-[min(400px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>删除标签「{tagDeleteTarget?.name}」</DialogTitle>
            <DialogDescription>
              将从 {tagDeleteTarget?.postCount ?? 0} 条稿件上移除该标签，操作不可恢复。后续标签整理任务如果发现同主题稿件仍可能重建同名标签。
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2 px-5 pb-5">
            <Button variant="outline" size="sm" disabled={tagDeleteBusy} onClick={() => setTagDeleteTarget(null)}>
              取消
            </Button>
            <Button size="sm" className="bg-red-600 font-bold text-white hover:bg-red-700" disabled={tagDeleteBusy} onClick={() => void submitDeleteTag()}>
              {tagDeleteBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <Trash2Icon className="mr-1 size-4" />}
              删除
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={imagePreview.open} onOpenChange={(open) => setImagePreview((current) => ({ ...current, open }))}>
        <DialogContent className="w-[min(920px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>{imagePreview.title}</DialogTitle>
            <DialogDescription>
              {imagePreview.images.length > 0 ? `${imagePreview.index + 1} / ${imagePreview.images.length}` : "暂无图片"}
            </DialogDescription>
          </DialogHeader>
          <div className="px-5 pb-5">
            {activePreviewImage ? (
              <div className="grid gap-3">
                <div className="grid max-h-[70dvh] place-items-center overflow-auto rounded-md border border-slate-200 bg-slate-50">
                  <img
                    src={getPostImageUrl(activePreviewImage)}
                    alt={activePreviewImage.fileName ?? imagePreview.title}
                    referrerPolicy="no-referrer"
                    className="max-h-[70dvh] w-auto max-w-full object-contain"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-xs font-bold text-slate-500">{activePreviewImage.fileName ?? "上传图片"}</p>
                  {imagePreview.images.length > 1 ? (
                    <div className="flex gap-2">
                      <Button variant="outline" size="sm" onClick={() => shiftImagePreview(-1)}>
                        上一张
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => shiftImagePreview(1)}>
                        下一张
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={rejectDialog.open} onOpenChange={(open) => setRejectDialog((current) => ({ ...current, open }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>拒绝稿件 {rejectDialog.displayId ? `#${rejectDialog.displayId}` : ""}</DialogTitle>
            <DialogDescription>
              {operateMode === "manual"
                ? "无 Bot 模式没有私聊通知：这条理由会直接显示在投稿人自己的稿件列表里，是他唯一能看到的原因，请写清楚。"
                : "填写给投稿人的拒绝理由，系统会尝试通过本校园墙的所有墙号私聊通知。"}
            </DialogDescription>
          </DialogHeader>
          <div className="px-5 pb-5">
            <Textarea
              className="min-h-28 bg-white"
              value={rejectDialog.reason}
              onChange={(event) => setRejectDialog((current) => ({ ...current, reason: event.target.value }))}
              placeholder="例如：信息不完整，请补充时间、地点和联系方式后重新投稿。"
            />
            {operateMode === "manual" ? (
              <p className="mt-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
                无 Bot 模式下必须填写理由（不接受「无理由」）。
              </p>
            ) : null}
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setRejectDialog({ open: false, postId: "", displayId: null, reason: "" })}>
                取消
              </Button>
              {/* 无 Bot 模式下隐藏「不填写理由」：那会让用户拿到一条毫无信息量的拒绝。 */}
              {operateMode === "manual" ? null : (
                <Button variant="outline" disabled={busyPostId === rejectDialog.postId} onClick={() => void rejectWithoutReason()}>
                  不填写理由
                </Button>
              )}
              <Button disabled={busyPostId === rejectDialog.postId || rejectDialog.reason.trim().length === 0} onClick={() => void submitReject()}>
                确认拒绝
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={recallConfirm.open}
        onOpenChange={(open) => {
          if (!open) {
            setRecallConfirm({ open: false, mode: null, post: null });
            setRecallReason("");
          }
        }}
      >
        <DialogContent className="w-[min(460px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>
              {recallConfirm.open && recallConfirm.mode === "approve"
                ? "同意撤回申请？"
                : recallConfirm.open && recallConfirm.mode === "reject"
                  ? "拒绝撤回申请？"
                  : recallConfirm.open && recallConfirm.mode === "admin"
                    ? "直接撤回稿件？"
                    : recallConfirm.open && recallConfirm.mode === "admin-silent"
                      ? "静默撤回稿件？"
                      : "申请撤回稿件？"}
            </DialogTitle>
            <DialogDescription>
              {recallConfirm.open && recallConfirm.mode === "approve"
                ? `确认同意撤回稿件 #${recallConfirm.post.displayId} 吗？已发布内容会被设置为仅自己可见。`
                : recallConfirm.open && recallConfirm.mode === "reject"
                  ? `确认拒绝稿件 #${recallConfirm.post.displayId} 的撤回申请吗？拒绝后稿件状态会恢复为已发表。`
                : recallConfirm.open && recallConfirm.mode === "admin"
                  ? `确认直接撤回稿件 #${recallConfirm.post.displayId} 吗？已发布内容会被设置为仅自己可见，无需作者申请。`
                : recallConfirm.open && recallConfirm.mode === "admin-silent"
                  ? `确认静默撤回稿件 #${recallConfirm.post.displayId} 吗？已发布内容会被隐藏，但不会私聊通知作者；审核群仍会收到记录。`
                : recallConfirm.open
                  ? `确认申请撤回稿件 #${recallConfirm.post.displayId} 吗？审核员同意后，已发布内容会被隐藏。`
                  : ""}
            </DialogDescription>
          </DialogHeader>
          {recallConfirm.open && recallConfirm.mode === "request" ? (
            <div className="px-5 pb-2">
              <Textarea
                className="min-h-24 bg-white"
                value={recallReason}
                onChange={(event) => setRecallReason(event.target.value)}
              />
            </div>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setRecallConfirm({ open: false, mode: null, post: null });
                setRecallReason("");
              }}
            >
              取消
            </Button>
            <Button
              disabled={
                recallConfirm.open &&
                ((recallConfirm.mode === "request" && busyRecallPostId === recallConfirm.post.id) ||
                  (recallConfirm.mode === "approve" && busyPostId === recallConfirm.post.id) ||
                  (recallConfirm.mode === "reject" && busyPostId === recallConfirm.post.id) ||
                  (recallConfirm.mode === "admin" && busyPostId === recallConfirm.post.id) ||
                  (recallConfirm.mode === "admin-silent" && busyPostId === recallConfirm.post.id) ||
                  (recallConfirm.mode === "request" && recallReason.trim().length === 0))
              }
              onClick={() => void confirmRecallAction()}
            >
              {recallConfirm.open && recallConfirm.mode === "approve"
                ? "同意撤回"
                : recallConfirm.open && recallConfirm.mode === "reject"
                  ? "拒绝撤回"
                  : recallConfirm.open && recallConfirm.mode === "admin"
                    ? "确认撤回"
                    : recallConfirm.open && recallConfirm.mode === "admin-silent"
                      ? "确认静默撤回"
                      : "提交申请"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={pendingConfirmAllOpen} onOpenChange={(open) => { if (!pendingPublishBatchBusy) { setPendingConfirmAllOpen(open); if (!open) setConfirmAllAck(false); } }}>
        <DialogContent className="w-[min(480px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>确认当前筛选下的 {pendingPublishPagination.total} 条已发布？</DialogTitle>
            <DialogDescription>
              确认后这些稿件会立刻变成「已发布」。这里只是确认状态，系统不会再自动发一次。
              {pendingPublishKeywordApplied || pendingPublishAnonymous !== "all" || pendingPublishWithImages !== "all"
                ? "（本次只作用于当前筛选结果，不是全量。）"
                : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2 px-5 pb-3 text-xs font-semibold leading-5">
            {hasPendingFilter ? (
              <p className="rounded-md bg-sky-50 px-2.5 py-2 text-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
                当前筛选：{[
                  pendingPublishKeywordApplied.trim() ? `关键词「${pendingPublishKeywordApplied.trim()}」` : "",
                  pendingPublishAnonymous === "anonymous" ? "只看匿名" : pendingPublishAnonymous === "named" ? "只看实名" : "",
                  pendingPublishWithImages === "images" ? "只看有配图" : pendingPublishWithImages === "text" ? "只看纯文字" : "",
                ].filter(Boolean).join(" · ")}
              </p>
            ) : null}
            {pendingPublishPagination.total > 20 ? (
              <p className="rounded-md bg-amber-50 px-2.5 py-2 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                本次会一次改动 {pendingPublishPagination.total} 条稿件。数量较多时建议先取消、分批勾选确认，
                出问题时也更容易定位。
              </p>
            ) : null}
            <label className="flex cursor-pointer items-start gap-2 rounded-md border border-slate-200 px-2.5 py-2 dark:border-slate-700">
              <input
                type="checkbox"
                className="mt-0.5 size-4"
                checked={confirmAllAck}
                disabled={pendingPublishBatchBusy}
                onChange={(event) => setConfirmAllAck(event.target.checked)}
              />
              <span>
                我已经把这 {pendingPublishPagination.total} 条稿件<strong>全部</strong>发到 QQ 空间
                <span className="mt-0.5 block font-semibold text-slate-500">
                  系统无法验证说说是否真的存在。确认后若发现漏发，可到「已发布」逐条退回。
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={pendingPublishBatchBusy} onClick={() => { setPendingConfirmAllOpen(false); setConfirmAllAck(false); }}>
              取消
            </Button>
            <Button
              className="font-bold"
              disabled={pendingPublishBatchBusy || !confirmAllAck}
              onClick={() => void confirmAllPendingPublish()}
            >
              {pendingPublishBatchBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <CheckIcon className="mr-1 size-4" />}
              确认 {pendingPublishPagination.total} 条已发布
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={approveAllOpen} onOpenChange={(open) => { if (!approveAllBusy) setApproveAllOpen(open); }}>
        <DialogContent className="w-[min(460px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>一键通过全部待审核稿件？</DialogTitle>
            <DialogDescription>
              此操作会把当前校园墙下所有「待审核」稿件全部通过并进入发布流程，无法撤销。请确认你已经逐个审核过这些稿件，确保内容均符合发布要求。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={approveAllBusy} onClick={() => setApproveAllOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-green-600 font-bold text-white hover:bg-green-700"
              disabled={approveAllBusy}
              onClick={() => void approveAllPosts()}
            >
              我已逐个审核，全部通过
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={feedbackDeleteTarget !== null} onOpenChange={(open) => { if (!open && !feedbackDeleteBusy) setFeedbackDeleteTarget(null); }}>
        <DialogContent className="w-[min(420px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>删除这条意见？</DialogTitle>
            <DialogDescription>
              该意见及其全部回复会被永久删除，无法恢复；已同步到审核群的消息不会被撤回。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={feedbackDeleteBusy} onClick={() => setFeedbackDeleteTarget(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={feedbackDeleteBusy}
              onClick={() => feedbackDeleteTarget ? void deleteFeedback(feedbackDeleteTarget) : undefined}
            >
              {feedbackDeleteBusy ? <LoaderIcon className="animate-spin" data-icon="inline-start" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </ImageLightboxContext.Provider>
    </MarkdownContext.Provider>
  );
}

function defaultPagination(): Pagination {
  return {
    page: 1,
    limit: 10,
    total: 0,
    pageCount: 1,
  };
}

function AddAiEntityButton({ findings, analysisId }: { findings: Array<{ type: string; excerpt: string }>; analysisId: string }) {
  const candidates = findings.filter((finding) => finding.excerpt.trim()).slice(0, 5);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  if (candidates.length === 0) return null;
  const finding = candidates[selected] ?? candidates[0]!;
  const add = async () => {
    setBusy(true);
    try {
      await api("/api/admin/ai-review/entities/evidence", { method: "POST", body: JSON.stringify({ type: finding.type, name: finding.excerpt.trim(), analysisId, sensitivity: "normal" }) });
      toast.success("已累计一条候选证据；符合提升条件后会进入校园实体模型。");
    } catch (error) { toast.error(error instanceof Error ? error.message : "添加实体失败"); }
    finally { setBusy(false); }
  };
  return <div className="flex flex-wrap items-center gap-2 border-t border-violet-200/70 pt-2"><span className="text-xs font-semibold">误判实体：</span><select aria-label="选择误判实体" className="h-8 max-w-48 rounded border border-slate-200 bg-white px-2 text-xs" value={selected} onChange={(event) => setSelected(Number(event.target.value))}>{candidates.map((item, index) => <option key={`${item.type}-${item.excerpt}-${index}`} value={index}>{item.excerpt}</option>)}</select><Button size="sm" variant="outline" disabled={busy} onClick={() => void add()}>{busy ? "添加中…" : "加入屏蔽词典"}</Button></div>;
}

function PostDetailDialog({
  post,
  open,
  canDirectRecall = false,
  recallBusy = false,
  onOpenChange,
  onPreview,
  onImagePreview,
  onRecallDirect,
  onRecallDirectSilent,
  onCancelAutoDecision,
  onAiFeedback,
  aiFeedbackEnabled = true,
  aiReviewEnabled = false,
  onTagsChanged,
  onRetryAiReview,
  isAdmin = false,
}: {
  post: ReviewPostItem | null;
  open: boolean;
  canDirectRecall?: boolean;
  recallBusy?: boolean;
  isAdmin?: boolean;
  aiFeedbackEnabled?: boolean;
  aiReviewEnabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onPreview: (post: ReviewPostItem) => void;
  onImagePreview: (post: ReviewPostItem, images: PostImage[], index: number) => void;
  onRecallDirect?: (post: ReviewPostItem) => void;
  onRecallDirectSilent?: (post: ReviewPostItem) => void;
  onCancelAutoDecision?: (post: ReviewPostItem) => void;
  onAiFeedback: (post: ReviewPostItem, action: "approve" | "reject", matched: boolean) => void;
  onTagsChanged?: () => void;
  onRetryAiReview?: (post: ReviewPostItem) => Promise<void> | void;
}) {
  const images = post ? getPostImages(post.attachments) : [];
  const showDirectRecall = Boolean(post && canDirectRecall && post.status === "published" && onRecallDirect);
  const showDirectRecallSilent = Boolean(post && canDirectRecall && post.status === "published" && onRecallDirectSilent);
  // 手动打标后服务端返回最新标签；本地覆盖保证弹窗立即反映变更，列表刷新在后台进行。
  const [manualTags, setManualTags] = useState<AssignedPostTag[] | null>(null);
  const [aiRetryBusy, setAiRetryBusy] = useState(false);
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [tagBusy, setTagBusy] = useState(false);
  const [tagOptions, setTagOptions] = useState<string[]>([]);
  const tags = manualTags ?? post?.tags ?? [];

  useEffect(() => {
    setManualTags(null);
    setTagEditorOpen(false);
    setTagInput("");
  }, [post?.id]);

  useEffect(() => {
    if (!open || !isAdmin) {
      return;
    }
    let cancelled = false;
    api<{ tags: Array<{ id: string; name: string; status: string }> }>("/api/post-tags")
      .then((data) => {
        if (!cancelled) {
          setTagOptions(data.tags.filter((tag) => tag.status === "active").map((tag) => tag.name));
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [open, isAdmin]);

  async function submitManualTag() {
    if (!post) {
      return;
    }
    const tagName = tagInput.trim();
    if (!tagName) {
      return;
    }
    setTagBusy(true);
    try {
      const result = await api<{ tags: AssignedPostTag[] }>("/api/post-tags/assign", {
        method: "POST",
        body: JSON.stringify({ postId: post.id, tagName }),
      });
      setManualTags(result.tags);
      toast.success(`已添加标签「${tagName}」`);
      setTagEditorOpen(false);
      setTagInput("");
      onTagsChanged?.();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "添加标签失败");
    } finally {
      setTagBusy(false);
    }
  }

  async function removeManualTag(tag: AssignedPostTag) {
    if (!post) {
      return;
    }
    setTagBusy(true);
    try {
      const result = await api<{ tags: AssignedPostTag[] }>("/api/post-tags/unassign", {
        method: "POST",
        body: JSON.stringify({ postId: post.id, tagId: tag.id }),
      });
      setManualTags(result.tags);
      toast.success(`已移除标签「${tag.name}」`);
      onTagsChanged?.();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "移除标签失败");
    } finally {
      setTagBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{post ? `稿件 #${post.displayId}` : "稿件详情"}</DialogTitle>
          <DialogDescription>{post ? `作者 ${post.author?.displayName ?? post.author?.qqUin ?? "未知用户"} · ${formatFullDateTime(post.createdAt)}` : "正在定位稿件..."}</DialogDescription>
        </DialogHeader>
        {post ? (
          <div className="grid gap-3 px-5 pb-5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">#{post.displayId}</Badge>
              <Badge variant="secondary">{post.status === "publishing" && post.batch?.collecting ? waitingBatchLabel : statusLabels[post.status] ?? post.status}</Badge>
              {post.anonymous ? <Badge variant="outline">匿名展示</Badge> : <Badge variant="outline">实名展示</Badge>}
              <Badge variant="outline">{images.length} 张图片</Badge>
            </div>
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
              <p className="whitespace-pre-wrap text-sm font-semibold text-slate-800">{post.text}</p>
            </div>
            {post.status === "pending_recall" ? <RecallReasonBlock reason={post.recallReason} /> : null}
            <div className="grid gap-1 text-xs font-semibold text-slate-500 sm:grid-cols-2">
              <span>稿件 ID：{post.id}</span>
              <span>更新时间：{formatFullDateTime(post.updatedAt)}</span>
              <span>作者 QQ：{post.author?.qqUin ?? "未知"}</span>
              <span>作者 ID：{post.author?.id ?? "未知"}</span>
            </div>
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/40">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-slate-600 dark:text-slate-300">标签</span>
                {tags.length === 0 && !tagEditorOpen ? <span className="text-xs text-slate-400">暂无标签</span> : null}
                {tags.map((tag) => (
                  <span
                    key={tag.id}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700 dark:border-slate-700 dark:text-slate-200"
                    style={{ backgroundColor: tag.color || "#f8fafc" }}
                    title={tag.assignmentSource === "llm" ? "AI 打标" : "手动打标"}
                  >
                    {tag.name}
                    {tag.assignmentSource === "llm" ? <span className="text-[10px] font-medium opacity-60">AI</span> : null}
                    {isAdmin ? (
                      <button
                        type="button"
                        aria-label={`移除标签 ${tag.name}`}
                        className="text-xs font-bold text-slate-500 hover:text-red-600 disabled:opacity-40"
                        disabled={tagBusy}
                        onClick={() => void removeManualTag(tag)}
                      >
                        ×
                      </button>
                    ) : null}
                  </span>
                ))}
                {isAdmin && tagEditorOpen ? (
                  <span className="flex items-center gap-1">
                    <input
                      value={tagInput}
                      list="post-detail-tag-options"
                      maxLength={16}
                      autoFocus
                      className="h-7 w-28 rounded border border-slate-300 bg-white px-2 text-xs outline-none focus:border-slate-400"
                      placeholder="输入标签名"
                      onChange={(event) => setTagInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          void submitManualTag();
                        }
                      }}
                    />
                    <datalist id="post-detail-tag-options">
                      {tagOptions.map((option) => <option key={option} value={option} />)}
                    </datalist>
                    <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={tagBusy || tagInput.trim().length === 0} onClick={() => void submitManualTag()}>
                      添加
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={tagBusy} onClick={() => setTagEditorOpen(false)}>
                      取消
                    </Button>
                  </span>
                ) : isAdmin ? (
                  <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setTagEditorOpen(true)}>
                    添加标签
                  </Button>
                ) : null}
              </div>
            </div>
            <PostTimeline timeline={post.timeline} />
            {post.aiAutoDecision && onCancelAutoDecision ? (
              <div className="grid gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-3 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge className="rounded-full bg-amber-100 text-amber-900 shadow-none dark:bg-amber-900/50 dark:text-amber-100">待执行自动{post.aiAutoDecision.action === "approve" ? "通过" : "拒绝"}</Badge>
                  <span className="text-xs font-semibold text-amber-800 dark:text-amber-200">决策理由</span>
                </div>
                <p className="whitespace-pre-wrap break-words text-xs leading-5">{post.aiAutoDecision.reason || "未提供理由"}</p>
                <div>
                  <Button size="sm" variant="outline" className="border-amber-300 text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:text-amber-200" disabled={recallBusy} onClick={() => onCancelAutoDecision(post)}>
                    {recallBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <XIcon className="mr-1 size-4" />}
                    拦截自动决定，转人工审核
                  </Button>
                </div>
              </div>
            ) : null}
            {post.aiAutoDecision?.trace ? <AutoModerationTracePanel trace={post.aiAutoDecision.trace} /> : null}
            {post.aiReview ? (
              <div className={`grid gap-2 rounded-md border p-3 text-sm ${post.aiReview.status === "completed" ? "border-violet-200 bg-violet-50/70 text-violet-950 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-100" : "border-amber-200 bg-amber-50/70 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"}`} aria-label="AI 审核辅助状态">
                <div className="flex flex-wrap items-center gap-2">
                  {post.aiReview.mode === "shadow" ? <Badge className="rounded-full bg-sky-100 text-sky-900 shadow-none dark:bg-sky-900/50 dark:text-sky-100">影子模式 · 仅供对比</Badge> : <Badge className={`rounded-full shadow-none ${post.aiReview.status === "completed" ? "bg-violet-100 text-violet-900 dark:bg-violet-900/50 dark:text-violet-100" : "bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-100"}`}>AI 审核辅助</Badge>}
                  {post.aiReview.status === "completed" && post.aiReview.assessment ? <span className="text-xs font-semibold text-violet-950 dark:text-violet-100">仅供参考 · {({ low: "低", medium: "中", high: "高", critical: "严重" } as const)[post.aiReview.assessment.riskLevel]}风险 · 建议：{({ approve: "建议通过", revise: "建议人工复核", reject: "建议拒绝", manual_review: "建议人工复核" } as const)[post.aiReview.assessment.suggestedAction]}</span> : null}
                </div>
                {post.aiReview.mode === "auto" ? <p className="text-xs font-semibold leading-5">自动模式安全保护：{post.aiReview.autoDecisionReason ?? "转人工审核"}</p> : null}
                {post.aiReview.status === "completed" && post.aiReview.assessment ? <>
                  <p className="text-xs leading-5 text-violet-900 dark:text-violet-200">类别：{post.aiReview.assessment.categories.join("、") || "未分类"} <span className="text-violet-600 dark:text-violet-300">·</span> 置信度 {Math.round(post.aiReview.assessment.confidence * 100)}%</p>
                  <ul className="grid gap-1 pl-4 text-xs leading-5 text-violet-900 marker:text-violet-400 dark:text-violet-200 dark:marker:text-violet-300">{post.aiReview.assessment.reasons.map((reason, index) => <li key={index} className="list-disc">{reason}</li>)}</ul>
                  {post.aiReview.assessment.sensitiveFindings.length ? <div className="grid gap-1 rounded-md border border-amber-200 bg-amber-50/80 p-2 text-xs leading-5 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100"><p className="font-bold">敏感信息提示</p>{post.aiReview.assessment.sensitiveFindings.map((finding, index) => <p key={index} className="break-words">{finding.type}：{finding.excerpt} — {finding.reason}</p>)}</div> : null}
                  {post.aiReview.assessment.rewrittenText ? <div className="grid gap-2 rounded-md border border-violet-100 bg-white/60 p-2 text-xs dark:border-violet-800 dark:bg-slate-900/80"><p className="font-semibold text-violet-950 dark:text-violet-100">改写建议</p><p className="whitespace-pre-wrap break-words leading-5">{post.aiReview.assessment.rewrittenText}</p><Button size="sm" variant="outline" className="w-fit" onClick={() => { void navigator.clipboard.writeText(post.aiReview!.assessment!.rewrittenText!).then(() => toast.success("已复制改写建议")).catch(() => toast.error("复制失败")); }}>复制改写建议</Button></div> : null}
                  {post.aiReview.assessment.rejectionReason ? <div className="flex flex-wrap items-center gap-2"><p className="text-xs leading-5 text-violet-900 dark:text-violet-200">参考拒绝理由：{post.aiReview.assessment.rejectionReason}</p><Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(post.aiReview!.assessment!.rejectionReason!).then(() => toast.success("已复制拒绝理由")).catch(() => toast.error("复制失败"))}>复制理由</Button></div> : null}

                  {aiFeedbackEnabled ? (
                    <div className="flex flex-wrap gap-2 border-t border-violet-200/70 pt-2"><Button size="sm" variant="outline" disabled={post.status === "pending_approval"} onClick={() => onAiFeedback(post, post.aiReview!.assessment!.suggestedAction === "reject" ? "reject" : "approve", true)}>AI 判断正确</Button><Button size="sm" variant="outline" disabled={post.status === "pending_approval"} onClick={() => onAiFeedback(post, post.aiReview!.assessment!.suggestedAction === "reject" ? "approve" : "reject", false)}>人工纠正 / AI 误判</Button></div>
                  ) : (
                    <p className="border-t border-violet-200/70 pt-2 text-xs leading-5 text-violet-700 dark:border-violet-800 dark:text-violet-300">人工审核反馈已关闭，不记录 AI 判断评价，也不用于训练 AI。</p>
                  )}
                  {aiFeedbackEnabled && post.status === "pending_approval" ? <p className="text-xs font-semibold text-amber-800 dark:text-amber-200">请先完成人工审核，再评价 AI 判断。</p> : null}
                  {isAdmin ? <AddAiEntityButton findings={post.aiReview.assessment.sensitiveFindings} analysisId={post.aiReview.analysisId ?? ""} /> : null}
                  <p className="border-t border-violet-200/70 pt-2 text-xs leading-5 text-violet-700 dark:border-violet-800 dark:text-violet-300">AI 不执行审核决定；请核对原文并由审核员作最终判断。</p>
                </> : (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs font-semibold">AI 辅助审核{post.aiReview.status === "unavailable" ? "不可用" : "失败"}；请按人工流程审核。</p>
                    {aiReviewEnabled && onRetryAiReview && post.status === "pending_approval" ? (
                      <Button size="sm" variant="outline" disabled={aiRetryBusy} onClick={() => { setAiRetryBusy(true); void Promise.resolve(onRetryAiReview(post)).finally(() => setAiRetryBusy(false)); }}>
                        {aiRetryBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <RotateCcwIcon className="mr-1 size-4" />}
                        重新发起 AI 分析
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>
            ) : aiReviewEnabled && post.status === "pending_approval" && onRetryAiReview ? (
              <div className="grid gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">
                <p className="font-semibold text-amber-900 dark:text-amber-100">该稿件还没有 AI 分析记录（投稿时 AI 审核未开启）。</p>
                <div>
                  <Button size="sm" variant="outline" disabled={aiRetryBusy} onClick={() => { setAiRetryBusy(true); void Promise.resolve(onRetryAiReview(post)).finally(() => setAiRetryBusy(false)); }}>
                    {aiRetryBusy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : <SparklesIcon className="mr-1 size-4" />}
                    发起 AI 分析
                  </Button>
                </div>
              </div>
            ) : null}
            {images.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {images.map((image, index) => (
                  <button key={`${image.key ?? image.url ?? index}`} type="button" className="relative size-16 overflow-hidden rounded-md border border-slate-200 bg-white" onClick={() => onImagePreview(post, images, index)}>
                    <img src={getPostImageUrl(image)} alt={image.fileName ?? `稿件附件 ${index + 1}`} className="h-full w-full object-cover" />
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => onOpenChange(false)}>关闭</Button>
              <Button variant="outline" onClick={() => onPreview(post)}>渲染预览</Button>
              {showDirectRecallSilent && onRecallDirectSilent ? (
                <Button variant="outline" disabled={recallBusy} onClick={() => onRecallDirectSilent(post)}>
                  <RotateCcwIcon data-icon="inline-start" />
                  静默撤回
                </Button>
              ) : null}
              {showDirectRecall && onRecallDirect ? (
                <Button disabled={recallBusy} onClick={() => onRecallDirect(post)}>
                  <RotateCcwIcon data-icon="inline-start" />
                  撤回稿件
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="px-5 pb-5"><LoadingBlock title="正在从当前筛选结果中定位稿件..." /></div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** 稿件完整时间线：谁、什么时候、做了什么、状态如何变化。系统自动操作不显示操作人。 */
function AutoModerationTracePanel({ trace }: { trace: AutoModerationTrace }) {
  const actionLabels = { approve: "自动通过", reject: "自动拒绝", manual_review: "转人工审核" } as const;
  const outcomeLabels = { pass: "通过", fail: "未通过", indeterminate: "无法判断" } as const;
  return (
    <section className="grid gap-2 rounded-md border border-slate-200 bg-white p-3 text-sm dark:border-slate-800 dark:bg-slate-900" aria-label="自动审核规则判定记录">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-bold text-slate-700 dark:text-slate-200">服务端规则判定</h3>
        <Badge variant="outline">最终动作：{actionLabels[trace.finalAction]}</Badge>
      </div>
      <ol className="grid gap-1.5">
        {trace.rules.map((rule, index) => (
          <li key={`${rule.ruleId}-${index}`} className="grid gap-0.5 border-l-2 border-slate-200 pl-2.5 dark:border-slate-700">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-700 dark:text-slate-200">{rule.ruleId}</span>
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{outcomeLabels[rule.outcome]}</Badge>
              {rule.matchSemantics === "literal_substring" ? <span className="text-slate-500 dark:text-slate-400">字面子串匹配</span> : null}
            </div>
            <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-600 dark:text-slate-300">{rule.explanation}</p>
          </li>
        ))}
      </ol>
      <p className="border-t border-slate-100 pt-2 text-xs leading-5 text-slate-600 dark:border-slate-800 dark:text-slate-300">{trace.explanation}</p>
    </section>
  );
}

function PostTimeline({ timeline }: { timeline?: PostTimelineEntry[] | undefined }) {
  if (!timeline || timeline.length === 0) {
    return null;
  }
  return (
    <div className="rounded-md border border-slate-200 bg-white">
      <p className="flex items-center gap-1.5 border-b border-slate-100 px-3 py-2 text-xs font-black text-slate-600">
        <ClockIcon className="size-3.5" />
        操作时间线
      </p>
      <ol className="grid gap-0 px-3 py-2">
        {timeline.map((entry, index) => {
          const isLast = index === timeline.length - 1;
          const actor = entry.actorName ?? (entry.actorQq ? `QQ ${entry.actorQq}` : null);
          const statusChanged = entry.oldStatus !== entry.newStatus;
          return (
            <li key={`${entry.createdAt}-${index}`} className="flex gap-2.5">
              {/* 连续时间轴：竖线在节点处对齐贯穿，圆点叠在线上 */}
              <div className="relative flex w-2 flex-col items-center">
                {index > 0 ? <span className="absolute left-1/2 top-0 h-2 w-px -translate-x-1/2 bg-slate-200" /> : null}
                {!isLast ? <span className="absolute bottom-0 left-1/2 top-2 w-px -translate-x-1/2 bg-slate-200" /> : null}
                <span className={`relative mt-1 size-2 shrink-0 rounded-full ring-2 ring-white ${statusDotStyles[entry.newStatus] ?? "bg-slate-400"}`} />
              </div>
              <div className={`min-w-0 flex-1 ${isLast ? "pb-0.5" : "pb-3"}`}>
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-5">
                  <span className="font-bold text-slate-800">{actor ?? "系统"}</span>
                  {actor ? <span className="text-slate-400">操作</span> : <span className="text-slate-400">自动</span>}
                  {statusChanged ? (
                    <span className="inline-flex items-center gap-1">
                      {entry.oldStatus ? <span className="text-slate-400">{statusLabels[entry.oldStatus] ?? entry.oldStatus}</span> : null}
                      <span className="text-slate-300">→</span>
                      <span className="font-semibold text-slate-700">{statusLabels[entry.newStatus] ?? entry.newStatus}</span>
                    </span>
                  ) : (
                    <span className="font-semibold text-slate-700">{statusLabels[entry.newStatus] ?? entry.newStatus}</span>
                  )}
                  <span className="text-slate-400">· {formatFullDateTime(entry.createdAt)}</span>
                </div>
                {entry.comment ? <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-5 text-slate-600">{entry.comment}</p> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function ReviewList({
  posts,
  busyPostId,
  isAdmin,
  emptyTitle = "当前筛选下没有稿件",
  onPreview,
  onImagePreview,
  onApprove,
  onReject,
  onRecallApprove,
  onRecallReject,
  onRecallDirect,
  onRecallDirectSilent,
  onRecallManualComplete,
  onDetail,
  onCancelAutoDecision,
}: {
  posts: ReviewPostItem[];
  busyPostId: string;
  isAdmin: boolean;
  emptyTitle?: string;
  onPreview: (post: ReviewPostItem) => void;
  onImagePreview: (post: ReviewPostItem, images: PostImage[], index: number) => void;
  onApprove: (id: string) => void;
  onReject: (post: ReviewPostItem) => void;
  onRecallApprove: (post: ReviewPostItem) => void;
  onRecallReject: (post: ReviewPostItem) => void;
  onRecallDirect: (post: ReviewPostItem) => void;
  onRecallDirectSilent: (post: ReviewPostItem) => void;
  onRecallManualComplete?: (post: ReviewPostItem) => void;
  onDetail: (post: ReviewPostItem) => void;
  onCancelAutoDecision: (post: ReviewPostItem) => void;
}) {
  if (posts.length === 0) {
    return <EmptyCard title={emptyTitle} />;
  }

  return (
    <div className="flex flex-col gap-2 md:gap-3">
      {posts.map((post, index) => (
        <ReviewCard
          key={post.id}
          post={post}
          palette={postCardPalettes[index % postCardPalettes.length] ?? defaultPostCardPalette}
          busy={busyPostId === post.id}
          canDirectRecall={isAdmin}
          onPreview={() => onPreview(post)}
          onImagePreview={(images, imageIndex) => onImagePreview(post, images, imageIndex)}
          onApprove={() => onApprove(post.id)}
          onReject={() => onReject(post)}
          onRecallApprove={() => onRecallApprove(post)}
          onRecallReject={() => onRecallReject(post)}
          onRecallDirect={() => onRecallDirect(post)}
          onRecallDirectSilent={() => onRecallDirectSilent(post)}
          {...(onRecallManualComplete ? { onRecallManualComplete: () => onRecallManualComplete(post) } : {})}
          onDetail={() => onDetail(post)}
          onCancelAutoDecision={() => onCancelAutoDecision(post)}
        />
      ))}
    </div>
  );
}

function PendingRecallQueue({
  posts,
  loading,
  busyPostId,
  onPreview,
  onImagePreview,
  onRecallApprove,
  onRecallReject,
  onRecallIgnore,
  onRecallManualComplete,
  onDetail,
}: {
  posts: ReviewPostItem[];
  loading: boolean;
  busyPostId: string;
  onPreview: (post: ReviewPostItem) => void;
  onImagePreview: (post: ReviewPostItem, images: PostImage[], index: number) => void;
  onRecallApprove: (post: ReviewPostItem) => void;
  onRecallReject: (post: ReviewPostItem) => void;
  onRecallIgnore: (post: ReviewPostItem) => void;
  /** 无 Bot 模式：没有发帖记录，只能让管理员删完说说后回来确认。 */
  onRecallManualComplete?: (post: ReviewPostItem) => void;
  onDetail: (post: ReviewPostItem) => void;
}) {
  if (loading && posts.length === 0) {
    return (
      <div className="mb-3">
        <LoadingBlock title="正在检查撤回请求..." />
      </div>
    );
  }

  if (posts.length === 0) {
    return null;
  }

  return (
    <section className="mb-4 grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-violet-200 bg-violet-50 px-3 py-2 dark:border-violet-900/60 dark:bg-violet-950/30">
        <div className="min-w-0">
          <p className="text-sm font-black text-violet-900 dark:text-violet-100">待处理撤回请求</p>
          <p className="text-xs font-semibold text-violet-700 dark:text-violet-300">这些稿件固定显示在顶部，不受当前筛选条件影响。</p>
        </div>
        <Badge className="rounded-full bg-white text-violet-700 shadow-none ring-1 ring-violet-200 dark:bg-violet-950 dark:text-violet-100 dark:ring-violet-800">{posts.length} 条</Badge>
      </div>
      <div className="flex flex-col gap-2 md:gap-3">
        {posts.map((post, index) => (
          <ReviewCard
            key={post.id}
            post={post}
            palette={postCardPalettes[index % postCardPalettes.length] ?? defaultPostCardPalette}
            busy={busyPostId === post.id}
            onPreview={() => onPreview(post)}
            onImagePreview={(images, imageIndex) => onImagePreview(post, images, imageIndex)}
            onApprove={() => undefined}
            onReject={() => undefined}
            onRecallApprove={() => onRecallApprove(post)}
            onRecallReject={() => onRecallReject(post)}
            onRecallIgnore={() => onRecallIgnore(post)}
            {...(onRecallManualComplete ? { onRecallManualComplete: () => onRecallManualComplete(post) } : {})}
            onDetail={() => onDetail(post)}
          />
        ))}
      </div>
    </section>
  );
}

function ReviewCard({
  post,
  palette,
  busy,
  canDirectRecall = false,
  onPreview,
  onImagePreview,
  onApprove,
  onReject,
  onRecallApprove,
  onRecallReject,
  onRecallIgnore,
  onRecallDirect,
  onRecallDirectSilent,
  onRecallManualComplete,
  onDetail,
  onCancelAutoDecision,
}: {
  post: ReviewPostItem;
  palette: string;
  busy: boolean;
  canDirectRecall?: boolean;
  onPreview: () => void;
  onImagePreview: (images: PostImage[], index: number) => void;
  onApprove: () => void;
  onReject: () => void;
  onRecallApprove: () => void;
  onRecallReject: () => void;
  onRecallIgnore?: () => void;
  onRecallDirect?: () => void;
  onRecallDirectSilent?: () => void;
  /** 无 Bot 模式：管理员到 QQ 空间删完说说后回来确认撤回。 */
  onRecallManualComplete?: () => void;
  onDetail: () => void;
  onCancelAutoDecision?: () => void;
}) {
  const { bgColorPresets, textColorPresets } = useContext(PostColorPresetsContext);
  const images = getPostImages(post.attachments);
  const authorName = post.author?.displayName ?? "未命名用户";
  const authorQq = post.author?.qqUin ?? "未知 QQ";
  const statusClassName = statusStyles[post.status] ?? "bg-white text-slate-600";
  const canReviewPost = post.status === "pending_approval";
  const canApproveRecall = post.status === "pending_recall";
  const canDirectRecallPost = canDirectRecall && post.status === "published" && Boolean(onRecallDirect);
  const cardBg = postCardBgStyle(post.bgColor, bgColorPresets);
  const cardTextColor = postCardTextColor(post.textColor, textColorPresets, post.bgColor, bgColorPresets);

  return (
    <Card className={`post-themed-surface overflow-hidden rounded-md border shadow-none ${palette} ${cardBg ? "post-card-custom-surface" : ""}`} style={cardBg ? postCardSurfaceStyle(post.bgColor, bgColorPresets) : undefined}>
      <CardContent className="grid gap-2 p-2.5 md:gap-3 md:p-3">
        <PostMetaHeader
          displayId={`稿件 ${post.displayId}`}
          anonymous={post.anonymous}
          anonymousLabel={post.anonymous ? "匿名展示" : "实名展示"}
          imageCount={images.length}
          status={post.status}
          statusClassName={statusClassName}
          submissionChannel={post.submissionChannel}
          batch={post.batch}
          actions={
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={onDetail}>详情</Button>
              <PreviewButton onClick={onPreview} />
            </div>
          }
        />

        <div className="post-card-meta-muted flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-slate-500">
          <span className="post-card-meta-strong min-w-0 truncate text-slate-800">{authorName}</span>
          <span>QQ {authorQq}</span>
        </div>

        <PostTagsInline tags={post.tags} />

        <PostTextBlock text={post.text} createdAt={post.createdAt} updatedAt={post.updatedAt} compact {...(cardTextColor ? { textColor: cardTextColor } : {})} />

        {images.length > 0 ? <ImageGallery images={images} compact onImageClick={onImagePreview} /> : null}

        {canApproveRecall ? <RecallReasonBlock reason={post.recallReason} /> : null}
        {canApproveRecall && post.recallIgnored ? <IgnoredRecallBlock ignoredAt={post.recallIgnoredAt} /> : null}

        {canReviewPost && post.aiAutoDecision ? (
          <div className="grid gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-3 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Badge className="rounded-full bg-amber-100 text-amber-900 shadow-none dark:bg-amber-900/50 dark:text-amber-100">待执行自动{post.aiAutoDecision.action === "approve" ? "通过" : "拒绝"}</Badge>
              <span className="text-xs font-semibold text-amber-800 dark:text-amber-200">决策理由</span>
            </div>
            <p className="whitespace-pre-wrap break-words text-xs leading-5">{post.aiAutoDecision.reason || "未提供理由"}</p>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
          <div className="post-card-meta-muted flex min-w-0 flex-wrap items-center gap-2 text-xs font-semibold text-slate-500">
            <span>{formatPostDate(post.createdAt)}</span>
          </div>
          {canReviewPost ? (
            <div className="flex flex-wrap justify-end gap-2">
              {post.aiAutoDecision && onCancelAutoDecision ? <Button size="sm" variant="outline" className="border-amber-300 text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:text-amber-200" disabled={busy} onClick={onCancelAutoDecision}>{busy ? <LoaderIcon data-icon="inline-start" className="animate-spin" /> : <XIcon data-icon="inline-start" />}{busy ? "拦截中..." : "拦截自动决定"}</Button> : null}
              <Button size="sm" className="font-medium" disabled={busy} onClick={onApprove}>
                <CheckIcon data-icon="inline-start" />
                通过
              </Button>
              <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onReject}>
                <XIcon data-icon="inline-start" />
                拒绝
              </Button>
            </div>
          ) : canApproveRecall ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onRecallReject}>
                <XIcon data-icon="inline-start" />
                拒绝撤回
              </Button>
              {!post.recallIgnored && onRecallIgnore ? (
                <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onRecallIgnore}>
                  忽略
                </Button>
              ) : null}
              {/* 无 Bot 模式：没有发帖记录，同意撤回会失败。这里直接提供「删完后确认」，
                  否则该状态既进不了已发布列表、也没有可操作按钮。 */}
              {onRecallManualComplete ? (
                <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onRecallManualComplete}>
                  已在空间手动删除
                </Button>
              ) : null}
              <Button size="sm" className="font-medium" disabled={busy} onClick={onRecallApprove}>
                <RotateCcwIcon data-icon="inline-start" />
                同意撤回
              </Button>
            </div>
          ) : canDirectRecallPost ? (
            <div className="flex flex-wrap gap-2">
              {onRecallDirectSilent ? (
                <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onRecallDirectSilent}>
                  <RotateCcwIcon data-icon="inline-start" />
                  静默撤回
                </Button>
              ) : null}
              <Button size="sm" variant="outline" className="font-medium" disabled={busy} onClick={onRecallDirect}>
                <RotateCcwIcon data-icon="inline-start" />
                撤回
              </Button>
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function PostList({
  posts,
  busyCancelPostId,
  busyRecallPostId,
  busyFollowPostId,
  onPreview,
  onImagePreview,
  onCancel,
  onRecall,
  onToggleFollow,
}: {
  posts: PostItem[];
  busyCancelPostId: string;
  busyRecallPostId: string;
  busyFollowPostId: string;
  onPreview: (post: PostItem) => void;
  onImagePreview: (post: PostItem, images: PostImage[], index: number) => void;
  onCancel: (post: PostItem) => void;
  onRecall: (post: PostItem) => void;
  onToggleFollow: (post: PostItem) => void;
}) {
  if (posts.length === 0) {
    return <EmptyCard title="还没有稿件，可以先去投稿页写一条" />;
  }

  return (
    <div className="flex flex-col gap-2 md:gap-3">
      {posts.map((post, index) => (
        <PostCard
          key={post.id}
          post={post}
          palette={postCardPalettes[index % postCardPalettes.length] ?? defaultPostCardPalette}
          cancelBusy={busyCancelPostId === post.id}
          recallBusy={busyRecallPostId === post.id}
          followBusy={busyFollowPostId === post.id}
          onPreview={() => onPreview(post)}
          onImagePreview={(images, imageIndex) => onImagePreview(post, images, imageIndex)}
          onCancel={() => onCancel(post)}
          onRecall={() => onRecall(post)}
          onToggleFollow={() => onToggleFollow(post)}
        />
      ))}
    </div>
  );
}

function PostCard({
  post,
  palette,
  cancelBusy,
  recallBusy,
  followBusy,
  onPreview,
  onImagePreview,
  onCancel,
  onRecall,
  onToggleFollow,
}: {
  post: PostItem;
  palette: string;
  cancelBusy: boolean;
  recallBusy: boolean;
  followBusy: boolean;
  onPreview: () => void;
  onImagePreview: (images: PostImage[], index: number) => void;
  onCancel: () => void;
  onRecall: () => void;
  onToggleFollow: () => void;
}) {
  const { bgColorPresets, textColorPresets } = useContext(PostColorPresetsContext);
  const images = getPostImages(post.attachments);
  const statusClassName = statusStyles[post.status] ?? "bg-white text-slate-600";
  const canCancel = post.status === "pending_approval";
  const canRecall = post.status === "published";
  const canFollow = post.status === "published";
  const cardBg = postCardBgStyle(post.bgColor, bgColorPresets);
  const cardTextColor = postCardTextColor(post.textColor, textColorPresets, post.bgColor, bgColorPresets);

  return (
    <Card className={`post-themed-surface overflow-hidden rounded-md border shadow-none ${palette} ${cardBg ? "post-card-custom-surface" : ""}`} style={cardBg ? postCardSurfaceStyle(post.bgColor, bgColorPresets) : undefined}>
      <CardContent className="grid gap-2 p-2.5 md:gap-3 md:p-3">
        <PostMetaHeader
          displayId={post.displayId}
          anonymous={post.anonymous}
          anonymousLabel={post.anonymous ? "匿名展示" : "实名展示"}
          imageCount={images.length}
          status={post.status}
          statusClassName={statusClassName}
          submissionChannel={post.submissionChannel}
          batch={post.batch}
          title={post.title || "未命名稿件"}
          actions={
            <>
              <PreviewButton onClick={onPreview} />
              {canFollow ? <FollowButton following={Boolean(post.following)} busy={followBusy} onClick={onToggleFollow} /> : null}
              {canCancel ? <CancelButton busy={cancelBusy} onClick={onCancel} /> : null}
              {canRecall ? <RecallRequestButton busy={recallBusy} onClick={onRecall} /> : null}
            </>
          }
        />

        <PostTagsInline tags={post.tags} />

        <PostTextBlock text={post.text} createdAt={post.createdAt} compact {...(cardTextColor ? { textColor: cardTextColor } : {})} />

        {images.length > 0 ? <ImageGallery images={images} compact onImageClick={onImagePreview} /> : null}

        {post.status === "pending_recall" ? <RecallReasonBlock reason={post.recallReason} /> : null}

        {/* 拒绝理由回显：无 Bot 模式没有私聊通道，用户只能在这里看到为什么被拒。 */}
        {post.status === "rejected" && post.rejectReason ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950/40">
            <p className="text-xs font-black text-red-800 dark:text-red-200">审核未通过</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-xs font-semibold leading-5 text-red-700 dark:text-red-300">{post.rejectReason}</p>
          </div>
        ) : null}

        {/* 无 Bot 模式：管理员确认发布时记录的说说链接 */}
        {post.manualPublishUrl ? (
          <a
            href={post.manualPublishUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-w-0 items-center gap-1 truncate text-xs font-semibold text-sky-700 underline-offset-4 hover:underline dark:text-sky-300"
          >
            <ExternalLinkIcon className="size-3.5 shrink-0" />
            查看这条说说
          </a>
        ) : null}

        <div className="post-card-meta-muted flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-xs font-bold text-slate-500">
          <span className="inline-flex items-center gap-1">
            <ClockIcon className="size-3.5" />
            {formatPostDate(post.createdAt)}
          </span>
          <span className="post-card-meta-muted inline-flex items-center gap-1 text-slate-500">
            <SparklesIcon className="size-3.5" />
            {post.status === "published" ? "已发布到墙上" : post.status === "publishing" && post.batch?.collecting ? waitingBatchLabel : statusLabels[post.status] ?? "处理中"}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

const submissionChannelLabels: Record<string, { label: string; className: string }> = {
  web: { label: "网页投稿", className: "bg-sky-100 text-sky-700" },
  private: { label: "对话投稿", className: "bg-amber-100 text-amber-700" },
};

function PostMetaHeader({
  displayId,
  anonymous,
  anonymousLabel,
  imageCount,
  status,
  statusClassName,
  submissionChannel,
  batch,
  title,
  actions,
}: {
  displayId: string | number;
  anonymous: boolean;
  anonymousLabel: string;
  imageCount: number;
  status: string;
  statusClassName: string;
  submissionChannel?: "web" | "private";
  batch?: { postCount: number; otherDisplayIds: number[]; collecting?: boolean } | null | undefined;
  title?: string;
  actions?: ReactNode;
}) {
  // 批量收集中（后端为 publishing）派生为"等待批次"，并据此覆盖徽章配色，
  // 这样两个调用方传入的 statusClassName 不一致时也能自洽。
  const displayStatus = status === "publishing" && batch?.collecting ? WAITING_BATCH_STATUS : status;
  const effectiveStatusClassName = displayStatus === WAITING_BATCH_STATUS ? statusStyles[WAITING_BATCH_STATUS] ?? statusClassName : statusClassName;
  return (
    <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-start md:gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
          <InfoPill icon={HashIcon}>{displayId}</InfoPill>
          <VisibilityPill anonymous={anonymous}>{anonymousLabel}</VisibilityPill>
          {submissionChannel ? (
            <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold leading-4 ${submissionChannelLabels[submissionChannel]?.className ?? "bg-slate-100 text-slate-600"}`}>
              {submissionChannelLabels[submissionChannel]?.label ?? submissionChannel}
            </span>
          ) : null}
          {batch && batch.postCount > 1 ? (
            <span
              className="inline-flex items-center gap-1 rounded-md bg-violet-100 px-1.5 py-0.5 text-xs font-semibold leading-4 text-violet-700"
              title={batch.otherDisplayIds.length > 0 ? `与 ${batch.otherDisplayIds.map((id) => `#${id}`).join(" ")} 合并为一条说说` : "批量发布"}
            >
              批量 · 同说说 {batch.postCount} 条
            </span>
          ) : null}
          <InfoPill icon={ImageIcon}>{imageCount} 个附件</InfoPill>
        </div>
        {title ? <h3 className="post-card-meta-strong mt-1.5 line-clamp-1 text-sm font-semibold leading-5 text-slate-950 md:mt-2 md:line-clamp-2 md:text-base md:leading-6">{title}</h3> : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 md:justify-end md:gap-2">
        {actions}
        <Badge className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold shadow-none md:px-3 ${effectiveStatusClassName}`}>
          <span className={`size-1.5 shrink-0 rounded-full ${statusDotStyles[displayStatus] ?? "bg-slate-400"}`} />
          {displayStatusLabel(displayStatus)}
        </Badge>
      </div>
    </div>
  );
}

function PreviewButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="h-7 px-2 text-xs font-bold md:h-8" onClick={onClick}>
      <ImageIcon data-icon="inline-start" />
      预览图
    </Button>
  );
}

function CancelButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="h-8 px-2 text-xs font-bold text-red-700 hover:text-red-700" disabled={busy} onClick={onClick}>
      <XIcon data-icon="inline-start" />
      取消
    </Button>
  );
}

function RecallRequestButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="h-8 px-2 text-xs font-bold text-violet-700 hover:text-violet-700" disabled={busy} onClick={onClick}>
      <RotateCcwIcon data-icon="inline-start" />
      申请撤回
    </Button>
  );
}

function FollowButton({ following, busy, onClick }: { following: boolean; busy: boolean; onClick: () => void }) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={`h-8 px-2 text-xs font-bold ${following ? "border-blue-300 bg-blue-50 text-blue-700 hover:text-blue-700" : "text-slate-600 hover:text-slate-700"}`}
      disabled={busy}
      onClick={onClick}
      title={following ? "已关注，每 12 小时私信推送新评论。点击取消关注" : "关注后，每 12 小时把新评论私信推送给你"}
    >
      {following ? <BellRingIcon data-icon="inline-start" /> : <BellIcon data-icon="inline-start" />}
      {following ? "已关注" : "关注评论"}
    </Button>
  );
}

function PostTagsInline({ tags }: { tags?: AssignedPostTag[] | undefined }) {
  if (!tags || tags.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((tag) => (
        <span
          key={tag.id}
          className="inline-flex min-h-6 items-center rounded-full border border-slate-200 px-2 text-[11px] font-bold text-slate-700"
          style={{ backgroundColor: tag.color || "#f8fafc" }}
          title={tag.description ?? tag.name}
        >
          {tag.name}
        </span>
      ))}
    </div>
  );
}

function PublishedTagMaintenanceToolbar({
  value,
  busy,
  onChange,
  onRun,
}: {
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
  onRun: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-8 w-[108px] rounded-md bg-white text-xs font-bold">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {publishedTagMaintenanceOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 shrink-0 px-2.5 text-xs font-bold text-slate-700"
        disabled={busy}
        onClick={onRun}
      >
        {busy ? <LoaderIcon data-icon="inline-start" className="animate-spin" /> : <SparklesIcon data-icon="inline-start" />}
        整理标签
      </Button>
    </div>
  );
}

function PublishedTagFilter({ tags, value, onChange, canDelete = false, onDeleteTag }: { tags: PostTag[]; value: string; onChange: (value: string) => void; canDelete?: boolean; onDeleteTag?: (tag: PostTag) => void }) {
  return (
    <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto pb-1">
      <button
        type="button"
        className={`inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-bold transition-colors ${
          value === "all" ? "border-slate-800 bg-slate-800 text-white" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
        }`}
        onClick={() => onChange("all")}
      >
        <HashIcon className="size-3.5" />
        全部
      </button>
      {tags.map((tag) => (
        <div
          key={tag.id}
          className={`inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border px-3 text-xs font-bold transition-colors ${
            value === tag.id ? "border-slate-800 bg-slate-800 text-white" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
          }`}
        >
          <button
            type="button"
            className="flex items-center gap-1"
            onClick={() => onChange(tag.id)}
            title={tag.description ?? tag.name}
          >
            <span className="size-2 rounded-full" style={{ backgroundColor: tag.color || "#cbd5e1" }} />
            {tag.name}
            {typeof tag.postCount === "number" ? <span className="text-[10px] opacity-70">{tag.postCount}</span> : null}
          </button>
          {canDelete && onDeleteTag ? (
            <button
              type="button"
              aria-label={`删除标签 ${tag.name}`}
              className="text-[11px] font-bold text-slate-400 hover:text-red-600"
              onClick={() => onDeleteTag(tag)}
            >
              ×
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function PublishedFeedAuthorLine({ post, canViewIdentity }: { post: PublishedFeedItem["posts"][number]; canViewIdentity: boolean }) {
  // 后端已脱敏：普通用户看匿名稿件时 author 为 null。
  if (post.author === null) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-slate-500">
        <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">匿名</span>
      </div>
    );
  }
  // 实名稿件：所有成员可见昵称 + QQ。匿名稿件 + 审核员/管理员：显示真实身份并标注「匿名」。
  return (
    <div className="post-card-meta-muted flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-slate-500">
      {post.anonymous && canViewIdentity ? (
        <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-amber-700">匿名（仅审核可见实名）</span>
      ) : null}
      <span className="post-card-meta-strong min-w-0 truncate text-slate-800">{post.author.displayName || "未命名用户"}</span>
      <span>QQ {post.author.qqUin}</span>
    </div>
  );
}

function PublishedFeedPostBlock({
  post,
  canViewIdentity,
  onImagePreview,
}: {
  post: PublishedFeedItem["posts"][number];
  canViewIdentity: boolean;
  onImagePreview: (images: PostImage[], index: number, title: string) => void;
}) {
  const { bgColorPresets, textColorPresets } = useContext(PostColorPresetsContext);
  const images = getPostImages(post.attachments);
  const cardBg = postCardBgStyle(post.bgColor, bgColorPresets);
  const cardTextColor = postCardTextColor(post.textColor, textColorPresets, post.bgColor, bgColorPresets);
  return (
    <div className={`post-themed-surface grid gap-2 ${cardBg ? "post-card-custom-surface" : ""}`} style={cardBg ? postCardSurfaceStyle(post.bgColor, bgColorPresets) : undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center rounded bg-sky-50 px-1.5 py-0.5 text-xs font-bold text-sky-700">稿件 {post.displayId}</span>
      </div>
      <PublishedFeedAuthorLine post={post} canViewIdentity={canViewIdentity} />
      <PostTagsInline tags={post.tags} />
      <PostTextBlock text={post.text} createdAt={post.createdAt} {...(cardTextColor ? { textColor: cardTextColor } : {})} />
      {images.length > 0 ? (
        <ImageGallery images={images} compact onImageClick={(imgs, index) => onImagePreview(imgs, index, `稿件 ${post.displayId} 上传图片`)} />
      ) : null}
    </div>
  );
}

/** 评论管理插件下发的删除能力：deletePostId 为空表示当前卡片不可删（如用户没有自己的稿件在批次里）。 */
type CommentModeration = {
  canDeleteAny: boolean;
  canDeleteOwn: boolean;
  busyKey: string;
  onDelete: (postId: string, commentId: string, attemptId: string | null) => void;
};

type DeleteCommentHandler = (postId: string, commentId: string, attemptId: string | null) => Promise<boolean> | boolean | void;

function PublishedFeedCard({
  item,
  canViewIdentity,
  canViewDeleted,
  onImagePreview,
  commentModeration,
  metricRefresh,
  enableWebComments,
  enableCommentQzoneSync,
  onDeleteComment,
  recallAction,
  revertAction,
}: {
  item: PublishedFeedItem;
  canViewIdentity: boolean;
  canViewDeleted: boolean;
  onImagePreview: (images: PostImage[], index: number, title: string) => void;
  commentModeration: CommentModeration | null;
  metricRefresh: { busy: boolean; onRefresh: () => void } | null;
  enableWebComments?: boolean;
  enableCommentQzoneSync?: boolean;
  onDeleteComment?: DeleteCommentHandler | undefined;
  /** 无 Bot 模式：管理员手动发出去的稿件，只能到空间删完后回来确认。 */
  recallAction?: { busy: boolean; onConfirmDeleted: () => void } | null;
  /** 无 Bot 模式：管理员手动确认的稿件可以退回待发布（发错了重来）。 */
  revertAction?: { busy: boolean; onRevert: () => void } | null;
}) {
  const isBatch = item.kind === "batch";
  const targets = item.qzoneStats?.targets ?? [];
  const hasTargets = targets.length > 0;
  // 管理员可删任意稿件评论：取首条稿件 id 当接口参数（服务端按角色放行）。
  // 普通用户仅可删自己稿件下的评论：批量稿件共享同一条说说，若批次内作者混杂，
  // 服务端只校验传入的稿件归属，会越权删到他人稿件的评论，因此混合批次整体禁用。
  const moderation = commentModeration && item.posts.length > 0
    ? {
        deletePostId: commentModeration.canDeleteAny
          ? item.posts[0]!.id
          : commentModeration.canDeleteOwn && item.posts.every((post) => post.mine)
            ? item.posts[0]!.id
            : "",
        busyKey: commentModeration.busyKey,
        onDelete: commentModeration.onDelete,
      }
    : null;
  return (
    <Card className="overflow-hidden rounded-md border border-slate-200 shadow-none">
      <CardContent className="grid gap-3 p-2.5 md:p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {isBatch ? (
            <Badge className="bg-violet-100 text-violet-700 hover:bg-violet-100">批量 · {item.posts.length} 条稿件 · 同一条说说</Badge>
          ) : (
            <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100">独立发布</Badge>
          )}
          <span className="ml-auto flex items-center gap-2">
            {/* 按钮仅在具备刷新控制（管理员）且卡片确有 QZone 数据时渲染，普通用户不显示空按钮。 */}
            {metricRefresh && item.qzoneStats && item.qzoneStats.targets.length > 0 ? (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-500 hover:text-slate-800 disabled:opacity-50"
                disabled={metricRefresh?.busy}
                title="重新拉取这条稿件的浏览/点赞/评论数据"
                onClick={() => metricRefresh?.onRefresh()}
              >
                <RotateCcwIcon className={`size-3 ${metricRefresh?.busy ? "animate-spin" : ""}`} />
                {metricRefresh?.busy ? "刷新中..." : "刷新"}
              </button>
            ) : null}
            <span className="text-xs font-semibold text-slate-400">发布于 {formatFullDateTime(item.publishedAt)}</span>
          </span>
        </div>

        {/* 无 Bot 模式：管理员手动发布时记录的说说链接 */}
        {item.manualPublishUrl ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs dark:border-sky-900 dark:bg-sky-950/40">
            <span className="font-bold text-sky-800 dark:text-sky-200">手动发布记录</span>
            <a
              href={item.manualPublishUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 items-center gap-1 truncate font-semibold text-sky-700 underline-offset-4 hover:underline dark:text-sky-300"
            >
              <ExternalLinkIcon className="size-3.5 shrink-0" />
              打开这条说说
            </a>
            {recallAction ? (
              <Button
                className="ml-auto"
                variant="outline"
                size="sm"
                disabled={recallAction.busy}
                onClick={() => recallAction.onConfirmDeleted()}
              >
                {recallAction.busy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
                已在空间手动删除
              </Button>
            ) : null}
            {revertAction ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={revertAction.busy}
                title="发错了？退回「待发布」重新发一遍"
                onClick={() => revertAction.onRevert()}
              >
                {revertAction.busy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
                退回待发布
              </Button>
            ) : null}
          </div>
        ) : recallAction ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/40">
            <span className="min-w-0 font-semibold text-slate-600 dark:text-slate-300">
              这条稿件是手动发到 QQ 空间的，系统没有发帖记录、无法自动删除。请到空间删除说说后点右侧确认。
            </span>
            <Button
              className="ml-auto"
              variant="outline"
              size="sm"
              disabled={recallAction.busy}
              onClick={() => recallAction.onConfirmDeleted()}
            >
              {recallAction.busy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
              已在空间手动删除
            </Button>
            {revertAction ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={revertAction.busy}
                title="发错了？退回「待发布」重新发一遍"
                onClick={() => revertAction.onRevert()}
              >
                {revertAction.busy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
                退回待发布
              </Button>
            ) : null}
          </div>
        ) : null}

        {isBatch ? (
          <div className="grid gap-3 divide-y divide-slate-100">
            {item.posts.map((post, index) => (
              <div key={post.id} className={index > 0 ? "pt-3" : ""}>
                <PublishedFeedPostBlock post={post} canViewIdentity={canViewIdentity} onImagePreview={onImagePreview} />
              </div>
            ))}
          </div>
        ) : (
          item.posts[0] ? <PublishedFeedPostBlock post={item.posts[0]} canViewIdentity={canViewIdentity} onImagePreview={onImagePreview} /> : null
        )}

        {/* 互动数据按说说聚合，整张卡片只显示一份 */}
        <QZoneStatsBlock
          stats={item.qzoneStats}
          moderation={moderation}
          canViewDeleted={canViewDeleted}
          enableWebComments={Boolean(enableWebComments)}
          enableCommentQzoneSync={Boolean(enableCommentQzoneSync)}
          postId={item.posts[0]?.id ?? ""}
          onDeleteComment={onDeleteComment}
        />
        {/* 没有 QZone 发布目标的已发布稿件（手动发布、发布失败等）仅渲染一个纯站内评论区 */}
        {enableWebComments && !hasTargets && item.posts[0] ? (
          <CommentsPanel
            postId={item.posts[0].id}
            attemptId={null}
            canModerate={canViewDeleted}
            onDelete={onDeleteComment ?? (() => undefined)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function PostTextBlock({ text, createdAt, updatedAt, compact = false, textColor }: { text: string; createdAt: string; updatedAt?: string; compact?: boolean; textColor?: string }) {
  const enableMarkdown = useContext(MarkdownContext);

  if (compact) {
    if (enableMarkdown) {
      return (
        <div className={`post-themed-text rounded-md border border-slate-100 px-2.5 py-2 ${textColor ? "post-text-panel-flush" : "bg-slate-50/70"}`} style={textColor ? { color: textColor } : undefined}>
          <div className={`${textColor ? "post-card-meta-muted " : ""}mb-1 flex flex-wrap items-center gap-2 text-[11px] font-semibold text-slate-500`}>
            <span className="inline-flex items-center gap-1">
              <FileTextIcon className="size-3" />
              {text.length} 字
            </span>
            <span className="inline-flex items-center gap-1">
              <ClockIcon className="size-3" />
              {formatFullDateTime(createdAt)}
            </span>
            {updatedAt && updatedAt !== createdAt ? <span className="hidden sm:inline">更新 {formatFullDateTime(updatedAt)}</span> : null}
          </div>
          <div className="post-themed-text markdown-content line-clamp-3 text-sm font-medium leading-5 md:line-clamp-4" style={textColor ? { color: textColor } : undefined} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
        </div>
      );
    }
    return (
      <div className={`post-themed-text rounded-md border border-slate-100 px-2.5 py-2 ${textColor ? "post-text-panel-flush" : "bg-slate-50/70"}`} style={textColor ? { color: textColor } : undefined}>
        <div className={`${textColor ? "post-card-meta-muted " : ""}mb-1 flex flex-wrap items-center gap-2 text-[11px] font-semibold text-slate-500`}>
          <span className="inline-flex items-center gap-1">
            <FileTextIcon className="size-3" />
            {text.length} 字
          </span>
          <span className="inline-flex items-center gap-1">
            <ClockIcon className="size-3" />
            {formatFullDateTime(createdAt)}
          </span>
          {updatedAt && updatedAt !== createdAt ? <span className="hidden sm:inline">更新 {formatFullDateTime(updatedAt)}</span> : null}
        </div>
        <p className="post-themed-text line-clamp-3 whitespace-pre-wrap text-sm font-medium leading-5 md:line-clamp-4" style={textColor ? { color: textColor } : undefined}>{text}</p>
      </div>
    );
  }

  if (enableMarkdown) {
    return (
      <div className={`product-row-card p-3 ${textColor ? "post-text-panel-flush" : ""}`}>
        <div className={`${textColor ? "post-card-meta-muted " : ""}mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-500`}>
          <span className="inline-flex items-center gap-1">
            <FileTextIcon className="size-3.5" />
            {text.length} 字
          </span>
          <span className="inline-flex items-center gap-1">
            <ClockIcon className="size-3.5" />
            {formatFullDateTime(createdAt)}
          </span>
          {updatedAt && updatedAt !== createdAt ? <span>更新 {formatFullDateTime(updatedAt)}</span> : null}
        </div>
        <div className="post-themed-text markdown-content text-[15px] font-medium leading-7" style={textColor ? { color: textColor } : undefined} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      </div>
    );
  }

  return (
    <div className={`product-row-card p-3 ${textColor ? "post-text-panel-flush" : ""}`}>
      <div className={`${textColor ? "post-card-meta-muted " : ""}mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-500`}>
        <span className="inline-flex items-center gap-1">
          <FileTextIcon className="size-3.5" />
          {text.length} 字
        </span>
        <span className="inline-flex items-center gap-1">
          <ClockIcon className="size-3.5" />
          {formatFullDateTime(createdAt)}
        </span>
        {updatedAt && updatedAt !== createdAt ? <span>更新 {formatFullDateTime(updatedAt)}</span> : null}
      </div>
      <p className="post-themed-text whitespace-pre-wrap text-[15px] font-medium leading-7" style={textColor ? { color: textColor } : undefined}>{text}</p>
    </div>
  );
}

function QZoneStatsBlock({
  stats,
  moderation,
  canViewDeleted,
  enableWebComments,
  postId,
  onDeleteComment,
}: {
  stats: PostItem["qzoneStats"];
  moderation: { deletePostId: string; busyKey: string; onDelete: (postId: string, commentId: string, attemptId: string | null) => void } | null;
  canViewDeleted: boolean;
  enableWebComments: boolean;
  enableCommentQzoneSync?: boolean;
  postId: string;
  onDeleteComment?: DeleteCommentHandler | undefined;
}) {
  if (!stats) {
    return null;
  }

  const targets = stats.targets ?? [];
  const hasAnything = targets.length > 0;
  if (!hasAnything) {
    return null;
  }

  const multi = targets.length > 1;

  return (
    <div className="grid gap-1.5">
      {targets.map((target) => {
        const hasCounts =
          target.visitorCount !== null || target.likeCount !== null || target.commentCount !== null || target.forwardCount !== null;
        const key = `${target.qzoneTid}-${target.targetName}`;

        if (target.lastError) {
          return (
            <div key={key} className="grid gap-1.5">
              <div className="flex gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] font-semibold leading-5 text-amber-900">
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">
                  {multi ? `${target.botName ?? target.targetName}：` : ""}
                  {target.lastError}
                  {target.checkedAt ? `（${formatFullDateTime(target.checkedAt)}）` : ""}
                </span>
              </div>
              {enableWebComments && postId && target.attemptId ? (
                <div className="rounded-md border border-slate-100 bg-white px-2.5 py-2">
                  <CommentsPanel
                    postId={postId}
                    attemptId={target.attemptId}
                    targetName={target.botName ?? target.targetName}
                    showTitle={multi}
                    canModerate={canViewDeleted}
                    snapshotAt={target.checkedAt}
                    onDelete={onDeleteComment ?? (() => undefined)}
                  />
                </div>
              ) : null}
            </div>
          );
        }

        if (!hasCounts) {
          if (!(enableWebComments && postId && target.attemptId)) {
            return null;
          }
          return (
            <div key={key} className="rounded-md border border-slate-100 bg-white px-2.5 py-2">
              <CommentsPanel
                postId={postId}
                attemptId={target.attemptId}
                targetName={target.botName ?? target.targetName}
                showTitle={multi}
                canModerate={canViewDeleted}
                snapshotAt={target.checkedAt}
                onDelete={onDeleteComment ?? (() => undefined)}
              />
            </div>
          );
        }

        return (
          <div key={key} className="rounded-md border border-slate-100 bg-white px-2.5 py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {multi ? (
                <span className="flex min-w-0 items-center gap-1 truncate text-[11px] font-black text-slate-600">
                  <Share2Icon className="size-3 shrink-0 text-slate-400" />
                  {target.botName ?? target.targetName}
                </span>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <QZoneMetricItem icon={EyeIcon} label="浏览" value={target.visitorCount} />
                <QZoneMetricItem icon={HeartIcon} label="点赞" value={target.likeCount} />
                <QZoneMetricItem icon={MessageCircleIcon} label="评论" value={target.commentCount} />
                <QZoneMetricItem icon={Share2Icon} label="转发" value={target.forwardCount} />
              </div>
              {target.checkedAt ? (
                <span className="ml-auto text-[11px] font-semibold text-slate-400">更新 {formatFullDateTime(target.checkedAt)}</span>
              ) : null}
            </div>
            {enableWebComments && postId && target.attemptId ? (
              <CommentsPanel
                postId={postId}
                attemptId={target.attemptId}
                targetName={target.botName ?? target.targetName}
                showTitle={multi}
                canModerate={canViewDeleted}
                snapshotAt={target.checkedAt}
                onDelete={onDeleteComment ?? (() => undefined)}
              />
            ) : (
              <QZoneCommentsList comments={target.comments ?? []} moderation={moderation} canViewDeleted={canViewDeleted} attemptId={target.attemptId} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function QZoneCommentsList({
  comments,
  moderation,
  canViewDeleted,
  attemptId,
}: {
  comments: NonNullable<NonNullable<PostItem["qzoneStats"]>["targets"][number]["comments"]>;
  moderation: { deletePostId: string; busyKey: string; onDelete: (postId: string, commentId: string, attemptId: string | null) => void } | null;
  canViewDeleted: boolean;
  /** 本评论区所属的发布记录 id：删除请求带它把删除限定在该墙号的说说上 */
  attemptId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  if (!comments || comments.length === 0) {
    return null;
  }

  // 已删除的评论（QZone 侧已不可见）与正常评论分开展示，仅管理员/审核员可见删除痕迹。
  const active = comments.filter((comment) => !comment.deleted);
  const deletedOnes = canViewDeleted ? comments.filter((comment) => comment.deleted) : [];
  if (active.length === 0 && deletedOnes.length === 0) {
    return null;
  }

  const preview = showAll ? active : active.slice(0, 3);

  return (
    <div className="mt-2 border-t border-slate-100 pt-2">
      {active.length > 0 ? (
        <>
      <button
        type="button"
        className="flex w-full items-center gap-1 text-[11px] font-black text-slate-500 hover:text-slate-700"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <MessageCircleIcon className="size-3 shrink-0" />
        评论 {active.length}
        <ChevronDownIcon className={`size-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <>
          <div className="mt-1.5 grid gap-1.5">
        {preview.map((comment, index) => (
          <div key={`${comment.uin}-${index}`} className="rounded-md bg-slate-50 px-2 py-1.5">
            <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-5">
              <span className="shrink-0 font-black text-slate-700">{comment.name || comment.uin || "匿名"}</span>
              <QQUinTag uin={comment.uin} />
              {comment.createdAt ? <span className="shrink-0 text-[10px] text-slate-400">{formatFullDateTime(comment.createdAt)}</span> : null}
              {moderation && comment.id && !comment.deleted && moderation.deletePostId ? (
                <button
                  type="button"
                  className="ml-auto shrink-0 self-center text-[10px] font-bold text-rose-500 hover:underline disabled:opacity-50"
                  disabled={moderation.busyKey === `${moderation.deletePostId}:${comment.id}`}
                  onClick={() => moderation.onDelete(moderation.deletePostId, comment.id, attemptId)}
                >
                  {moderation.busyKey === `${moderation.deletePostId}:${comment.id}` ? "删除中..." : "删除"}
                </button>
              ) : null}
            </p>
            {comment.content ? (
              <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-800">{comment.content}</p>
            ) : comment.images && comment.images.length > 0 ? null : (
              <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-800">（空）</p>
            )}
            <QZoneCommentImages images={comment.images} title={`${comment.name || comment.uin || "匿名"} 的评论图片`} />
            {comment.replies && comment.replies.length > 0 ? (
              <div className="mt-1 grid gap-1 border-l-2 border-slate-200 pl-2">
                {comment.replies.map((reply, replyIndex) => (
                  <div key={`${reply.uin}-${replyIndex}`} className="flex flex-col gap-0.5">
                    <div className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                      <span className="text-[11px] font-bold text-slate-600">{reply.name || reply.uin || "匿名"}</span>
                      <QQUinTag uin={reply.uin} />
                      <span className="text-[11px] text-slate-400">：</span>
                      <span className="break-words text-[11px] leading-5 text-slate-700">
                        {reply.content || (reply.images && reply.images.length > 0 ? "" : "（空）")}
                      </span>
                    </div>
                    <QZoneCommentImages images={reply.images} title={`${reply.name || reply.uin || "匿名"} 的回复图片`} />
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ))}
          </div>
          {active.length > 3 ? (
            <button
              type="button"
              className="mt-1.5 text-[11px] font-bold text-blue-600 hover:underline"
              onClick={() => setShowAll((value) => !value)}
            >
              {showAll ? "收起" : `展开全部 ${active.length} 条`}
            </button>
          ) : null}
        </>
      ) : null}
        </>
      ) : null}
      {deletedOnes.length > 0 ? (
        <div className={active.length > 0 ? "mt-2" : ""}>
          <button
            type="button"
            className="flex w-full items-center gap-1 text-[11px] font-black text-slate-400 hover:text-slate-600"
            onClick={() => setShowDeleted((value) => !value)}
            aria-expanded={showDeleted}
          >
            <Trash2Icon className="size-3 shrink-0" />
            已删除的评论 {deletedOnes.length}
            <ChevronDownIcon className={`size-3 shrink-0 transition-transform ${showDeleted ? "rotate-180" : ""}`} />
          </button>
          {showDeleted ? (
            <div className="mt-1.5 grid gap-1.5">
              {deletedOnes.map((comment, index) => (
                <div key={`${comment.uin}-deleted-${index}`} className="rounded-md border border-dashed border-slate-200 bg-slate-50/60 px-2 py-1.5 opacity-75">
                  <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-5">
                    <span className="shrink-0 font-black text-slate-400">{comment.name || comment.uin || "匿名"}</span>
                    <QQUinTag uin={comment.uin} />
                    {comment.createdAt ? <span className="shrink-0 text-[10px] text-slate-300">{formatFullDateTime(comment.createdAt)}</span> : null}
                    <span className="ml-auto shrink-0 self-center text-[10px] font-bold text-slate-400">已删除</span>
                  </p>
                  {comment.content ? (
                    <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-400 line-through">{comment.content}</p>
                  ) : comment.images && comment.images.length > 0 ? null : (
                    <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-400">（空）</p>
                  )}
                  <QZoneCommentImages images={comment.images} title={`${comment.name || comment.uin || "匿名"} 的评论图片`} />
                  {comment.deletedBy || comment.deletedAt ? (
                    <p className="mt-0.5 text-[10px] text-slate-400">
                      {comment.deletedBy ? `${comment.deletedBy} 删除` : "已删除"}
                      {comment.deletedAt ? ` · ${formatFullDateTime(comment.deletedAt)}` : ""}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function QQUinTag({ uin }: { uin?: string | null }) {
  const value = uin?.trim();
  if (!value) {
    return null;
  }
  async function copyUin() {
    try {
      await navigator.clipboard.writeText(value!);
      toast.success(`已复制 QQ 号 ${value}`);
    } catch {
      toast.error("复制失败，请手动选择复制");
    }
  }
  return (
    <button
      type="button"
      onClick={copyUin}
      title="点击复制 QQ 号"
      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-200/70 px-1 py-0.5 font-mono text-[10px] font-bold text-slate-500 transition-colors hover:bg-blue-100 hover:text-blue-600"
    >
      {value}
      <CopyIcon className="size-2.5" />
    </button>
  );
}

function QZoneMetricItem({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: number | null }) {
  const muted = value === null || value === 0;
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap" title={label}>
      <Icon className={`size-3.5 shrink-0 self-center ${muted ? "text-slate-300" : "text-slate-400"}`} />
      <span className="text-[11px] font-semibold text-slate-400">{label}</span>
      <span className={`text-sm font-black tabular-nums ${muted ? "text-slate-400" : "text-slate-900"}`}>{formatMetricCount(value)}</span>
    </span>
  );
}

function RecallReasonBlock({ reason }: { reason?: string | null }) {
  return (
    <div className="rounded-md border border-violet-200 bg-violet-50 p-3 dark:border-violet-900/60 dark:bg-violet-950/30">
      <p className="text-xs font-black text-violet-900 dark:text-violet-100">撤回理由</p>
      <p className="mt-1 whitespace-pre-wrap text-sm font-semibold leading-6 text-violet-800 dark:text-violet-200">{reason?.trim() || "未填写"}</p>
    </div>
  );
}

function IgnoredRecallBlock({ ignoredAt }: { ignoredAt?: string | null }) {
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
      <p className="text-xs font-black text-slate-700">已忽略</p>
      <p className="mt-1 text-xs font-semibold text-slate-500">这条撤回申请已从顶部固定队列折叠，可继续在这里同意或拒绝。{ignoredAt ? ` 忽略时间：${formatFullDateTime(ignoredAt)}` : ""}</p>
    </div>
  );
}

function InfoPill({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] font-semibold text-slate-700 md:px-2 md:py-1 md:text-xs">
      <Icon className="size-3 md:size-3.5" />
      {children}
    </span>
  );
}

function VisibilityPill({ anonymous, children }: { anonymous: boolean; children: ReactNode }) {
  const Icon = anonymous ? EyeOffIcon : UserIcon;
  const className = anonymous
    ? "border-amber-200 bg-amber-50 text-amber-800 ring-1 ring-amber-200"
    : "border-sky-200 bg-sky-50 text-sky-800 ring-1 ring-sky-200";

  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-black shadow-none md:gap-1.5 md:px-2.5 md:py-1 md:text-xs ${className}`}>
      <Icon className="size-3 md:size-3.5" />
      {children}
    </span>
  );
}

function ImageGallery({ images, reviewMode = false, compact = false, onImageClick }: { images: PostImage[]; reviewMode?: boolean; compact?: boolean; onImageClick?: (images: PostImage[], index: number) => void }) {
  if (compact) {
    return (
      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
        {images.slice(0, 5).map((image, index) => (
          <button
            key={image.key ?? `${image.url}-${index}`}
            type="button"
            className="relative size-12 shrink-0 overflow-hidden rounded-md bg-slate-50 text-left ring-1 ring-slate-200 transition hover:ring-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 md:size-14"
            onClick={() => onImageClick?.(images, index)}
            aria-label={`查看图片 ${index + 1}`}
          >
            <img src={getPostImageUrl(image)} alt={image.fileName ?? "稿件图片"} className="h-full w-full object-cover" loading="lazy" />
            {index === 4 && images.length > 5 ? <div className="absolute inset-0 grid place-items-center bg-slate-950/45 text-sm font-black text-white">+{images.length - 5}</div> : null}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className={`mt-3 grid gap-2 ${reviewMode ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-3"}`}>
      {images.slice(0, reviewMode ? 9 : 6).map((image, index) => (
        <button
          key={image.key ?? `${image.url}-${index}`}
          type="button"
          className="relative aspect-square overflow-hidden rounded-md bg-slate-50 text-left ring-1 ring-slate-200 transition hover:ring-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          onClick={() => onImageClick?.(images, index)}
          aria-label={`查看图片 ${index + 1}`}
        >
          <img src={getPostImageUrl(image)} alt={image.fileName ?? "稿件图片"} className="h-full w-full object-cover" loading="lazy" />
          {image.fileName && reviewMode ? (
            <div className="absolute inset-x-0 bottom-0 truncate bg-slate-950/55 px-2 py-1 text-[10px] font-bold text-white">{image.fileName}</div>
          ) : null}
          {index === (reviewMode ? 8 : 5) && images.length > (reviewMode ? 9 : 6) ? (
            <div className="absolute inset-0 grid place-items-center bg-slate-950/45 text-lg font-black text-white">+{images.length - (reviewMode ? 9 : 6)}</div>
          ) : null}
        </button>
      ))}
    </div>
  );
}

function getPostImages(attachments: unknown): PostImage[] {
  if (!Array.isArray(attachments)) {
    return [];
  }

  return attachments.filter((attachment): attachment is PostImage => typeof attachment === "object" && attachment !== null && "url" in attachment && typeof (attachment as { url: unknown }).url === "string");
}

function getPostImageUrl(image: PostImage) {
  if (image.key) {
    return `/api/uploads/post-image?key=${encodeURIComponent(image.key)}`;
  }

  return image.url ?? "";
}

function formatPostDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatMetricCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "--";
  }
  if (value >= 10000) {
    return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`;
  }
  return new Intl.NumberFormat("zh-CN").format(value);
}

function formatFullDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
