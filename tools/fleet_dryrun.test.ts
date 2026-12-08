/**
 * Dry-run of `place()` on ten synthetic requests (W1.4 evidence).
 * Run from the repository root:
 *   npx vitest run tools/fleet_dryrun.test.ts --reporter verbose
 */
import { expect, it } from "vitest";
import { fleetWeightsSchema, place, type FleetHostState, type FleetState, type HostTelemetry } from "../fleet.js";

const NOW = Date.now();

function sample(overrides: Partial<HostTelemetry> = {}): HostTelemetry {
  return {
    hostId: "h", at: NOW, load1: 0.5, nproc: 8, memTotalMb: 7800, memAvailableMb: 5000,
    diskFreeGb: 180, diskTotalGb: 211, chromeCount: 0, ...overrides,
  };
}

function host(overrides: Partial<FleetHostState> & { id: string }): FleetHostState {
  return {
    name: overrides.id, status: "connected", labels: [], assets: [], drain: false,
    maxBrowsers: 2, ramPerAgentMb: 600, limit: 4, running: 0,
    telemetry: sample({ hostId: overrides.id }), providers: null,
    projectSource: true, errorRate24h: null, ...overrides,
  };
}

const vps = host({ id: "host_vps", name: "contabo-vps", labels: ["prod", "home"], assets: ["tg:vps.session"], limit: 10, telemetry: sample({ hostId: "host_vps", load1: 15, nproc: 12, memAvailableMb: 8000, diskFreeGb: 14.6 }) });
const lenovo = host({ id: "host_lenovo", name: "agentbox - Lenovo", labels: ["worker", "browser"], limit: 4, telemetry: sample({ hostId: "host_lenovo", load1: 0.1, nproc: 8, memAvailableMb: 5744, diskFreeGb: 186 }) });
const mac = host({ id: "host_mac", name: "MacBook Neo", labels: ["personal"], drain: true, limit: 6, telemetry: sample({ hostId: "host_mac", load1: 1, nproc: 10, memAvailableMb: 9000 }) });
const mini = host({ id: "host_mini", name: "mini-pc", labels: ["worker"], limit: 4, telemetry: sample({ hostId: "host_mini", load1: 1, nproc: 4, memAvailableMb: 3000, diskFreeGb: 80 }) });

function state(overrides: Partial<FleetState> = {}): FleetState {
  return {
    hosts: [vps, lenovo, mac, mini], projectHome: "host_vps", projectPortable: false,
    projectHasRemote: true, weights: fleetWeightsSchema.parse({}), lastChoice: null, now: NOW, ...overrides,
  };
}

const cases: { name: string; request: Parameters<typeof place>[0]; state?: Partial<FleetState> }[] = [
  { name: "1 prod-bound goes to the prod machine", request: { projectId: "p", cls: "bound:prod", provider: null, parentHostId: null, needs: [], explicitMachine: null } },
  { name: "2 asset-bound goes where the asset lives", request: { projectId: "p", cls: "bound:asset:tg:vps.session", provider: null, parentHostId: null, needs: [], explicitMachine: null } },
  { name: "3 stale telemetry is skipped", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [host({ id: "host_a", telemetry: sample({ hostId: "host_a", at: NOW - 600_000 }) }), lenovo], projectHome: null } },
  { name: "4 drained machine is skipped", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { projectHome: null } },
  { name: "5 provider missing on one machine", request: { projectId: "p", cls: "portable:think", provider: "opencode-go2", parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [{ ...vps, providers: ["claude-code"] }, { ...lenovo, providers: ["opencode-go2"] }], projectHome: null } },
  { name: "6 no source and not portable", request: { projectId: "p", cls: "portable:code", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [vps, { ...lenovo, projectSource: false }], projectHome: "host_vps" } },
  { name: "7 low RAM machine is skipped", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [{ ...vps, telemetry: sample({ hostId: "host_vps", memAvailableMb: 250 }) }, lenovo], projectHome: null } },
  { name: "8 low disk machine is skipped", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [{ ...vps, telemetry: sample({ hostId: "host_vps", diskFreeGb: 3 }) }, lenovo], projectHome: null } },
  { name: "9 full slot loses to a free one", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [{ ...vps, limit: 4, running: 4 }, lenovo], projectHome: null } },
  { name: "10 tie rotates round-robin", request: { projectId: "p", cls: "portable:think", provider: null, parentHostId: null, needs: [], explicitMachine: null }, state: { hosts: [host({ id: "host_a" }), host({ id: "host_b" })], projectHome: null, lastChoice: "host_a" } },
];

it("prints ten synthetic placements", () => {
  const rows = cases.map((entry) => {
    const result = place(entry.request, state(entry.state));
    return {
      case: entry.name,
      host: result.hostId || null,
      fallback: result.fallback,
      reason: result.reason,
      eliminated: result.scores.filter((row) => row.eliminated !== null).map((row) => `${row.hostId}: ${row.eliminated}`),
    };
  });
  for (const row of rows) console.log(JSON.stringify(row));
  expect(rows).toHaveLength(10);
  expect(rows.every((row) => row.host !== null)).toBe(true);
});
