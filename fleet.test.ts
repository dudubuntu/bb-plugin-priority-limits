import { describe, expect, it } from "vitest";
import {
  TELEMETRY_STALE_MS,
  fleetWeightsSchema,
  isStale,
  parseClass,
  parseTelemetry,
  place,
  pushHistory,
  type FleetHostState,
  type FleetState,
  type HostTelemetry,
} from "./fleet.js";

const NOW = 1_800_000_000_000;

function sample(overrides: Partial<HostTelemetry> = {}): HostTelemetry {
  return {
    hostId: "h",
    at: NOW,
    load1: 0.5,
    nproc: 8,
    memTotalMb: 7800,
    memAvailableMb: 5000,
    diskFreeGb: 180,
    diskTotalGb: 211,
    chromeCount: 0,
    ...overrides,
  };
}

function host(overrides: Partial<FleetHostState> & { id: string }): FleetHostState {
  return {
    name: overrides.id,
    status: "connected",
    labels: [],
    assets: [],
    drain: false,
    maxBrowsers: 2,
    ramPerAgentMb: 600,
    limit: 8,
    running: 0,
    telemetry: sample({ hostId: overrides.id }),
    providers: null,
    projectSource: true,
    errorRate24h: null,
    ...overrides,
  };
}

function state(hosts: FleetHostState[], overrides: Partial<FleetState> = {}): FleetState {
  return {
    hosts,
    projectHome: null,
    projectPortable: false,
    projectHasRemote: false,
    weights: fleetWeightsSchema.parse({}),
    lastChoice: null,
    now: NOW,
    ...overrides,
  };
}

const vps = (over: Partial<FleetHostState> = {}) => host({ id: "vps", labels: ["prod", "home"], limit: 4, ...over });
const lenovo = (over: Partial<FleetHostState> = {}) => host({ id: "lenovo", labels: ["worker"], limit: 4, ...over });
const mac = (over: Partial<FleetHostState> = {}) => host({ id: "mac", labels: ["personal"], limit: 6, ...over });

describe("parseClass", () => {
  it("normalizes the documented classes", () => {
    expect(parseClass("bound:prod")).toMatchObject({ kind: "bound-prod" });
    expect(parseClass("bound:asset:tg:vps.session")).toMatchObject({ kind: "bound-asset", asset: "tg:vps.session" });
    expect(parseClass("portable:code")).toMatchObject({ kind: "portable-code" });
    expect(parseClass("portable:think")).toMatchObject({ kind: "portable-think" });
    expect(parseClass("heavy")).toMatchObject({ kind: "heavy" });
  });

  it("treats anything else as unknown", () => {
    expect(parseClass("weird").kind).toBe("unknown");
    expect(parseClass(null).kind).toBe("unknown");
  });
});

describe("parseTelemetry", () => {
  const full = [
    "Welcome to Ubuntu!",
    "FLEET_LOAD 0.42",
    "FLEET_NPROC 8",
    "MemTotal:        7800000 kB",
    "MemAvailable:    5900000 kB",
    "FLEET_DISK /dev/sda3 197807368 12345 183000000 6% /",
    "FLEET_CHROME 7",
    "FLEET_NOW 1800000000",
    "FLEET_END",
  ].join("\r\n");

  it("parses load, cpu, memory, disk and chrome from noisy output", () => {
    expect(parseTelemetry(full, "lenovo", NOW)).toEqual({
      hostId: "lenovo",
      at: NOW,
      load1: 0.42,
      nproc: 8,
      memTotalMb: Math.round(7800000 / 1024),
      memAvailableMb: Math.round(5900000 / 1024),
      diskFreeGb: Math.round((183000000 / 1024 / 1024) * 10) / 10,
      diskTotalGb: Math.round((197807368 / 1024 / 1024) * 10) / 10,
      chromeCount: 7,
    });
  });

  it("reads an empty chrome count as zero", () => {
    const raw = full.replace("FLEET_CHROME 7", "FLEET_CHROME ");
    expect(parseTelemetry(raw, "h", NOW)?.chromeCount).toBe(0);
  });

  it("parses marker memory lines from a macOS-style probe", () => {
    const raw = [
      "FLEET_LOAD 1.5",
      "FLEET_NPROC 10",
      "FLEET_MEMTOTAL 16777216",
      "FLEET_MEMAVAIL 8388608",
      "FLEET_DISK /dev/disk1 100000000 1 50000000 50% /",
      "FLEET_CHROME ",
      "FLEET_END",
    ].join("\n");
    expect(parseTelemetry(raw, "mac", NOW)).toMatchObject({
      load1: 1.5,
      nproc: 10,
      memTotalMb: 16384,
      memAvailableMb: 8192,
      chromeCount: 0,
    });
  });

  it("returns null when the disk line is missing", () => {
    const raw = full.replace(/FLEET_DISK[^\r\n]*/, "");
    expect(parseTelemetry(raw, "h", NOW)).toBeNull();
  });

  it("returns null on a half sample without memory numbers", () => {
    const raw = full.replace("MemAvailable:    5900000 kB", "");
    expect(parseTelemetry(raw, "h", NOW)).toBeNull();
  });

  it("ignores the echoed command and reads the executed values", () => {
    const raw = [
      'echo "FLEET_LOAD $LOAD"',
      'echo "FLEET_NPROC $NPROC"',
      'echo "FLEET_DISK $(df -Pk / | tail -1)"',
      'echo "FLEET_CHROME $CHROME"',
      "echo FLEET_END",
      "FLEET_LOAD 0.42",
      "FLEET_NPROC 8",
      "MemTotal:        7800000 kB",
      "MemAvailable:    5900000 kB",
      "FLEET_DISK /dev/sda3 197807368 12345 183000000 6% /",
      "FLEET_CHROME 7",
      "FLEET_END",
    ].join("\n");
    expect(parseTelemetry(raw, "h", NOW)).toMatchObject({ load1: 0.42, nproc: 8, chromeCount: 7 });
  });

  it("returns null when a number is garbage", () => {
    expect(parseTelemetry(full.replace("FLEET_LOAD 0.42", "FLEET_LOAD nope"), "h", NOW)).toBeNull();
    expect(parseTelemetry(full.replace("FLEET_NPROC 8", "FLEET_NPROC 0"), "h", NOW)).toBeNull();
  });
});

