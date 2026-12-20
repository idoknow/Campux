import { toQZonePostStats, type PostQZoneMetric } from "./posts";
import type { SerializedAssignedPostTag } from "./post-tags";

/**
 * 「已发布」聚合 feed 的整形逻辑（纯函数，无 DB 访问，便于单测）。
 *
 * 聚合单位 = 一条 QQ 空间说说：
 * - 独立发布：1 稿 → 1 个 single 条目。
 * - 批量发布：N 稿合并发一条说说 → 1 个 batch 条目（含 N 条稿件）。
 *
 * 互动数据（浏览/点赞/评论/转发 + 评论列表）按说说聚合（跨墙号求和），
 * 复用 toQZonePostStats。
 *
 * 匿名脱敏在服务端完成：普通用户（非审核员）看匿名稿件时拿不到任何作者信息；
 * 审核员/管理员能看到真实身份（带 anonymous 标记）。实名稿件对所有成员显示昵称 + QQ。
 */

export type RawFeedAuthor = {
  displayName: string;
  qqUin: bigint;
} | null;

export type RawFeedPost = {
  id: string;
  displayId: number;
  text: string;
  attachments: unknown;
  anonymous: boolean;
  /** 稿件作者用户 id：用于计算 mine（是否当前查看者本人的稿件），不直接下发 */
  authorId: string | null;
  author: RawFeedAuthor;
  bgColor: string | null;
  textColor: string | null;
  font: string | null;
  createdAt: Date;
  tags?: SerializedAssignedPostTag[];
};

export type PublishedFeedAuthor = {
  displayName: string;
  qqUin: string;
} | null;

export type PublishedFeedPost = {
  id: string;
  displayId: number;
  text: string;
  attachments: unknown;
  anonymous: boolean;
  /** 当前查看者是否为这篇稿件的作者（评论管理插件用它判断“能否删除自己稿件下的评论”） */
  mine: boolean;
  author: PublishedFeedAuthor;
  bgColor: string | null;
  textColor: string | null;
  font: string | null;
  createdAt: string;
  tags: SerializedAssignedPostTag[];
};

export type PublishedFeedItem = {
  kind: "single" | "batch";
  key: string;
  publishedAt: string;
  posts: PublishedFeedPost[];
  qzoneStats: ReturnType<typeof toQZonePostStats>;
  /** 无 Bot 模式下管理员手动确认发布时填写的说说链接（自动发布为 null）。 */
  manualPublishUrl?: string | null;
  /** 无 Bot 模式下管理员手动确认发布的时间（自动发布为 null）：用于判断可否退回待发布。 */
  manualPublishedAt?: string | null;
  /** 是否存在可自动撤回的 QZone 发布记录（发布尝试带 qzoneTid / externalId）；false 表示需手动删除说说后确认。 */
  hasPublishRecord?: boolean;
};

/**
 * 作者脱敏：
 * - 匿名稿件 + 非审核员 → null（前端显示「匿名」）。
 * - 匿名稿件 + 审核员/管理员 → 返回真实身份（前端可显示「匿名（实名：…）」）。
 * - 实名稿件 → 所有成员可见昵称 + QQ。
 */
function redactAuthor(post: RawFeedPost, viewerIsReviewer: boolean): PublishedFeedAuthor {
  if (post.anonymous && !viewerIsReviewer) {
    return null;
  }
  if (!post.author) {
    return null;
  }
  return {
    displayName: post.author.displayName,
    qqUin: post.author.qqUin.toString(),
  };
}

function toFeedPost(post: RawFeedPost, viewerIsReviewer: boolean, viewerUserId: string | null): PublishedFeedPost {
  return {
    id: post.id,
    displayId: post.displayId,
    text: post.text,
    attachments: post.attachments,
    anonymous: post.anonymous,
    mine: post.authorId !== null && post.authorId === viewerUserId,
    author: redactAuthor(post, viewerIsReviewer),
    bgColor: post.bgColor,
    textColor: post.textColor,
    font: post.font,
    createdAt: post.createdAt.toISOString(),
    tags: post.tags ?? [],
  };
}

export type SingleFeedInput = {
  post: RawFeedPost;
  publishedAt: Date | null;
  metrics: PostQZoneMetric[];
  /** 无 Bot 模式手动发布留痕：说说链接与确认时间。 */
  manualPublishUrl?: string | null;
  manualPublishedAt?: Date | null;
  /** 是否存在可自动撤回的 QZone 发布记录（发布尝试带 qzoneTid / externalId）。 */
  hasPublishRecord?: boolean;
};

export type BatchFeedInput = {
  batchId: string;
  publishedAt: Date | null;
  posts: RawFeedPost[]; // 已按 position 升序
  metrics: PostQZoneMetric[];
};

export function buildPublishedFeed(input: {
  singles: SingleFeedInput[];
  batches: BatchFeedInput[];
  viewerIsReviewer: boolean;
  /** 当前登录用户 id：用于给每条稿件标注 mine，缺省时全部为 false */
  viewerUserId?: string | null;
}): PublishedFeedItem[] {
  const { viewerIsReviewer, viewerUserId = null } = input;

  const singleItems: PublishedFeedItem[] = input.singles.map((single) => {
    const publishedAt = single.publishedAt ?? single.post.createdAt;
    return {
      kind: "single" as const,
      key: single.post.id,
      publishedAt: publishedAt.toISOString(),
      posts: [toFeedPost(single.post, viewerIsReviewer, viewerUserId)],
      qzoneStats: toQZonePostStats(single.metrics, { keepDeletedComments: viewerIsReviewer }),
      manualPublishUrl: single.manualPublishUrl ?? null,
      manualPublishedAt: single.manualPublishedAt?.toISOString() ?? null,
      hasPublishRecord: single.hasPublishRecord ?? false,
    };
  });

  const batchItems: PublishedFeedItem[] = input.batches.map((batch) => {
    // 兜底发布时间：批次发布时间为空时取首稿创建时间。
    const fallback = batch.posts[0]?.createdAt ?? new Date(0);
    const publishedAt = batch.publishedAt ?? fallback;
    return {
      kind: "batch" as const,
      key: batch.batchId,
      publishedAt: publishedAt.toISOString(),
      posts: batch.posts.map((post) => toFeedPost(post, viewerIsReviewer, viewerUserId)),
      qzoneStats: toQZonePostStats(batch.metrics, { keepDeletedComments: viewerIsReviewer }),
    };
  });

  return [...singleItems, ...batchItems].sort(
    (left, right) => new Date(right.publishedAt).getTime() - new Date(left.publishedAt).getTime(),
  );
}

export function filterPublishedFeedByTag(items: PublishedFeedItem[], tag: string | null | undefined): PublishedFeedItem[] {
  const normalized = tag?.trim();
  if (!normalized || normalized === "all") {
    return items;
  }
  return items.filter((item) =>
    item.posts.some((post) =>
      post.tags.some((postTag) => postTag.id === normalized || postTag.name === normalized),
    ),
  );
}
