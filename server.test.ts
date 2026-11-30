import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeMessageDispatchHookContext,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { DEFAULT_CONFIGURATION, type Configuration } from "./config.js";

const enabledConfig = (overrides: Partial<Configuration> = {}): Configuration => ({
  ...DEFAULT_CONFIGURATION,
  enabled: true,
  mode: "enforce",
  globalLimit: 1,
  ...overrides,
});

function makeQueuedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "q_1",
    content: [],
    createdAt: Date.now() - 2000,
    editable: true,
    failureReason: null,
    groupWithNext: false,
    initiator: "user",
    model: "m",
    origin: null,
    originPluginId: null,
    payload: { kind: "inline" },
    permissionMode: "auto",
    reasoningLevel: "medium",
    sendAt: null,
    senderThreadId: null,
    serviceTier: "standard",
    state: "waiting",
    systemNotice: null,
    threadId: "thr_other",
    updatedAt: 1000,
    waitingOn: { kind: "plugin", pluginId: "priority-limits", reason: "waiting" },
    ...overrides,
  };
}

async function boot(overrides: {
  config?: Configuration;
  running?: { id: string; hostId: string | null }[];
  queue?: ReturnType<typeof makeQueuedRow>[];
  threads?: Map<string, ReturnType<typeof makeThreadResponse>>;
} = {}) {
  const config = overrides.config ?? enabledConfig();
  const running = overrides.running ?? [];
  const queue = overrides.queue ?? [];
  const threads = overrides.threads ?? new Map();
  const deleted: string[] = [];
  const fake: FakePluginHost = createFakePluginHost({
    pluginId: "priority-limits",
    sdk: {
      hosts: {
        list: async () => [makeHostResponse({ id: "host_a", name: "Host A", status: "connected" })],
      },
      threads: {
        listRunning: async () => running,
        queue: { list: async () => queue },
        queuedMessages: {
          delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
            deleted.push(queuedMessageId);
            return { ok: true };
          },
        },
        get: async ({ threadId }: { threadId: string }) => {
          const found = threads.get(threadId);
          if (found === undefined) throw new Error(`Unknown thread ${threadId}`);
          return found;
        },
      },
      environments: {
        get: async () => ({ id: "env_1", hostId: "host_a" }),
      },
    },
    experimental_callHostRpc: async () => ({ availableParallelism: 4 }),
  });
  await plugin(fake.bb);
  await fake.harness.behavior.callRpc("setConfiguration", config);
  const hook = fake.harness.inspection.registrations.hooks["message.dispatch"]!;
  const cli = (args: string[]) => fake.harness.behavior.runCli(args);
  return { fake, hook, cli, deleted };
}

function ctxFor(threadOverrides: Parameters<typeof makeThreadResponse>[0] = {}, attempt: "start-turn" | "join-turn" = "start-turn") {
  const now = Date.now();
  return makeMessageDispatchHookContext({
    attempt,
    thread: makeThreadResponse({
      id: "thr_me",
      projectId: "proj_a",
      sectionId: null,
      pinnedAt: null,
      createdAt: now - 1000,
      status: "pending",
      ...threadOverrides,
    }),
    host: makeHostResponse({ id: "host_a", name: "Host A", status: "connected" }),
  });
}

const disposers: FakePluginHost[] = [];
afterEach(async () => {
  for (const fake of disposers.splice(0)) await fake.harness.lifecycle.dispose();
});

