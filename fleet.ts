import { z } from "zod";

/** Registry, telemetry and placement for routing threads across machines. */

export const FLEET_VERSION = 1;
export const TELEMETRY_STALE_MS = 120_000;
export const TELEMETRY_HISTORY = 60;

export const fleetModeSchema = z.enum(["off", "shadow", "enforce"]);
export type FleetMode = z.infer<typeof fleetModeSchema>;

export const fleetHostSchema = z
  .object({
    labels: z.array(z.string().min(1)).max(64).default([]),
    assets: z.array(z.string().min(1)).max(256).default([]),
    maxBrowsers: z.number().int().min(0).max(64).default(2),
    ramPerAgentMb: z.number().int().min(64).max(65536).default(600),
    drain: z.boolean().default(false),
  })
  .strict();

export const fleetProjectSchema = z
  .object({
    home: z.string().min(1).nullable().default(null),
    portable: z.boolean().default(false),
  })
  .strict();

export const fleetWeightsSchema = z
  .object({
    slots: z.number().min(0).default(10),
    ram: z.number().min(0).default(8),
    cpu: z.number().min(0).default(6),
    diskPenalty: z.number().min(0).default(5),
    homeAffinity: z.number().min(0).default(3),
    parentAffinity: z.number().min(0).default(2),
    errorPenalty: z.number().min(0).default(5),
  })
  .strict();

export const fleetRegistrySchema = z
  .object({
    version: z.literal(FLEET_VERSION),
    mode: fleetModeSchema,
    hosts: z.record(z.string().min(1), fleetHostSchema),
    projects: z.record(z.string().min(1), fleetProjectSchema),
    weights: fleetWeightsSchema,
    updatedAt: z.number().int().nonnegative(),
    updatedBy: z.enum(["ui", "cli", "api", "import"]),
  })
  .strict();

export type FleetHostConfig = z.infer<typeof fleetHostSchema>;
export type FleetProjectConfig = z.infer<typeof fleetProjectSchema>;
export type FleetWeights = z.infer<typeof fleetWeightsSchema>;
export type FleetRegistry = z.infer<typeof fleetRegistrySchema>;

export const DEFAULT_FLEET_REGISTRY: FleetRegistry = {
  version: FLEET_VERSION,
  mode: "shadow",
  hosts: {},
  projects: {},
  weights: fleetWeightsSchema.parse({}),
  updatedAt: 0,
  updatedBy: "api",
};

/** Merge stored rows over defaults, so a missing host or field never crashes placement. */
export function loadFleetRegistry(raw: unknown): FleetRegistry {
  const parsed = fleetRegistrySchema.safeParse(raw);
  if (parsed.success) return normalizeFleetRegistry(parsed.data);
  if (raw !== null && typeof raw === "object") {
    const partial = z
      .object({
        mode: fleetModeSchema.optional(),
        hosts: z.record(z.string(), fleetHostSchema).optional(),
        projects: z.record(z.string(), fleetProjectSchema).optional(),
        weights: fleetWeightsSchema.optional(),
      })
      .loose()
      .safeParse(raw);
    if (partial.success) {
      return normalizeFleetRegistry({
        ...DEFAULT_FLEET_REGISTRY,
        ...partial.data,
        version: FLEET_VERSION,
        updatedAt: DEFAULT_FLEET_REGISTRY.updatedAt,
        updatedBy: "api",
      });
    }
  }
  return { ...DEFAULT_FLEET_REGISTRY };
}

export function normalizeFleetRegistry(input: FleetRegistry): FleetRegistry {
  const sortRecord = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
  return {
    ...input,
    hosts: sortRecord(input.hosts),
    projects: sortRecord(input.projects),
  };
}

export function hostConfig(registry: FleetRegistry, hostId: string): FleetHostConfig {
  return registry.hosts[hostId] ?? fleetHostSchema.parse({});
}

// ---------------------------------------------------------------------------
// Telemetry

export interface HostTelemetry {
  hostId: string;
  at: number;
  load1: number;
  nproc: number;
  memTotalMb: number;
  memAvailableMb: number;
  diskFreeGb: number;
  diskTotalGb: number;
  chromeCount: number;
}

