import { useEffect, useState } from "react";
import { toast } from "sonner";
import { LoaderIcon } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

type MergePreview = {
  oldQqUin: string;
  oldEmailMasked: string | null;
  oldDisplayName: string | null;
  oldPostCount: number;
  newQqUin: string;
};

/**
 * 「绑定之前的账号」引导。
 *
 * 触发时机：管理员切换过运营模式后，用户（且是第一次登录、还没绑过邮箱）
 * 登录时询问一次。用户可以直接跳过 —— 之后仍能在「服务」页找到入口。
 *
 * 关键规则（按运营者要求）：
 * - 邮箱绑定的 QQ 与当前登录账号 QQ 不一致时，明确提示并以「之前账号」为准；
 * - 绑定成功后，当前账号的 QQ 会被改成旧账号的 QQ（即「靠私聊 bot 创建的账号」的那个）。
 */
export function AccountMergeDialog({
  open,
  onClose,
  onSkip,
  onMerged,
  currentQqUin,
}: {
  open: boolean;
  onClose: () => void;
  /** 点「以后再说」：调用方负责持久化这次跳过，并给出后续入口提示。 */
  onSkip: () => void;
  onMerged: () => Promise<void> | void;
  /** 当前账号 QQ，用于提示「不一致」。 */
  currentQqUin: string;
}) {
  const [oldQqUin, setOldQqUin] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState("");
  const [hint, setHint] = useState("");
  const [codeSent, setCodeSent] = useState(false);

  useEffect(() => {
    if (!open) {
      setOldQqUin("");
      setEmail("");
      setCode("");
      setPreview(null);
      setMessage("");
      setHint("");
      setCodeSent(false);
    }
  }, [open]);

  async function loadPreview() {
    if (!/^[1-9]\d{4,11}$/.test(oldQqUin)) {
      setMessage("请输入正确的 QQ 号");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const data = await api<{ preview: MergePreview }>("/api/me/account-merge/preview", {
        method: "POST",
        body: JSON.stringify({ oldQqUin }),
      });
      setPreview(data.preview);
      // 掩码邮箱不能直接填进输入框（会提交错地址），让机主自己填完整地址；
      // 掩码只用于确认「这个旧号绑的是我认识的那个邮箱」。
      setEmail("");
      // 旧账号没绑邮箱时的「请联系管理员」提示由 JSX 里跟随预览卡片的 amber 块展示，
      // 这里只需清掉上一次查询可能残留的 hint（如 OLD_NOT_FOUND 的指引），避免双份文案。
      setHint("");
      // 注意措辞：合并后保留的是**当前**账号（QQ 不变），旧账号被停用。
      if (data.preview.oldQqUin !== currentQqUin) {
        setMessage(
          `旧账号的 QQ（${data.preview.oldQqUin}）与当前登录账号（${currentQqUin}）不一致。`
          + `确认绑定后，旧账号的稿件会并入当前账号，当前账号的 QQ 仍是 ${currentQqUin}，旧账号停用。`,
        );
      }
    } catch (caught) {
      setPreview(null);
      const message = caught instanceof Error ? caught.message : "查询失败";
      setMessage(message);
      // 查无此号时顺手给一条出口提示：多数情况是「QQ 号输错了」或「旧号没绑邮箱无法自助合并」。
      if (caught instanceof ApiError && caught.code === "OLD_NOT_FOUND") {
        setHint(
          "确认你输入的是注册旧账号时用的 QQ 号。若旧账号没有绑定邮箱，自助合并无法验证归属，请联系墙管理员处理。",
        );
      } else {
        setHint("");
      }
    } finally {
      setBusy(false);
    }
  }

  async function sendCode() {
    if (!preview) return;
    setSending(true);
    setMessage("");
    try {
      const data = await api<{ ok: boolean; email: string }>("/api/me/account-merge/request-code", {
        method: "POST",
        body: JSON.stringify({ oldQqUin, email: email || undefined }),
      });
      setCodeSent(true);
      setMessage(`验证码已发送到 ${data.email}，10 分钟内有效。`);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "验证码发送失败");
    } finally {
      setSending(false);
    }
  }

  async function confirmMerge() {
    setBusy(true);
    setMessage("");
    try {
      const result = await api<{ ok: boolean; migratedPosts: number }>("/api/me/account-merge/confirm", {
        method: "POST",
        body: JSON.stringify({ oldQqUin, email: email || undefined, code: code.trim() }),
      });
      toast.success(`已绑定之前的账号，迁移了 ${result.migratedPosts} 条稿件。`);
      onClose();
      // 合并已完成，刷新失败不该让用户以为合并没成功。
      try {
        await onMerged();
      } catch {
        toast.warning("合并已完成，但页面数据刷新失败，请手动刷新一次。");
      }
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "绑定失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="w-[min(460px,calc(100vw-32px))]">
        <DialogHeader>
          <DialogTitle>绑定之前的账号？</DialogTitle>
          <DialogDescription>
            校园墙的运营方式刚调整过。如果你在之前还注册过一个账号（用 QQ 号 + 邮箱注册的），
            可以把它绑定到当前账号，这样两边的稿件都会显示在一起。
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 px-5 pb-5">
          <label className="grid gap-1 text-xs font-bold text-slate-600 dark:text-slate-300">
            之前账号的 QQ 号
            <div className="flex gap-2">
              <Input
                value={oldQqUin}
                inputMode="numeric"
                placeholder="例如 123456789"
                disabled={busy}
                onChange={(event) => {
                  setOldQqUin(event.target.value.replace(/\D/g, ""));
                  setPreview(null);
                  setCodeSent(false);
                  setHint("");
                }}
              />
              <Button variant="outline" disabled={busy || oldQqUin.length < 5} onClick={() => void loadPreview()}>
                查询
              </Button>
            </div>
          </label>

          {preview ? (
            <>
              <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold leading-5 text-slate-600 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-300">
                <p>旧账号：QQ {preview.oldQqUin}{preview.oldDisplayName ? ` · ${preview.oldDisplayName}` : ""}</p>
                {preview.oldEmailMasked ? <p>绑定邮箱：{preview.oldEmailMasked}</p> : null}
                <p>可迁移稿件：{preview.oldPostCount} 条</p>
              </div>
              {preview.oldEmailMasked ? (
                <>
                  <label className="grid gap-1 text-xs font-bold text-slate-600 dark:text-slate-300">
                    验证邮箱
                    <Input
                      value={email}
                      type="email"
                      placeholder="旧账号绑定的邮箱"
                      disabled={busy}
                      onChange={(event) => { setEmail(event.target.value); setCodeSent(false); }}
                    />
                  </label>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                    <Input
                      value={code}
                      inputMode="numeric"
                      maxLength={6}
                      placeholder="邮箱验证码"
                      disabled={busy}
                      onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                    />
                    <Button variant="outline" disabled={sending || email.trim().length === 0} onClick={() => void sendCode()}>
                      {sending ? "发送中" : codeSent ? "重新发送" : "发送验证码"}
                    </Button>
                  </div>
                </>
              ) : (
                // 旧账号没绑邮箱：验证码发不出去，归属无法自助验证，
                // 隐藏整个验证流程，直接给出管理员指引。
                <p className="rounded-md bg-amber-50 px-2.5 py-2 text-xs font-bold leading-5 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                  旧账号没有绑定邮箱，无法发送验证码验证归属，自助合并不可用，请联系墙管理员处理。
                </p>
              )}
            </>
          ) : null}

          {message ? (
            <p className="rounded-md bg-amber-50 px-2.5 py-2 text-xs font-bold leading-5 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
              {message}
            </p>
          ) : null}
          {hint ? (
            <p className="rounded-md bg-slate-50 px-2.5 py-2 text-xs font-semibold leading-5 text-slate-600 dark:bg-slate-950/40 dark:text-slate-300">
              {hint}
            </p>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => onSkip()}>
              以后再说
            </Button>
            <Button
              disabled={busy || !preview || !preview.oldEmailMasked || code.trim().length !== 6}
              onClick={() => void confirmMerge()}
            >
              {busy ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
              确认绑定
            </Button>
          </div>
          <p className="text-center text-xs font-semibold text-slate-400">
            也可以稍后在「服务 · 账号设置」里绑定。
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 「以后再说」的本地标记：按账号区分，同一浏览器多标签页共享，用来在服务端结果回来前刹住再次弹出。 */
const MERGE_PROMPT_DISMISSED_MARKER_PREFIX = "campux.accountMergePromptDismissed:";

/**
 * 临时标记的有效期。点「以后再说」时先写一份临时标记（跨标签页立刻生效）；
 * 如果在请求返回前用户关掉了标签页，这份标记没人撤，过期后必须交回服务端判断，
 * 不能因为它「没存上也算跳过」。
 */
const MERGE_PROMPT_DISMISSED_PROVISIONAL_TTL_MS = 60_000;

type MergePromptDismissedMarker = { at: number; confirmed: boolean };

export function mergePromptDismissedMarkerKey(userId: string) {
  return `${MERGE_PROMPT_DISMISSED_MARKER_PREFIX}${userId}`;
}

/** storage 事件里判断是不是这个标记（别的账号的标记也要收，只是不认）。 */
export function isMergePromptDismissedMarkerKey(key: string | null) {
  return Boolean(key && key.startsWith(MERGE_PROMPT_DISMISSED_MARKER_PREFIX));
}

function readMergePromptDismissedMarker(userId: string): MergePromptDismissedMarker | null {
  try {
    const raw = window.localStorage.getItem(mergePromptDismissedMarkerKey(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "number") return { at: parsed, confirmed: false };
    if (parsed && typeof parsed === "object" && typeof (parsed as { at?: unknown }).at === "number") {
      const marker = parsed as { at: number; confirmed?: unknown };
      return { at: marker.at, confirmed: marker.confirmed === true };
    }
    return null;
  } catch {
    return null;
  }
}

function writeMergePromptDismissedMarker(userId: string, confirmed: boolean) {
  try {
    window.localStorage.setItem(
      mergePromptDismissedMarkerKey(userId),
      JSON.stringify({ at: Date.now(), confirmed }),
    );
  } catch {
    // 隐私模式/禁用存储时忽略：只是少一层本地去重，不影响服务端持久化。
  }
}

/** 点下「以后再说」的瞬间写：临时标记，60 秒内有效。 */
export function markMergePromptDismissedLocally(userId: string) {
  writeMergePromptDismissedMarker(userId, false);
}

/** 服务端确认写成功后再写：长期有效，和数据库里的状态一致。 */
export function confirmMergePromptDismissedLocally(userId: string) {
  writeMergePromptDismissedMarker(userId, true);
}

export function isMergePromptDismissedLocally(userId: string) {
  const marker = readMergePromptDismissedMarker(userId);
  if (!marker) return false;
  if (marker.confirmed) return true;
  if (Date.now() - marker.at <= MERGE_PROMPT_DISMISSED_PROVISIONAL_TTL_MS) return true;
  // 临时标记过期：撤掉，交回服务端判断，别让「其实没存上」的跳过长期生效。
  try {
    window.localStorage.removeItem(mergePromptDismissedMarkerKey(userId));
  } catch {
    // 忽略。
  }
  return false;
}

/** 保存没确认成功时撤掉标记：否则下次登录会被一个「其实没存上」的标记压掉提示。 */
export function clearMergePromptDismissedLocally(userId: string) {
  try {
    window.localStorage.removeItem(mergePromptDismissedMarkerKey(userId));
  } catch {
    // 同上，忽略。
  }
}

/**
 * 「以后再说」之后的单独提示：明确告诉用户以后在哪里绑定。
 *
 * 与主弹窗分开是有意的——主弹窗负责「现在合并」，这个只负责告知入口，
 * 避免用户点完跳过就以为功能没了。
 */
export function AccountMergeDismissedHint({
  open,
  saveState,
  onClose,
}: {
  open: boolean;
  /** 跳过记录的保存状态：等待中不能提前说「没保存」，也不能提前承诺「不再弹出」。 */
  saveState: "pending" | "saved" | "failed";
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="w-[min(420px,calc(100vw-32px))]">
        <DialogHeader>
          <DialogTitle>以后可以在哪里绑定？</DialogTitle>
          <DialogDescription>
            这次先不绑定也没关系，稿件不会丢失。之后随时可以在「服务 → 账户设置 → 绑定之前的账号」
            完成绑定，那里也能看到可迁移的稿件数量。
            {saveState === "saved"
              ? "这个提示不会再自动弹出。"
              : saveState === "failed"
                ? "这次跳过没能保存，下次登录可能还会提示一次。"
                : "正在保存这次跳过设置…"}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end px-5 pb-5">
          <Button onClick={onClose}>知道了</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
