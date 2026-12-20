import { describe, expect, test } from "bun:test";
import type { QZoneComment } from "@campux/integrations";
import {
  buildPreSnapshotStagePayload,
  buildQZoneSyncPlan,
  findPublishedCommentInSnapshot,
  isPreSnapshotStageReusable,
  parsePreSnapshotStagePayload,
  parseStoredSubmittedContent,
  parseSubmittedContentCandidates,
  serializeSubmittedContentCandidates,
} from "./comment-qzone-sync";

function comment(partial: Partial<QZoneComment> & { id: string }): QZoneComment {
  return {
    id: partial.id,
    uin: partial.uin ?? "10001",
    name: partial.name ?? "用户",
    content: partial.content ?? "内容",
    images: [],
    createdAt: partial.createdAt === undefined ? "2026-12-19T10:00:00Z" : partial.createdAt,
    replies: partial.replies ?? [],
  };
}

function reply(partial: Partial<QZoneComment["replies"][number]> & { id: string }) {
  return {
    id: partial.id,
    uin: partial.uin ?? "10001",
    name: partial.name ?? "用户",
    content: partial.content ?? "回复",
    images: [] as string[],
    createdAt: partial.createdAt === undefined ? "2026-12-19T10:01:00Z" : partial.createdAt,
  };
}

