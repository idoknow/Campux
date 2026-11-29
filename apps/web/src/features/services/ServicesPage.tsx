import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { BookOpenIcon, CheckIcon, ChevronRightIcon, ExternalLinkIcon, InfoIcon, KeyRoundIcon, LinkIcon, SparklesIcon, UserRoundIcon, WandSparklesIcon } from "lucide-react";
import { api } from "@/lib/api";
import { defaultMetadata } from "@/lib/app-model";
import { getBuiltInServiceEntryAction, isBuiltInServiceEntry, isSafeServiceEntryUrl } from "@/lib/service-entry-editor";
import type { AuthenticatedMe, TenantMetadata } from "@/types/app";
import { LoadingBlock } from "@/components/app/utility";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CampaignsPage } from "./CampaignsPage";
import { AboutPage } from "./AboutPage";
import { CampaignDetailPage } from "./CampaignDetailPage";
import { OAuthBindingsPanel } from "./OAuthBindingsPanel";
import {
  AccountMergeDialog,
  AccountMergeDismissedHint,
  clearMergePromptDismissedLocally,
  confirmMergePromptDismissedLocally,
  markMergePromptDismissedLocally,
} from "@/features/auth/AccountMergeDialog";
import { BroadcastsPage } from "@/features/broadcast/BroadcastsPage";
import { BroadcastIcon } from "@/features/broadcast/BroadcastIcon";
import { GraduationsPage } from "@/features/graduation/GraduationsPage";
import { GraduationIcon } from "@/features/graduation/GraduationIcon";
import { HeatBoardIcon, HeatBoardPage } from "./HeatBoardPage";
import { LinglingPage } from "./LinglingPage";
import type { Campaign, CampaignFilter } from "./campaign-types";

