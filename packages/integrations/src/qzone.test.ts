import { describe, expect, test } from "bun:test";
import {
  buildPublishImageList,
  buildPublishImageListFromGroups,
  isAmbiguousQZonePublishTimeout,
  parseQZoneCommentList,
  parseQZoneEmotionMetricsPayload,
  publishQZoneEmotionComment,
  QZoneCommentPublishError,
  qzoneFetchWithTimeout,
  qzonePublishRequestTimeoutMs,
  redactQZoneRequestBodyForLog,
  replyQZoneEmotionComment,
} from "./qzone";

describe("qzone publish request timeout", () => {
  test("redacts upload form credentials before verbose persistence", () => {
    const body = new URLSearchParams({
      filename: "image.jpg",
      skey: "live-skey",
      p_skey: "live-p-skey",
      picfile: "base64-payload",
    });
    expect(redactQZoneRequestBodyForLog(body, { picfile: "<base64 14 bytes>" })).toEqual({
      filename: "image.jpg",
      skey: "[REDACTED]",
      p_skey: "[REDACTED]",
      picfile: "<base64 14 bytes>",
    });
  });

  test("uses a bounded production timeout", () => {
    expect(qzonePublishRequestTimeoutMs).toBe(30_000);
  });

  test("aborts a fetch that never settles", async () => {
    let observedSignal: AbortSignal | null = null;
    const fetcher = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        reject(new Error("missing abort signal"));
        return;
      }
      observedSignal = signal;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as typeof fetch;

    await expect(qzoneFetchWithTimeout("https://example.invalid/hung", {}, 10, fetcher)).rejects.toThrow();
    expect(observedSignal).not.toBeNull();
    expect((observedSignal as unknown as AbortSignal).aborted).toBe(true);
  });

  test("keeps the timeout active while the response body is consumed", async () => {
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        throw new Error("missing abort signal");
      }
      return {
        text: () => new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      } as Response;
    }) as typeof fetch;

    const response = await qzoneFetchWithTimeout("https://example.invalid/slow-body", {}, 10, fetcher);
    await expect(response.text()).rejects.toThrow();
  });

  test("preserves caller cancellation while also enforcing the timeout", async () => {
    const caller = new AbortController();
    let observedSignal: AbortSignal | null = null;
    const fetcher = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        reject(new Error("missing abort signal"));
        return;
      }
      observedSignal = signal;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as typeof fetch;

    const request = qzoneFetchWithTimeout("https://example.invalid/cancelled", { signal: caller.signal }, 1_000, fetcher);
    caller.abort(new Error("caller cancelled"));
    await expect(request).rejects.toThrow("caller cancelled");
    expect(observedSignal).not.toBeNull();
    expect((observedSignal as unknown as AbortSignal).aborted).toBe(true);
  });

  test("treats every response-less final publish transport failure as ambiguous", () => {
    const request = { method: "POST", url: "https://example.invalid", headers: {} };
    expect(isAmbiguousQZonePublishTimeout([
      { label: "publish_emotion", request, error: "TimeoutError: timed out" },
    ])).toBe(true);
    expect(isAmbiguousQZonePublishTimeout([
      { label: "publish_emotion", request, error: "TypeError: fetch failed" },
    ])).toBe(true);
    expect(isAmbiguousQZonePublishTimeout([
      { label: "publish_emotion", request, error: "terminated while reading response body" },
    ])).toBe(true);
    expect(isAmbiguousQZonePublishTimeout([
      { label: "upload:image.jpg", request, error: "TimeoutError" },
    ])).toBe(false);
    expect(isAmbiguousQZonePublishTimeout([
      {
        label: "publish_emotion",
        request,
        error: "TimeoutError",
        response: { status: 500, statusText: "error", headers: {}, body: "failed" },
      },
    ])).toBe(false);
  });
});

describe("buildPublishImageList (batch multi-card ordering)", () => {
  const card1 = new Uint8Array([1]);
  const card2 = new Uint8Array([2]);
  const orig1 = { name: "o1.jpg", bytes: new Uint8Array([10]) };
  const orig2 = { name: "o2.jpg", bytes: new Uint8Array([20]) };

  test("orders all rendered cards first, then original images", () => {
    const result = buildPublishImageList([card1, card2], [orig1, orig2]);
    expect(result.map((image) => image.name)).toEqual([
      "rendered-card-1.jpg",
      "rendered-card-2.jpg",
      "o1.jpg",
      "o2.jpg",
    ]);
    expect(result[0].bytes).toBe(card1);
    expect(result[1].bytes).toBe(card2);
  });

  test("single card with no original images yields just the card", () => {
    expect(buildPublishImageList([card1]).map((image) => image.name)).toEqual(["rendered-card-1.jpg"]);
  });

  test("no cards (defensive) yields only original images", () => {
    expect(buildPublishImageList([], [orig1]).map((image) => image.name)).toEqual(["o1.jpg"]);
  });
});