export const TELEMETRY_END_MARKER = "FLEET_END";

/**
 * One portable shell script the server runs on a machine through a terminal.
 * Linux reads /proc; macOS falls back to sysctl and vm_stat. Every value is
 * prefixed with a marker so a noisy prompt or MOTD cannot be mistaken for
 * data. `df -Pk` pins the unit to 1024-byte blocks on both systems.
 */
export const TELEMETRY_COMMAND = [
  `LOAD=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')`,
  `NPROC=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)`,
  `MEMTOTAL_KB=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null)`,
  `MEMAVAIL_KB=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null)`,
  `if [ -z "$MEMTOTAL_KB" ]; then MEMTOTAL_KB=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024 )); fi`,
  `if [ -z "$MEMAVAIL_KB" ]; then PS=$(sysctl -n hw.pagesize 2>/dev/null || echo 4096); VM=$(vm_stat 2>/dev/null); FREE=$(printf '%s\\n' "$VM" | awk '/Pages free/{gsub(/\\./,"",$3); print $3}'); INACTIVE=$(printf '%s\\n' "$VM" | awk '/Pages inactive/{gsub(/\\./,"",$3); print $3}'); SPEC=$(printf '%s\\n' "$VM" | awk '/Pages speculative/{gsub(/\\./,"",$3); print $3}'); MEMAVAIL_KB=$(( ( \${FREE:-0} + \${INACTIVE:-0} + \${SPEC:-0} ) * PS / 1024 )); fi`,
  `echo "FLEET_LOAD $LOAD"`,
  `echo "FLEET_NPROC $NPROC"`,
  `echo "FLEET_MEMTOTAL $MEMTOTAL_KB"`,
  `echo "FLEET_MEMAVAIL $MEMAVAIL_KB"`,
  `echo "FLEET_DISK $(df -Pk / 2>/dev/null | tail -1)"`,
  `CHROME=$(pgrep -x chrome 2>/dev/null | wc -l | tr -d ' '); if [ "$CHROME" = "0" ]; then CHROME=$(pgrep -x 'Google Chrome' 2>/dev/null | wc -l | tr -d ' '); fi`,
  `echo "FLEET_CHROME $CHROME"`,
  `echo ${TELEMETRY_END_MARKER}`,
].join("\n");

function markerValue(raw: string, name: string): string | null {
  // A terminal echoes the command before it runs it, so `echo "FLEET_LOAD $LOAD"`
  // appears ahead of the real `FLEET_LOAD 0.4`. The last occurrence is the
  // executed output, never the echoed input.
  const pattern = new RegExp(`FLEET_${name}[ \\t]*([^\\r\\n]*)`, "gu");
  let last: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) last = (match[1] ?? "").trim();
  return last;
}

