import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, LoaderIcon, MessageCircleIcon, Trash2Icon } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { QZoneCommentImages } from "./qzone-comment-images";

export type CommentNode = {
  id: string;
  source: "campux" | "qzone";
  authorName: string;
  content: string;
  images?: string[];
  createdAt: string | null;
  mine: boolean;
  canDelete: boolean;
  deleted?: boolean;
  qzoneSync: { state: string; error: string | null; viaAt: boolean | null } | null;
  replyToName?: string | null;
  children: CommentNode[];
};

type CommentsThreadPayload = {
  postId: string;
  anchorPostId: string;
  attemptId: string | null;
  targetName: string | null;
  qzoneTid: string | null;
  qzoneSyncEnabled: boolean;
  qzoneCommentsCheckedAt: string | null;
};

type CommentsResponse = {
  thread: CommentsThreadPayload;
  viewer: { canPost: boolean; canModerate: boolean };
  items: CommentNode[];
  deletedItems: CommentNode[];
};

type ReplyTarget = {
  type: "native" | "qzone";
  id: string;
  authorName: string;
};

type CommentsPanelProps = {
  postId: string;
  attemptId: string | null;
  targetName?: string | null;
  /** 多墙号卡片中显示墙号标题，单墙号可省略 */
  showTitle?: boolean;
  /** 审核员/管理员：请求 includeDeleted 并展示已删除折叠栏 */
  canModerate?: boolean;
  /** QZone 快照更新时间：手工/定时刷新落地后变化，用来重拉评论，无需整页重载。 */
  snapshotAt?: string | null;
  onDelete: (postId: string, commentId: string, attemptId: string | null) => Promise<boolean> | boolean | void;
};

function buildCommentsUrl(postId: string, attemptId: string | null, includeDeleted: boolean) {
  const query = new URLSearchParams();
  if (attemptId) {
    query.set("attemptId", attemptId);
  }
  if (includeDeleted) {
    query.set("includeDeleted", "1");
  }
  const qs = query.toString();
  return `/api/posts/${encodeURIComponent(postId)}/comments${qs ? `?${qs}` : ""}`;
}

function parseCommentTime(value: string | null): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function formatCommentTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function sortCommentNodes(nodes: CommentNode[]): CommentNode[] {
  return nodes
    .map((node, index) => ({ node, index }))
    .sort((left, right) => {
      const leftTime = parseCommentTime(left.node.createdAt);
      const rightTime = parseCommentTime(right.node.createdAt);
      if (leftTime !== null && rightTime !== null) {
        if (leftTime !== rightTime) return leftTime - rightTime;
        if (left.node.id !== right.node.id) {
          return left.node.id.localeCompare(right.node.id, undefined, { numeric: true });
        }
        return left.index - right.index;
      }
      if (leftTime !== null) return -1;
      if (rightTime !== null) return 1;
      return left.index - right.index;
    })
    .map(({ node }) => ({
      ...node,
      children: sortCommentNodes(node.children ?? []),
    }));
}

function insertNewComment(items: CommentNode[], comment: CommentNode, target: ReplyTarget | null): CommentNode[] {
  const nextComment: CommentNode = { ...comment, children: comment.children ?? [] };
  if (containsComment(items, nextComment.id, nextComment.source)) {
    return items;
  }
  if (!target) {
    return sortCommentNodes([...items, nextComment]);
  }

  if (target.type === "qzone") {
    const rootIndex = items.findIndex((item) => item.id === target.id && item.source === "qzone");
    if (rootIndex >= 0) {
      return sortCommentNodes(
        items.map((item, index) => (
          index === rootIndex
            ? { ...item, children: sortCommentNodes([...(item.children ?? []), nextComment]) }
            : item
        )),
      );
    }
    return sortCommentNodes([...items, nextComment]);
  }

  // 回复原生评论：作为楼中楼挂到根评论下（父本身是回复时同样扁平到根评论）。
  let attached = false;
  const nextItems = items.map((item) => {
    if (attached) return item;
    if (item.id === target.id && item.source === "campux") {
      attached = true;
      return { ...item, children: sortCommentNodes([...(item.children ?? []), nextComment]) };
    }
    if ((item.children ?? []).some((child) => child.id === target.id && child.source === "campux")) {
      attached = true;
      return { ...item, children: sortCommentNodes([...(item.children ?? []), nextComment]) };
    }
    return item;
  });
  if (attached) {
    return sortCommentNodes(nextItems);
  }
  return sortCommentNodes([...items, nextComment]);
}

