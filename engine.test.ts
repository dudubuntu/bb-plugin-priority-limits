import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGURATION, type Configuration } from "./config.js";
import {
  capacity,
  createReservationStore,
  decide,
  isOwnWait,
  isStartable,
  shadowLine,
  type QueuedEntry,
  type SubjectWithHost,
} from "./engine.js";

const cfg = (overrides: Partial<Configuration> = {}): Configuration => ({
  ...DEFAULT_CONFIGURATION,
  ...overrides,
});

const subject = (overrides: Partial<SubjectWithHost> = {}): SubjectWithHost => ({
  id: "thr_1",
  title: "Thread 1",
  createdAt: 0,
  hostId: "host_a",
  status: "pending",
  ...overrides,
});

const queued = (threadId: string, createdAt: number, pluginId = "priority-limits"): QueuedEntry => ({
  id: `q_${threadId}`,
  threadId,
  createdAt,
  waitingOn: { kind: "plugin", pluginId, reason: "waiting" },
});

describe("isStartable / isOwnWait", () => {
  it("rejects archived and deleted threads", () => {
    expect(isStartable(subject())).toBe(true);
    expect(isStartable(subject({ archivedAt: 123 }))).toBe(false);
    expect(isStartable(subject({ deletedAt: 123 }))).toBe(false);
    expect(isStartable(undefined)).toBe(false);
  });

  it("recognises only own plugin waits", () => {
    expect(isOwnWait(queued("thr_2", 0))).toBe(true);
    expect(isOwnWait(queued("thr_2", 0, "concurrency-limit"))).toBe(false);
    expect(isOwnWait({ ...queued("thr_2", 0), waitingOn: { kind: "time" } })).toBe(false);
  });
});

describe("reservation store", () => {
  it("expires TTL, releases on running, and supports explicit release", () => {
    const store = createReservationStore(1000);
    store.grant("thr_1", 0);
    expect(store.stillPending([], 0)).toBe(1);
    expect(store.stillPending([{ id: "thr_1", hostId: "host_a" }], 0)).toBe(0);
    store.grant("thr_2", 0);
    expect(store.stillPending([], 1001)).toBe(0);
    store.grant("thr_3", 2000);
    store.release("thr_3");
    expect(store.stillPending([], 2000)).toBe(0);
  });
});

describe("capacity", () => {
  it("global limit applies across hosts; host limit applies locally", () => {
    const running = [
      { id: "a", hostId: "host_a" },
      { id: "b", hostId: "host_b" },
    ];
    const result = capacity({
      config: cfg({ globalLimit: 3 }),
      hostId: "host_a",
      running,
      capacities: new Map([["host_a", 4]]),
      reserved: 0,
    });
    expect(result.freeGlobal).toBe(1);
    expect(result.freeHost).toBe(3);
    expect(result.free).toBe(1);
    expect(result.limitingResource).toBe("global");
  });

  it("host limit is limiting when tighter", () => {
    const result = capacity({
      config: cfg({ globalLimit: 26, hostOverrides: [{ hostId: "host_a", limit: 1 }] }),
      hostId: "host_a",
      running: [
        { id: "a", hostId: "host_a" },
        { id: "b", hostId: "host_b" },
      ],
      capacities: new Map([["host_a", 4]]),
      reserved: 0,
    });
    expect(result.freeHost).toBe(0);
    expect(result.limitingResource).toBe("host");
    expect(result.free).toBe(0);
  });

  it("reservations reduce free slots", () => {
    const result = capacity({
      config: cfg({ globalLimit: 2 }),
      hostId: "host_a",
      running: [{ id: "a", hostId: "host_a" }],
      capacities: new Map(),
      reserved: 1,
    });
    expect(result.free).toBe(-1);
  });
});