describe("harness: message.dispatch", () => {
  it("proceeds on join-turn even with no capacity", async () => {
    const { fake, hook } = await boot({ running: [{ id: "a", hostId: "host_a" }, { id: "b", hostId: "host_a" }] });
    disposers.push(fake);
    const decision = await hook(ctxFor({}, "join-turn") as never);
    expect(decision).toEqual({ action: "proceed" });
  });

  it("enforce: waits for a P0 pending thread and never exceeds the global limit", async () => {
    const pendingThread = makeThreadResponse({
      id: "thr_other", projectId: "proj_a", sectionId: null, pinnedAt: null,
      createdAt: Date.now() - 2000, status: "pending",
    });
    const { fake, hook } = await boot({
      config: enabledConfig({ globalLimit: 2, hostOverrides: [{ hostId: "host_a", limit: 5 }], overrides: { thr_other: 0, thr_me: 3 } }),
      running: [{ id: "running", hostId: "host_a" }],
      queue: [makeQueuedRow({ createdAt: Date.now() - 2000 })],
      threads: new Map([["thr_other", pendingThread]]),
    });
    disposers.push(fake);
    const decision = await hook(ctxFor() as never);
    expect(decision.action).toBe("wait");
    if (decision.action === "wait") expect(decision.reason.length).toBeLessThanOrEqual(200);
  });

  it("enforce: higher-priority me proceeds ahead of lower-priority waiter", async () => {
    const pendingThread = makeThreadResponse({
      id: "thr_other", projectId: "proj_a", sectionId: null, pinnedAt: null,
      createdAt: Date.now() - 2000, status: "pending",
    });
    const { fake, hook } = await boot({
      config: enabledConfig({ globalLimit: 2, hostOverrides: [{ hostId: "host_a", limit: 5 }], overrides: { thr_other: 5, thr_me: 1 } }),
      running: [{ id: "running", hostId: "host_a" }],
      queue: [makeQueuedRow({ createdAt: Date.now() - 2000 })],
      threads: new Map([["thr_other", pendingThread]]),
    });
    disposers.push(fake);
    const decision = await hook(ctxFor() as never);
    expect(decision).toEqual({ action: "proceed" });
  });

  it("archived pending thread is not counted and gets no wait", async () => {
    const archived = makeThreadResponse({
      id: "thr_other", projectId: "proj_a", sectionId: null, pinnedAt: null,
      createdAt: Date.now() - 2000, status: "idle", archivedAt: Date.now() - 1000,
    });
    const { fake, hook } = await boot({
      config: enabledConfig({ globalLimit: 2, hostOverrides: [{ hostId: "host_a", limit: 5 }], overrides: { thr_other: 0, thr_me: 3 } }),
      running: [{ id: "running", hostId: "host_a" }],
      queue: [makeQueuedRow({ createdAt: Date.now() - 2000 })],
      threads: new Map([["thr_other", archived]]),
    });
    disposers.push(fake);
    const decision = await hook(ctxFor() as never);
    expect(decision).toEqual({ action: "proceed" });
  });

  it("shadow never returns wait even when capacity is exhausted", async () => {
    const { fake, hook } = await boot({
      config: enabledConfig({ mode: "shadow" }),
      running: [{ id: "a", hostId: "host_a" }, { id: "b", hostId: "host_a" }],
    });
    disposers.push(fake);
    const decision = await hook(ctxFor() as never);
    expect(decision).toEqual({ action: "proceed" });
    expect(fake.harness.logEntries.some((entry) => String(entry.message).includes("shadow"))).toBe(true);
  });

  it("disabled config still applies the legacy global limit", async () => {
    const { fake, hook } = await boot({
      config: { ...enabledConfig(), enabled: false },
      running: [{ id: "a", hostId: "host_a" }],
    });
    disposers.push(fake);
    const decision = await hook(ctxFor() as never);
    expect(decision.action).toBe("wait");
  });

  it("CLI aging --min-tier persists and validates", async () => {
    const { fake, cli } = await boot();
    disposers.push(fake);
    const bad = await cli(["aging", "20m", "--min-tier", "10"]);
    expect(bad.exitCode).toBe(1);
    await cli(["aging", "20m", "--min-tier", "2"]);
    const state = await cli(["status", "--json"]);
    expect(JSON.parse(state.stdout)).toMatchObject({ config: { aging: { afterMinutes: 20, minTier: 2, enabled: true } } });
    const onlyFloor = await cli(["aging", "--min-tier", "4"]);
    expect(onlyFloor.exitCode).toBe(0);
    const after = await cli(["status", "--json"]);
    expect(JSON.parse(after.stdout)).toMatchObject({ config: { aging: { minTier: 4, afterMinutes: 20 } } });
  });

  it("CLI status exposes diagnostics and next excludes error threads by default", async () => {
    const dead = makeQueuedRow({ id: "q_dead", threadId: "thr_dead", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "x" } });
    const errored = makeQueuedRow({ id: "q_err", threadId: "thr_err" });
    const { fake, cli } = await boot({
      queue: [dead, errored],
      threads: new Map([
        ["thr_dead", makeThreadResponse({ id: "thr_dead", status: "idle", archivedAt: 123 })],
        ["thr_err", makeThreadResponse({ id: "thr_err", status: "error" })],
      ]),
    });
    disposers.push(fake);
    const state = await cli(["status", "--json"]);
    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      queuedMessages: 2,
      errorThreads: 1,
      saturation: { overSubscribed: false, banner: expect.any(String) },
    });
    const next = JSON.parse((await cli(["next", "--json"])).stdout);
    expect(next.every((row: { threadId: string }) => row.threadId !== "thr_err")).toBe(true);
    const withErrors = await cli(["next", "--include-errors", "--json"]);
    expect(withErrors.exitCode).toBe(0);
  });

  it("CLI prune-archived dry-run does not delete; yes deletes only archived rows", async () => {
    const dead = makeQueuedRow({ id: "q_dead", threadId: "thr_dead", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "x" } });
    const live = makeQueuedRow({ id: "q_live", threadId: "thr_live" });
    const { fake, cli, deleted } = await boot({
      queue: [dead, live],
      threads: new Map([
        ["thr_dead", makeThreadResponse({ id: "thr_dead", status: "idle", archivedAt: 123 })],
        ["thr_live", makeThreadResponse({ id: "thr_live", status: "idle" })],
      ]),
    });
    disposers.push(fake);
    const dry = JSON.parse((await cli(["prune-archived", "--dry-run", "--json"])).stdout);
    expect(dry.archived).toBe(1);
    expect(dry.deleted).toBe(0);
    expect(deleted).toHaveLength(0);
    const applied = JSON.parse((await cli(["prune-archived", "--yes", "--json"])).stdout);
    expect(applied.deleted).toBe(1);
    expect(deleted).toEqual(["q_dead"]);
    const filtered = JSON.parse((await cli(["prune-archived", "--holder", "plugin:priority-limits", "--dry-run", "--json"])).stdout);
    expect(filtered.archived).toBe(0);
  });

  it("CLI status/mode/set/explain/next respond", async () => {
    const { fake, cli } = await boot();
    disposers.push(fake);
    const status = await cli(["status", "--json"]);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ config: { globalLimit: 1 } });
    const mode = await cli(["mode", "shadow"]);
    expect(mode.stdout).toContain("shadow");
    const set = await cli(["set", "thread", "thr_me", "P0"]);
    expect(set.stdout).toContain("P0");
    const def = await cli(["default", "P2"]);
    expect(def.stdout).toContain("P2");
    const after = await cli(["status", "--json"]);
    expect(JSON.parse(after.stdout)).toMatchObject({ config: { defaultPriority: 2 } });
    const next = await cli(["next", "--limit", "3", "--json"]);
    expect(next.exitCode).toBe(0);
    expect(Array.isArray(JSON.parse(next.stdout))).toBe(true);
  });
});