describe("buildPublishImageListFromGroups (per-post interleaved ordering)", () => {
  const card1 = new Uint8Array([1]);
  const card2 = new Uint8Array([2]);
  const card3 = new Uint8Array([3]);
  const p1a = { name: "p1a.jpg", bytes: new Uint8Array([11]) };
  const p1b = { name: "p1b.jpg", bytes: new Uint8Array([12]) };
  const p2a = { name: "p2a.jpg", bytes: new Uint8Array([21]) };

  test("interleaves each post's card immediately followed by that post's images", () => {
    const result = buildPublishImageListFromGroups([
      { renderedCard: card1, images: [p1a, p1b] },
      { renderedCard: card2, images: [p2a] },
      { renderedCard: card3, images: [] },
    ]);
    // 期望：稿件1渲染图、稿件1配图…、稿件2渲染图、稿件2配图…、稿件3渲染图
    expect(result.map((image) => image.name)).toEqual([
      "rendered-card-1.jpg",
      "p1a.jpg",
      "p1b.jpg",
      "rendered-card-2.jpg",
      "p2a.jpg",
      "rendered-card-3.jpg",
    ]);
    expect(result[0].bytes).toBe(card1);
    expect(result[3].bytes).toBe(card2);
  });

  test("single group (non-batch) = card then its images, identical to old behavior", () => {
    const result = buildPublishImageListFromGroups([{ renderedCard: card1, images: [p1a, p1b] }]);
    expect(result.map((image) => image.name)).toEqual(["rendered-card-1.jpg", "p1a.jpg", "p1b.jpg"]);
  });

  test("group without a card emits only its images", () => {
    const result = buildPublishImageListFromGroups([{ images: [p1a] }, { renderedCard: card2, images: [p2a] }]);
    expect(result.map((image) => image.name)).toEqual(["p1a.jpg", "rendered-card-2.jpg", "p2a.jpg"]);
  });

  test("card numbering follows group index, not card presence", () => {
    // 第一组无卡片，第二组的卡片应编号为 rendered-card-2（按组序），不回退成 1。
    const result = buildPublishImageListFromGroups([{ images: [p1a] }, { renderedCard: card2 }]);
    expect(result.map((image) => image.name)).toEqual(["p1a.jpg", "rendered-card-2.jpg"]);
  });
});

