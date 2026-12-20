import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

process.env.CAMPUX_BOT_SESSION_SECRET = process.env.CAMPUX_BOT_SESSION_SECRET ?? "test-signing-secret";

const state = {
  bots: [] as Array<{ id: string; tenantId: string; qqUin: bigint; enabled: boolean }>,
  tenantActive: true,
  failTenantLookupRemaining: 0,
  failTransactionAfterAck: false,
  failTransactionBeforeCallback: false,
  sent: [] as Array<{ tenantId: string; botAccountId: string; payload: any }>,
};

const prismaMock: any = {
  tenant: {
    findFirst: async (args: any) => {
      if (state.failTenantLookupRemaining > 0) {
        state.failTenantLookupRemaining -= 1;
        throw new Error("tenant lookup failed");
      }
      return state.tenantActive ? { id: args.where.id } : null;
    },
    findUnique: async () => ({ status: state.tenantActive ? "active" : "paused" }),
  },
  botAccount: {
    findMany: async (args: any) => state.bots
      .filter((bot) => bot.tenantId === args.where.tenantId && bot.enabled)
      .sort((left, right) => left.id.localeCompare(right.id)),
    findFirst: async (args: any) => state.bots.find((bot) => (
      bot.id === args.where.id
      && bot.tenantId === args.where.tenantId
      && bot.enabled
    )) ?? null,
  },
  $executeRaw: async () => 1,
  $transaction: async (operation: any) => {
    if (state.failTransactionBeforeCallback) {
      throw new Error("transaction unavailable");
    }
    const result = await operation(prismaMock);
    if (state.failTransactionAfterAck) {
      throw new Error("transaction commit failed");
    }
    return result;
  },
};

const realPrismaModule = await import("../lib/prisma");
mock.module("../lib/prisma", () => ({ prisma: prismaMock }));

const { OneBotRuntime } = await import("./onebot");

afterAll(() => {
  mock.module("../lib/prisma", () => realPrismaModule);
});

beforeEach(() => {
  state.bots = [];
  state.tenantActive = true;
  state.failTenantLookupRemaining = 0;
  state.failTransactionAfterAck = false;
  state.failTransactionBeforeCallback = false;
  state.sent = [];
});

