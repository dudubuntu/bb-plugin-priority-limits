import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const PROJECT = {
  id: "proj_a",
  name: "Proj A",
  gitRemoteUrl: "https://github.com/x/y.git",
  sources: [{ hostId: "host_lenovo", path: "/root/code/a", isDefault: true }],
  createdAt: 0,
  updatedAt: 0,
  kind: "standard" as const,
};

function telemetryText(hostId: string): string {
  if (hostId === "host_vps") {
    return [
      "FLEET_LOAD 8.0",
      "FLEET_NPROC 4",
      "MemTotal: 8000000 kB",
      "MemAvailable: 200000 kB",
      "FLEET_DISK /dev/x 100000000 1 50000000 90% /",
      "FLEET_CHROME 3",
      "FLEET_END",
    ].join("\n");
  }
  if (hostId === "host_mac") {
    return [
      "FLEET_LOAD 7.0",
      "FLEET_NPROC 4",
      "MemTotal: 8000000 kB",
      "MemAvailable: 5000000 kB",
      "FLEET_DISK /dev/x 100000000 1 50000000 90% /",
      "FLEET_CHROME 0",
      "FLEET_END",
    ].join("\n");
  }
  return [
    "FLEET_LOAD 0.2",
    "FLEET_NPROC 8",
    "MemTotal: 7800000 kB",
    "MemAvailable: 5500000 kB",
    "FLEET_DISK /dev/sda 200000000 1 180000000 6% /",
    "FLEET_CHROME 0",
    "FLEET_END",
  ].join("\n");
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("waitFor timed out");
}

const disposers: FakePluginHost[] = [];
afterEach(async () => {
  for (const fake of disposers.splice(0)) await fake.harness.lifecycle.dispose();
});

async function boot(options: { garbageTelemetry?: boolean; projectSourceHost?: string } = {}) {
  const spawnCalls: Record<string, unknown>[] = [];
  const cloneCalls: Record<string, unknown>[] = [];
  const closedTerminals: string[] = [];
  const startArgs: unknown[] = [];
  const inputCalls: unknown[] = [];
  const terminalHosts = new Map<string, string>();
  const terminalReads = new Map<string, number>();
  const project = options.projectSourceHost === undefined
    ? PROJECT
    : { ...PROJECT, sources: [{ hostId: options.projectSourceHost, path: "/root/code/a", isDefault: true }] };
  let cloneCount = 0;
  const fake: FakePluginHost = createFakePluginHost({
    pluginId: "priority-limits",
    sdk: {
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host_vps", name: "contabo-vps", status: "connected" }),
          makeHostResponse({ id: "host_lenovo", name: "agentbox - Lenovo", status: "connected" }),
          makeHostResponse({ id: "host_mac", name: "MacBook Neo", status: "connected" }),
        ],
        providerCliStatus: (async () => ({
          "opencode-go2": { installed: true },
          "claude-code": { installed: true },
        })) as never,
      },
      projects: {
        list: (async () => [project]) as never,
        get: (async ({ projectId }: { projectId: string }) => {
          if (projectId === "proj_noremote") return { ...project, id: projectId, gitRemoteUrl: null, sources: [] };
          return cloneCount > 0
            ? { ...project, sources: [...project.sources, { hostId: "host_vps", path: "/root/code/a", isDefault: false }] }
            : project;
        }) as never,
        sources: {
          add: (async (args: Record<string, unknown>) => {
            cloneCalls.push(args);
            cloneCount += 1;
            return { id: "src_clone", hostId: args.hostId, path: "/root/code/a", projectId: args.projectId, isDefault: false };
          }) as never,
        },
      },
      threads: {
        listRunning: async () => [],
        queue: { list: async () => [] },
        spawn: (async (args: Record<string, unknown>) => {
          spawnCalls.push(args);
          return makeThreadResponse({ id: `thr_spawn_${spawnCalls.length}`, projectId: "proj_a" });
        }) as never,
        get: (async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_a" })) as never,
      },
      terminals: {
        create: (async (args: { scope: { hostId?: string }; start?: unknown }) => {
          const hostId = args.scope.hostId ?? "";
          const id = `term_${hostId}`;
          terminalHosts.set(id, hostId);
          startArgs.push(args.start);
          return { id, hostId, status: "running" };
        }) as never,
        input: (async (args: unknown) => {
          inputCalls.push(args);
          return {};
        }) as never,
        output: (async ({ terminalId }: { terminalId: string }) => {
          const hostId = terminalHosts.get(terminalId) ?? "";
          const reads = (terminalReads.get(terminalId) ?? 0) + 1;
          terminalReads.set(terminalId, reads);
          if (options.garbageTelemetry === true) {
            return {
              chunks: [{ dataBase64: Buffer.from("not a telemetry sample\n").toString("base64"), seq: 1 }],
              nextSeq: 2,
              status: "exited",
              closeReason: "process-exit",
              exitCode: 0,
              truncated: false,
            };
          }
          if (reads === 1) {
            // A shell echoes the command before running it; the echoed markers
            // must not be mistaken for a finished sample.
            const echoed = [
              'echo "FLEET_LOAD $LOAD"',
              'echo "FLEET_DISK $(df -Pk / | tail -1)"',
              'echo "FLEET_CHROME $CHROME"',
              "echo FLEET_END",
            ].join("\n");
            return {
              chunks: [{ dataBase64: Buffer.from(echoed).toString("base64"), seq: 1 }],
              nextSeq: 2,
              status: "running",
              closeReason: null,
              exitCode: null,
              truncated: false,
            };
          }
          return {
            chunks: [{ dataBase64: Buffer.from(telemetryText(hostId)).toString("base64"), seq: 2 }],
            nextSeq: 3,
            status: "exited",
            closeReason: "process-exit",
            exitCode: 0,
            truncated: false,
          };
        }) as never,
        close: (async ({ terminalId }: { terminalId: string }) => {
          closedTerminals.push(terminalId);
          terminalHosts.delete(terminalId);
          return { id: terminalId };
        }) as never,
      },
      environments: { get: (async () => ({ id: "env_1", hostId: "host_vps" })) as never },
    },
    experimental_callHostRpc: async () => ({ availableParallelism: 4 }),
  });
  await plugin(fake.bb);
  disposers.push(fake);
  const cli = (args: string[]) => fake.harness.behavior.runCli(args);
  return { fake, cli, spawnCalls, cloneCalls, closedTerminals, startArgs, inputCalls };
}