describe("qzone comment list parsing", () => {
  test("extracts commenter, content, time and nested replies (list_3)", () => {
    const comments = parseQZoneCommentList({
      code: 0,
      commentlist: [
        {
          uin: 2040347161,
          name: "攻玉",
          content: "在墙上发这种东西何意味[em]e402210[/em]",
          create_time: 1779608247,
          replyNum: 1,
          list_3: [
            {
              uin: 2777262813,
              name: "纯真FIN",
              content: "@{uin:3583282482,nick:合纵,who:1,auto:1}学到了",
              create_time: 1779615643,
            },
          ],
        },
      ],
    });
    expect(comments).toHaveLength(1);
    expect(comments[0].uin).toBe("2040347161");
    expect(comments[0].name).toBe("攻玉");
    expect(comments[0].content).toBe("在墙上发这种东西何意味[表情]");
    expect(comments[0].createdAt).toBe(new Date(1779608247 * 1000).toISOString());
    expect(comments[0].replies).toHaveLength(1);
    expect(comments[0].replies[0].name).toBe("纯真FIN");
    expect(comments[0].replies[0].content).toBe("@合纵学到了");
  });

  test("extracts image comments (empty content + pic[]/rich_info)", () => {
    const comments = parseQZoneCommentList({
      code: 0,
      commentlist: [
        {
          uin: 2206891648,
          name: "tear.",
          content: "",
          create_time: 1780204565,
          pic: [
            {
              b_url: "https://photogzmaz.photo.store.qq.com/psc?/big.jpg",
              o_url: "https://photogzmaz.photo.store.qq.com/psc?/orig.jpg",
              s_url: "https://photogzmaz.photo.store.qq.com/psc?/small.jpg",
            },
          ],
          rich_info: [{ burl: "https://photogzmaz.photo.store.qq.com/psc?/big.jpg", type: 1 }],
          list_3: [
            {
              uin: 1623746337,
              name: "好好学地理",
              content: "了解详情后继续添加就好了",
              create_time: 1780204862,
              pic: [{ b_url: "https://photogzmaz.photo.store.qq.com/psc?/reply.jpg" }],
            },
          ],
        },
      ],
    });
    expect(comments).toHaveLength(1);
    expect(comments[0].content).toBe("");
    // 优先 b_url，并与 rich_info 去重。
    expect(comments[0].images).toEqual(["https://photogzmaz.photo.store.qq.com/psc?/big.jpg"]);
    expect(comments[0].replies[0].images).toEqual(["https://photogzmaz.photo.store.qq.com/psc?/reply.jpg"]);
  });

  test("extracts comment id from tid field (real msgdetail_v6 responses)", () => {
    const comments = parseQZoneCommentList({
      code: 0,
      commentlist: [
        {
          tid: 1,
          uin: 1623746337,
          name: "好好学地理",
          content: "测试评论",
          create_time: 1779608247,
          list_3: [
            {
              tid: 2,
              uin: 2777262813,
              name: "纯真FIN",
              content: "回复",
              create_time: 1779615643,
            },
          ],
        },
        {
          tid: 3,
          uin: 2040347161,
          name: "攻玉",
          content: "第二条",
          create_time: 1779609000,
        },
      ],
    });
    expect(comments).toHaveLength(2);
    expect(comments[0].id).toBe("1");
    expect(comments[0].replies[0].id).toBe("2");
    expect(comments[1].id).toBe("3");
  });

  test("extracts comment id when the response includes it", () => {
    const comments = parseQZoneCommentList({
      code: 0,
      commentlist: [
        {
          id: "bf7d2f8e5a6b3c4d9e0f1a2b",
          uin: 2040347161,
          name: "攻玉",
          content: "支持删除",
          create_time: 1779608247,
          list_3: [
            {
              id: "c0ffee00deadbeefcafebabe01020304",
              uin: 2777262813,
              name: "纯真FIN",
              content: "回复",
              create_time: 1779615643,
            },
          ],
        },
      ],
    });
    expect(comments).toHaveLength(1);
    expect(comments[0].id).toBe("bf7d2f8e5a6b3c4d9e0f1a2b");
    expect(comments[0].replies[0].id).toBe("c0ffee00deadbeefcafebabe01020304");
  });

  test("returns empty array when no commentlist", () => {
    expect(parseQZoneCommentList({ code: 0 })).toEqual([]);
  });

  test("throws on non-zero code", () => {
    expect(() => parseQZoneCommentList({ code: -3000, message: "no permission" })).toThrow("no permission");
  });
});

describe("qzone emotion metric parsing (qz_opcnt2 appid=311 newdata)", () => {
  test("extracts like/view(PRD)/comment(CS)/forward(ZS) from newdata", () => {
    expect(
      parseQZoneEmotionMetricsPayload({
        code: 0,
        message: "succ",
        data: [
          {
            current: {
              key: "http://user.qzone.qq.com/123/mood/abc",
              cntdata: { act: 0, like: 324, share: 0, forward: 0 },
              newdata: { LIKE: 324, PRD: 4128, PVS: 6, CS: 14, ZS: 0 },
            },
          },
        ],
      }),
    ).toEqual({
      visitorCount: 4128,
      likeCount: 324,
      commentCount: 14,
      forwardCount: 0,
    });
  });

  test("visitorCount null when PRD missing", () => {
    expect(
      parseQZoneEmotionMetricsPayload({
        code: 0,
        data: [{ current: { newdata: { LIKE: 5, CS: 1, ZS: 0 } } }],
      }),
    ).toEqual({ visitorCount: null, likeCount: 5, commentCount: 1, forwardCount: 0 });
  });

  test("falls back to cntdata.like when newdata.LIKE absent", () => {
    expect(
      parseQZoneEmotionMetricsPayload({
        code: 0,
        data: [{ current: { cntdata: { like: 9, forward: 1, share: 2 }, newdata: { PRD: 100 } } }],
      }),
    ).toEqual({ visitorCount: 100, likeCount: 9, commentCount: 0, forwardCount: 3 });
  });

  test("throws on non-zero code (login error)", () => {
    expect(() => parseQZoneEmotionMetricsPayload({ code: -87998, message: "login error", data: [] })).toThrow("login error");
  });

  test("throws when newdata missing (appid=311 not sent)", () => {
    expect(() =>
      parseQZoneEmotionMetricsPayload({ code: 0, data: [{ current: { cntdata: { like: 1 } } }] }),
    ).toThrow("newdata");
  });
});