function countComments(nodes: CommentNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countComments(node.children ?? []), 0);
}

function containsComment(nodes: CommentNode[], id: string, source: CommentNode["source"]): boolean {
  return nodes.some((node) => (
    (node.id === id && node.source === source)
    || containsComment(node.children ?? [], id, source)
  ));
}

function resolveSyncLabel(node: CommentNode, qzoneSyncEnabled: boolean, canModerate: boolean): string | null {
  if (node.source !== "campux" || !node.qzoneSync) {
    return null;
  }
  const state = node.qzoneSync.state;
  if (state === "none") {
    return null;
  }
  if (!node.mine && !canModerate) {
    return null;
  }
  if (!qzoneSyncEnabled) {
    // 关闭同步开关不出现“未同步/仅站内”提示，只保留已同步署名与删除状态。
    if (state === "synced" && node.qzoneSync.viaAt === false) return "已以 QQ 号署名同步";
    if (state === "delete_pending") return "正在删除空间评论";
    if (state === "delete_failed") return "空间评论删除失败";
    return null;
  }
  switch (state) {
    case "pending":
      return "同步到空间排队中";
    case "failed":
      return "同步到空间失败";
    case "synced":
      return node.qzoneSync.viaAt === false ? "已以 QQ 号署名同步" : null;
    case "unsupported":
      return "仅站内展示";
    case "delete_pending":
      return "正在删除空间评论";
    case "delete_failed":
      return "空间评论删除失败";
    default:
      return null;
  }
}