function json(result: { stdout: string }): any {
  return JSON.parse(result.stdout);
}

describe("fleet CLI", () => {
  it("status lists every machine with registry defaults", async () => {
    const { cli } = await boot();
    const status = json(await cli(["fleet", "status", "--json"]));
    expect(status.mode).toBe("shadow");
    expect(status.hosts.map((host: { id: string }) => host.id).sort()).toEqual(["host_lenovo", "host_mac", "host_vps"]);
    expect(status.hosts.every((host: { stale: boolean }) => host.stale)).toBe(true);
  });

  it("set-labels, drain, undrain and project-home persist", async () => {
    const { cli } = await boot();
    await cli(["fleet", "set-labels", "host_lenovo", "--labels", "worker,browser", "--assets", "browser:gmail", "--max-browsers", "2", "--ram-per-agent", "600"]);
    await cli(["fleet", "drain", "host_lenovo"]);
    let status = json(await cli(["fleet", "status", "--json"]));
    let lenovo = status.hosts.find((host: { id: string }) => host.id === "host_lenovo");
    expect(lenovo).toMatchObject({ labels: ["worker", "browser"], assets: ["browser:gmail"], drain: true, maxBrowsers: 2 });
    await cli(["fleet", "undrain", "host_lenovo"]);
    await cli(["fleet", "project-home", "proj_a", "host_vps", "--portable", "true"]);
    status = json(await cli(["fleet", "status", "--json"]));
    expect(status.hosts.find((host: { id: string }) => host.id === "host_lenovo").drain).toBe(false);
    expect(status.projects.proj_a).toEqual({ home: "host_vps", portable: true });
  });

  it("rejects unknown machines and bad values", async () => {
    const { cli } = await boot();
    expect((await cli(["fleet", "drain", "host_nope"])).exitCode).toBe(1);
    expect((await cli(["fleet", "mode", "sometimes"])).exitCode).toBe(1);
    expect((await cli(["fleet", "set-labels", "host_lenovo", "--max-browsers", "999"])).exitCode).toBe(1);
  });

  it("collects telemetry through terminals and closes every probe", async () => {
    const { fake, cli, closedTerminals } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
    } finally {
      service.controller.abort();
      await service.done;
    }
    const rows = json(await cli(["fleet", "telemetry", "--json"]));
    expect(rows.every((row: { stale: boolean; latest: unknown }) => row.stale === false && row.latest !== null)).toBe(true);
    expect(closedTerminals.sort()).toEqual(["term_host_lenovo", "term_host_mac", "term_host_vps"]);
  });

  it("runs the probe as a terminal command instead of typing into a shell", async () => {
    const { fake, cli, startArgs, inputCalls } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
    } finally {
      service.controller.abort();
      await service.done;
    }
    expect(inputCalls).toHaveLength(0);
    expect(startArgs.every((start: any) => start?.mode === "command" && typeof start.command === "string")).toBe(true);
  });

  it("records the last probe error in fleet status", async () => {
    const { fake, cli } = await boot({ garbageTelemetry: true });
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => {
        const status = json(await cli(["fleet", "status", "--json"]));
        return status.hosts.every((host: { lastError: unknown }) => host.lastError !== null);
      });
    } finally {
      service.controller.abort();
      await service.done;
    }
    const status = json(await cli(["fleet", "status", "--json"]));
    expect(status.hosts[0].lastError.message).toContain("no telemetry");
    expect(typeof status.hosts[0].lastError.at).toBe("number");
    const text = await cli(["fleet", "status"]);
    expect(text.stdout).toContain("last error");
  });

  it("uses the source machine as the project home while the registry is empty", async () => {
    const { fake, cli } = await boot({ projectSourceHost: "host_vps" });
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
      const prod = json(await cli(["place", "--project", "proj_a", "--class", "bound:prod", "--json"]));
      expect(prod.hostId).toBe("host_vps");
      // A portable project can be cloned on the other machines, so code work is
      // scored across them instead of falling back.
      await cli(["fleet", "project-home", "proj_a", "host_vps", "--portable", "true"]);
      const code = json(await cli(["place", "--project", "proj_a", "--class", "portable:code", "--json"]));
      expect(code.fallback).toBe(false);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("place picks the healthy machine and explains it", async () => {
    const { fake, cli } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
      const result = json(await cli(["place", "--project", "proj_a", "--class", "portable:think", "--json"]));
      expect(result.hostId).toBe("host_lenovo");
      expect(result.mode).toBe("shadow");
      expect(result.scores.find((row: { hostId: string }) => row.hostId === "host_vps").eliminated).toBe("low RAM");
      const explicit = json(await cli(["place", "--project", "proj_a", "--class", "portable:think", "--machine", "agentbox - Lenovo", "--json"]));
      expect(explicit.hostId).toBe("host_lenovo");
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("spawn places the thread, is idempotent by key, and explain shows the placement", async () => {
    const { fake, cli, spawnCalls } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
      const first = json(await cli(["spawn", "--project", "proj_a", "--prompt", "hello", "--class", "portable:think", "--key", "k1", "--json"]));
      expect(first.threadId).toBe("thr_spawn_1");
      expect(spawnCalls).toHaveLength(1);
      expect((spawnCalls[0]!.environment as { hostId: string }).hostId).toBe("host_lenovo");
      const second = json(await cli(["spawn", "--project", "proj_a", "--prompt", "hello", "--class", "portable:think", "--key", "k1", "--json"]));
      expect(second.reused).toBe(true);
      expect(spawnCalls).toHaveLength(1);
      const explained = json(await cli(["explain", "thr_spawn_1", "--json"]));
      expect(explained.placement).toMatchObject({ hostId: "host_lenovo", request: { cls: "portable:think" } });
      const report = json(await cli(["fleet", "report", "--hours", "24", "--json"]));
      expect(report.total).toBe(1);
      expect(report.byHost.host_lenovo).toBe(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("spawn clones a missing project source when the project has a remote", async () => {
    const { fake, cli, spawnCalls, cloneCalls } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
      const result = await cli(["spawn", "--project", "proj_a", "--prompt", "hello", "--class", "portable:think", "--machine", "contabo-vps"]);
      expect(result.exitCode).toBe(0);
      expect(cloneCalls[0]).toMatchObject({ projectId: "proj_a", hostId: "host_vps", type: "clone" });
      expect((spawnCalls[0]!.environment as { hostId: string }).hostId).toBe("host_vps");
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("spawn refuses when there is neither a project source nor a remote", async () => {
    const { fake, cli } = await boot();
    const service = fake.harness.behavior.runService("fleet-telemetry");
    try {
      await waitFor(async () => json(await cli(["fleet", "telemetry", "--json"])).length === 3);
      const result = await cli(["spawn", "--project", "proj_noremote", "--prompt", "hello", "--class", "portable:think", "--machine", "contabo-vps"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No source of project");
    } finally {
      service.controller.abort();
      await service.done;
    }
  });
});