describe("buildQZoneSyncPlan", () => {
  test("builds top-level comment with @ author and fallback signature", () => {
    const plan = buildQZoneSyncPlan({
      content: "今天天气不错",
      author: { displayName: " 张三 ", qqUin: "123456" },
    });
    expect(plan).toEqual({
      kind: "publish",
      mode: "publish",
      replyToCommentId: null,
      replyToCommentUin: null,
      atUin: "123456",
      content: "@张三 的网页评论：今天天气不错",
      fallbackContent: "张三(123456) 的网页评论：今天天气不错",
    });
  });

  test("falls back to signature when author display name is missing", () => {
    const plan = buildQZoneSyncPlan({
      content: "hi",
      author: { displayName: "   ", qqUin: "123456" },
    });
    if (plan.kind !== "publish") throw new Error("expected publish plan");
    expect(plan.atUin).toBe("123456");
    expect(plan.content).toBe("@用户123456 的网页评论：hi");
    expect(plan.fallbackContent).toBe("用户123456(123456) 的网页评论：hi");
  });

  test("uses signature when author QQ is unavailable", () => {
    const plan = buildQZoneSyncPlan({
      content: "hi",
      author: { displayName: "张三", qqUin: "" },
    });
    if (plan.kind !== "publish") throw new Error("expected publish plan");
    expect(plan.atUin).toBeNull();
    expect(plan.content).toBe("张三(未知) 的网页评论：hi");
    expect(plan.fallbackContent).toBe("张三(未知) 的网页评论：hi");
  });

  test("builds reply to synced native comment targeting parent qzone comment", () => {
    const plan = buildQZoneSyncPlan({
      content: "回复内容",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
      replyTo: {
        status: "visible",
        qzoneSyncState: "synced",
        qzoneCommentId: "q-parent",
        author: { displayName: "作者A", qqUin: "111111" },
      },
      replyToRoot: { qzoneRootId: "q-root", authorQqUin: "10001" },
    });
    expect(plan).toEqual({
      kind: "publish",
      mode: "reply",
      replyToCommentId: "q-root",
      replyToCommentUin: "10001",
      atUin: "111111",
      content: "@作者A 的评论收到回复（作者B）：回复内容",
      fallbackContent: "作者B(222222) 回复 作者A(111111) 的评论：回复内容",
    });
  });

  test("marks reply to synced parent without resolvable QZone root as unsupported", () => {
    const plan = buildQZoneSyncPlan({
      content: "回复内容",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
      replyTo: {
        status: "visible",
        qzoneSyncState: "synced",
        qzoneCommentId: "q-parent",
        author: { displayName: "作者A", qqUin: "111111" },
      },
      replyToRoot: { qzoneRootId: null, authorQqUin: null },
    });
    expect(plan).toEqual({ kind: "unsupported", reason: "无法确定父评论所在的空间顶层评论" });
  });

  test("waits when parent comment is still pending sync", () => {
    const plan = buildQZoneSyncPlan({
      content: "回复内容",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
      replyTo: {
        status: "visible",
        qzoneSyncState: "pending",
        qzoneCommentId: null,
        author: { displayName: "作者A", qqUin: "111111" },
      },
    });
    expect(plan).toEqual({ kind: "wait", reason: "父评论正在同步到空间" });
  });

  test("marks reply to unsynced/deleted/missing parent as unsupported", () => {
    const base = {
      content: "回复",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
    };
    expect(buildQZoneSyncPlan(base)).toEqual({ kind: "unsupported", reason: "父评论尚未同步到空间" });
    expect(buildQZoneSyncPlan({
      ...base,
      replyTo: { status: "visible", qzoneSyncState: "none", qzoneCommentId: null, author: { displayName: "A", qqUin: "1" } },
    }).kind).toBe("unsupported");
    expect(buildQZoneSyncPlan({
      ...base,
      replyTo: { status: "deleted", qzoneSyncState: "synced", qzoneCommentId: "q-1", author: { displayName: "A", qqUin: "1" } },
    }).kind).toBe("unsupported");
    expect(buildQZoneSyncPlan({
      ...base,
      replyTo: { status: "visible", qzoneSyncState: "synced", qzoneCommentId: null, author: { displayName: "A", qqUin: "1" } },
    }).kind).toBe("unsupported");
  });

  test("keeps dispatched reply reconciliation usable after parent comment was deleted locally", () => {
    const plan = buildQZoneSyncPlan({
      content: "回复内容",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
      replyTo: {
        status: "deleted",
        qzoneSyncState: "delete_pending",
        qzoneCommentId: "q-parent",
        author: { displayName: "作者A", qqUin: "111111" },
      },
      allowUnavailableParent: true,
      replyToRoot: { qzoneRootId: "q-root", authorQqUin: "10001" },
    });
    expect(plan).toEqual({
      kind: "publish",
      mode: "reply",
      replyToCommentId: "q-root",
      replyToCommentUin: "10001",
      atUin: "111111",
      content: "@作者A 的评论收到回复（作者B）：回复内容",
      fallbackContent: "作者B(222222) 回复 作者A(111111) 的评论：回复内容",
    });
  });

  test("requires qzone parent id even when parent availability is relaxed", () => {
    const plan = buildQZoneSyncPlan({
      content: "回复内容",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToId: "parent-1",
      replyTo: {
        status: "deleted",
        qzoneSyncState: "none",
        qzoneCommentId: null,
        author: { displayName: "作者A", qqUin: "111111" },
      },
      allowUnavailableParent: true,
      replyToRoot: { qzoneRootId: "q-root", authorQqUin: "10001" },
    });
    expect(plan).toEqual({ kind: "unsupported", reason: "父评论尚未同步到空间" });
  });

  test("builds reply to QZone native comment using snapshot author", () => {
    const plan = buildQZoneSyncPlan({
      content: "网页回复",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToQzoneCommentId: "q-native",
      replyToQzoneComment: { id: "q-native", authorName: "空间路人", authorQqUin: "999999" },
    });
    expect(plan).toEqual({
      kind: "publish",
      mode: "reply",
      replyToCommentId: "q-native",
      replyToCommentUin: "999999",
      atUin: "999999",
      content: "@空间路人 的评论收到回复（作者B）：网页回复",
      fallbackContent: "作者B(222222) 回复 空间路人(999999) 的评论：网页回复",
    });
  });

  test("degrades reply to QZone comment without display name to signature text", () => {
    const plan = buildQZoneSyncPlan({
      content: "网页回复",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToQzoneCommentId: "q-native",
      replyToQzoneComment: { id: "q-native", authorName: "", authorQqUin: "999999" },
    });
    expect(plan).toEqual({
      kind: "publish",
      mode: "reply",
      replyToCommentId: "q-native",
      replyToCommentUin: "999999",
      atUin: null,
      content: "作者B(222222) 回复 用户999999(999999) 的评论：网页回复",
      fallbackContent: "作者B(222222) 回复 用户999999(999999) 的评论：网页回复",
    });
  });

  test("marks reply to missing QZone comment or missing author qq as unsupported", () => {
    const base = {
      content: "网页回复",
      author: { displayName: "作者B", qqUin: "222222" },
      replyToQzoneCommentId: "q-native",
    };
    expect(buildQZoneSyncPlan(base)).toEqual({ kind: "unsupported", reason: "回复的空间评论已不存在" });
    expect(buildQZoneSyncPlan({
      ...base,
      replyToQzoneComment: { id: "q-other", authorName: "X", authorQqUin: "1" },
    })).toEqual({ kind: "unsupported", reason: "回复的空间评论已不存在" });
    expect(buildQZoneSyncPlan({
      ...base,
      replyToQzoneComment: { id: "q-native", authorName: "空间路人", authorQqUin: "" },
    })).toEqual({ kind: "unsupported", reason: "回复的空间评论缺少作者信息" });
  });
});