export function CommentsPanel({
  postId,
  attemptId,
  targetName,
  showTitle,
  canModerate,
  snapshotAt,
  onDelete,
}: CommentsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [thread, setThread] = useState<CommentsThreadPayload | null>(null);
  const [viewer, setViewer] = useState<{ canPost: boolean; canModerate: boolean } | null>(null);
  const [items, setItems] = useState<CommentNode[]>([]);
  const [deletedItems, setDeletedItems] = useState<CommentNode[]>([]);
  const [showDeleted, setShowDeleted] = useState(false);
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [content, setContent] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState("");
  const [deletingKey, setDeletingKey] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const requestSeqRef = useRef(0);
  const scopeSeqRef = useRef(0);
  const lastSnapshotAtRef = useRef<string | null | undefined>(undefined);

  const includeDeleted = Boolean(canModerate);
  const url = buildCommentsUrl(postId, attemptId, includeDeleted);

  useEffect(() => {
    scopeSeqRef.current += 1;
    const requestSeq = ++requestSeqRef.current;
    setLoading(true);
    setError("");
    setActionError("");
    setThread(null);
    setViewer(null);
    setItems([]);
    setDeletedItems([]);
    setShowDeleted(false);
    setCollapsedKeys(new Set());
    setReplyTarget(null);
    setContent("");
    api<CommentsResponse>(url)
      .then((data) => {
        if (requestSeq !== requestSeqRef.current) return;
        setThread(data.thread ?? null);
        setViewer(data.viewer ?? { canPost: true, canModerate: includeDeleted });
        setItems(data.items ?? []);
        setDeletedItems(data.deletedItems ?? []);
      })
      .catch((caught) => {
        if (requestSeq !== requestSeqRef.current) return;
        setError(caught instanceof Error ? caught.message : "加载评论失败");
      })
      .finally(() => {
        if (requestSeq === requestSeqRef.current) {
          setLoading(false);
        }
      });
  }, [url, includeDeleted]);

  async function refreshComments() {
    const requestSeq = ++requestSeqRef.current;
    try {
      const data = await api<CommentsResponse>(url);
      if (requestSeq !== requestSeqRef.current) return;
      setThread(data.thread ?? null);
      setViewer(data.viewer ?? { canPost: true, canModerate: includeDeleted });
      setItems(data.items ?? []);
      setDeletedItems(data.deletedItems ?? []);
      setError("");
    } catch (caught) {
      if (requestSeq !== requestSeqRef.current) return;
      setActionError(caught instanceof Error ? caught.message : "刷新评论失败");
    } finally {
      if (requestSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }

  // 指标刷新完成后快照时间会变化：静默重拉时间线，保留输入框内容，不整页刷新。
  useEffect(() => {
    const nextSnapshotAt = snapshotAt ?? null;
    if (lastSnapshotAtRef.current === undefined) {
      lastSnapshotAtRef.current = nextSnapshotAt;
      return;
    }
    if (lastSnapshotAtRef.current === nextSnapshotAt) {
      return;
    }
    lastSnapshotAtRef.current = nextSnapshotAt;
    void refreshComments();
  }, [snapshotAt]);

  const totalCount = useMemo(() => countComments(items), [items]);

  function toggleCollapsed(id: string) {
    setCollapsedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function startReply(node: CommentNode) {
    if (node.deleted) return;
    setReplyTarget({
      type: node.source === "qzone" ? "qzone" : "native",
      id: node.id,
      authorName: node.authorName,
    });
    setActionError("");
    textareaRef.current?.focus();
  }

  async function handleSubmit() {
    const trimmed = content.trim();
    if (!trimmed || submitting || viewer?.canPost === false) {
      return;
    }
    setSubmitting(true);
    setActionError("");
    const submitScopeSeq = scopeSeqRef.current;
    try {
      const payload: Record<string, unknown> = { content: trimmed };
      if (attemptId) {
        payload.attemptId = attemptId;
      }
      if (replyTarget) {
        if (replyTarget.type === "native") {
          payload.replyToId = replyTarget.id;
        } else {
          payload.replyToQzoneCommentId = replyTarget.id;
        }
      }
      const data = await api<{ comment: CommentNode; thread: CommentsThreadPayload }>(
        `/api/posts/${encodeURIComponent(postId)}/comments`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      );
      // 仅在 URL 作用域未变化时更新本地列表：作用域变化后新 GET 已在加载，
      // 此时若递增 requestSeq 会让它无法结束 loading 态，也会把旧作用域的评论插入新列表。
      if (scopeSeqRef.current === submitScopeSeq) {
        // 提交成功后让仍在途的旧快照 GET 失效，避免它晚到后覆盖刚插入的新评论。
        requestSeqRef.current += 1;
        setItems((previous) => insertNewComment(previous, data.comment, replyTarget));
        if (data.thread) {
          setThread(data.thread);
        }
        setContent("");
        setReplyTarget(null);
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 429) {
        setActionError("评论太频繁，请稍后再试");
      } else {
        setActionError(caught instanceof Error ? caught.message : "评论失败");
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(node: CommentNode) {
    if (deletingKey) return;
    setDeletingKey(node.id);
    setActionError("");
    try {
      const result = await onDelete(postId, node.id, attemptId);
      if (result === false) {
        return;
      }
      await refreshComments();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "删除失败");
    } finally {
      setDeletingKey("");
    }
  }

  function renderNode(node: CommentNode, depth: number) {
    const isQzone = node.source === "qzone";
    const collapsed = collapsedKeys.has(node.id);
    const children = node.children ?? [];
    const syncLabel = resolveSyncLabel(node, thread?.qzoneSyncEnabled === true, Boolean(canModerate));
    const syncState = node.qzoneSync?.state ?? "";
    const syncFailed = syncState === "failed" || syncState === "delete_failed";
    // 空间楼中楼回复不是顶层评论，服务端只接受回复顶层空间评论（replyToQzoneCommentId）。
    const canReply = !node.deleted && (depth === 0 || !isQzone);
    const canDeleteNode = node.canDelete && !node.deleted;
    return (
      <div key={`${node.source}:${node.id}`} className={depth === 0 ? "rounded-md bg-slate-50 px-2 py-1.5" : "py-0.5"}>
        <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-5">
          <span className={`shrink-0 font-black ${node.deleted ? "text-slate-400" : "text-slate-700"}`}>
            {node.authorName}
          </span>
          {node.replyToName ? (
            <span className="shrink-0 text-[10px] text-slate-400">回复 @{node.replyToName}</span>
          ) : null}
          {isQzone ? (
            <span className="shrink-0 rounded bg-slate-200/70 px-1 text-[9px] font-semibold text-slate-500">来自QQ空间</span>
          ) : null}
          {node.mine && !node.deleted ? (
            <span className="shrink-0 text-[10px] font-semibold text-blue-500">我</span>
          ) : null}
          {node.createdAt ? (
            <span className="shrink-0 text-[10px] text-slate-400">{formatCommentTime(node.createdAt)}</span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-2 self-center">
            {canReply && viewer?.canPost !== false ? (
              <button
                type="button"
                className="text-[10px] font-bold text-slate-500 hover:text-slate-800"
                onClick={() => startReply(node)}
              >
                回复
              </button>
            ) : null}
            {canDeleteNode ? (
              <button
                type="button"
                className="text-[10px] font-bold text-rose-500 hover:underline disabled:opacity-50"
                disabled={deletingKey === node.id}
                onClick={() => void handleDelete(node)}
              >
                {deletingKey === node.id ? "删除中..." : "删除"}
              </button>
            ) : null}
          </span>
        </p>
        {node.content ? (
          <p className={`whitespace-pre-wrap break-words text-xs leading-5 ${node.deleted ? "text-slate-400 line-through" : "text-slate-800"}`}>
            {node.content}
          </p>
        ) : node.images && node.images.length > 0 ? null : (
          <p className={`whitespace-pre-wrap break-words text-xs leading-5 ${node.deleted ? "text-slate-400 line-through" : "text-slate-800"}`}>
            （空）
          </p>
        )}
        <QZoneCommentImages
          images={node.images}
          title={`${node.authorName}${isQzone ? " 的评论图片" : " 的图片"}`}
        />
        {syncLabel ? (
          <p
            className={`mt-0.5 text-[10px] font-semibold ${syncFailed ? "text-rose-500" : "text-slate-400"}`}
            title={node.qzoneSync?.error ?? undefined}
          >
            {syncLabel}
          </p>
        ) : null}
        {children.length > 0 ? (
          <div className="mt-1">
            <button
              type="button"
              className="text-[10px] font-bold text-slate-400 hover:text-slate-600"
              onClick={() => toggleCollapsed(node.id)}
              aria-expanded={!collapsed}
            >
              {collapsed ? `展开 ${children.length} 条回复` : "收起回复"}
            </button>
            {!collapsed ? (
              <div className="mt-1 grid gap-1 border-l-2 border-slate-200 pl-2">
                {children.map((child) => renderNode(child, depth + 1))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-2 border-t border-slate-100 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <span className="flex min-w-0 items-center gap-1 text-[11px] font-black text-slate-500">
          <MessageCircleIcon className="size-3 shrink-0" />
          {showTitle && targetName ? <span className="truncate">{targetName}</span> : null}
          <span className="shrink-0">评论 {totalCount}</span>
        </span>
        {thread?.qzoneCommentsCheckedAt ? (
          <span className="shrink-0 text-[10px] text-slate-400">
            空间快照 {formatCommentTime(thread.qzoneCommentsCheckedAt)}
          </span>
        ) : null}
      </div>

      {loading ? (
        <p className="mt-1.5 text-[11px] text-slate-400">正在加载评论...</p>
      ) : error ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-rose-600">
          <span className="break-words">{error}</span>
          <button type="button" className="font-bold text-blue-600 hover:underline" onClick={() => void refreshComments()}>
            重试
          </button>
        </div>
      ) : (
        <>
          {items.length === 0 ? (
            <p className="mt-1.5 text-[11px] text-slate-400">还没有评论</p>
          ) : (
            <div className="mt-1.5 grid gap-1.5">
              {items.map((node) => renderNode(node, 0))}
            </div>
          )}

          {canModerate && deletedItems.length > 0 ? (
            <div className={items.length > 0 ? "mt-2" : "mt-1.5"}>
              <button
                type="button"
                className="flex w-full items-center gap-1 text-[11px] font-black text-slate-400 hover:text-slate-600"
                onClick={() => setShowDeleted((value) => !value)}
                aria-expanded={showDeleted}
              >
                <Trash2Icon className="size-3 shrink-0" />
                已删除的评论 {deletedItems.length}
                <ChevronDownIcon className={`size-3 shrink-0 transition-transform ${showDeleted ? "rotate-180" : ""}`} />
              </button>
              {showDeleted ? (
                <div className="mt-1.5 grid gap-1.5">
                  {deletedItems.map((node) => (
                    <div
                      key={`deleted:${node.source}:${node.id}`}
                      className="rounded-md border border-dashed border-slate-200 bg-slate-50/60 px-2 py-1.5 opacity-75"
                    >
                      <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-5">
                        <span className="shrink-0 font-black text-slate-400">{node.authorName}</span>
                        {node.source === "qzone" ? (
                          <span className="shrink-0 rounded bg-slate-200/70 px-1 text-[9px] font-semibold text-slate-500">来自QQ空间</span>
                        ) : null}
                        {node.createdAt ? (
                          <span className="shrink-0 text-[10px] text-slate-300">{formatCommentTime(node.createdAt)}</span>
                        ) : null}
                        <span className="ml-auto shrink-0 self-center text-[10px] font-bold text-slate-400">已删除</span>
                      </p>
                      {node.content ? (
                        <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-400 line-through">
                          {node.content}
                        </p>
                      ) : node.images && node.images.length > 0 ? null : (
                        <p className="whitespace-pre-wrap break-words text-xs leading-5 text-slate-400">
                          （空）
                        </p>
                      )}
                      <QZoneCommentImages
                        images={node.images}
                        title={`${node.authorName}${node.source === "qzone" ? " 的评论图片" : " 的图片"}`}
                      />
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {viewer?.canPost !== false ? (
            <div className="mt-2">
              {replyTarget ? (
                <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-500">
                  <span className="min-w-0 truncate">回复 @{replyTarget.authorName}</span>
                  <button
                    type="button"
                    className="shrink-0 text-slate-400 hover:text-slate-700"
                    onClick={() => setReplyTarget(null)}
                  >
                    取消
                  </button>
                </div>
              ) : null}
              <textarea
                ref={textareaRef}
                value={content}
                maxLength={500}
                rows={2}
                placeholder="说点什么…"
                disabled={submitting}
                onChange={(event) => setContent(event.target.value)}
                className="block w-full resize-y rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs leading-5 text-slate-800 outline-none placeholder:text-slate-400 focus:border-slate-400 disabled:bg-slate-50"
              />
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-[10px] leading-4 text-slate-400">
                  {thread?.qzoneSyncEnabled
                    ? "开启空间同步时，评论会以墙号发到 QQ 空间并显示你的昵称/QQ 号"
                    : ""}
                </span>
                <span className="shrink-0 text-[10px] text-slate-400">{content.length}/500</span>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 shrink-0 px-3 text-xs"
                  disabled={submitting || content.trim().length === 0}
                  onClick={() => void handleSubmit()}
                >
                  {submitting ? <LoaderIcon className="mr-1 size-3 animate-spin" /> : null}
                  发送
                </Button>
              </div>
              {actionError ? <p className="mt-1 text-[11px] text-rose-600">{actionError}</p> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
