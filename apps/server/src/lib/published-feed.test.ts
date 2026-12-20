import { describe, expect, test } from "bun:test";
import { buildPublishedFeed, filterPublishedFeedByTag, withAttemptFallbackMetrics, type BatchFeedInput, type RawFeedPost, type SingleFeedInput } from "./published-feed";
import type { PostQZoneMetric } from "./posts";

function makePost(overrides: Partial<RawFeedPost> & { id: string; displayId: number }): RawFeedPost {
  return {
    text: `稿件 ${overrides.displayId}`,
    attachments: [],
    anonymous: false,
    authorId: null,
    bgColor: null,
    textColor: null,
    font: null,
    tags: [],
    author: { displayName: `用户${overrides.displayId}`, qqUin: BigInt(10000 + overrides.displayId) },
    createdAt: new Date("2026-06-08T00:00:00Z"),
    ...overrides,
  };
}

function makeMetric(overrides: Partial<PostQZoneMetric> & { qzoneTid: string }): PostQZoneMetric {
  return {
    visitorCount: 10,
    likeCount: 2,
    commentCount: 1,
    forwardCount: 0,
    comments: [],
    lastError: null,
    checkedAt: new Date("2026-06-08T01:00:00Z"),
    publishAttempt: {
      id: "attempt-test",
      publishTarget: {
        displayName: "QZone 发布目标",
        botAccount: { displayName: "墙号A", qqUin: BigInt(20001) },
      },
    },
    ...overrides,
  };
}