function parseCampaignRoute(pathname: string, search: string) {
  if (!pathname.startsWith("/services/campaigns")) return null;
  const suffix = pathname.slice("/services/campaigns".length);
  const detailMatch = /^\/([^/?#]+)$/.exec(suffix);
  if (detailMatch) {
    return { view: "detail" as const, campaignId: decodeURIComponent(detailMatch[1] as string) };
  }
  const params = new URLSearchParams(search);
  const rawFilter = params.get("filter");
  const rawKeyword = params.get("q");
  const filter: CampaignFilter | undefined = rawFilter && (rawFilter === "active" || rawFilter === "ended") ? rawFilter : undefined;
  return {
    view: "list" as const,
    filter,
    keyword: rawKeyword ?? undefined,
  };
}



type ServiceAction = "profile" | "password" | "rules" | "oauth-bindings" | "";

const servicePalettes = [
  {
    shell: "border-slate-200 bg-white hover:border-blue-200 hover:bg-blue-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-500/50 dark:hover:bg-blue-500/10",
    icon: "product-accent-blue",
  },
  {
    shell: "border-slate-200 bg-white hover:border-green-200 hover:bg-green-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-green-500/50 dark:hover:bg-green-500/10",
    icon: "product-accent-green",
  },
  {
    shell: "border-slate-200 bg-white hover:border-amber-200 hover:bg-amber-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-amber-500/50 dark:hover:bg-amber-500/10",
    icon: "product-accent-amber",
  },
  {
    shell: "border-slate-200 bg-white hover:border-rose-200 hover:bg-rose-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-rose-500/50 dark:hover:bg-rose-500/10",
    icon: "product-accent-rose",
  },
];
const defaultServicePalette = {
  shell: "border-slate-200 bg-white hover:border-blue-200 hover:bg-blue-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-500/50 dark:hover:bg-blue-500/10",
  icon: "product-accent-blue",
};

export function ServicesPage({
  me,
  metadata,
  loading,
  onProfileSaved,
  onMergePromptSkipped,
}: {
  me: AuthenticatedMe;
  metadata: TenantMetadata;
  loading: boolean;
  onProfileSaved: () => Promise<void>;
  /** 本页点了「以后再说」：通知外层收起仍在等待的登录提示，别再把弹窗打开。 */
  onMergePromptSkipped?: (() => void) | undefined;
}) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const sync = () => setTick((n) => n + 1);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  // pushState 不会触发 popstate，这里补一发事件，让本组件与 App 的路由监听都重算一次。
  function navigateTo(path: string) {
    window.history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
    setTick((n) => n + 1);
  }
  // Force re-read of window.location on each tick (used by pushState-driven navigation)
  void tick;
  const campaignRoute = parseCampaignRoute(window.location.pathname, window.location.search);
  const { accountServices, campusServices } = buildServiceEntries(metadata.services);
  const rules = metadata.postRules.length > 0 ? metadata.postRules : defaultMetadata.postRules;
  const [activeAction, setActiveAction] = useState<ServiceAction>("");
  const panelsRef = useRef<HTMLDivElement>(null);
  // 服务页也能打开「绑定之前的账号」弹窗（登录时跳过的同学从这补）。
  const [accountMergeOpen, setAccountMergeOpen] = useState(false);
  const [accountMergeHintOpen, setAccountMergeHintOpen] = useState(false);
  const [accountMergeHintSaveState, setAccountMergeHintSaveState] = useState<"pending" | "saved" | "failed">("pending");

  // 在这里点「以后再说」同样要持久化跳过，并提示以后从哪进——否则用户从
  // 服务页跳过之后，下次登录还会再被弹一次，与入口处行为不一致。
  async function skipAccountMergeForGood() {
    setAccountMergeOpen(false);
    // 通知外层：本页已经跳过，App 那边待返回的复核结果不要再把弹窗打开。
    onMergePromptSkipped?.();
    markMergePromptDismissedLocally(me.user.id);
    // 先弹提示再发请求：请求卡住也不能让用户看不到入口。
    setAccountMergeHintSaveState("pending");
    setAccountMergeHintOpen(true);
    try {
      await api("/api/me/account-merge/dismiss", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
      });
      confirmMergePromptDismissedLocally(me.user.id);
      setAccountMergeHintSaveState("saved");
    } catch {
      // 超时/响应丢失时服务端可能已写成功，先回查再决定要不要说「没保存」。
      let persisted = false;
      try {
        const data = await api<{ dismissed?: boolean }>("/api/me/account-merge", {
          signal: AbortSignal.timeout(5_000),
        });
        persisted = data.dismissed === true;
      } catch {
        persisted = false;
      }
      setAccountMergeHintSaveState(persisted ? "saved" : "failed");
      if (!persisted) {
        // 没确认存上就撤掉本地标记，别让下次登录被假成功压掉提示。
        clearMergePromptDismissedLocally(me.user.id);
        toast.warning("这次跳过的记录没能保存，下次登录可能还会提示一次。");
      }
    }
  }

  // 账户设置/第三方登录的按钮点击后，对应面板渲染在页面底部；
  // 自动平滑滚动过去，避免面板出现在视口外。
  useEffect(() => {
    if (activeAction) {
      panelsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [activeAction]);

  const pluginEntriesCount = (metadata.enableCampaigns ? 1 : 0) + (metadata.enableBroadcast ? 1 : 0) + (metadata.enableGraduation ? 1 : 0) + (metadata.enableHeatBoard ? 1 : 0) + (metadata.enableLingling ? 1 : 0);
  if (campaignRoute && campaignRoute.view === "detail") {
    return (
      <CampaignDetailPage
        campaignId={campaignRoute.campaignId}
        me={me}
        metadata={metadata}
        onBack={() => navigateTo("/services/campaigns")}
      />
    );
  }
  if (campaignRoute && campaignRoute.view === "list") {
    return (
      <CampaignsPage
        me={me}
        metadata={metadata}
        initialFilter={campaignRoute.filter}
        initialKeyword={campaignRoute.keyword}
        onSelect={(campaign: Campaign) => navigateTo(`/services/campaigns/${encodeURIComponent(campaign.id)}`)}
      />
    );
  }
  if (window.location.pathname === "/services/broadcasts") {
    if (!metadata.enableBroadcast) {
      return <section className="product-surface p-4 text-sm text-slate-500">广播通知插件尚未启用。</section>;
    }
    return <BroadcastsPage me={me} metadata={metadata} />;
  }
  if (window.location.pathname === "/services/graduations") {
    if (!metadata.enableGraduation) {
      return <section className="product-surface p-4 text-sm text-slate-500">毕业去向插件尚未启用。</section>;
    }
    return <GraduationsPage me={me} />;
  }
  if (window.location.pathname === "/services/heatboard") {
    return <HeatBoardPage metadata={metadata} />;
  }
  if (window.location.pathname === "/services/lingling") {
    if (!metadata.enableLingling) {
      return <section className="product-surface p-4 text-sm text-slate-500">吉祥萌宠插件尚未启用。</section>;
    }
    return <LinglingPage onBack={() => navigateTo("/services")} />;
  }
  if (window.location.pathname === "/services/about") {
    return <AboutPage metadata={metadata} onBack={() => navigateTo("/services")} />;
  }

  function openService(service: TenantMetadata["services"][number]) {
    if (service.url) {
      if (!isSafeServiceEntryUrl(service.url)) {
        toast.error("服务链接无效，请联系管理员更新。");
        return;
      }
      window.open(service.url, "_blank", "noopener,noreferrer");
      return;
    }
    const builtInAction = getBuiltInServiceEntryAction(service);
    if (builtInAction) {
      setActiveAction(builtInAction);
      return;
    }

    toast.info(`${service.title} 还没有配置跳转链接。`);
  }

  return (
    <div className="flex h-full min-h-0 flex-col px-4 pt-4">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-24 pr-1 md:pb-6">
        {loading ? <LoadingBlock title="正在加载服务入口..." /> : null}

        {pluginEntriesCount > 0 ? (
        <section className="product-surface p-4">
          <ServiceGroup title="插件" description="">
            {metadata.enableCampaigns ? (
              <button
                type="button"
                onClick={() => navigateTo("/services/campaigns")}
                className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-blue-200 hover:bg-blue-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-500/50 dark:hover:bg-blue-500/10"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-blue">
                  <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" className="size-5" fill="none">
                    <path d="M5.9 520h50l43.7 62.2h-50z" fill="#FD643A" />
                    <path d="M1009.7 357.9l8.4 24.9-26.9 22.9-8.3-24.9z" fill="#FD9E1C" />
                    <path d="M860.2 954.1H70.6c-23.6 0-42.7-19.1-42.7-42.7l64-170.7c0-23.6 19.1-42.7 42.7-42.7h682.9c23.6 0 42.7 19.1 42.7 42.7l42.7 170.7c0 23.6-19.1 42.7-42.7 42.7z" fill="#90C261" />
                    <path d="M694.9 854.7H250.2c-11.9 0-21.5-9.6-21.5-21.5s9.6-21.5 21.5-21.5h444.7c11.9 0 21.5 9.6 21.5 21.5s-9.6 21.5-21.5 21.5z" fill="#FFFFFF" />
                    <path d="M830 514L576.4 767.5c-56 56-146.8 56-202.9 0l-164-164.1c-56-56-56-146.8 0-202.9L463.1 147c56-56 146.8-56 202.9 0l164 164.1c56 56 56 146.8 0 202.9z" fill="#FD7D24" />
                    <path d="M768.5 487.1L545.3 710.2c-42 42-110.1 42-152.1 0L267.1 584.1c-42-42-42-110.1 0-152.1l223.1-223.1c42-42 110.1-42 152.1 0L768.4 335c42.1 41.9 42.1 110.1 0.1 152.1z" fill="#FFCA28" />
                    <path d="M780 638h26.2l13.1 32.7h-26.2z" fill="#FD9E1C" />
                    <path d="M530.7 548.6l-118-108.4c-7.2-7.2-19-7.2-26.2 0-7.2 7.2-7.2 18.8 0 26l104.8 121.4c7.2 7.2 23.3 2.8 30.6-4.3 7.3-7.2 16-27.6 8.8-34.7z" fill="#FFFFFF" />
                    <path d="M696.6 375.1c-7.2-7.2-19-7.2-26.2 0L478.2 548.6c-7.2 7.2-2.9 23.2 4.4 30.4 7.2 7.2 27.7 15.9 34.9 8.7l179.1-186.4c7.3-7.3 7.3-19 0-26.2z" fill="#FFFFFF" />
                  </svg>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">投票竞选</span>
                  <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">浏览正在进行的投票竞选，查看排名或参与投票。</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
              </button>
            ) : null}
            {metadata.enableBroadcast ? (
              <button
                type="button"
                onClick={() => navigateTo("/services/broadcasts")}
                className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-amber-200 hover:bg-amber-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-amber-500/50 dark:hover:bg-amber-500/10"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-amber">
                  <BroadcastIcon className="size-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">广播通知</span>
                  <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">查看新通知与历史通知，广播员可标记已广播。</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
              </button>
            ) : null}
            {metadata.enableGraduation ? (
              <button
                type="button"
                onClick={() => navigateTo("/services/graduations")}
                className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-violet-200 hover:bg-violet-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-violet-500/50 dark:hover:bg-violet-500/10"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-violet">
                  <GraduationIcon className="size-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">毕业生去向</span>
                  <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">用户/学校/时间四视图，支持搜索与待审核队列。</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
              </button>
            ) : null}
            {metadata.enableHeatBoard ? (
              <button
                type="button"
                onClick={() => navigateTo("/services/heatboard")}
                className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-rose-200 hover:bg-rose-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-rose-500/50 dark:hover:bg-rose-500/10"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-rose">
                  <HeatBoardIcon className="size-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">热度榜</span>
                  <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">查看稿件排行榜与话题排行榜，前三沸、前十热。</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
              </button>
            ) : null}
            {metadata.enableLingling ? (
              <button
                type="button"
                onClick={() => navigateTo("/services/lingling")}
                className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-rose-200 hover:bg-rose-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-rose-500/50 dark:hover:bg-rose-500/10"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-rose">
                  <span aria-hidden="true" className="text-lg">🐶</span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">吉祥萌宠</span>
                  <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">看看今天的小狗状态，顺便查看成长值。</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
              </button>
            ) : null}
          </ServiceGroup>

        </section>
        ) : null}

        <section className="product-surface mt-4 p-4">
          <ServiceGroup title="账户设置" description="管理你在当前校园墙里的基本账号信息。">
            {accountServices.map((service, index) => (
              <ServiceTile key={service.title} service={service} index={index} compact onOpen={() => openService(service)} />
            ))}
            {metadata.enableAggregateLogin ? (
            <button
              type="button"
              onClick={() => setActiveAction("oauth-bindings")}
              className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-blue-200 hover:bg-blue-50/35"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-amber">
                <KeyRoundIcon className="size-5" strokeWidth={2.1} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-slate-950">第三方登录</span>
                <span className="mt-0.5 block text-sm leading-5 text-slate-600">绑定 QQ/微信/支付宝等，登录后可一键扫码登录</span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
            </button>
            ) : null}
            {/* 账号合并入口：登录时跳过的同学可以在这里补做。
                只对经历过无 Bot 模式的墙展示——一直用机器人运营的墙没有「旧账号」可绑。 */}
            {metadata.operateEverManual ? (
            <button
              type="button"
              onClick={() => setAccountMergeOpen(true)}
              className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-blue-200 hover:bg-blue-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-500/50 dark:hover:bg-blue-500/10"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-sky">
                <LinkIcon className="size-5" strokeWidth={2.1} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">绑定之前的账号</span>
                <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">
                  把之前用 QQ 号注册的账号并到当前账号，稿件会合并显示
                </span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
            </button>
            ) : null}
          </ServiceGroup>

          {campusServices.length > 0 ? (
            <ServiceGroup title="校园入口" description="由当前校园墙管理员维护的常用入口。">
              {campusServices.map((service, index) => (
                <ServiceTile key={service.title} service={service} index={index + accountServices.length} onOpen={() => openService(service)} />
              ))}
            </ServiceGroup>
          ) : null}
        </section>

        <section className="product-surface mt-4 p-4">
          <ServiceGroup title="关于服务" description="Campux 产品信息、开源协议与插件清单。">
            <button
              type="button"
              onClick={() => navigateTo("/services/about")}
              className="flex min-h-16 items-center gap-3 rounded-md border border-slate-200 bg-white p-3 text-left shadow-none transition hover:border-blue-200 hover:bg-blue-50/35 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-500/50 dark:hover:bg-blue-500/10"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border product-accent-blue">
                <InfoIcon className="size-5" strokeWidth={2.1} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">关于</span>
                <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">版本、部署形态、开发者、技术栈与插件信息</span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
            </button>
          </ServiceGroup>
        </section>

        <div ref={panelsRef}>
          {activeAction === "profile" ? <ProfilePanel me={me} onSaved={onProfileSaved} /> : null}
          {activeAction === "password" ? <PasswordPanel onDone={(message) => toast.success(message)} /> : null}
          {activeAction === "rules" ? <RulesPanel rules={rules} /> : null}
          {activeAction === "oauth-bindings" ? <OAuthBindingsPanel /> : null}
        </div>
      </div>
      <AccountMergeDialog
        open={accountMergeOpen}
        currentQqUin={me.user.qqUin}
        onClose={() => setAccountMergeOpen(false)}
        onSkip={() => void skipAccountMergeForGood()}
        onMerged={onProfileSaved}
      />
      <AccountMergeDismissedHint
        // 两个弹窗互斥：从入口重新打开合并弹窗时，不再叠一个提示在上面。
        open={accountMergeHintOpen && !accountMergeOpen}
        saveState={accountMergeHintSaveState}
        onClose={() => setAccountMergeHintOpen(false)}
      />
    </div>
  );
}

function buildServiceEntries(services: TenantMetadata["services"]) {
  const builtInServices = defaultMetadata.services.filter(isBuiltInServiceEntry);
  const customServices = services.filter((service) => !isBuiltInServiceEntry(service));
  return {
    accountServices: builtInServices,
    campusServices: customServices,
  };
}

function ServiceGroup({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="mt-5 first:mt-0">
      <div className="mb-2">
        <h2 className="text-sm font-semibold text-slate-950 dark:text-slate-100">{title}</h2>
        <p className="mt-0.5 text-xs leading-5 text-slate-500">{description}</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">{children}</div>
    </div>
  );
}

function ServiceTile({ service, index, compact = false, onOpen }: { service: TenantMetadata["services"][number]; index: number; compact?: boolean; onOpen: () => void }) {
  const palette = servicePalettes[index % servicePalettes.length] ?? defaultServicePalette;
  const Icon = pickServiceIcon(service.title);

  return (
    <button className={`flex items-center gap-3 rounded-md border p-3 text-left shadow-none transition ${compact ? "min-h-16" : "min-h-20"} ${palette.shell}`} onClick={onOpen}>
      <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-md border ${palette.icon}`}>
        <Icon className="size-5" strokeWidth={2.1} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-slate-950 dark:text-slate-100">{service.title}</span>
        <span className="mt-0.5 block text-sm leading-5 text-slate-600 dark:text-slate-400">{service.description ?? "校园服务"}</span>
      </span>
      {service.url ? <ExternalLinkIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" /> : <ChevronRightIcon className="size-4 shrink-0 text-slate-400 dark:text-slate-500" />}
    </button>
  );
}

function ProfilePanel({ me, onSaved }: { me: AuthenticatedMe; onSaved: () => Promise<void> }) {
  const [displayName, setDisplayName] = useState(me.user.displayName ?? "");
  const [busy, setBusy] = useState(false);
  const normalizedName = displayName.trim();

  async function submit() {
    setBusy(true);
    try {
      await api("/api/auth/profile", {
        method: "PATCH",
        body: JSON.stringify({ displayName: normalizedName }),
      });
      await onSaved();
      toast.success("账户名称已更新。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "修改失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="product-surface mt-4 p-4">
      <div className="flex items-center gap-2">
        <UserRoundIcon className="size-5 text-slate-500" />
        <p className="text-base font-semibold">修改名称</p>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]">
        <Input placeholder="账户名称" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
        <Button className="w-full font-medium sm:w-auto" disabled={busy || normalizedName.length === 0 || normalizedName === (me.user.displayName ?? "")} onClick={() => void submit()}>
          <CheckIcon data-icon="inline-start" />
          保存名称
        </Button>
      </div>
      <p className="mt-2 text-xs font-semibold text-slate-500">当前 QQ：{me.user.qqUin}</p>
    </section>
  );
}

function PasswordPanel({ onDone }: { onDone: (message: string) => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await api("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword("");
      setNewPassword("");
      onDone("密码已更新。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "修改失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="product-surface mt-4 p-4">
      <div className="flex items-center gap-2">
        <KeyRoundIcon className="size-5 text-slate-500" />
        <p className="text-base font-semibold">修改密码</p>
      </div>
      <form className="mt-3 grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <Input type="password" name="currentPassword" placeholder="当前密码" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
        <Input type="password" name="newPassword" placeholder="新密码，至少 6 位" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
      </form>
      <Button className="mt-3 w-full font-medium sm:w-auto" type="submit" disabled={busy || currentPassword.length === 0 || newPassword.length < 6} onClick={() => void submit()}>
        <CheckIcon data-icon="inline-start" />
        保存新密码
      </Button>
    </section>
  );
}

function RulesPanel({ rules }: { rules: string[] }) {
  return (
    <section className="product-surface mt-4 p-4">
      <div className="flex items-center gap-2">
        <BookOpenIcon className="size-5 text-slate-500" />
        <p className="text-base font-semibold">投稿规则</p>
      </div>
      <div className="mt-3 grid gap-2">
        {rules.map((rule, index) => (
          <p key={rule} className="rounded-md border border-slate-100 bg-white px-3 py-2 text-sm text-slate-700">
            {index + 1}. {rule}
          </p>
        ))}
      </div>
    </section>
  );
}

function pickServiceIcon(title: string) {
  if (title.includes("名称") || title.includes("昵称")) {
    return UserRoundIcon;
  }
  if (title.includes("密码") || title.includes("账号")) {
    return KeyRoundIcon;
  }
  if (title.includes("规则") || title.includes("指南") || title.includes("文档")) {
    return BookOpenIcon;
  }
  if (title.includes("推荐") || title.includes("活动")) {
    return WandSparklesIcon;
  }
  return SparklesIcon;
}
