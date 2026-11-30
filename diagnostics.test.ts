import { describe, expect, it } from "vitest";
import { computeSaturation, groupByThread, isArchived, planPrune, type QueueRowLike } from "./diagnostics.js";

const row = (id: string, threadId: string, pluginId: string | null = "priority-limits", createdAt = 1000): QueueRowLike => ({
  id, threadId, createdAt, pluginId, reason: null,
});

describe("computeSaturation", () => {
  it("reports over-subscription and how many slots must free", () => {
    const result = computeSaturation({
      running: 12, limit: 11, queuedThreads: 44, queuedMessages: 91, errorThreads: 5, hostName: "contabo-vps",
    });
    expect(result.overSubscribed).toBe(true);
    expect(result.free).toBe(0);
    expect(result.banner).toContain("12/11");
    expect(result.banner).toContain("2 слота");
  });

  it("reports a full but not over-subscribed host", () => {
    const result = computeSaturation({
      running: 11, limit: 11, queuedThreads: 2, queuedMessages: 2, errorThreads: 0, hostName: "contabo-vps",
    });
    expect(result.overSubscribed).toBe(false);
    expect(result.banner).toContain("Все 11 слотов заняты");
  });

  it("falls back to the error banner when slots are free", () => {
    const result = computeSaturation({
      running: 3, limit: 11, queuedThreads: 1, queuedMessages: 1, errorThreads: 5, hostName: null,
    });
    expect(result.banner).toContain("5 тредов в ошибке");
  });

  it("keeps unlimited limits honest", () => {
    const result = computeSaturation({
      running: 3, limit: null, queuedThreads: 0, queuedMessages: 0, errorThreads: 0, hostName: null,
    });
    expect(result.free).toBe(9999);
    expect(result.banner).toBeNull();
  });
});

describe("groupByThread", () => {
  it("counts messages and keeps the oldest timestamp", () => {
    const groups = groupByThread([
      row("q1", "t1", null, 2000),
      row("q2", "t2", null, 3000),
      row("q3", "t1", null, 1000),
      row("q4", "t1", null, 4000),
    ]);
    expect(groups.map((group) => [group.threadId, group.messages])).toEqual([["t1", 3], ["t2", 1]]);
    expect(groups[0]!.firstCreatedAt).toBe(1000);
  });
});

describe("prune planning", () => {
  it("archived detection covers deleted, archivedAt and missing threads", () => {
    expect(isArchived({ id: "t", status: "idle", archivedAt: 123 })).toBe(true);
    expect(isArchived({ id: "t", status: "deleted" })).toBe(true);
    expect(isArchived(null)).toBe(true);
    expect(isArchived({ id: "t", status: "idle", archivedAt: null })).toBe(false);
  });

  it("selects only archived rows and honours the holder filter", () => {
    const rows = [
      row("q1", "dead", "plugin:concurrency-limit"),
      row("q2", "live", "plugin:concurrency-limit"),
      row("q3", "own-dead", "plugin:priority-limits"),
    ];
    const threads = new Map([
      ["dead", { id: "dead", status: "idle", archivedAt: 1 }],
      ["live", { id: "live", status: "idle", archivedAt: null }],
      ["own-dead", { id: "own-dead", status: "idle", archivedAt: 2 }],
    ]);
    const all = planPrune(rows, threads, null);
    expect(all.archived.map((entry) => entry.id)).toEqual(["q1", "q3"]);
    const filtered = planPrune(rows, threads, "plugin:concurrency-limit");
    expect(filtered.archived.map((entry) => entry.id)).toEqual(["q1"]);
    expect(filtered.kept).toHaveLength(2);
    const bare = planPrune(rows, threads, "concurrency-limit");
    expect(bare.archived.map((entry) => entry.id)).toEqual(["q1"]);
  });
});