describe("isStale", () => {
  it("treats a missing sample as stale", () => {
    expect(isStale(null, NOW)).toBe(true);
  });

  it("is fresh up to the threshold and stale after it", () => {
    expect(isStale(sample({ at: NOW - TELEMETRY_STALE_MS }), NOW)).toBe(false);
    expect(isStale(sample({ at: NOW - TELEMETRY_STALE_MS - 1 }), NOW)).toBe(true);
  });
});

describe("pushHistory", () => {
  it("keeps the newest 60 points", () => {
    let history: HostTelemetry[] = [];
    for (let index = 0; index < 75; index += 1) history = pushHistory(history, sample({ at: index }));
    expect(history).toHaveLength(60);
    expect(history[0]!.at).toBe(15);
    expect(history.at(-1)!.at).toBe(74);
  });
});

describe("place", () => {
  it("returns an explicit machine even when it is drained or stale", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: "lenovo" },
      state([vps(), lenovo({ drain: true, telemetry: null })]),
    );
    expect(result.hostId).toBe("lenovo");
    expect(result.reason).toContain("explicit");
  });

  it("pins bound:prod to a machine labelled prod", () => {
    const result = place(
      { projectId: null, cls: "bound:prod", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo()]),
    );
    expect(result.hostId).toBe("vps");
  });

  it("routes bound:asset to the machine holding the asset", () => {
    const result = place(
      { projectId: null, cls: "bound:asset:tg:vps.session", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo({ assets: ["tg:vps.session"] })]),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("honours a needed asset from needs even for another class", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: ["browser:gmail"], explicitMachine: null },
      state([vps(), lenovo({ assets: ["browser:gmail"] })]),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("drops a machine with stale telemetry", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ telemetry: sample({ hostId: "vps", at: NOW - TELEMETRY_STALE_MS - 1 }) }), lenovo()]),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("drops a drained machine", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ drain: true }), lenovo()]),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("drops a machine without the requested provider", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: "opencode-go2", parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ providers: ["claude-code"] }), lenovo({ providers: ["opencode-go2"] })]),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("keeps unknown providers when the machine was not probed", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: "opencode-go2", parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ providers: null })]),
    );
    expect(result.hostId).toBe("vps");
  });

  it("requires a project source for portable:code", () => {
    const result = place(
      { projectId: "proj_a", cls: "portable:code", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo({ projectSource: false })]),
    );
    expect(result.hostId).toBe("vps");
    expect(result.scores.find((row) => row.hostId === "lenovo")?.eliminated).toContain("source");
  });

  it("allows a clone target for portable:code when the project is portable with a remote", () => {
    const result = place(
      { projectId: "proj_a", cls: "portable:code", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo({ projectSource: false })], { projectPortable: true, projectHasRemote: true, projectHome: "vps" }),
    );
    // Both are eligible now; Lenovo wins on free slots (4/4 vs 10/10 is a tie, so home affinity picks VPS).
    expect(result.hostId).toBe("vps");
    expect(result.scores.find((row) => row.hostId === "lenovo")?.eliminated).toBe("lower score");
  });

  it("drops a machine short on RAM", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ telemetry: sample({ hostId: "vps", memAvailableMb: 300 }) }), lenovo()]),
    );
    expect(result.hostId).toBe("lenovo");
    expect(result.scores.find((row) => row.hostId === "vps")?.eliminated).toBe("low RAM");
  });

  it("drops a machine short on disk", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ telemetry: sample({ hostId: "vps", diskFreeGb: 4 }) }), lenovo()]),
    );
    expect(result.hostId).toBe("lenovo");
    expect(result.scores.find((row) => row.hostId === "vps")?.eliminated).toBe("low disk");
  });

  it("prefers a machine with free admission slots over a full one", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ limit: 4, running: 4 }), lenovo({ limit: 4, running: 0 })], { projectHome: null }),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("breaks a tie round-robin from the last choice", () => {
    const twinA = host({ id: "a" });
    const twinB = host({ id: "b" });
    expect(place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([twinA, twinB], { projectHome: null, lastChoice: null }),
    ).hostId).toBe("a");
    expect(place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([twinA, twinB], { projectHome: null, lastChoice: "a" }),
    ).hostId).toBe("b");
    expect(place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([twinA, twinB], { projectHome: null, lastChoice: "b" }),
    ).hostId).toBe("a");
  });

  it("sends an unknown class home", () => {
    const result = place(
      { projectId: "proj_a", cls: "mystery", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo()], { projectHome: "vps" }),
    );
    expect(result.hostId).toBe("vps");
    expect(result.fallback).toBe(true);
    expect(result.reason).toContain("unknown class");
  });

  it("prefers the parent's machine on affinity", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: "lenovo", needs: [], explicitMachine: null },
      state([vps(), lenovo()], { projectHome: null }),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("prefers the project home on affinity", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps(), lenovo()], { projectHome: "lenovo" }),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("drops a machine whose browser slots are full for heavy work", () => {
    const result = host({ id: "lenovo" });
    const resultPlace = place(
      { projectId: null, cls: "heavy", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ maxBrowsers: 4, telemetry: sample({ hostId: "vps", chromeCount: 4 }) }), result], { projectHome: null }),
    );
    expect(resultPlace.hostId).toBe("lenovo");
    expect(resultPlace.scores.find((row) => row.hostId === "vps")?.eliminated).toBe("no browser slot");
  });

  it("penalizes a machine with a high error rate", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ errorRate24h: 0.5 }), lenovo()], { projectHome: null }),
    );
    expect(result.hostId).toBe("lenovo");
  });

  it("works with four machines and never picks a drained one", () => {
    const four = [
      vps(),
      lenovo(),
      mac(),
      host({ id: "mini", labels: ["worker"] }),
    ];
    for (let index = 0; index < 8; index += 1) {
      const result = place(
        { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
        state(four, { projectHome: null, lastChoice: index === 0 ? null : `h${index}` }),
      );
      expect(result.hostId).not.toBe("");
      expect([...four].find((entry) => entry.id === result.hostId)?.drain).toBe(false);
    }
    expect(place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state(four, { projectHome: null }),
    ).hostId).toBe("vps");
  });

  it("falls back to the project home when no machine passes the filter", () => {
    const result = place(
      { projectId: null, cls: "bound:prod", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ status: "disconnected" }), lenovo()], { projectHome: "lenovo" }),
    );
    expect(result.hostId).toBe("lenovo");
    expect(result.fallback).toBe(true);
  });

  const request = (cls: string, over: Partial<Parameters<typeof place>[0]> = {}) => ({
    projectId: null,
    cls,
    provider: null,
    parentHostId: null,
    needs: [],
    explicitMachine: null,
    ...over,
  });

  it("never falls back to a machine that is neither prod-labelled nor the project home", () => {
    // The only fresh machine is a worker; prod work must not leak onto it even
    // when the home is drained and therefore unavailable.
    const result = place(request("bound:prod"), state([vps({ labels: [], drain: true }), lenovo()], { projectHome: "vps" }));
    expect(result.hostId).toBe("");
    expect(result.fallback).toBe(true);
    expect(result.reason).toContain("no usable machine");
  });

  it("keeps prod on the project home even without a prod label and with stale telemetry", () => {
    const result = place(
      request("bound:prod"),
      state([vps({ labels: [], telemetry: sample({ hostId: "vps", at: NOW - TELEMETRY_STALE_MS - 1 }) }), lenovo()], { projectHome: "vps" }),
    );
    expect(result.hostId).toBe("vps");
    expect(result.fallback).toBe(true);
  });

  it("only falls back to a machine that holds the bound asset", () => {
    const result = place(
      request("bound:asset:tg:vps.session"),
      state(
        [vps({ assets: ["tg:vps.session"], telemetry: sample({ hostId: "vps", at: NOW - TELEMETRY_STALE_MS - 1 }) }), lenovo()],
        { projectHome: "lenovo" },
      ),
    );
    expect(result.hostId).toBe("vps");
  });

  it("does not relax a drain for a bound asset", () => {
    const result = place(
      request("bound:asset:tg:vps.session"),
      state([vps({ assets: ["tg:vps.session"], drain: true }), lenovo()], { projectHome: "lenovo" }),
    );
    expect(result.hostId).toBe("");
  });

  it("does not fall back to a machine without the project source", () => {
    const result = place(
      request("portable:think"),
      state([vps({ projectSource: false }), lenovo({ projectSource: false })], { projectHome: "vps", projectHasRemote: false }),
    );
    expect(result.hostId).toBe("");
  });

  it("returns no machine when the home is drained and nothing else is usable", () => {
    const result = place(
      { projectId: null, cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null },
      state([vps({ drain: true }), lenovo({ status: "disconnected" })], { projectHome: "vps" }),
    );
    expect(result.hostId).toBe("");
    expect(result.fallback).toBe(true);
    expect(result.reason).toContain("no usable machine");
  });
});
