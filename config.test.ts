import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIGURATION,
  configurationSchema,
  loadConfiguration,
  parsePriorityArg,
  resolveHostLimit,
  type Configuration,
} from "./config.js";

const cfg = (overrides: Partial<Configuration> = {}): Configuration => ({
  ...DEFAULT_CONFIGURATION,
  ...overrides,
});

describe("config", () => {
  it("accepts a valid v1 config", () => {
    const parsed = configurationSchema.safeParse(cfg());
    expect(parsed.success).toBe(true);
  });

  it("rejects invalid priorities, limits and ids", () => {
    expect(configurationSchema.safeParse(cfg({ defaultPriority: 10 })).success).toBe(false);
    expect(configurationSchema.safeParse(cfg({ globalLimit: 10001 })).success).toBe(false);
    expect(
      configurationSchema.safeParse(
        cfg({ rules: [{ id: "bad id!", enabled: true, priority: 1, label: "x", match: {} }] }),
      ).success,
    ).toBe(false);
  });

  it("rejects duplicate host overrides and invalid regex", () => {
    expect(
      configurationSchema.safeParse(
        cfg({ hostOverrides: [{ hostId: "a", limit: 1 }, { hostId: "a", limit: 2 }] }),
      ).success,
    ).toBe(false);
    expect(
      configurationSchema.safeParse(
        cfg({ rules: [{ id: "r1", enabled: true, priority: 1, label: "x", match: { titlePattern: "[" } }] }),
      ).success,
    ).toBe(false);
  });

  it("migrates builtin-shaped v0 config", () => {
    const loaded = loadConfiguration({ globalLimit: 26, hostOverrides: [{ hostId: "h1", limit: 12 }] });
    expect(loaded.version).toBe(1);
    expect(loaded.globalLimit).toBe(26);
    expect(loaded.hostOverrides).toEqual([{ hostId: "h1", limit: 12 }]);
    expect(loaded.enabled).toBe(false);
    expect(loaded.mode).toBe("shadow");
  });

  it("falls back to defaults for garbage", () => {
    expect(loadConfiguration({ unknown: true }).globalLimit).toBeNull();
  });

  it("parses P<n> and bare numbers", () => {
    expect(parsePriorityArg("P0")).toBe(0);
    expect(parsePriorityArg("p3")).toBe(3);
    expect(parsePriorityArg("9")).toBe(9);
    expect(parsePriorityArg("10")).toBeNull();
    expect(parsePriorityArg("nope")).toBeNull();
  });

  it("resolves host limits with override and auto", () => {
    expect(resolveHostLimit(cfg(), "h1", 4)).toBe(4);
    expect(resolveHostLimit(cfg(), "h1", null)).toBe(1);
    expect(resolveHostLimit(cfg({ hostOverrides: [{ hostId: "h1", limit: 12 }] }), "h1", 4)).toBe(12);
  });
});
