/**
 * 运维面板「平台设置」页里的 OAuth 服务面板。
 *
 * 与租户后台的 OAuth 面板保持同一套视觉与交互：服务器设置卡 + 应用列表卡 +
 * 创建/编辑对话框 + 密钥只显示一次的弹窗。差异只有两点：
 *   1. 设置作用于整个平台（system_setting），不是单个校园墙。
 *   2. 多了 scope = tenants 的说明，以及「授权记录」列表，能看到哪个账号
 *      从哪个校园墙授权了哪个应用。
 */

import { useEffect, useState } from "react";
import { CopyIcon, KeyRoundIcon, RefreshCwIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type {
  OAuthServerSettings,
  Pagination,
  PlatformOAuthClientItem,
  PlatformOAuthGrantItem,
} from "@/types/app";
import { EmptyCard, LoadingBlock, PaginationControls } from "@/components/app/utility";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export type PlatformOAuthClientForm = {
  name: string;
  description: string;
  redirectUrisText: string;
  scopesText: string;
  enabled: boolean;
  pkceRequired: boolean;
};

const defaultSettings: OAuthServerSettings = {
  enabled: false,
  authorizationCodeTtlMinutes: 10,
  accessTokenTtlMinutes: 1440,
  refreshTokenTtlDays: 30,
  pkceRequired: true,
  allowPlainPkce: false,
  stateKey: null,
};

const availableScopes: Array<{ value: string; label: string; hint: string }> = [
  { value: "profile", label: "基本信息", hint: "账号 ID、QQ 号、显示名" },
  { value: "tenant", label: "当前校园墙", hint: "本次授权所在的墙（ID/名称/标识）" },
  { value: "tenants", label: "全部校园墙", hint: "该账号加入的所有墙及墙内角色" },
];

function defaultClientForm(): PlatformOAuthClientForm {
  return {
    name: "",
    description: "",
    redirectUrisText: "",
    scopesText: "profile",
    enabled: true,
    pkceRequired: true,
  };
}

function clientToForm(client: PlatformOAuthClientItem): PlatformOAuthClientForm {
  return {
    name: client.name,
    description: client.description ?? "",
    redirectUrisText: client.redirectUris.join("\n"),
    scopesText: client.scopes.join("\n"),
    enabled: client.enabled,
    pkceRequired: client.pkceRequired,
  };
}

function splitLines(value: string) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function PlatformOAuthPanel({ canEdit }: { canEdit: boolean }) {
  const [settings, setSettings] = useState<OAuthServerSettings>(defaultSettings);
  const [settingsForm, setSettingsForm] = useState<OAuthServerSettings>(defaultSettings);
  const [clients, setClients] = useState<PlatformOAuthClientItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [clientDialogOpen, setClientDialogOpen] = useState(false);
  const [editingClient, setEditingClient] = useState<PlatformOAuthClientItem | null>(null);
  const [clientForm, setClientForm] = useState<PlatformOAuthClientForm>(() => defaultClientForm());
  const [secretModal, setSecretModal] = useState({ open: false, clientName: "", clientId: "", clientSecret: "" });

  const [grants, setGrants] = useState<PlatformOAuthGrantItem[]>([]);
  const [grantsPagination, setGrantsPagination] = useState<Pagination>({ page: 1, limit: 10, total: 0, pageCount: 1 });
  const [grantsLoading, setGrantsLoading] = useState(false);
  const [scopesOpen, setScopesOpen] = useState(false);

  async function loadSettings() {
    const data = await api<{ settings: OAuthServerSettings }>("/api/system/oauth/settings");
    setSettings(data.settings);
    setSettingsForm(data.settings);
  }

  async function loadClients() {
    const data = await api<{ clients: PlatformOAuthClientItem[] }>("/api/system/oauth/clients");
    setClients(data.clients);
  }

  async function loadGrants(page = grantsPagination.page) {
    setGrantsLoading(true);
    try {
      const data = await api<{ grants: PlatformOAuthGrantItem[]; pagination: Pagination }>(
        `/api/system/oauth/grants?page=${page}&limit=${grantsPagination.limit}`,
      );
      setGrants(data.grants);
      setGrantsPagination(data.pagination);
    } finally {
      setGrantsLoading(false);
    }
  }

  useEffect(() => {
    let mounted = true;
    void Promise.all([loadSettings(), loadClients(), loadGrants(1)])
      .catch((caught) => {
        if (mounted) toast.error(caught instanceof Error ? caught.message : "无法读取 OAuth 配置");
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveSettings() {
    setBusy(true);
    try {
      const data = await api<{ settings: OAuthServerSettings }>("/api/system/oauth/settings", {
        method: "PATCH",
        body: JSON.stringify(settingsForm),
      });
      setSettings(data.settings);
      setSettingsForm(data.settings);
      toast.success("OAuth 设置已保存。");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存 OAuth 设置失败");
    } finally {
      setBusy(false);
    }
  }

  function openCreateDialog() {
    setEditingClient(null);
    setClientForm(defaultClientForm());
    setClientDialogOpen(true);
  }

  function openEditDialog(client: PlatformOAuthClientItem) {
    setEditingClient(client);
    setClientForm(clientToForm(client));
    setClientDialogOpen(true);
  }

  async function saveClient() {
    setBusy(true);
    const payload = {
      name: clientForm.name.trim(),
      description: clientForm.description.trim() || null,
      redirectUris: splitLines(clientForm.redirectUrisText),
      scopes: splitLines(clientForm.scopesText),
      enabled: clientForm.enabled,
      pkceRequired: clientForm.pkceRequired,
    };
    try {
      if (editingClient) {
        await api(`/api/system/oauth/clients/${editingClient.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        toast.success("OAuth 应用已更新。");
        setClientDialogOpen(false);
      } else {
        const created = await api<{ client: PlatformOAuthClientItem; clientSecret: string }>(
          "/api/system/oauth/clients",
          { method: "POST", body: JSON.stringify(payload) },
        );
        setClientDialogOpen(false);
        setSecretModal({
          open: true,
          clientName: created.client.name,
          clientId: created.client.clientId,
          clientSecret: created.clientSecret,
        });
        toast.success("OAuth 应用已创建。");
      }
      await loadClients();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "保存 OAuth 应用失败");
    } finally {
      setBusy(false);
    }
  }

  async function rotateSecret(client: PlatformOAuthClientItem) {
    if (!window.confirm(`确定重置「${client.name}」的密钥吗？旧密钥会立即失效。`)) {
      return;
    }
    setBusy(true);
    try {
      const data = await api<{ client: PlatformOAuthClientItem; clientSecret: string }>(
        `/api/system/oauth/clients/${client.id}/secret`,
        { method: "POST" },
      );
      setSecretModal({ open: true, clientName: data.client.name, clientId: data.client.clientId, clientSecret: data.clientSecret });
      await loadClients();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "重置密钥失败");
    } finally {
      setBusy(false);
    }
  }

  async function deleteClient(client: PlatformOAuthClientItem) {
    if (!window.confirm(`确定删除 OAuth 应用「${client.name}」吗？已签发的 token 会随之失效。`)) {
      return;
    }
    setBusy(true);
    try {
      await api(`/api/system/oauth/clients/${client.id}`, { method: "DELETE" });
      toast.success("OAuth 应用已删除。");
      await Promise.all([loadClients(), loadGrants(1)]);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "删除应用失败");
    } finally {
      setBusy(false);
    }
  }

  async function copyText(value: string, message: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(message);
    } catch {
      toast.error("复制失败，请手动选择文本。");
    }
  }

  if (loading) {
    return <LoadingBlock title="正在加载 OAuth 配置..." />;
  }

  return (
    <div className="grid min-w-0 gap-4">
      <Card className="rounded-md border-slate-200 bg-white shadow-none">
        <CardContent className="p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="grid size-10 place-items-center rounded-md border border-violet-200 bg-violet-50 text-violet-700">
                <ShieldCheckIcon className="size-5" />
              </span>
              <div>
                <p className="text-base font-semibold text-slate-950">OAuth 服务</p>
                <p className="text-sm text-slate-600">接入第三方应用登录。平台级应用可跨校园墙授权，一次授权就能识别用户加入的所有墙与墙内角色。</p>
              </div>
            </div>
            <Badge className={`rounded-full shadow-none ${settingsForm.enabled ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
              {settingsForm.enabled ? "已启用" : "已停用"}
            </Badge>
          </div>

          <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-slate-950">授权服务器设置</p>
                <p className="mt-1 text-xs text-slate-500">与租户级设置结构一致，但作用于整个平台；两者互不影响。</p>
              </div>
              <Button variant="outline" size="sm" onClick={() => setScopesOpen(true)}>
                查看 scope 说明
              </Button>
            </div>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium">
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={settingsForm.enabled}
                    onChange={(event) => setSettingsForm({ ...settingsForm, enabled: event.target.checked })}
                  />
                  启用 OAuth 服务
                </span>
              </label>
              <label className="grid gap-1 text-sm font-medium">
                授权码有效期（分钟）
                <Input
                  type="number"
                  min={1}
                  max={1440}
                  disabled={!canEdit}
                  value={settingsForm.authorizationCodeTtlMinutes}
                  onChange={(event) => setSettingsForm({ ...settingsForm, authorizationCodeTtlMinutes: Number(event.target.value) || 0 })}
                />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                Access Token 有效期（分钟）
                <Input
                  type="number"
                  min={5}
                  max={10080}
                  disabled={!canEdit}
                  value={settingsForm.accessTokenTtlMinutes}
                  onChange={(event) => setSettingsForm({ ...settingsForm, accessTokenTtlMinutes: Number(event.target.value) || 0 })}
                />
              </label>
              <label className="grid gap-1 text-sm font-medium">
                Refresh Token 有效期（天）
                <Input
                  type="number"
                  min={1}
                  max={3650}
                  disabled={!canEdit}
                  value={settingsForm.refreshTokenTtlDays}
                  onChange={(event) => setSettingsForm({ ...settingsForm, refreshTokenTtlDays: Number(event.target.value) || 0 })}
                />
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={settingsForm.pkceRequired}
                    onChange={(event) => setSettingsForm({ ...settingsForm, pkceRequired: event.target.checked })}
                  />
                  强制 PKCE
                </span>
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={settingsForm.allowPlainPkce}
                    onChange={(event) => setSettingsForm({ ...settingsForm, allowPlainPkce: event.target.checked })}
                  />
                  允许 plain PKCE（不推荐）
                </span>
              </label>
              <label className="grid gap-1 text-sm font-medium md:col-span-2">
                <span className="inline-flex items-center gap-2">OAuth 状态加密密钥（可选）</span>
                <div className="flex gap-2">
                  <Input
                    className="font-mono"
                    disabled={!canEdit}
                    value={settingsForm.stateKey ?? ""}
                    onChange={(event) => setSettingsForm({ ...settingsForm, stateKey: event.target.value || null })}
                  />
                  <Button
                    size="sm"
                    disabled={!canEdit}
                    onClick={() => {
                      const arr = new Uint8Array(32);
                      crypto.getRandomValues(arr);
                      const bin = String.fromCharCode(...Array.from(arr));
                      setSettingsForm((current) => ({ ...current, stateKey: btoa(bin) }));
                      toast.success("已生成 stateKey，请保存设置。");
                    }}
                  >
                    <RefreshCwIcon data-icon="inline-start" />
                    生成
                  </Button>
                  <Button size="sm" variant="outline" disabled={!canEdit} onClick={() => setSettingsForm((current) => ({ ...current, stateKey: null }))}>
                    清除
                  </Button>
                </div>
                <p className="text-xs text-slate-500">用于可选地加密/解密 `state` 参数（Base64，32 字节）。</p>
              </label>
            </div>
            <Button className="mt-4 px-5 font-medium" disabled={!canEdit || busy} onClick={() => void saveSettings()}>
              保存 OAuth 设置
            </Button>
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-slate-950">OAuth 应用</p>
              <p className="mt-1 text-xs text-slate-500">可在任意校园墙发起授权；密钥只在创建或重置时显示一次。</p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-500">共 {clients.length} 个应用</span>
              <Button variant="outline" size="sm" disabled={!canEdit || busy} onClick={openCreateDialog}>
                新建应用
              </Button>
            </div>
          </div>

          <div className="mt-3 flex flex-col gap-2">
            {clients.length === 0 ? <EmptyCard title="暂无 OAuth 应用" /> : null}
            {clients.map((client) => (
              <div key={client.id} className="flex flex-col gap-3 rounded-md border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate font-semibold text-slate-950">{client.name}</p>
                      <Badge className={`rounded-full shadow-none ${client.enabled ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
                        {client.enabled ? "启用" : "停用"}
                      </Badge>
                      <Badge className="rounded-full bg-violet-50 text-violet-700 shadow-none">平台级</Badge>
                      {client.pkceRequired ? <Badge className="rounded-full bg-blue-50 text-blue-700 shadow-none">PKCE</Badge> : null}
                      <Badge className="rounded-full bg-slate-100 text-slate-600 shadow-none">{client.activeTokenCount} 个有效授权</Badge>
                    </div>
                    <p className="mt-1 break-all font-mono text-xs text-slate-500">Client ID: {client.clientId}</p>
                    {client.description ? <p className="mt-1 text-sm text-slate-600">{client.description}</p> : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" disabled={!canEdit || busy} onClick={() => openEditDialog(client)}>
                      编辑
                    </Button>
                    <Button variant="outline" size="sm" disabled={!canEdit || busy} onClick={() => void rotateSecret(client)}>
                      <KeyRoundIcon data-icon="inline-start" />
                      重置密钥
                    </Button>
                    <Button variant="outline" size="sm" disabled={!canEdit || busy} onClick={() => void deleteClient(client)}>
                      <Trash2Icon data-icon="inline-start" />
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
        </CardContent>
      </Card>

      <Card className="rounded-md border-slate-200 bg-white shadow-none">
        <CardContent className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-slate-950">授权记录</p>
              <p className="mt-1 text-xs text-slate-500">谁、从哪个校园墙、授权了哪个应用以及拿到什么权限。</p>
            </div>
            <Button variant="outline" size="sm" disabled={grantsLoading} onClick={() => void loadGrants(grantsPagination.page)}>
              <RefreshCwIcon data-icon="inline-start" />
              刷新
            </Button>
          </div>

          {grantsLoading && grants.length === 0 ? <LoadingBlock title="正在加载授权记录..." /> : null}
          {!grantsLoading && grants.length === 0 ? <EmptyCard title="暂无授权记录" /> : null}

          <div className="mt-3 flex flex-col gap-2">
            {grants.map((grant) => (
              <div key={grant.id} className="rounded-md border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-slate-950">{grant.clientName}</p>
                    <Badge className={`rounded-full shadow-none ${grant.active ? "bg-green-50 text-green-800 ring-1 ring-green-200" : "bg-slate-100 text-slate-500"}`}>
                      {grant.active ? "有效" : "已失效"}
                    </Badge>
                    <Badge className="rounded-full bg-blue-50 text-blue-700 shadow-none">{grant.tenantName}</Badge>
                  </div>
                  <p className="font-mono text-[11px] text-slate-400">{grant.clientId}</p>
                </div>
                <div className="mt-2 grid gap-1.5 text-xs text-slate-500 md:grid-cols-2">
                  <p>
                    账号：<span className="font-semibold text-slate-700">{grant.displayName ?? grant.qqUin}</span>
                    <span className="ml-2 font-mono text-slate-400">{grant.qqUin}</span>
                  </p>
                  <p>
                    scope：<span className="font-mono text-slate-700">{grant.scope}</span>
                  </p>
                  <p>授权时间：{new Date(grant.createdAt).toLocaleString("zh-CN")}</p>
                  <p>过期时间：{new Date(grant.expiresAt).toLocaleString("zh-CN")}</p>
                  <p>最近使用：{grant.lastUsedAt ? new Date(grant.lastUsedAt).toLocaleString("zh-CN") : "从未使用"}</p>
                  <p className="font-mono text-slate-400">{grant.tenantSlug}</p>
                </div>
              </div>
            ))}
          </div>

          {grantsPagination.total > grantsPagination.limit ? (
            <div className="mt-3">
              <PaginationControls pagination={grantsPagination} busy={grantsLoading} onPageChange={(page) => void loadGrants(page)} />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog open={clientDialogOpen} onOpenChange={setClientDialogOpen}>
        <DialogContent className="w-[min(720px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>{editingClient ? "编辑 OAuth 应用" : "新建 OAuth 应用"}</DialogTitle>
            <DialogDescription>平台级应用可在任意校园墙发起授权；回调地址必须与应用侧完全一致。</DialogDescription>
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
              <Textarea
                className="min-h-28"
                value={clientForm.redirectUrisText}
                onChange={(event) => setClientForm({ ...clientForm, redirectUrisText: event.target.value })}
              />
            </label>
            <label className="grid gap-1 text-sm font-medium md:col-span-2">
              允许的 Scope，每行一个
              <Textarea
                className="min-h-28"
                value={clientForm.scopesText}
                onChange={(event) => setClientForm({ ...clientForm, scopesText: event.target.value })}
              />
              <span className="text-xs font-normal text-slate-500">
                可用 scope：{availableScopes.map((scope) => scope.value).join(" / ")}。tenants 才能读取多墙与墙内角色。
              </span>
            </label>
            <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
              <input
                type="checkbox"
                checked={clientForm.enabled}
                onChange={(event) => setClientForm({ ...clientForm, enabled: event.target.checked })}
              />
              启用应用
            </label>
            <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
              <input
                type="checkbox"
                checked={clientForm.pkceRequired}
                onChange={(event) => setClientForm({ ...clientForm, pkceRequired: event.target.checked })}
              />
              强制 PKCE
            </label>
            <div className="flex justify-end gap-2 md:col-span-2">
              <Button variant="outline" disabled={busy} onClick={() => setClientDialogOpen(false)}>
                取消
              </Button>
              <Button
                disabled={busy || !clientForm.name.trim() || !clientForm.redirectUrisText.trim() || !clientForm.scopesText.trim()}
                onClick={() => void saveClient()}
              >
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
            <DialogDescription>密钥只会完整显示一次，请立即保存到外部应用的服务端配置中。</DialogDescription>
          </DialogHeader>
          <div className="px-5 pb-5">
            <p className="text-xs font-semibold text-slate-500">Client ID</p>
            <div className="mt-1 flex gap-2">
              <Input readOnly value={secretModal.clientId} className="font-mono text-xs" />
              <Button size="sm" variant="outline" onClick={() => void copyText(secretModal.clientId, "Client ID 已复制。")}>
                <CopyIcon data-icon="inline-start" />
                复制
              </Button>
            </div>
            <p className="mt-3 text-xs font-semibold text-slate-500">Client Secret</p>
            <Textarea readOnly value={secretModal.clientSecret} className="mt-1 min-h-24 resize-none bg-slate-50 font-mono text-xs" />
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={!secretModal.clientSecret} onClick={() => void copyText(secretModal.clientSecret, "密钥已复制。")}>
                <CopyIcon data-icon="inline-start" />
                复制密钥
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={scopesOpen} onOpenChange={setScopesOpen}>
        <DialogContent className="w-[min(640px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>scope 说明</DialogTitle>
            <DialogDescription>userinfo 返回的字段随 scope 变化；租户级应用不能申请 tenants。</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2 px-5 pb-5">
            {availableScopes.map((scope) => (
              <div key={scope.value} className="rounded-md border border-slate-200 bg-slate-50 p-3">
                <p className="font-mono text-sm font-semibold text-slate-950">{scope.value}</p>
                <p className="mt-1 text-sm text-slate-600">
                  {scope.label} · {scope.hint}
                </p>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
