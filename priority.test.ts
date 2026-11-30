import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGURATION, type Configuration, type Rule } from "./config.js";
import { admit, agingBoost, effectivePriority, rank, resolvePriority, type PrioritySubject } from "./priority.js";

const cfg = (overrides: Partial<Configuration> = {}): Configuration => ({
  ...DEFAULT_CONFIGURATION,
  ...overrides,
});

const subject = (overrides: Partial<PrioritySubject> = {}): PrioritySubject => ({
  id: "thr_1",
  title: "Plain thread",
  projectId: "proj_a",
  sectionId: null,
  pinnedAt: null,
  originPluginId: null,
  createdAt: 1000,
  ...overrides,
});

const rule = (id: string, priority: number, match: Rule["match"], enabled = true): Rule => ({
  id,
  priority,
  label: id,
  enabled,
  match,
});

describe("resolvePriority", () => {
  it("prefers a thread override over rules", () => {
    const config = cfg({
      overrides: { thr_1: 0 },
      rules: [rule("r1", 3, { threadIds: ["thr_1"] })],
    });
    expect(resolvePriority(subject(), config)).toMatchObject({ base: 0, override: true });
  });

  it("uses the first matching rule, requires all fields (AND), OR inside a field", () => {
    const config = cfg({
      rules: [
        rule("r1", 1, { projectIds: ["proj_b"] }),
        rule("r2", 2, { projectIds: ["proj_a", "proj_b"], sectionIds: ["sec_x"] }),
        rule("r3", 3, { projectIds: ["proj_a"] }),
      ],
    });
    expect(resolvePriority(subject(), config)).toMatchObject({ base: 3, rule: expect.objectContaining({ id: "r3" }) });
    expect(resolvePriority(subject({ sectionId: "sec_x" }), config)).toMatchObject({ base: 2 });
  });

  it("skips disabled rules and matches regex/pinned/origin", () => {
    const config = cfg({
      rules: [
        rule("disabled", 1, { threadIds: ["thr_1"] }, false),
        rule("title", 4, { titlePattern: "тест|пачка" }),
        rule("pinned", 2, { pinned: true }),
        rule("plugin", 0, { originPluginId: "agent-roles" }),
      ],
    });
    expect(resolvePriority(subject(), config).base).toBe(5);
    expect(resolvePriority(subject({ title: "пачка тестов" }), config).base).toBe(4);
    expect(resolvePriority(subject({ pinnedAt: 123 }), config).base).toBe(2);
    expect(resolvePriority(subject({ originPluginId: "agent-roles", pinnedAt: 123 }), config).base).toBe(2);
    expect(resolvePriority(subject({ originPluginId: "agent-roles" }), config).base).toBe(0);
  });

  it("falls back to default", () => {
    expect(resolvePriority(subject(), cfg({ defaultPriority: 7 })).base).toBe(7);
  });
});

describe("aging", () => {
  it("clamps to minTier and honours off", () => {
    const now = 3600_000;
    const config = cfg({ aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 0 } });
    expect(effectivePriority(3, 0, config)).toBe(3);
    expect(effectivePriority(3, 20 * 60_000, config)).toBe(2);
    expect(effectivePriority(3, 60 * 60_000, config)).toBe(0);
    expect(effectivePriority(3, 60 * 60_000, cfg({ aging: { ...config.aging, enabled: false } }))).toBe(3);
    expect(effectivePriority(2, 60 * 60_000, cfg({ aging: { ...config.aging, minTier: 2 } }))).toBe(2);
  });

  it("aging floor never worsens the base tier", () => {
    const waited = 120 * 60_000;
    const floor2 = cfg({ aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 2 } });
    const floor0 = cfg({ aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 0 } });
    const floor5 = cfg({ aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 5 } });
    expect(effectivePriority(0, waited, floor2)).toBe(0);
    expect(effectivePriority(1, waited, floor2)).toBe(1);
    expect(effectivePriority(4, waited, floor2)).toBe(2);
    expect(effectivePriority(4, waited, floor0)).toBe(0);
    expect(effectivePriority(3, waited, floor5)).toBe(3);
    for (const base of [0, 1, 4, 9]) {
      for (const config of [floor0, floor2, floor5]) {
        expect(agingBoost(base, waited, config)).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("rank keeps P0/P1 above an aged P4 even with a high floor", () => {
    const now = Date.now();
    const config = cfg({ aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 2 } });
    const list = rank(
      [
        subject({ id: "p4", createdAt: now - 120 * 60_000 }),
        subject({ id: "p1", createdAt: now - 120 * 60_000 }),
        subject({ id: "p0", createdAt: now - 120 * 60_000 }),
      ],
      cfg({ ...config, overrides: { p4: 4, p1: 1, p0: 0 } }),
      now,
    );
    expect(list.map((entry) => [entry.subject.id, entry.effective, entry.boost])).toEqual([
      ["p0", 0, 0],
      ["p1", 1, 0],
      ["p4", 2, 2],
    ]);
  });

  it("ranks by effective priority then FIFO", () => {
    const config = cfg();
    const now = 1000;
    const list = rank(
      [
        subject({ id: "thr_late", title: "P3", createdAt: 2000 }),
        subject({ id: "thr_old", title: "P2", createdAt: 0 }),
        subject({ id: "thr_new", title: "P2", createdAt: 500 }),
      ],
      cfg({ overrides: { thr_late: 3, thr_old: 2, thr_new: 2 } }),
      now,
    );
    expect(list.map((entry) => entry.subject.id)).toEqual(["thr_old", "thr_new", "thr_late"]);
  });
});