describe("submitted content candidates", () => {
  test("round-trips mention and fallback text candidates without treating them as a single content", () => {
    const stored = serializeSubmittedContentCandidates(["@旧昵称 的网页评论：你好", "旧昵称(123456) 的网页评论：你好"]);
    const parsed = parseStoredSubmittedContent(stored);
    expect(parsed.singleContent).toBeNull();
    expect(parsed.candidates).toEqual(["@旧昵称 的网页评论：你好", "旧昵称(123456) 的网页评论：你好"]);
    expect(parseSubmittedContentCandidates(stored)).toEqual(parsed.candidates);
  });

  test("deduplicates repeated candidates and keeps legacy single content readable", () => {
    expect(parseSubmittedContentCandidates(serializeSubmittedContentCandidates(["same", "same"]))).toEqual(["same"]);
    expect(parseStoredSubmittedContent("普通评论内容")).toEqual({
      candidates: [],
      singleContent: "普通评论内容",
    });
    expect(parseStoredSubmittedContent(null)).toEqual({ candidates: [], singleContent: null });
    expect(parseSubmittedContentCandidates("[not-json")).toEqual(["[not-json"]);
  });
});

describe("pre-publish snapshot stage payload", () => {
  test("stores plan identity with excluded ids and becomes stale when plan text changes", () => {
    const plan = buildQZoneSyncPlan({
      content: "你好",
      author: { displayName: "旧昵称", qqUin: "123456" },
    });
    if (plan.kind !== "publish") throw new Error("expected publish plan");
    const staged = buildPreSnapshotStagePayload(plan, ["old-id", "old-id", "another-id"]);
    expect(staged.excludedIds).toEqual(["old-id", "another-id"]);
    const parsed = parsePreSnapshotStagePayload(JSON.parse(JSON.stringify(staged)));
    expect(parsed).toEqual(staged);
    expect(isPreSnapshotStageReusable(parsed, plan)).toBe(true);

    const renamedPlan = buildQZoneSyncPlan({
      content: "你好",
      author: { displayName: "新昵称", qqUin: "123456" },
    });
    if (renamedPlan.kind !== "publish") throw new Error("expected publish plan");
    expect(isPreSnapshotStageReusable(parsed, renamedPlan)).toBe(false);
  });

  test("rejects legacy array stage payloads so preflight is redone", () => {
    const plan = buildQZoneSyncPlan({
      content: "你好",
      author: { displayName: "昵称", qqUin: "123456" },
    });
    if (plan.kind !== "publish") throw new Error("expected publish plan");
    expect(parsePreSnapshotStagePayload(["old-id"])).toBeNull();
    expect(parsePreSnapshotStagePayload({ planIdentity: "", excludedIds: [] })).toBeNull();
    expect(isPreSnapshotStageReusable(null, plan)).toBe(false);
  });
});

