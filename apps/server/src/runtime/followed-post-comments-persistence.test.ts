import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const state = {
  follows: [] as any[],
  updates: [] as any[],
  failUpdatesRemaining: 0,
  sends: [] as any[],
  delivery: "delivered" as boolean | "delivered" | "unknown" | "failed",
  onFindMany: null as null | (() => Promise<void>),
};

const prismaMock: any = {
  postFollow: {
    findMany: async () => {
      if (state.onFindMany) await state.onFindMany();
      return state.follows;
    },
    update: async (args: any) => {
      state.updates.push(args);
      if (state.failUpdatesRemaining > 0) {
        state.failUpdatesRemaining -= 1;
        throw new Error("baseline write failed");
      }
      const follow = state.follows.find((item) => item.id === args.where.id);
      if (follow) {
        Object.assign(follow, args.data);
      }
      return args.data;
    },
  },
  tenantMetadata: {
    findMany: async () => [],
  },
};

const realPrismaModule = await import("../lib/prisma");
mock.module("../lib/prisma", () => ({ prisma: prismaMock }));

const { pushFollowedPostCommentDigests } = await import("./followed-post-comments");

afterAll(() => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

beforeEach(() => {
  state.follows = [];
  state.updates = [];
  state.failUpdatesRemaining = 0;
  state.sends = [];
  state.delivery = "delivered";
  state.onFindMany = null;
});

function loggerStub() {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function followRecord(id: string, commentCount = 2) {
  return {
    id,
    lastPushedAt: null,
    lastPushedCommentCount: 0,
    user: { qqUin: 123456n },
    post: {
      id: `post-${id}`,
      displayId: 7,
      tenantId: "tenant-1",
      qzonePostMetrics: [{
        commentCount,
        comments: [{ name: "甲", content: "评论", createdAt: "2026-06-05T00:00:00.000Z" }],
      }],
    },
  };
}

function callerStub() {
  return {
    sendPrivateMessageViaTenantBots: async (...args: any[]) => {
      state.sends.push(args);
      return state.delivery;
    },
  };
}

describe("followed post comment digest baseline persistence", () => {
  const pushSlot = new Date("2026-06-05T02:00:00.000Z");

  test("preserves uncertain outcome when baseline persistence fails and retries baseline without resending", async () => {
    state.follows = [followRecord("f-uncertain")];
    state.delivery = "unknown";
    state.failUpdatesRemaining = 1;
    const caller = callerStub();

    const first = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(first).toEqual({ pushed: 0, uncertain: 1 });
    expect(state.sends).toHaveLength(1);
    expect(state.updates).toHaveLength(1);

    const second = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(second).toEqual({ pushed: 0, uncertain: 0 });
    expect(state.sends).toHaveLength(1);
    expect(state.follows[0].lastPushedCommentCount).toBe(2);
  });

  test("preserves delivered outcome when baseline persistence fails and later catches up", async () => {
    state.follows = [followRecord("f-delivered")];
    state.delivery = "delivered";
    state.failUpdatesRemaining = 1;
    const caller = callerStub();

    const first = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(first).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.sends).toHaveLength(1);

    const second = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(second).toEqual({ pushed: 0, uncertain: 0 });
    expect(state.sends).toHaveLength(1);
    expect(state.follows[0].lastPushedCommentCount).toBe(2);
  });

  test("leaves digest eligible for a new send after a confirmed rejection", async () => {
    state.follows = [followRecord("f-rejected")];
    state.delivery = "failed";
    const caller = callerStub();

    const first = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(first).toEqual({ pushed: 0, uncertain: 0 });
    expect(state.sends).toHaveLength(1);
    expect(state.updates).toHaveLength(0);

    state.delivery = "delivered";
    const second = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(second).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.sends).toHaveLength(2);
  });

  test("discards stale pending baseline after an overlapping send persists a newer baseline", async () => {
    state.follows = [followRecord("f-overlap", 7)];
    let signalFirstSend!: () => void;
    const firstSendStarted = new Promise<void>((resolve) => {
      signalFirstSend = resolve;
    });
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let signalSecondSend!: () => void;
    const secondSendStarted = new Promise<void>((resolve) => {
      signalSecondSend = resolve;
    });
    let releaseSecondSend!: () => void;
    const secondSendGate = new Promise<void>((resolve) => {
      releaseSecondSend = resolve;
    });
    let callCount = 0;
    const caller = {
      sendPrivateMessageViaTenantBots: async (...args: any[]): Promise<boolean | "delivered" | "unknown" | "failed"> => {
        state.sends.push(args);
        callCount += 1;
        if (callCount === 1) {
          signalFirstSend();
          await firstSendGate;
          return "delivered";
        }
        if (callCount === 2) {
          signalSecondSend();
          await secondSendGate;
          return "delivered";
        }
        return state.delivery;
      },
    };

    const firstAttempt = pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    await firstSendStarted;

    // 重叠的另一次推送看到评论数下降为 5，等待第一次推送落库后再成功持久化更新基线。
    state.follows[0].post.qzonePostMetrics[0].commentCount = 5;
    const secondAttempt = pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    await secondSendStarted;

    // 第一次推送先完成但基线写入失败，暂存较早的基线。
    state.failUpdatesRemaining = 1;
    releaseFirstSend();
    const firstResult = await firstAttempt;
    expect(firstResult).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(0);

    // 第二次推送成功持久化更新基线，并清理较早的 pending 记录。
    releaseSecondSend();
    const overlapping = await secondAttempt;
    expect(overlapping).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(5);

    // 较早 pending 基线不得覆盖已持久化的更新基线；明确拒绝时也应保留更新基线。
    state.follows[0].post.qzonePostMetrics[0].commentCount = 6;
    state.delivery = "failed";
    const rejected = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(rejected).toEqual({ pushed: 0, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(5);
    expect(state.sends).toHaveLength(3);
    expect(String(state.sends[2]?.[2])).toContain("新增 1 条");

    state.delivery = "delivered";
    const delivered = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(delivered).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(6);
    expect(String(state.sends[3]?.[2])).toContain("新增 1 条");
  });

  test("does not overwrite newer persisted baseline when an earlier overlapping send finishes later", async () => {
    state.follows = [followRecord("f-overlap-success", 4)];
    let signalFirstSend!: () => void;
    const firstSendStarted = new Promise<void>((resolve) => {
      signalFirstSend = resolve;
    });
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let callCount = 0;
    const caller = {
      sendPrivateMessageViaTenantBots: async (...args: any[]): Promise<"delivered"> => {
        state.sends.push(args);
        callCount += 1;
        if (callCount === 1) {
          signalFirstSend();
          await firstSendGate;
          return "delivered";
        }
        return "delivered";
      },
    };

    const firstAttempt = pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    await firstSendStarted;

    state.follows[0].post.qzonePostMetrics[0].commentCount = 3;
    const overlapping = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(overlapping).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(3);

    releaseFirstSend();
    const firstResult = await firstAttempt;
    expect(firstResult).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(3);

    state.follows[0].post.qzonePostMetrics[0].commentCount = 4;
    const next = await pushFollowedPostCommentDigests(caller, loggerStub() as never, pushSlot);
    expect(next).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedCommentCount).toBe(4);
    expect(String(state.sends[2]?.[2])).toContain("新增 1 条");
  });

  test("retains observed newer baseline even when request started before a newer push persisted", async () => {
    state.follows = [followRecord("f-observed", 5)];
    const earlierNow = new Date("2026-06-05T01:00:00.000Z");
    const laterNow = pushSlot;
    let signalFirstQuery!: () => void;
    const firstQueryStarted = new Promise<void>((resolve) => {
      signalFirstQuery = resolve;
    });
    let releaseFirstQuery!: () => void;
    const firstQueryGate = new Promise<void>((resolve) => {
      releaseFirstQuery = resolve;
    });
    let queryCount = 0;
    state.onFindMany = async () => {
      queryCount += 1;
      if (queryCount === 1) {
        signalFirstQuery();
        await firstQueryGate;
      }
    };
    const caller = callerStub();

    const firstAttempt = pushFollowedPostCommentDigests(caller, loggerStub() as never, earlierNow);
    await firstQueryStarted;

    const later = await pushFollowedPostCommentDigests(caller, loggerStub() as never, laterNow);
    expect(later).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.follows[0].lastPushedAt).toEqual(laterNow);
    expect(state.follows[0].lastPushedCommentCount).toBe(5);

    state.follows[0].post.qzonePostMetrics[0].commentCount = 6;
    state.failUpdatesRemaining = 1;
    releaseFirstQuery();
    const firstResult = await firstAttempt;
    expect(firstResult).toEqual({ pushed: 1, uncertain: 0 });
    expect(state.sends).toHaveLength(2);
    expect(state.follows[0].lastPushedCommentCount).toBe(5);

    const recovery = await pushFollowedPostCommentDigests(caller, loggerStub() as never, laterNow);
    expect(recovery).toEqual({ pushed: 0, uncertain: 0 });
    expect(state.sends).toHaveLength(2);
    expect(state.follows[0].lastPushedCommentCount).toBe(6);
  });
});