function loggerStub() {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function setupConnection(
  runtime: any,
  options: { tenantId: string; botAccountId: string; qqUin: string; respond?: boolean | "reject" },
) {
  const permit = runtime.interactionFence.snapshot(options.tenantId);
  const connection = {
    tenantId: options.tenantId,
    botAccountId: options.botAccountId,
    selfId: options.qqUin,
    permit,
    socket: {
      readyState: 1,
      close: () => undefined,
      send: (data: string, callback?: (error?: Error) => void) => {
        const payload = JSON.parse(data);
        state.sent.push({ tenantId: options.tenantId, botAccountId: options.botAccountId, payload });
        if (options.respond === false) {
          return;
        }
        const response = options.respond === "reject"
          ? { echo: payload.echo, status: "failed", retcode: 100, message: "rejected" }
          : { echo: payload.echo, status: "ok", retcode: 0, data: {} };
        queueMicrotask(() => runtime.resolvePendingAction(response));
        callback?.();
      },
    },
  };
  runtime.connections.add(connection);
  return connection;
}

describe("OneBot tenant-bound private messages", () => {
  test("preferred sender only uses the socket bound to the selected tenant bot when QQ numbers collide", async () => {
    state.bots = [
      { id: "bot-a", tenantId: "tenant-a", qqUin: 20001n, enabled: true },
      { id: "bot-b", tenantId: "tenant-b", qqUin: 20001n, enabled: true },
    ];
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-a", botAccountId: "bot-a", qqUin: "20001" });
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-b", qqUin: "20001" });

    const outcome = await runtime.sendPrivateMessageViaTenantBotAccount("tenant-b", "bot-b", 123456n, "hello");
    expect(outcome).toBe("delivered");
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]).toMatchObject({ tenantId: "tenant-b", botAccountId: "bot-b" });
  });

  test("tenant-wide sender binds each bot account instead of matching another tenant's socket by QQ", async () => {
    state.bots = [
      { id: "bot-a", tenantId: "tenant-a", qqUin: 20001n, enabled: true },
      { id: "bot-b", tenantId: "tenant-b", qqUin: 20001n, enabled: true },
    ];
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-a", botAccountId: "bot-a", qqUin: "20001" });

    const outcome = await runtime.sendPrivateMessageViaTenantBots("tenant-b", 123456n, "hello");
    expect(outcome).toBe("failed");
    expect(state.sent).toHaveLength(0);
  });

  test("missing matching socket for the selected tenant bot is a pre-send failure", async () => {
    state.bots = [{ id: "bot-b", tenantId: "tenant-b", qqUin: 20001n, enabled: true }];
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-a", botAccountId: "bot-a", qqUin: "20001" });

    await expect(runtime.sendPrivateMessageViaTenantBotAccount("tenant-b", "bot-b", 123456n, "hello"))
      .resolves.toBe("failed");
    await expect(runtime.sendPrivateMessageViaTenantBots("tenant-b", 123456n, "hello"))
      .resolves.toBe("failed");
    expect(state.sent).toHaveLength(0);
  });

  test("transaction commit failure after OneBot ACK preserves delivered without failing over to another bot", async () => {
    state.bots = [
      { id: "bot-1", tenantId: "tenant-b", qqUin: 20001n, enabled: true },
      { id: "bot-2", tenantId: "tenant-b", qqUin: 20002n, enabled: true },
    ];
    state.failTransactionAfterAck = true;
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-1", qqUin: "20001" });
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-2", qqUin: "20002" });

    await expect(runtime.sendPrivateMessageViaTenantBotAccount("tenant-b", "bot-1", 123456n, "hello"))
      .resolves.toBe("delivered");
    await expect(runtime.sendPrivateMessageViaTenantBots("tenant-b", 123456n, "hello"))
      .resolves.toBe("delivered");
    expect(state.sent).toHaveLength(2);
    expect(state.sent.map((item) => item.botAccountId)).toEqual(["bot-1", "bot-1"]);
  });

  test("definitive OneBot rejection returns failed and tenant-wide sender may fall back to next bot", async () => {
    state.bots = [
      { id: "bot-1", tenantId: "tenant-b", qqUin: 20001n, enabled: true },
      { id: "bot-2", tenantId: "tenant-b", qqUin: 20002n, enabled: true },
    ];
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-1", qqUin: "20001", respond: "reject" });
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-2", qqUin: "20002" });

    await expect(runtime.sendPrivateMessageViaTenantBots("tenant-b", 123456n, "hello"))
      .resolves.toBe("delivered");
    expect(state.sent.map((item) => item.botAccountId)).toEqual(["bot-1", "bot-2"]);
  });

  test("transaction failure before dispatch returns failed and sends nothing", async () => {
    state.bots = [{ id: "bot-1", tenantId: "tenant-b", qqUin: 20001n, enabled: true }];
    state.failTransactionBeforeCallback = true;
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-1", qqUin: "20001" });

    await expect(runtime.sendPrivateMessageViaTenantBotAccount("tenant-b", "bot-1", 123456n, "hello"))
      .resolves.toBe("failed");
    expect(state.sent).toHaveLength(0);
  });

  test("tenant activity probe failure before dispatch returns failed and tenant-wide sender can fall back", async () => {
    state.bots = [
      { id: "bot-1", tenantId: "tenant-b", qqUin: 20001n, enabled: true },
      { id: "bot-2", tenantId: "tenant-b", qqUin: 20002n, enabled: true },
    ];
    const runtime = new OneBotRuntime({} as never, loggerStub() as never) as any;
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-1", qqUin: "20001" });
    setupConnection(runtime, { tenantId: "tenant-b", botAccountId: "bot-2", qqUin: "20002" });

    state.failTenantLookupRemaining = 1;
    await expect(runtime.sendPrivateMessageViaTenantBotAccount("tenant-b", "bot-1", 123456n, "hello"))
      .resolves.toBe("failed");
    expect(state.sent).toHaveLength(0);

    state.failTenantLookupRemaining = 1;
    await expect(runtime.sendPrivateMessageViaTenantBots("tenant-b", 123456n, "hello"))
      .resolves.toBe("delivered");
    expect(state.sent.map((item) => item.botAccountId)).toEqual(["bot-2"]);
  });
});