describe("buildPublishedFeed", () => {
  test("实名 single 稿件返回完整作者", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "p1", displayId: 1 }),
        publishedAt: new Date("2026-06-08T02:00:00Z"),
        metrics: [makeMetric({ qzoneTid: "tid1" })],
      },
    ];
    const items = buildPublishedFeed({ singles, batches: [], viewerIsReviewer: false });
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("single");
    expect(items[0]!.posts).toHaveLength(1);
    expect(items[0]!.posts[0]!.author).toEqual({ displayName: "用户1", qqUin: "10001" });
    expect(items[0]!.qzoneStats?.visitorCount).toBe(10);
  });

  test("匿名 single + 普通用户 → author 为 null", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "p1", displayId: 1, anonymous: true }),
        publishedAt: new Date("2026-06-08T02:00:00Z"),
        metrics: [makeMetric({ qzoneTid: "tid1" })],
      },
    ];
    const items = buildPublishedFeed({ singles, batches: [], viewerIsReviewer: false });
    expect(items[0]!.posts[0]!.author).toBeNull();
    expect(items[0]!.posts[0]!.anonymous).toBe(true);
  });

  test("匿名 single + 审核员 → 返回真实身份并保留 anonymous 标记", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "p1", displayId: 1, anonymous: true }),
        publishedAt: new Date("2026-06-08T02:00:00Z"),
        metrics: [makeMetric({ qzoneTid: "tid1" })],
      },
    ];
    const items = buildPublishedFeed({ singles, batches: [], viewerIsReviewer: true });
    expect(items[0]!.posts[0]!.author).toEqual({ displayName: "用户1", qqUin: "10001" });
    expect(items[0]!.posts[0]!.anonymous).toBe(true);
  });

  test("batch 3 稿（含 1 匿名）+ 普通用户 → 匿名那条 author null，其余有值，按传入顺序", () => {
    const batches: BatchFeedInput[] = [
      {
        batchId: "b1",
        publishedAt: new Date("2026-06-08T03:00:00Z"),
        posts: [
          makePost({ id: "p1", displayId: 1 }),
          makePost({ id: "p2", displayId: 2, anonymous: true }),
          makePost({ id: "p3", displayId: 3 }),
        ],
        metrics: [makeMetric({ qzoneTid: "tidB" })],
      },
    ];
    const items = buildPublishedFeed({ singles: [], batches, viewerIsReviewer: false });
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("batch");
    expect(items[0]!.posts.map((p) => p.displayId)).toEqual([1, 2, 3]);
    expect(items[0]!.posts[0]!.author).not.toBeNull();
    expect(items[0]!.posts[1]!.author).toBeNull();
    expect(items[0]!.posts[2]!.author).not.toBeNull();
  });

  test("batch + single 混合 → 两个条目按 publishedAt 降序", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "ps", displayId: 9 }),
        publishedAt: new Date("2026-06-08T05:00:00Z"), // 更晚
        metrics: [makeMetric({ qzoneTid: "tidS" })],
      },
    ];
    const batches: BatchFeedInput[] = [
      {
        batchId: "b1",
        publishedAt: new Date("2026-06-08T03:00:00Z"), // 更早
        posts: [makePost({ id: "p1", displayId: 1 }), makePost({ id: "p2", displayId: 2 })],
        metrics: [makeMetric({ qzoneTid: "tidB" })],
      },
    ];
    const items = buildPublishedFeed({ singles, batches, viewerIsReviewer: false });
    expect(items).toHaveLength(2);
    expect(items[0]!.kind).toBe("single"); // 05:00 在前
    expect(items[1]!.kind).toBe("batch");
  });

  test("qzoneStats 跨两个墙号 metric → totals 求和", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "p1", displayId: 1 }),
        publishedAt: new Date("2026-06-08T02:00:00Z"),
        metrics: [
          makeMetric({ qzoneTid: "tidA", visitorCount: 10, likeCount: 2, commentCount: 1 }),
          makeMetric({
            qzoneTid: "tidB",
            visitorCount: 5,
            likeCount: 3,
            commentCount: 4,
            publishAttempt: { id: "attempt-b", publishTarget: { displayName: "墙B", botAccount: { displayName: "墙号B", qqUin: BigInt(20002) } } },
          }),
        ],
      },
    ];
    const items = buildPublishedFeed({ singles, batches: [], viewerIsReviewer: false });
    expect(items[0]!.qzoneStats?.visitorCount).toBe(15);
    expect(items[0]!.qzoneStats?.likeCount).toBe(5);
    expect(items[0]!.qzoneStats?.commentCount).toBe(5);
    expect(items[0]!.qzoneStats?.targets).toHaveLength(2);
  });

  test("single 透传 hasPublishRecord：自动发布成功无指标为 true，历史手动发布为 false", () => {
    const singles: SingleFeedInput[] = [
      {
        post: makePost({ id: "auto", displayId: 65 }),
        publishedAt: new Date("2026-06-08T05:00:00Z"),
        metrics: [],
        hasPublishRecord: true,
      },
      {
        post: makePost({ id: "manual", displayId: 66 }),
        publishedAt: new Date("2026-06-08T04:00:00Z"),
        metrics: [],
        manualPublishedAt: null,
        manualPublishUrl: null,
        hasPublishRecord: false,
      },
    ];
    const items = buildPublishedFeed({ singles, batches: [], viewerIsReviewer: false });
    expect(items.find((item) => item.key === "auto")?.hasPublishRecord).toBe(true);
    expect(items.find((item) => item.key === "manual")?.hasPublishRecord).toBe(false);
  });

  test("single/batch 透传 hasQZoneAttempt，区分 QZone 目标被隐藏与纯站内稿件", () => {
    const items = buildPublishedFeed({
      singles: [
        {
          post: makePost({ id: "qzone", displayId: 71 }),
          publishedAt: new Date("2026-06-08T05:00:00Z"),
          metrics: [],
          hasQZoneAttempt: true,
        },
        {
          post: makePost({ id: "site", displayId: 72 }),
          publishedAt: new Date("2026-06-08T04:00:00Z"),
          metrics: [],
        },
      ],
      batches: [
        {
          batchId: "batch-qzone",
          publishedAt: new Date("2026-06-08T03:00:00Z"),
          posts: [makePost({ id: "p-batch", displayId: 73 })],
          metrics: [],
          hasQZoneAttempt: true,
        },
        {
          batchId: "batch-site",
          publishedAt: new Date("2026-06-08T02:00:00Z"),
          posts: [makePost({ id: "p-batch-site", displayId: 74 })],
          metrics: [],
        },
      ],
      viewerIsReviewer: false,
    });
    expect(items.find((item) => item.key === "qzone")?.hasQZoneAttempt).toBe(true);
    expect(items.find((item) => item.key === "site")?.hasQZoneAttempt).toBe(false);
    expect(items.find((item) => item.key === "batch-qzone")?.hasQZoneAttempt).toBe(true);
    expect(items.find((item) => item.key === "batch-site")?.hasQZoneAttempt).toBe(false);
  });

  test("withAttemptFallbackMetrics：成功的多墙号发布记录缺少指标时补齐评论区目标", () => {
    const attempts = [
      {
        id: "attempt-a",
        status: "succeeded",
        qzoneTid: "tid-a",
        publishTarget: {
          type: "qzone",
          enabled: true,
          displayName: "墙A",
          botAccount: { displayName: "墙号A", qqUin: BigInt(20001) },
        },
      },
      {
        id: "attempt-b",
        status: "succeeded",
        qzoneTid: "tid-b",
        publishTarget: {
          type: "qzone",
          enabled: true,
          displayName: "墙B",
          botAccount: { displayName: "墙号B", qqUin: BigInt(20002) },
        },
      },
    ];
    const metrics = withAttemptFallbackMetrics([], attempts);
    expect(metrics).toHaveLength(2);
    const items = buildPublishedFeed({
      singles: [{
        post: makePost({ id: "p1", displayId: 1 }),
        publishedAt: new Date("2026-06-08T02:00:00Z"),
        metrics,
      }],
      batches: [],
      viewerIsReviewer: false,
    });
    const stats = items[0]!.qzoneStats;
    expect(stats?.targets.map((target) => target.attemptId)).toEqual(["attempt-a", "attempt-b"]);
    expect(stats?.targets.map((target) => target.targetName)).toEqual(["墙A", "墙B"]);
    expect(stats?.targets.map((target) => target.botName)).toEqual(["墙号A", "墙号B"]);
    expect(stats?.targets.every((target) => target.checkedAt === null && target.lastError === null)).toBe(true);
    // 占位目标没有成功计数，但不影响评论区的 attemptId 绑定。
    expect(stats?.visitorCount).toBeNull();
    expect(stats?.commentCount).toBeNull();
  });

  test("withAttemptFallbackMetrics：已有指标不重复，未成功/禁用/非 QZone 记录不生成占位目标", () => {
    const metric = makeMetric({
      qzoneTid: "tid-a",
      publishAttempt: {
        id: "attempt-a",
        publishTarget: { displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
    });
    const metrics = withAttemptFallbackMetrics([metric], [
      {
        id: "attempt-a",
        status: "succeeded",
        qzoneTid: "tid-a",
        publishTarget: { type: "qzone", enabled: true, displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
      {
        id: "attempt-b",
        status: "succeeded",
        qzoneTid: "tid-b",
        publishTarget: { type: "qzone", enabled: true, displayName: "墙B", botAccount: { displayName: "墙号B", qqUin: BigInt(20002) } },
      },
      {
        id: "attempt-failed",
        status: "failed",
        qzoneTid: "tid-failed",
        publishTarget: { type: "qzone", enabled: true, displayName: "失败墙", botAccount: null },
      },
      {
        id: "attempt-disabled",
        status: "succeeded",
        qzoneTid: "tid-disabled",
        publishTarget: { type: "qzone", enabled: false, displayName: "禁用墙", botAccount: null },
      },
      {
        id: "attempt-other",
        status: "succeeded",
        qzoneTid: "tid-other",
        publishTarget: { type: "weibo", enabled: true, displayName: "其他目标", botAccount: null },
      },
      {
        id: "attempt-no-tid",
        status: "succeeded",
        qzoneTid: null,
        publishTarget: { type: "qzone", enabled: true, displayName: "无说说", botAccount: null },
      },
    ]);
    expect(metrics.map((item) => item.publishAttempt?.id)).toEqual(["attempt-a", "attempt-b"]);
    expect(metrics[1]!.publishAttempt?.publishTarget?.displayName).toBe("墙B");
    expect(metrics[1]!.publishAttempt?.publishTarget?.botAccount?.qqUin).toBe(BigInt(20002));
  });

  test("withAttemptFallbackMetrics：已禁用或非 QZone 目标的残留指标不展示评论区", () => {
    const metric = makeMetric({
      qzoneTid: "tid-a",
      publishAttempt: {
        id: "attempt-a",
        publishTarget: { displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
    });
    const metrics = withAttemptFallbackMetrics([
      metric,
      makeMetric({
        qzoneTid: "tid-disabled",
        publishAttempt: {
          id: "attempt-disabled",
          publishTarget: { displayName: "禁用墙", botAccount: { displayName: "墙号D", qqUin: BigInt(20003) } },
        },
      }),
      makeMetric({
        qzoneTid: "tid-other",
        publishAttempt: {
          id: "attempt-other",
          publishTarget: { displayName: "其他目标", botAccount: { displayName: "墙号O", qqUin: BigInt(20004) } },
        },
      }),
    ], [
      {
        id: "attempt-a",
        status: "succeeded",
        qzoneTid: "tid-a",
        publishTarget: { type: "qzone", enabled: true, displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
      {
        id: "attempt-disabled",
        status: "succeeded",
        qzoneTid: "tid-disabled",
        publishTarget: { type: "qzone", enabled: false, displayName: "禁用墙", botAccount: { displayName: "墙号D", qqUin: BigInt(20003) } },
      },
      {
        id: "attempt-other",
        status: "succeeded",
        qzoneTid: "tid-other",
        publishTarget: { type: "weibo", enabled: true, displayName: "其他目标", botAccount: { displayName: "墙号O", qqUin: BigInt(20004) } },
      },
    ]);
    expect(metrics.map((item) => item.publishAttempt?.id)).toEqual(["attempt-a"]);
  });

  test("withAttemptFallbackMetrics：重发后的成功记录缺少 qzoneTid 时隐藏旧指标", () => {
    const oldMetric = makeMetric({
      qzoneTid: "tid-old",
      publishAttempt: {
        id: "attempt-a",
        publishTarget: { displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
    });
    const metrics = withAttemptFallbackMetrics([oldMetric], [
      {
        id: "attempt-a",
        status: "succeeded",
        qzoneTid: null,
        publishTarget: { type: "qzone", enabled: true, displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
    ]);
    expect(metrics).toEqual([]);
  });

  test("withAttemptFallbackMetrics：某墙号发布失败期间隐藏其评论区（含残留指标），发布成功后恢复", () => {
    const metricA = makeMetric({
      qzoneTid: "tid-a",
      publishAttempt: {
        id: "attempt-a",
        publishTarget: { displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
    });
    const metricB = makeMetric({
      qzoneTid: "tid-b",
      publishAttempt: {
        id: "attempt-b",
        publishTarget: { displayName: "墙B", botAccount: { displayName: "墙号B", qqUin: BigInt(20002) } },
      },
    });
    const failedAttempts = [
      {
        id: "attempt-a",
        status: "succeeded",
        qzoneTid: "tid-a",
        publishTarget: { type: "qzone", enabled: true, displayName: "墙A", botAccount: { displayName: "墙号A", qqUin: BigInt(20001) } },
      },
      {
        id: "attempt-b",
        status: "failed",
        qzoneTid: null,
        publishTarget: { type: "qzone", enabled: true, displayName: "墙B", botAccount: { displayName: "墙号B", qqUin: BigInt(20002) } },
      },
    ];
    const hidden = withAttemptFallbackMetrics([metricA, metricB], failedAttempts);
    expect(hidden.map((item) => item.publishAttempt?.id)).toEqual(["attempt-a"]);

    const metricsOnlyByStatus = withAttemptFallbackMetrics([
      metricA,
      makeMetric({
        qzoneTid: "tid-b",
        publishAttempt: {
          id: "attempt-b",
          status: "failed",
          publishTarget: { displayName: "墙B", botAccount: { displayName: "墙号B", qqUin: BigInt(20002) } },
        },
      }),
    ], undefined);
    expect(metricsOnlyByStatus.map((item) => item.publishAttempt?.id)).toEqual(["attempt-a"]);

    // 墙B 重新发布成功后，即使指标快照还没生成，也恢复对应墙号的评论区。
    const recovered = withAttemptFallbackMetrics([metricA, metricB], [
      failedAttempts[0]!,
      {
        ...failedAttempts[1]!,
        status: "succeeded",
        qzoneTid: "tid-b-new",
      },
    ]);
    expect(recovered.map((item) => item.publishAttempt?.id)).toEqual(["attempt-a", "attempt-b"]);
    expect(recovered[1]!.qzoneTid).toBe("tid-b-new");
  });

  test("按标签过滤 single 和 batch feed", () => {
    const tag = {
      id: "tag-gaokao",
      name: "高考志愿",
      description: null,
      color: "#dbeafe",
      status: "active",
      source: "llm",
      lastUsedAt: null,
      createdAt: "2026-06-08T00:00:00.000Z",
      updatedAt: "2026-06-08T00:00:00.000Z",
      assignmentSource: "llm",
      confidence: 0.9,
    };
    const items = buildPublishedFeed({
      singles: [
        {
          post: makePost({ id: "p1", displayId: 1, tags: [tag] }),
          publishedAt: new Date("2026-06-08T04:00:00Z"),
          metrics: [],
        },
        {
          post: makePost({ id: "p2", displayId: 2 }),
          publishedAt: new Date("2026-06-08T03:00:00Z"),
          metrics: [],
        },
      ],
      batches: [
        {
          batchId: "b1",
          publishedAt: new Date("2026-06-08T02:00:00Z"),
          posts: [makePost({ id: "p3", displayId: 3 }), makePost({ id: "p4", displayId: 4, tags: [tag] })],
          metrics: [],
        },
      ],
      viewerIsReviewer: false,
    });
    expect(filterPublishedFeedByTag(items, "tag-gaokao").map((item) => item.key)).toEqual(["p1", "b1"]);
    expect(filterPublishedFeedByTag(items, "高考志愿").map((item) => item.key)).toEqual(["p1", "b1"]);
  });
});