describe("findPublishedCommentInSnapshot", () => {
  test("matches top-level comment by bot uin and content, picking latest and excluding known ids", () => {
    const snapshot: QZoneComment[] = [
      comment({ id: "old", uin: "10001", content: "@作者 你好", createdAt: "2026-12-19T09:00:00Z" }),
      comment({ id: "latest", uin: "10001", content: "@作者 你好", createdAt: "2026-12-19T10:00:00Z" }),
      comment({ id: "other-uin", uin: "99999", content: "@作者 你好", createdAt: "2026-12-19T11:00:00Z" }),
      comment({ id: "other-content", uin: "10001", content: "别的内容", createdAt: "2026-12-19T12:00:00Z" }),
    ];
    const match = findPublishedCommentInSnapshot(snapshot, {
      mode: "publish",
      botQqUin: "10001",
      contents: ["@作者 你好"],
      excludedIds: new Set(["latest"]),
    });
    expect(match).toEqual({ id: "old", content: "@作者 你好" });

    const all = findPublishedCommentInSnapshot(snapshot, {
      mode: "publish",
      botQqUin: "10001",
      contents: ["@作者 你好"],
    });
    expect(all?.id).toBe("latest");
  });

  test("does not match replies when resolving top-level publish", () => {
    const snapshot: QZoneComment[] = [
      comment({
        id: "top",
        replies: [reply({ id: "r1", uin: "10001", content: "同名文案" })],
      }),
    ];
    expect(findPublishedCommentInSnapshot(snapshot, {
      mode: "publish",
      botQqUin: "10001",
      contents: ["同名文案"],
    })).toBeNull();
  });

  test("matches reply under the parent comment by bot uin and content", () => {
    const snapshot: QZoneComment[] = [
      comment({
        id: "parent-1",
        replies: [
          reply({ id: "r-old", uin: "10001", content: "@A B：回复", createdAt: "2026-12-19T10:01:00Z" }),
          reply({ id: "r-new", uin: "10001", content: "@A B：回复", createdAt: "2026-12-19T10:05:00Z" }),
          reply({ id: "r-human", uin: "99999", content: "@A B：回复", createdAt: "2026-12-19T10:06:00Z" }),
        ],
      }),
      comment({
        id: "parent-2",
        replies: [reply({ id: "r-other-parent", uin: "10001", content: "@A B：回复", createdAt: "2026-12-19T10:09:00Z" })],
      }),
    ];
    const match = findPublishedCommentInSnapshot(snapshot, {
      mode: "reply",
      botQqUin: "10001",
      contents: ["@A B：回复"],
      replyToCommentId: "parent-1",
    });
    expect(match?.id).toBe("r-new");

    // 传入的 parentId 始终按 QZone 顶层评论 id 精确匹配；即使该 id 恰好是另一根下的楼中楼 tid，也不能串根匹配。
    const nested = findPublishedCommentInSnapshot(snapshot, {
      mode: "reply",
      botQqUin: "10001",
      contents: ["@A B：回复"],
      replyToCommentId: "r-old",
    });
    expect(nested).toBeNull();
  });

  test("returns null when the intended parent container is missing", () => {
    const snapshot: QZoneComment[] = [
      comment({
        id: "parent-x",
        replies: [reply({ id: "r-found", uin: "10001", content: "fallback" })],
      }),
    ];
    const match = findPublishedCommentInSnapshot(snapshot, {
      mode: "reply",
      botQqUin: "10001",
      contents: ["fallback"],
      replyToCommentId: "missing-parent",
    });
    expect(match).toBeNull();
  });
});