function finiteNumber(value: string | null): number | null {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse the output of {@link TELEMETRY_COMMAND}. Returns null unless every
 * field placement relies on is present: a half sample must read as stale, not
 * as a healthy machine.
 */
export function parseTelemetry(raw: string, hostId: string, at: number): HostTelemetry | null {
  const load1 = finiteNumber(markerValue(raw, "LOAD"));
  const nproc = finiteNumber(markerValue(raw, "NPROC"));
  const chromeRaw = markerValue(raw, "CHROME");
  const chromeCount = chromeRaw === null || chromeRaw === "" ? 0 : finiteNumber(chromeRaw);
  const memTotalKb = finiteNumber(markerValue(raw, "MEMTOTAL")) ?? (() => {
    const match = /^MemTotal:\s*(\d+)\s*kB/imu.exec(raw);
    return match === null ? null : Number(match[1]);
  })();
  const memAvailableKb = finiteNumber(markerValue(raw, "MEMAVAIL")) ?? (() => {
    const match = /^MemAvailable:\s*(\d+)\s*kB/imu.exec(raw);
    return match === null ? null : Number(match[1]);
  })();
  const diskRaw = markerValue(raw, "DISK");
  const diskFields = diskRaw === null ? [] : diskRaw.split(/\s+/u);
  const diskTotalKb = finiteNumber(diskFields[1] ?? null);
  const diskFreeKb = finiteNumber(diskFields[3] ?? null);
  if (
    load1 === null ||
    nproc === null ||
    nproc <= 0 ||
    chromeCount === null ||
    memTotalKb === null ||
    memAvailableKb === null ||
    diskTotalKb === null ||
    diskFreeKb === null ||
    diskTotalKb <= 0
  ) {
    return null;
  }
  return {
    hostId,
    at,
    load1,
    nproc,
    memTotalMb: Math.round(memTotalKb / 1024),
    memAvailableMb: Math.round(memAvailableKb / 1024),
    diskFreeGb: Math.round((diskFreeKb / 1024 / 1024) * 10) / 10,
    diskTotalGb: Math.round((diskTotalKb / 1024 / 1024) * 10) / 10,
    chromeCount,
  };
}

export function isStale(sample: HostTelemetry | null, now: number, staleAfterMs = TELEMETRY_STALE_MS): boolean {
  return sample === null || now - sample.at > staleAfterMs;
}

export function pushHistory(history: readonly HostTelemetry[], sample: HostTelemetry, max = TELEMETRY_HISTORY): HostTelemetry[] {
  const next = [...history, sample];
  return next.length > max ? next.slice(next.length - max) : next;
}

// ---------------------------------------------------------------------------
// Placement

export type TaskClassKind = "bound-prod" | "bound-asset" | "portable-code" | "portable-think" | "heavy" | "unknown";

export interface ParsedClass {
  kind: TaskClassKind;
  asset: string | null;
  raw: string;
}

export function parseClass(raw: string | null | undefined): ParsedClass {
  const value = (raw ?? "").trim();
  if (value === "bound:prod") return { kind: "bound-prod", asset: null, raw: value };
  if (value.startsWith("bound:asset:")) {
    const asset = value.slice("bound:asset:".length).trim();
    return { kind: "bound-asset", asset: asset === "" ? null : asset, raw: value };
  }
  if (value === "portable:code") return { kind: "portable-code", asset: null, raw: value };
  if (value === "portable:think") return { kind: "portable-think", asset: null, raw: value };
  if (value === "heavy") return { kind: "heavy", asset: null, raw: value };
  return { kind: "unknown", asset: null, raw: value === "" ? "unknown" : value };
}

export interface FleetHostState {
  id: string;
  name: string;
  /** connected | disconnected | ... as reported by bb. */
  status: string;
  labels: string[];
  assets: string[];
  drain: boolean;
  maxBrowsers: number;
  ramPerAgentMb: number;
  /** Effective priority-limits admission limit for this host. */
  limit: number;
  running: number;
  telemetry: HostTelemetry | null;
  /** Provider ids whose CLI is installed and logged in; null when not probed. */
  providers: string[] | null;
  /** The project has a source (clone) on this host. */
  projectSource: boolean;
  /** Share of failed turns in the last 24h, 0..1, when known. */
  errorRate24h: number | null;
}

export interface FleetState {
  hosts: FleetHostState[];
  projectHome: string | null;
  projectPortable: boolean;
  projectHasRemote: boolean;
  weights: FleetWeights;
  /** Host chosen by the previous placement, for round-robin tie-breaking. */
  lastChoice: string | null;
  now: number;
}

export interface FleetRequest {
  projectId: string | null;
  cls: string;
  provider: string | null;
  parentHostId: string | null;
  needs: string[];
  explicitMachine: string | null;
  threadId?: string | null;
}

export interface CandidateScore {
  hostId: string;
  score: number | null;
  eliminated: string | null;
  notes: string[];
}

export interface Placement {
  hostId: string;
  reason: string;
  scores: CandidateScore[];
  fallback: boolean;
}

interface Scored {
  host: FleetHostState;
  score: number;
  notes: string[];
  order: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Rotate the host list so the host after the last choice is tried first on ties. */
function rotated(hosts: FleetHostState[], lastChoice: string | null): FleetHostState[] {
  if (lastChoice === null) return hosts;
  const index = hosts.findIndex((host) => host.id === lastChoice);
  if (index < 0) return hosts;
  return [...hosts.slice(index + 1), ...hosts.slice(0, index + 1)];
}

/**
 * The constraints that survive a fallback. A fallback may relax telemetry and
 * scores (a machine can be busy or stale), but never the class, an asset, a
 * drain, or a missing project source: dropping those would silently send prod
 * work to a random worker or an asset-bound job to a machine without the asset.
 */
function hardFailure(
  host: FleetHostState,
  request: FleetRequest,
  parsed: ParsedClass,
  needs: Set<string>,
  state: FleetState,
  allowHomeForProd: boolean,
): string | null {
  if (parsed.kind === "bound-prod" && !host.labels.includes("prod")) {
    const isHome = state.projectHome !== null && host.id === state.projectHome;
    if (!(allowHomeForProd && isHome)) return "class bound:prod needs label prod";
  }
  for (const need of needs) {
    if (!host.assets.includes(need) && !host.labels.includes(need)) return `missing asset ${need}`;
  }
  if (!host.projectSource) {
    // portable:code may be cloned on a portable project; other classes may be
    // cloned too, except prod work which must use the real checkout.
    const cloneable = state.projectHasRemote && (parsed.kind === "portable-code" ? state.projectPortable : parsed.kind !== "bound-prod");
    if (!cloneable) return "no project source on host";
  }
  if (request.provider !== null && host.providers !== null && !host.providers.includes(request.provider)) {
    return `provider ${request.provider} not installed`;
  }
  return null;
}

function fallbackPlacement(
  state: FleetState,
  reason: string,
  scores: CandidateScore[],
  request: FleetRequest,
  parsed: ParsedClass,
  needs: Set<string>,
): Placement {
  const eligible = state.hosts.filter(
    (host) => host.status === "connected" && !host.drain && hardFailure(host, request, parsed, needs, state, true) === null,
  );
  // Prefer a machine that still has a fresh sample, then the project home, then
  // a prod-labelled machine, then any eligible machine.
  const fresh = eligible.filter((host) => !isStale(host.telemetry, state.now));
  const pool = fresh.length > 0 ? fresh : eligible;
  const home = state.projectHome === null ? undefined : pool.find((host) => host.id === state.projectHome);
  const prod = parsed.kind === "bound-prod" ? pool.find((host) => host.labels.includes("prod")) : undefined;
  const chosen = home ?? prod ?? pool[0];
  if (chosen === undefined) return { hostId: "", reason: `${reason}; no usable machine`, scores, fallback: true };
  return { hostId: chosen.id, reason: `${reason}; fell back to ${chosen.name}`, scores, fallback: true };
}

function diskFreePercent(telemetry: HostTelemetry): number {
  if (telemetry.diskTotalGb <= 0) return 0;
  return (telemetry.diskFreeGb / telemetry.diskTotalGb) * 100;
}

/**
 * Pure machine choice: hard filters, then weighted scores (§3.3).
 * Ties go round-robin from `state.lastChoice`; an empty candidate set falls
 * back to the project home (unless drained), then a prod machine.
 */
export function place(request: FleetRequest, state: FleetState): Placement {
  const parsed = parseClass(request.cls);
  const scores: CandidateScore[] = [];

  if (request.explicitMachine !== null && request.explicitMachine !== "") {
    const explicit = state.hosts.find(
      (host) => host.id === request.explicitMachine || host.name === request.explicitMachine,
    );
    return {
      hostId: explicit?.id ?? request.explicitMachine,
      reason: `explicit machine ${request.explicitMachine}`,
      scores: state.hosts.map((host) => ({
        hostId: host.id,
        score: host.id === (explicit?.id ?? request.explicitMachine) ? 1 : null,
        eliminated: host.id === (explicit?.id ?? request.explicitMachine) ? null : "not requested",
        notes: [],
      })),
      fallback: false,
    };
  }

  const needs = new Set(request.needs.filter((need) => need !== ""));
  if (parsed.asset !== null) needs.add(parsed.asset);

  if (parsed.kind === "unknown") {
    return fallbackPlacement(state, `unknown class "${parsed.raw}" -> home`, [], request, parsed, needs);
  }

  const wantsBrowser =
    parsed.kind === "heavy" ||
    [...needs].some((need) => need.startsWith("browser")) ||
    (parsed.asset !== null && parsed.asset.startsWith("browser:"));

  const eliminated = new Map<string, string>();
  const survivors: FleetHostState[] = [];
  for (const host of state.hosts) {
    let reason: string | null = null;
    if (host.status !== "connected") reason = `disconnected (${host.status})`;
    else if (host.drain) reason = "drain";
    else {
      reason = hardFailure(host, request, parsed, needs, state, false);
      if (reason === null && isStale(host.telemetry, state.now)) reason = "stale telemetry";
      if (reason === null && wantsBrowser && (host.telemetry?.chromeCount ?? 0) >= host.maxBrowsers) {
        reason = "no browser slot";
      }
      if (reason === null && host.telemetry !== null) {
        if (host.telemetry.memAvailableMb < host.ramPerAgentMb) reason = "low RAM";
        else if (host.telemetry.diskFreeGb < 10) reason = "low disk";
      }
    }
    if (reason !== null) {
      eliminated.set(host.id, reason);
      scores.push({ hostId: host.id, score: null, eliminated: reason, notes: [] });
    } else {
      survivors.push(host);
    }
  }

  if (survivors.length === 0) {
    const why = scores.length === 0 ? "no machines known" : `no candidate (${[...new Set(scores.map((row) => row.eliminated).filter((value): value is string => value !== null))].join(", ")})`;
    return fallbackPlacement(state, why, scores, request, parsed, needs);
  }

  const weights = state.weights;
  const ordered = rotated(survivors, state.lastChoice);
  const scored: Scored[] = ordered.map((host, order) => {
    const telemetry = host.telemetry!;
    const notes: string[] = [];
    const free = Math.max(0, host.limit - host.running);
    const slotScore = host.limit > 0 ? weights.slots * (free / host.limit) : 0;
    notes.push(`slots ${round2(slotScore)} (${free}/${host.limit})`);
    const ramNeed = Math.max(1, host.ramPerAgentMb * 2);
    const ramScore = weights.ram * Math.min(1, telemetry.memAvailableMb / ramNeed);
    notes.push(`ram ${round2(ramScore)} (${telemetry.memAvailableMb} MB)`);
    const cpuRatio = telemetry.load1 / telemetry.nproc;
    const cpuScore = -weights.cpu * Math.max(0, cpuRatio - 0.7);
    notes.push(`cpu ${round2(cpuScore)} (load ${telemetry.load1}/${telemetry.nproc})`);
    const freePercent = diskFreePercent(telemetry);
    const diskScore = freePercent < 15 ? -weights.diskPenalty : 0;
    if (diskScore !== 0) notes.push(`disk ${round2(diskScore)} (${Math.round(freePercent)}% free)`);
    const homeScore = state.projectHome === host.id ? weights.homeAffinity : 0;
    if (homeScore > 0) notes.push(`home +${homeScore}`);
    const parentScore = request.parentHostId === host.id ? weights.parentAffinity : 0;
    if (parentScore > 0) notes.push(`parent +${parentScore}`);
    const errorScore = host.errorRate24h !== null && host.errorRate24h > 0.2 ? -weights.errorPenalty : 0;
    if (errorScore !== 0) notes.push(`errors ${round2(errorScore)} (${Math.round((host.errorRate24h ?? 0) * 100)}%)`);
    const score = slotScore + ramScore + cpuScore + diskScore + homeScore + parentScore + errorScore;
    return { host, score: round2(score), notes, order };
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const winner = scored[0]!;
  for (const row of scored) {
    scores.push({
      hostId: row.host.id,
      score: row.score,
      eliminated: row.host.id === winner.host.id ? null : "lower score",
      notes: row.notes,
    });
  }
  return {
    hostId: winner.host.id,
    reason: `best score ${winner.score}: ${winner.notes.join(", ")}`,
    scores,
    fallback: false,
  };
}
