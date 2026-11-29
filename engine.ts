import { automaticHostLimit, resolveHostLimit, type Configuration } from "./config.js";
import {
  admit,
  agingBoost,
  effectivePriority,
  rank,
  resolvePriority,
  waitSince,
  type AdmissionDecision,
  type PrioritySubject,
} from "./priority.js";

export type SubjectWithHost = PrioritySubject & {
  hostId: string | null;
  status?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
};

export interface RunningEntry {
  id: string;
  hostId: string | null;
}

export interface QueuedEntry {
  id: string;
  threadId: string;
  createdAt: number;
  waitingOn: { kind: string; pluginId?: string; reason?: string } | null;
  reason?: string | null;
}

export interface DecisionInput {
  config: Configuration;
  me: SubjectWithHost;
  running: RunningEntry[];
  pending: QueuedEntry[];
  threads: Map<string, SubjectWithHost>;
  capacities: Map<string, number | null>;
  reservedGrants: Pick<ReservationStore, "stillPending">;
  now: number;
}

export interface Decision {
  action: "proceed" | "wait" | "reject";
  reason: string;
  limitingResource: "global" | "host" | null;
  free: number;
  higher: number;
  equalAndOlder: number;
  base: number;
  boost: number;
  effective: number;
  queueLen: number;
  wouldWait: boolean;
}

export interface ReservationStore {
  grants: Map<string, number>;
  ttlMs: number;
  grant(threadId: string, now: number): void;
  release(threadId: string): void;
  stillPending(running: RunningEntry[], now: number): number;
  prune(now: number): void;
}

export function createReservationStore(ttlMs: number): ReservationStore {
  const grants = new Map<string, number>();
  return {
    grants,
    ttlMs,
    grant(threadId, now) {
      grants.set(threadId, now + ttlMs);
    },
    release(threadId) {
      grants.delete(threadId);
    },
    stillPending(running, now) {
      const runningIds = new Set(running.map((entry) => entry.id));
      let count = 0;
      for (const [threadId, expiresAt] of grants) {
        if (expiresAt <= now || runningIds.has(threadId)) {
          grants.delete(threadId);
          continue;
        }
        count += 1;
      }
      return count;
    },
    prune(now) {
      for (const [threadId, expiresAt] of grants) {
        if (expiresAt <= now) grants.delete(threadId);
      }
    },
  };
}

export function isStartable(thread: SubjectWithHost | undefined): thread is SubjectWithHost {
  if (thread === undefined) return false;
  return thread.archivedAt == null && thread.deletedAt == null && thread.status !== "deleted";
}

/** Whether a queued row is held by this plugin's wait (the DTO has no waitHolder). */
export function isOwnWait(row: QueuedEntry): boolean {
  return row.waitingOn?.kind === "plugin" && row.waitingOn.pluginId === "priority-limits";
}

export interface CapacityResult {
  freeGlobal: number;
  freeHost: number;
  free: number;
  limitingResource: "global" | "host" | null;
  globalLimit: number | null;
  hostLimit: number | null;
  runningTotal: number;
  runningHost: number;
}

export function capacity(input: {
  config: Configuration;
  hostId: string | null;
  running: RunningEntry[];
  capacities: Map<string, number | null>;
  reserved: number;
}): CapacityResult {
  const { config, hostId, running, capacities, reserved } = input;
  const runningTotal = running.length;
  const runningHost = hostId === null ? 0 : running.filter((entry) => entry.hostId === hostId).length;
  const freeGlobal = config.globalLimit === null ? Number.POSITIVE_INFINITY : config.globalLimit - runningTotal;
  const hostLimit = hostId === null ? null : resolveHostLimit(config, hostId, capacities.get(hostId) ?? null);
  const freeHost = hostLimit === null ? Number.POSITIVE_INFINITY : hostLimit - runningHost;
  const limitingResource: "global" | "host" | null =
    freeGlobal <= 0 ? "global" : freeHost <= 0 ? "host" : freeGlobal <= freeHost ? "global" : "host";
  const free = Math.min(freeGlobal, freeHost) - reserved;
  return {
    freeGlobal,
    freeHost,
    free,
    limitingResource,
    globalLimit: config.globalLimit,
    hostLimit,
    runningTotal,
    runningHost,
  };
}