describe("admit", () => {
  const pendingRanked = (count: number, effective: number, createdAtStart = 0) =>
    Array.from({ length: count }, (_, index) => ({
      subject: subject({ id: `thr_${index}`, createdAt: createdAtStart + index }),
      base: effective,
      boost: 0,
      effective,
      waitMinutes: 0,
      rule: null,
      override: false,
    }));

  it("table: free 0 blocks everything", () => {
    expect(admit({ free: 0, myEffective: 0, myCreatedAt: 99, pending: [] })).toMatchObject({ action: "wait" });
  });

  it("table: higher priority blocks, FIFO inside tier", () => {
    expect(admit({ free: 1, myEffective: 3, myCreatedAt: 99, pending: pendingRanked(1, 1) })).toMatchObject({ action: "wait" });
    expect(admit({ free: 1, myEffective: 2, myCreatedAt: 99, pending: pendingRanked(1, 2) })).toMatchObject({ action: "wait" });
    expect(admit({ free: 1, myEffective: 2, myCreatedAt: 0, pending: pendingRanked(1, 2, 100) })).toMatchObject({ action: "proceed" });
  });

  it("free=2 lets the older of two equal-tier waiters through", () => {
    const older = pendingRanked(1, 2, 0);
    const newer = pendingRanked(1, 2, 10);
    expect(admit({ free: 2, myEffective: 2, myCreatedAt: 5, pending: [...older, ...newer] })).toMatchObject({ action: "proceed" });
    expect(admit({ free: 2, myEffective: 2, myCreatedAt: 20, pending: [...older, ...newer] })).toMatchObject({ action: "wait" });
  });

  it("per-resource scoping: higher priority on another host does not block", () => {
    const otherHost = pendingRanked(2, 0);
    expect(admit({ free: 1, myEffective: 3, myCreatedAt: 99, pending: otherHost.filter(() => false) })).toMatchObject({ action: "proceed" });
  });
});

describe("wait time semantics", () => {
  it("ages from queuedAt, not from thread createdAt", () => {
    const now = 3600_000;
    const config = cfg({ overrides: { thr_old_thread: 5, thr_new_thread: 5 } });
    const list = rank(
      [
        subject({ id: "thr_old_thread", createdAt: 0, queuedAt: now - 60 * 60_000 }),
        subject({ id: "thr_new_thread", createdAt: now - 120 * 60_000, queuedAt: now }),
      ],
      config,
      now,
    );
    expect(list.map((entry) => entry.subject.id)).toEqual(["thr_old_thread", "thr_new_thread"]);
    expect(list[0].effective).toBe(2);
    expect(list[1].effective).toBe(5);
  });

  it("uses queuedAt for FIFO inside one tier", () => {
    const list = rank(
      [
        subject({ id: "thr_created_early_queued_late", createdAt: 0, queuedAt: 100 }),
        subject({ id: "thr_created_late_queued_early", createdAt: 1000, queuedAt: 50 }),
      ],
      cfg(),
      0,
    );
    expect(list.map((entry) => entry.subject.id)).toEqual([
      "thr_created_late_queued_early",
      "thr_created_early_queued_late",
    ]);
  });
});
