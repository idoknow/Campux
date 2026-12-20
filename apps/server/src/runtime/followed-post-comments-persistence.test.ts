import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const state = {
  follows: [] as any[],
  updates: [] as any[],
  failUpdatesRemaining: 0,
  sends: [] as any[],
  delivery: "delivered" as boolean | "delivered" | "unknown" | "failed",
};

const prismaMock: any = {
  postFollow: {
    findMany: async () => state.follows,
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
});