describe("qzone comment publish/reply integration", () => {
  const cookies = { uin: "o0123456789", p_skey: "test-p-skey" };

  async function withMockFetch(fetcher: typeof fetch, run: () => Promise<void>) {
    const original = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  }

  test("publishes top-level comment to re_feeds with topicId and atUin", async () => {
    let capturedUrl = "";
    let capturedBody = new URLSearchParams();
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = init?.body as URLSearchParams;
      return new Response(JSON.stringify({ code: 0, message: "succ", commentId: "cmp-1" }), { status: 200 });
    }) as typeof fetch;

    await withMockFetch(fetcher, async () => {
      const result = await publishQZoneEmotionComment({
        targetName: "墙号A",
        externalId: "tid-1",
        content: "@小明 测试评论",
        atUin: "10001",
        cookies,
      });
      expect(capturedUrl).toContain("emotion_cgi_re_feeds");
      expect(capturedUrl).toContain("g_tk=");
      expect(capturedBody.get("topicId")).toBe("123456789_tid-1__1");
      expect(capturedBody.get("hostUin")).toBe("123456789");
      expect(capturedBody.get("content")).toBe("@小明 测试评论");
      expect(capturedBody.get("atUin")).toBe("10001");
      expect(result.commentId).toBe("cmp-1");
      expect(result.viaAt).toBe(true);
    });
  });

  test("classifies at rejection from non-zero response message", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: -10001, message: "不可@非好友" }), { status: 200 })) as typeof fetch;
    await withMockFetch(fetcher, async () => {
      try {
        await publishQZoneEmotionComment({
          targetName: "墙号A",
          externalId: "tid-1",
          content: "@小明 测试",
          atUin: "10001",
          cookies,
        });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(QZoneCommentPublishError);
        expect((error as QZoneCommentPublishError).kind).toBe("at_rejected");
      }
    });
  });

  test("replies to a comment via addreply_ugc with commentId and commentUin", async () => {
    let capturedUrl = "";
    let capturedBody = new URLSearchParams();
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = init?.body as URLSearchParams;
      return new Response(JSON.stringify({ code: 0, message: "succ", data: { tid: "reply-1" } }), { status: 200 });
    }) as typeof fetch;

    await withMockFetch(fetcher, async () => {
      const result = await replyQZoneEmotionComment({
        targetName: "墙号A",
        externalId: "tid-1",
        content: "@原评论者 小明：回复",
        atUin: "10001",
        replyToCommentId: "parent-1",
        replyToCommentUin: "20002",
        cookies,
      });
      expect(capturedUrl).toContain("emotion_cgi_addreply_ugc");
      expect(capturedBody.get("commentId")).toBe("parent-1");
      expect(capturedBody.get("commentUin")).toBe("20002");
      expect(capturedBody.get("topicId")).toBe("123456789_tid-1__1");
      expect(result.commentId).toBe("reply-1");
    });
  });

  test("throws auth error without calling fetch when cookies or p_skey missing", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return new Response("{}");
    }) as typeof fetch;
    await withMockFetch(fetcher, async () => {
      await expect(publishQZoneEmotionComment({ targetName: "墙号A", externalId: "tid-1", content: "x", cookies: { uin: "123" } })).rejects.toThrow("p_skey");
      await expect(publishQZoneEmotionComment({ targetName: "墙号A", externalId: "tid-1", content: "x", cookies: null })).rejects.toThrow("cookies");
      expect(calls).toBe(0);
    });
  });

  test("classifies generic rejection", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: -3000, message: "操作过于频繁" }), { status: 200 })) as typeof fetch;
    await withMockFetch(fetcher, async () => {
      try {
        await publishQZoneEmotionComment({ targetName: "墙号A", externalId: "tid-1", content: "x", cookies });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(QZoneCommentPublishError);
        expect((error as QZoneCommentPublishError).kind).toBe("rejected");
      }
    });
  });

  test("does not treat messages containing 成功 inside a negative phrase as success", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ message: "发布不成功" }), { status: 200 })) as typeof fetch;
    await withMockFetch(fetcher, async () => {
      try {
        await publishQZoneEmotionComment({ targetName: "墙号A", externalId: "tid-1", content: "x", cookies });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(QZoneCommentPublishError);
        expect((error as QZoneCommentPublishError).kind).toBe("unknown");
      }
    });
  });

  test("accepts explicit positive success messages without a numeric code", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ message: "操作成功" }), { status: 200 })) as typeof fetch;
    await withMockFetch(fetcher, async () => {
      const result = await publishQZoneEmotionComment({ targetName: "墙号A", externalId: "tid-1", content: "x", cookies });
      expect(result.commentId).toBeNull();
    });
  });
});