describe("decide", () => {
  const baseInput = (overrides: Partial<Parameters<typeof decide>[0]> = {}) => ({
    config: cfg({ enabled: true, mode: "enforce", globalLimit: 1 }),
    me: subject(),
    running: [] as { id: string; hostId: string | null }[],
    pending: [] as QueuedEntry[],
    threads: new Map<string, SubjectWithHost>(),
    capacities: new Map<string, number | null>(),
    reservedGrants: createReservationStore(20000),
    now: 0,
    ...overrides,
  });

  it("proceeds when no capacity pressure", () => {
    const result = decide(baseInput());
    expect(result.action).toBe("proceed");
    expect(result.base).toBe(5);
  });

  it("never produces a negative boost or worsens P0/P1 with a high floor", () => {
    const config = cfg({
      enabled: true,
      mode: "enforce",
      globalLimit: 1,
      aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 2 },
    });
    const old = Date.now() - 120 * 60_000;
    for (const [id, tier] of [["p0", 0], ["p1", 1], ["p4", 4]] as const) {
      const result = decide(baseInput({
        config: { ...config, overrides: { [id]: tier } },
        me: subject({ id, createdAt: old }),
        now: Date.now(),
      }));
      expect(result.boost).toBeGreaterThanOrEqual(0);
      expect(result.effective).toBe(Math.min(tier, 2));
    }
  });

  it("waits with a reason naming the higher tier", () => {
    const threads = new Map([
      ["thr_p0", subject({ id: "thr_p0", createdAt: -10, hostId: "host_a" })],
    ]);
    const result = decide(
      baseInput({
        threads,
        pending: [queued("thr_p0", -10)],
        config: cfg({ enabled: true, mode: "enforce", globalLimit: 1, overrides: { thr_p0: 0, thr_1: 3 } }),
      }),
    );
    expect(result.action).toBe("wait");
    expect(result.reason).toContain("P0");
    expect(result.higher).toBe(1);
    expect(result.wouldWait).toBe(true);
  });

  it("does not count archived waiters", () => {
    const threads = new Map([
      ["thr_p0", subject({ id: "thr_p0", createdAt: -10, archivedAt: 1 })],
    ]);
    const result = decide(
      baseInput({
        threads,
        pending: [queued("thr_p0", -10)],
        config: cfg({ enabled: true, mode: "enforce", globalLimit: 1, overrides: { thr_p0: 0, thr_1: 3 } }),
      }),
    );
    expect(result.higher).toBe(0);
    expect(result.action).toBe("proceed");
  });

  it("per-resource: P0 on another host does not block local P3 when host-limited", () => {
    const result = decide(
      baseInput({
        config: cfg({
          enabled: true,
          mode: "enforce",
          globalLimit: 26,
          hostOverrides: [{ hostId: "host_a", limit: 1 }],
          overrides: { thr_p0: 0, thr_1: 3 },
        }),
        running: [{ id: "running", hostId: "host_a" }],
        threads: new Map([["thr_p0", subject({ id: "thr_p0", hostId: "host_b", createdAt: -10 })]]),
        pending: [queued("thr_p0", -10)],
      }),
    );
    expect(result.higher).toBe(0);
  });

  it("shadow line contains the decision fields", () => {
    const result = decide(baseInput());
    const line = JSON.parse(shadowLine("thr_1", result, 0));
    expect(line).toMatchObject({ threadId: "thr_1", decision: "would-proceed", base: 5 });
  });
});

describe("queue-time correctness", () => {
  const baseInput = (overrides: Partial<Parameters<typeof decide>[0]> = {}) => ({
    config: cfg({ enabled: true, mode: "enforce", globalLimit: 2 }),
    me: subject({ queuedAt: 100 }),
    running: [] as { id: string; hostId: string | null }[],
    pending: [] as QueuedEntry[],
    threads: new Map<string, SubjectWithHost>(),
    capacities: new Map<string, number | null>(),
    reservedGrants: createReservationStore(20000),
    now: 100,
    ...overrides,
  });

  it("does not age a new message on an old thread", () => {
    const result = decide(
      baseInput({
        me: subject({ createdAt: 0, queuedAt: 100 + 3 * 60 * 60_000 }),
        now: 100 + 3 * 60 * 60_000,
        config: cfg({ enabled: true, mode: "enforce", globalLimit: 10 }),
      }),
    );
    expect(result.base).toBe(5);
    expect(result.boost).toBe(0);
    expect(result.effective).toBe(5);
  });

  it("counts a thread with several queued messages only once", () => {
    const threads = new Map([
      ["thr_p0", subject({ id: "thr_p0", createdAt: -10, hostId: "host_a" })],
    ]);
    const result = decide(
      baseInput({
        threads,
        pending: [queued("thr_p0", -10), queued("thr_p0", -5)],
        capacities: new Map([["host_a", 10]]),
        config: cfg({ enabled: true, mode: "enforce", globalLimit: 2, overrides: { thr_p0: 0, thr_1: 3 } }),
      }),
    );
    expect(result.higher).toBe(1);
    expect(result.action).toBe("proceed");
  });
});