export function decide(input: DecisionInput): Decision {
  const { config, me, running, pending, threads, capacities, reservedGrants, now } = input;
  const reserved = reservedGrants.stillPending(running, now);
  const cap = capacity({ config, hostId: me.hostId, running, capacities, reserved });
  const meMeta: PrioritySubject = { ...me };
  const mySince = waitSince(meMeta);
  const resolved = resolvePriority(meMeta, config);
  const waitedMs = Math.max(0, now - mySince);
  const boost = agingBoost(resolved.base, waitedMs, config);
  const effective = effectivePriority(resolved.base, waitedMs, config);

  const seenThreads = new Set<string>();
  const ownPending = pending
    .filter((row) => row.threadId !== me.id)
    .filter((row) => {
      if (seenThreads.has(row.threadId)) return false;
      seenThreads.add(row.threadId);
      return true;
    });
  const scoped = cap.limitingResource === "host" && me.hostId !== null
    ? ownPending.filter((row) => threads.get(row.threadId)?.hostId === me.hostId)
    : ownPending;
  const rankedPending = rank(
    scoped.flatMap((row) => {
      const thread = threads.get(row.threadId);
      return isStartable(thread) ? [{ ...thread, queuedAt: row.createdAt }] : [];
    }),
    config,
    now,
  );

  const higher = rankedPending.filter((entry) => entry.effective < effective).length;
  const equalAndOlder = rankedPending.filter(
    (entry) => entry.effective === effective && waitSince(entry.subject) < mySince,
  ).length;

  const admitted: AdmissionDecision = admit({
    free: Math.max(0, cap.free),
    myEffective: effective,
    myCreatedAt: mySince,
    pending: rankedPending,
  });

  const limiting = cap.limitingResource;
  const resourceText = limiting === "host"
    ? `host ${cap.runningHost}/${cap.hostLimit ?? "?"}`
    : `all hosts ${cap.runningTotal}/${cap.globalLimit ?? "?"}`;

  let reason = admitted.action === "wait" ? admitted.reason : "admitted";
  if (cap.free <= 0) reason = `no capacity: ${resourceText}`;
  else if (admitted.action === "wait" && higher > 0) {
    const aheadTier = rankedPending.find((entry) => entry.effective < effective)?.effective ?? effective;
    reason = `P${aheadTier} pending: ${higher} higher; ${resourceText}`;
  } else if (admitted.action === "wait" && equalAndOlder > 0) reason = `FIFO within P${effective}; ${resourceText}`;

  return {
    action: admitted.action,
    reason: reason.slice(0, 200),
    limitingResource: limiting,
    free: Number.isFinite(cap.free) ? cap.free : 9999,
    higher,
    equalAndOlder,
    base: resolved.base,
    boost,
    effective,
    queueLen: ownPending.length,
    wouldWait: admitted.action === "wait",
  };
}

export function shadowLine(threadId: string, decision: Decision, timestamp: number): string {
  return JSON.stringify({
    ts: new Date(timestamp).toISOString(),
    threadId,
    resolvedPrio: decision.effective,
    base: decision.base,
    boost: decision.boost,
    free: decision.free,
    higher: decision.higher,
    limitingResource: decision.limitingResource,
    decision: decision.wouldWait ? "would-wait" : "would-proceed",
    reason: decision.reason,
    queueLen: decision.queueLen,
  });
}

export function automaticLimitForHost(capacities: Map<string, number | null>, hostId: string): number {
  return automaticHostLimit(capacities.get(hostId) ?? null);
}
