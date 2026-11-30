import { createHash } from "node:crypto";
import {
  defineRpcContract,
  type BbPluginApi,
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import { capacityContract } from "./contract.js";
import { z } from "zod";
import {
  CONFIG_VERSION,
  DEFAULT_CONFIGURATION,
  configurationSchema,
  loadConfiguration,
  normalizeConfiguration,
  parsePriorityArg,
  resolveHostLimit,
  ruleSchema,
  type Configuration,
  type Rule,
} from "./config.js";
import {
  decide,
  isStartable,
  shadowLine,
  type QueuedEntry,
  type ReservationStore,
  type SubjectWithHost,
  createReservationStore,
} from "./engine.js";
import { effectivePriority, resolvePriority, rank, waitSince } from "./priority.js";
import { computeSaturation, groupByThread, isArchived, planPrune, type QueueRowLike } from "./diagnostics.js";
import {
  humanReason,
  priorityLabel,
  shadowHuman,
  shortHostName,
  waitText,
  type ShadowDecisionLike,
} from "./ui-data.js";

const CONFIG_KEY = "configuration";
const CAPACITIES_KEY = "host-capacities";
const RECHECK_CHANNEL = "configuration-changed";
const WAIT_HOLDER = "plugin:priority-limits";
const MAX_REASON = 200;
const SHADOW_BUFFER = 1000;
const CACHE_MS = 1000;
const THREAD_CACHE_MS = 30_000;

const ruleInputSchema = z.object({
  id: z.string().optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(9),
  label: z.string().min(1).max(200),
  match: z.object({
    threadIds: z.array(z.string()).optional(),
    projectIds: z.array(z.string()).optional(),
    sectionIds: z.array(z.string()).optional(),
    titlePattern: z.string().max(512).optional(),
    pinned: z.boolean().optional(),
    originPluginId: z.string().optional(),
  }).strict(),
}).strict();

const namedEntitySchema = z.object({ id: z.string(), name: z.string() }).strict();

const shadowDecisionSchema = z.object({
  ts: z.number(),
  threadId: z.string(),
  title: z.string(),
  base: z.number(),
  boost: z.number(),
  effective: z.number(),
  decision: z.string(),
  reason: z.string(),
  free: z.number(),
  human: z.string(),
  raw: z.string().optional(),
}).strict();

const rankedRowSchema = z.object({
  threadId: z.string(), title: z.string(), base: z.number(), boost: z.number(),
  effective: z.number(), waitMinutes: z.number(), hostId: z.string().nullable(), rule: z.string().nullable(),
  projectName: z.string().nullable(), sectionName: z.string().nullable(), hostName: z.string().nullable(),
  reasonHuman: z.string(), priorityLabel: z.string(),
}).strict();

export const rpcContract = defineRpcContract({
  getState: {
    input: z.null(),
    output: z.object({
      config: configurationSchema,
      hosts: z.array(z.object({
        id: z.string(), name: z.string(), status: z.string(),
        availableParallelism: z.number().nullable(), automaticLimit: z.number(),
        effectiveLimit: z.number(), override: z.number().nullable(),
      })),
      running: z.array(z.object({
        id: z.string(), hostId: z.string().nullable(), title: z.string(),
        base: z.number(), effective: z.number(), waitMinutes: z.number().optional(),
        hostName: z.string().nullable(), priorityLabel: z.string(),
      })),
      queue: z.array(z.object({
        id: z.string(), threadId: z.string(), createdAt: z.number(),
        reason: z.string().nullable(), pluginId: z.string().nullable(),
        title: z.string(), projectName: z.string().nullable(), sectionName: z.string().nullable(),
        hostName: z.string().nullable(), waitMinutes: z.number(), reasonHuman: z.string(),
      })),
      ranked: z.array(rankedRowSchema),
      shadow: z.array(shadowDecisionSchema),
      directory: z.object({
        projects: z.array(namedEntitySchema),
        sections: z.array(namedEntitySchema),
        originPlugins: z.array(z.string()),
      }).strict(),
      conflicts: z.object({ builtinConcurrencyLimit: z.boolean() }).strict(),
      shadowComplete: z.boolean(),
      saturation: z.object({
        running: z.number(), limit: z.number().nullable(), free: z.number(),
        overSubscribed: z.boolean(), queuedThreads: z.number(), queuedMessages: z.number(),
        errorThreads: z.number(), resource: z.string(), banner: z.string().nullable(),
      }).strict(),
      queuedThreads: z.number(),
      queuedMessages: z.number(),
      errorThreads: z.number(),
      errorQueued: z.array(z.object({
        threadId: z.string(), title: z.string(), messages: z.number(),
        hostName: z.string().nullable(), sectionName: z.string().nullable(),
      }).strict()),
      queuedByThread: z.array(z.object({
        threadId: z.string(), title: z.string(), messages: z.number(),
        waitMinutes: z.number(), hostName: z.string().nullable(),
        sectionName: z.string().nullable(), isError: z.boolean(),
      }).strict()),
      overrideStats: z.object({ total: z.number(), byTier: z.record(z.string(), z.number()) }).strict(),
    }),
  },
  getConfiguration: { input: z.null(), output: configurationSchema },
  setConfiguration: { input: configurationSchema, output: configurationSchema },
  explain: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({
      threadId: z.string(), title: z.string(), base: z.number(), boost: z.number(), effective: z.number(),
      rule: z.string().nullable(), override: z.boolean(), limitingResource: z.string().nullable(),
      free: z.number(), higher: z.number(), equalAndOlder: z.number(), queueLen: z.number(), reason: z.string(),
      reasonHuman: z.string(), priorityLabel: z.string(), ahead: z.array(rankedRowSchema),
      hostName: z.string().nullable(), running: z.boolean(),
    }),
  },
  searchThreads: {
    input: z.object({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(20).optional() }).strict(),
    output: z.object({
      threads: z.array(z.object({
        id: z.string(), title: z.string(), hostId: z.string().nullable(),
        projectName: z.string().nullable(), sectionName: z.string().nullable(),
      }).strict()),
    }),
  },
  addRule: { input: ruleInputSchema, output: configurationSchema },
  moveRule: { input: z.object({ id: z.string(), direction: z.enum(["up", "down", "top", "bottom"]) }).strict(), output: configurationSchema },
  toggleRule: { input: z.object({ id: z.string(), enabled: z.boolean() }).strict(), output: configurationSchema },
  removeRule: { input: z.object({ id: z.string() }).strict(), output: configurationSchema },
  shadowReport: {
    input: z.null(),
    output: z.object({
      lines: z.array(z.string()),
      decisions: z.array(shadowDecisionSchema),
    }),
  },
  pruneArchived: {
    input: z.object({
      holder: z.string().nullable().optional(),
      dryRun: z.boolean().optional(),
      yes: z.boolean().optional(),
    }).strict(),
    output: z.object({
      scanned: z.number(), archived: z.number(), kept: z.number(),
      deleted: z.number(), failed: z.number(),
      sample: z.array(z.object({
        threadId: z.string(), queuedMessageId: z.string(), pluginId: z.string().nullable(),
      }).strict()),
      dryRun: z.boolean(),
    }),
  },
});

export type State = z.infer<typeof rpcContract.getState.output>;
export type Explanation = z.infer<typeof rpcContract.explain.output>;

function truncate(text: string): string {
  return text.length <= MAX_REASON ? text : `${text.slice(0, MAX_REASON - 1)}…`;
}

function newRuleId(): string {
  return `rl_${createHash("sha1").update(`${Date.now()}-${Math.random()}`).digest("hex").slice(0, 8)}`;
}

function toQueuedEntry(row: {
  id: string; threadId: string; createdAt: number;
  waitingOn: { kind: string; pluginId?: string; reason?: string } | null;
}): QueuedEntry {
  return {
    id: row.id,
    threadId: row.threadId,
    createdAt: row.createdAt,
    waitingOn: row.waitingOn,
    reason: row.waitingOn?.kind === "plugin" ? row.waitingOn.reason : null,
  };
}

function threadToSubject(thread: {
  id: string; title: string | null; titleFallback?: string | null;
  projectId: string; sectionId: string | null; pinnedAt: number | null;
  originPluginId?: string | null; createdAt: number; status?: string;
  archivedAt?: number | null; deletedAt?: number | null;
}, hostId: string | null): SubjectWithHost {
  return {
    id: thread.id, title: thread.title, titleFallback: thread.titleFallback ?? null,
    projectId: thread.projectId, sectionId: thread.sectionId, pinnedAt: thread.pinnedAt,
    originPluginId: thread.originPluginId ?? null, createdAt: thread.createdAt,
    status: thread.status, archivedAt: thread.archivedAt ?? null, deletedAt: thread.deletedAt ?? null,
    hostId,
  };
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  let config = loadConfiguration(await bb.storage.kv.get(CONFIG_KEY));
  const capacities = new Map<string, number | null>(
    (z.array(z.object({ hostId: z.string(), availableParallelism: z.number().int().positive().nullable() }))
      .safeParse(await bb.storage.kv.get(CAPACITIES_KEY)).data ?? []).map((entry) => [entry.hostId, entry.availableParallelism]),
  );
  const hostClient = bb.hosts.experimental_client({ contract: capacityContract });
  const reservedGrants: ReservationStore = createReservationStore(config.reservationTtlMs);
  const shadowLog: ShadowDecisionLike[] = [];

  const cache: {
    running: { at: number; value: { id: string; hostId: string | null }[] } | null;
    queue: { at: number; value: QueuedEntry[] } | null;
    threads: Map<string, { at: number; value: SubjectWithHost | null }>;
  } = { running: null, queue: null, threads: new Map() };

  function invalidateCache(threadId?: string) {
    cache.running = null;
    cache.queue = null;
    if (threadId !== undefined) cache.threads.delete(threadId);
  }

  async function saveConfiguration(next: Configuration, updatedBy: Configuration["updatedBy"]) {
    const parsed = configurationSchema.parse(normalizeConfiguration({
      ...next, version: CONFIG_VERSION, updatedAt: Date.now(), updatedBy,
    }));
    await bb.storage.kv.set(CONFIG_KEY, parsed);
    config = parsed;
    invalidateCache();
    cache.threads.clear();
    bb.realtime.publish(RECHECK_CHANNEL, { mode: parsed.mode, enabled: parsed.enabled });
    await bb.experimental_hooks.recheck("message.dispatch");
  }

  async function persistCapacities() {
    const rows = [...capacities]
      .map(([hostId, availableParallelism]) => ({ hostId, availableParallelism }))
      .sort((a, b) => a.hostId.localeCompare(b.hostId));
    await bb.storage.kv.set(CAPACITIES_KEY, rows);
  }

  async function refreshCapacities(signal?: AbortSignal) {
    const hosts = await bb.sdk.hosts.list({ signal });
    let changed = false;
    await Promise.all(
      hosts.filter((host) => host.status === "connected").map(async (host) => {
        try {
          const result = await hostClient.call("getCapacity", null, { hostId: host.id, signal });
          if (capacities.get(host.id) !== result.availableParallelism) {
            capacities.set(host.id, result.availableParallelism);
            changed = true;
          }
        } catch (error) {
          if (!signal?.aborted) bb.log.warn(`Capacity probe failed for ${host.id}: ${String(error)}`);
        }
      }),
    );
    if (changed) {
      await persistCapacities();
      await bb.experimental_hooks.recheck("message.dispatch");
    }
  }

  async function readRunning(now: number) {
    if (cache.running !== null && now - cache.running.at < CACHE_MS) return cache.running.value;
    const rows = await bb.sdk.threads.listRunning();
    const value = rows.map((entry) => ({ id: entry.id, hostId: entry.hostId }));
    cache.running = { at: now, value };
    return value;
  }

  async function readQueue(now: number): Promise<QueuedEntry[]> {
    if (cache.queue !== null && now - cache.queue.at < CACHE_MS) return cache.queue.value;
    const rows = await bb.sdk.threads.queue.list({ waitHolder: WAIT_HOLDER as `plugin:${string}` });
    const value = rows.map(toQueuedEntry);
    cache.queue = { at: now, value };
    return value;
  }

  let allQueueCache: { at: number; value: QueueRowLike[] } | null = null;

  /**
   * An unfiltered queue.list() transfers every queued message body (hundreds of
   * MB on a busy server). Walk known plugin holders with the server-side filter
   * instead — that is both cheap and sufficient: wait rows are always held by a
   * plugin, and prune-archived targets exactly those.
   */
  async function readAllQueue(now: number): Promise<QueueRowLike[]> {
    if (allQueueCache !== null && now - allQueueCache.at < CACHE_MS) return allQueueCache.value;
    const holders = new Set<string>(["plugin:priority-limits", "plugin:concurrency-limit"]);
    try {
      const plugins = await bb.sdk.plugins.list();
      for (const entry of plugins.plugins) holders.add(`plugin:${entry.id}`);
    } catch {
      // The two known holders still cover the dead builtin rows.
    }
    const batches = await Promise.all(
      [...holders].map(async (holder) => {
        try {
          return await bb.sdk.threads.queue.list({ waitHolder: holder as `plugin:${string}` });
        } catch {
          return [];
        }
      }),
    );
    const seen = new Set<string>();
    const value: QueueRowLike[] = [];
    for (const row of batches.flat()) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      value.push({
        id: row.id,
        threadId: row.threadId,
        createdAt: row.createdAt,
        pluginId: row.waitingOn?.kind === "plugin" ? (row.waitingOn.pluginId ?? null) : null,
        reason: row.waitingOn?.kind === "plugin" ? (row.waitingOn.reason ?? null) : null,
      });
    }
    allQueueCache = { at: now, value };
    return value;
  }

  async function readThread(threadId: string, now: number): Promise<SubjectWithHost | null> {
    const cached = cache.threads.get(threadId);
    if (cached !== undefined && now - cached.at < THREAD_CACHE_MS) return cached.value;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      let hostId: string | null = null;
      if (thread.environmentId !== null) {
        try {
          hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId ?? null;
        } catch {
          hostId = null;
        }
      }
      const value = threadToSubject(thread, hostId);
      cache.threads.set(threadId, { at: now, value });
      return value;
    } catch {
      cache.threads.set(threadId, { at: now, value: null });
      return null;
    }
  }

  function threadFromHook(ctx: MessageDispatchHookContext): SubjectWithHost {
    return threadToSubject({
      id: ctx.thread.id, title: ctx.thread.title, titleFallback: ctx.thread.titleFallback ?? null,
      projectId: ctx.thread.projectId, sectionId: ctx.thread.sectionId, pinnedAt: ctx.thread.pinnedAt,
      originPluginId: ctx.thread.originPluginId ?? null, createdAt: ctx.thread.createdAt,
      status: ctx.thread.status, archivedAt: ctx.thread.archivedAt ?? null, deletedAt: ctx.thread.deletedAt ?? null,
    }, ctx.host?.id ?? null);
  }

  async function legacyLimitDecision(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
    if (ctx.attempt === "join-turn" || ctx.thread.status === "active" || ctx.thread.status === "starting") {
      return { action: "proceed" };
    }
    if (config.globalLimit === null && ctx.host === null) return { action: "proceed" };
    try {
      const running = await bb.sdk.threads.listRunning();
      if (config.globalLimit !== null && running.length >= config.globalLimit) {
        return { action: "wait", reason: truncate(`${config.globalLimit} of ${config.globalLimit} running on all hosts`) };
      }
      if (ctx.host !== null) {
        const limit = resolveHostLimit(config, ctx.host.id, capacities.get(ctx.host.id) ?? null);
        const hostRunning = running.filter((entry) => entry.hostId === ctx.host?.id).length;
        if (hostRunning >= limit) {
          return { action: "wait", reason: truncate(`${limit} of ${limit} running on host ${ctx.host.name || ctx.host.id}`) };
        }
      }
    } catch {
      return { action: "proceed" };
    }
    return { action: "proceed" };
  }

  async function decideHook(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
    if (ctx.attempt === "join-turn" || ctx.thread.status === "active" || ctx.thread.status === "starting") {
      return { action: "proceed" };
    }
    if (!config.enabled) return legacyLimitDecision(ctx);

    const now = Date.now();
    const me = threadFromHook(ctx);
    if (!isStartable(me)) return { action: "proceed" };

    try {
      const [running, pendingRows] = await Promise.all([readRunning(now), readQueue(now)]);
      const ownWait = pendingRows.find((row) => row.threadId === me.id);
      me.queuedAt = ownWait?.createdAt ?? now;
      const pending = pendingRows.filter((row) => row.threadId !== me.id);
      const threadMap = new Map<string, SubjectWithHost>();
      await Promise.all(
        [...new Set(pending.map((row) => row.threadId))].map(async (threadId) => {
          const thread = await readThread(threadId, now);
          if (thread !== null) threadMap.set(threadId, thread);
        }),
      );
      const result = decide({
        config, me, running, pending, threads: threadMap, capacities, reservedGrants, now,
      });
      if (config.mode === "shadow") {
        const line = shadowLine(me.id, result, now);
        shadowLog.push({
          ts: now,
          threadId: me.id,
          title: me.title ?? me.titleFallback ?? me.id,
          base: result.base,
          boost: result.boost,
          effective: result.effective,
          decision: result.wouldWait ? "would-wait" : "would-proceed",
          reason: result.reason,
          free: result.free,
        });
        if (shadowLog.length > SHADOW_BUFFER) shadowLog.shift();
        bb.log.info(`shadow ${line}`);
        return { action: "proceed" };
      }
      if (result.wouldWait) return { action: "wait", reason: truncate(result.reason) };
      reservedGrants.grant(me.id, now);
      return { action: "proceed" };
    } catch (error) {
      bb.log.warn(`fail-open on sdk error: ${String(error)}`);
      return { action: "proceed" };
    }
  }

  async function readDirectory() {
    try {
      const [projects, sections] = await Promise.all([
        bb.sdk.projects.list({ includePersonal: true }),
        bb.sdk.threadSections.list(),
      ]);
      return {
        projects: projects.map((project) => ({ id: project.id, name: project.name })),
        sections: sections.map((section) => ({ id: section.id, name: section.name })),
      };
    } catch {
      return { projects: [], sections: [] };
    }
  }

  async function readConflicts(): Promise<{ builtinConcurrencyLimit: boolean }> {
    try {
      const result = await bb.sdk.plugins.list();
      const builtin = result.plugins.find((entry) => entry.id === "concurrency-limit");
      return { builtinConcurrencyLimit: builtin !== undefined && builtin.enabled && builtin.status === "running" };
    } catch {
      return { builtinConcurrencyLimit: false };
    }
  }

  function nameOf(list: { id: string; name: string }[], id: string | null | undefined): string | null {
    if (id === null || id === undefined) return null;
    return list.find((entry) => entry.id === id)?.name ?? null;
  }

  async function publicState(): Promise<State> {
    const now = Date.now();
    const [hosts, directory, conflicts] = await Promise.all([
      bb.sdk.hosts.list(), readDirectory(), readConflicts(),
    ]);
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    let queue: QueuedEntry[] = [];
    let running: { id: string; hostId: string | null }[] = [];
    try {
      [queue, running] = await Promise.all([readQueue(now), readRunning(now)]);
    } catch {
      // State is best-effort for the UI.
    }
    // Unfiltered queue.list() is prohibitively expensive on large servers, so
    // the live UI counts only this plugin's own held rows. prune-archived is the
    // explicit, on-demand path that scans every holder.
    const allQueue: QueueRowLike[] = queue.map((row) => ({
      id: row.id,
      threadId: row.threadId,
      createdAt: row.createdAt,
      pluginId: row.waitingOn?.kind === "plugin" ? (row.waitingOn.pluginId ?? null) : null,
      reason: row.reason ?? null,
    }));

    const waitByThread = new Map(queue.map((row) => [row.threadId, row.createdAt]));
    const allIds = [...new Set([...queue.map((row) => row.threadId), ...running.map((entry) => entry.id)])];
    const threadMap = new Map<string, SubjectWithHost>();
    await Promise.all(
      allIds.map(async (threadId) => {
        const thread = await readThread(threadId, now);
        if (thread !== null) {
          const queuedAt = waitByThread.get(threadId);
          threadMap.set(threadId, queuedAt === undefined ? thread : { ...thread, queuedAt });
        }
      }),
    );
    const originPlugins = [...new Set(
      [...threadMap.values()].map((thread) => thread.originPluginId).filter((value): value is string => value !== null && value !== ""),
    )].sort();

    const rankedRows = rank([...threadMap.values()].filter((thread) => waitByThread.has(thread.id)), config, now);
    const ranked = rankedRows.map((entry) => {
      const thread = entry.subject;
      return {
        threadId: thread.id,
        title: thread.title ?? thread.titleFallback ?? thread.id,
        base: entry.base, boost: entry.boost, effective: entry.effective,
        waitMinutes: entry.waitMinutes, hostId: thread.hostId,
        rule: entry.rule?.label ?? null,
        projectName: nameOf(directory.projects, thread.projectId),
        sectionName: nameOf(directory.sections, thread.sectionId),
        hostName: thread.hostId === null ? null : hostNames.get(thread.hostId) ?? null,
        reasonHuman: waitText(entry.waitMinutes),
        priorityLabel: priorityLabel(entry.effective),
      };
    });
    const rankById = new Map(ranked.map((row) => [row.threadId, row]));

    const grouped = groupByThread(allQueue);
    const errorQueued = grouped
      .filter((group) => threadMap.get(group.threadId)?.status === "error")
      .map((group) => {
        const thread = threadMap.get(group.threadId);
        return {
          threadId: group.threadId,
          title: thread?.title ?? thread?.titleFallback ?? group.threadId,
          messages: group.messages,
          hostName: thread?.hostId == null ? null : hostNames.get(thread.hostId) ?? null,
          sectionName: thread === undefined ? null : nameOf(directory.sections, thread.sectionId),
        };
      });
    const errorIds = new Set(errorQueued.map((entry) => entry.threadId));
    const queuedByThread = grouped
      .filter((group) => !errorIds.has(group.threadId) && !isArchived(threadMap.get(group.threadId)))
      .map((group) => {
        const thread = threadMap.get(group.threadId);
        const rankedRow = rankById.get(group.threadId);
        return {
          threadId: group.threadId,
          title: thread?.title ?? thread?.titleFallback ?? group.threadId,
          messages: group.messages,
          waitMinutes: rankedRow?.waitMinutes ?? Math.max(0, (now - group.firstCreatedAt) / 60_000),
          hostName: thread?.hostId == null ? null : hostNames.get(thread.hostId) ?? null,
          sectionName: thread === undefined ? null : nameOf(directory.sections, thread.sectionId),
          isError: false,
        };
      });
    const hostStates = hosts.map((host) => ({
      id: host.id, name: host.name, status: host.status,
      limit: resolveHostLimit(config, host.id, capacities.get(host.id) ?? null),
      running: running.filter((entry) => entry.hostId === host.id).length,
    }));
    const limitingHost = [...hostStates]
      .filter((host) => host.status === "connected")
      .sort((a, b) => (a.limit - a.running) - (b.limit - b.running))[0];
    const saturation = computeSaturation({
      runningGlobal: running.length,
      globalLimit: config.globalLimit,
      runningHost: limitingHost?.running ?? 0,
      hostLimit: limitingHost?.limit ?? null,
      hostName: limitingHost?.name ?? null,
      queuedThreads: queuedByThread.length,
      queuedMessages: allQueue.length,
      errorThreads: errorQueued.length,
    });
    const overrideStatsValues = Object.values(config.overrides);
    const byTier: Record<string, number> = {};
    for (const tier of overrideStatsValues) byTier[`P${tier}`] = (byTier[`P${tier}`] ?? 0) + 1;

    return {
      config,
      hosts: hosts.map((host) => ({
        id: host.id, name: host.name, status: host.status,
        availableParallelism: capacities.get(host.id) ?? null,
        automaticLimit: capacities.get(host.id) ?? 1,
        effectiveLimit: resolveHostLimit(config, host.id, capacities.get(host.id) ?? null),
        override: config.hostOverrides.find((entry) => entry.hostId === host.id)?.limit ?? null,
      })),
      running: running.map((entry) => {
        const thread = threadMap.get(entry.id);
        const rankedRow = rankById.get(entry.id);
        const effective = rankedRow?.effective ?? (thread === undefined ? config.defaultPriority : resolvePriority(thread, config).base);
        return {
          id: entry.id,
          hostId: entry.hostId,
          title: thread?.title ?? thread?.titleFallback ?? entry.id,
          base: rankedRow?.base ?? effective,
          effective,
          hostName: entry.hostId === null ? null : hostNames.get(entry.hostId) ?? null,
          priorityLabel: priorityLabel(effective),
        };
      }),
      queue: queue.map((row) => {
        const thread = threadMap.get(row.threadId);
        const rankedRow = rankById.get(row.threadId);
        return {
          id: row.id, threadId: row.threadId, createdAt: row.createdAt,
          reason: row.reason ?? null,
          pluginId: row.waitingOn?.kind === "plugin" ? (row.waitingOn.pluginId ?? null) : null,
          title: thread?.title ?? thread?.titleFallback ?? row.threadId,
          projectName: thread === undefined ? null : nameOf(directory.projects, thread.projectId),
          sectionName: thread === undefined ? null : nameOf(directory.sections, thread.sectionId),
          hostName: thread?.hostId == null ? null : hostNames.get(thread.hostId) ?? null,
          waitMinutes: rankedRow?.waitMinutes ?? Math.max(0, (now - row.createdAt) / 60_000),
          reasonHuman: humanReason(row.reason ?? (rankedRow === undefined ? null : humanReason("admitted"))),
        };
      }),
      ranked,
      shadow: (config.mode === "shadow" ? shadowLog.slice(-100) : []).map((entry) => ({
        ...entry,
        human: shadowHuman(entry),
      })),
      directory: { ...directory, originPlugins },
      conflicts,
      shadowComplete: true,
      saturation,
      queuedThreads: queuedByThread.length,
      queuedMessages: allQueue.length,
      errorThreads: errorQueued.length,
      errorQueued,
      queuedByThread,
      overrideStats: { total: overrideStatsValues.length, byTier },
    };
  }

  async function explain(threadId: string): Promise<Explanation> {
    const now = Date.now();
    const thread = await readThread(threadId, now);
    if (thread === null) throw new Error(`Unknown thread ${threadId}`);
    const [running, pending] = await Promise.all([readRunning(now), readQueue(now)]);
    const ownWait = pending.find((row) => row.threadId === threadId);
    const me: SubjectWithHost = { ...thread, queuedAt: ownWait?.createdAt ?? now };
    const resolved = resolvePriority(me, config);
    const effective = effectivePriority(resolved.base, Math.max(0, now - waitSince(me)), config);
    const threadMap = new Map<string, SubjectWithHost>();
    await Promise.all(
      pending.map(async (row) => {
        const candidate = await readThread(row.threadId, now);
        if (candidate !== null) threadMap.set(row.threadId, { ...candidate, queuedAt: row.createdAt });
      }),
    );
    const result = decide({ config, me, running, pending, threads: threadMap, capacities, reservedGrants, now });
    const hosts = await bb.sdk.hosts.list();
    const directory = await readDirectory();
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const ahead = rank([...threadMap.values()], config, now)
      .filter((entry) => entry.effective < effective || (entry.effective === effective && waitSince(entry.subject) < waitSince(me)))
      .slice(0, 3)
      .map((entry) => ({
        threadId: entry.subject.id,
        title: entry.subject.title ?? entry.subject.titleFallback ?? entry.subject.id,
        base: entry.base, boost: entry.boost, effective: entry.effective,
        waitMinutes: entry.waitMinutes, hostId: entry.subject.hostId,
        rule: entry.rule?.label ?? null,
        projectName: nameOf(directory.projects, entry.subject.projectId),
        sectionName: nameOf(directory.sections, entry.subject.sectionId),
        hostName: entry.subject.hostId === null ? null : hostNames.get(entry.subject.hostId) ?? null,
        reasonHuman: waitText(entry.waitMinutes),
        priorityLabel: priorityLabel(entry.effective),
      }));
    return {
      threadId, title: thread.title ?? thread.titleFallback ?? thread.id,
      base: resolved.base, boost: resolved.base - effective, effective,
      rule: resolved.rule?.label ?? null, override: resolved.override,
      limitingResource: result.limitingResource, free: result.free,
      higher: result.higher, equalAndOlder: result.equalAndOlder,
      queueLen: result.queueLen, reason: result.reason,
      reasonHuman: humanReason(result.reason),
      priorityLabel: priorityLabel(effective),
      ahead,
      hostName: thread.hostId === null ? null : hostNames.get(thread.hostId) ?? null,
      running: running.some((entry) => entry.id === threadId),
    };
  }

  async function pruneArchived(holder: string | null, dryRun: boolean, yes: boolean) {
    const now = Date.now();
    const rows = await readAllQueue(now);
    const ids = [...new Set(rows.map((row) => row.threadId))];
    const threads = new Map<string, SubjectWithHost | null>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const thread = await bb.sdk.threads.get({ threadId: id });
          threads.set(id, threadToSubject(thread, null));
        } catch {
          threads.set(id, null);
        }
      }),
    );
    const { archived, kept } = planPrune(rows, threads, holder);
    const sample = archived.slice(0, 5).map((row) => ({
      threadId: row.threadId, queuedMessageId: row.id, pluginId: row.pluginId,
    }));
    let deleted = 0;
    let failed = 0;
    if (yes && !dryRun) {
      for (const row of archived) {
        try {
          await bb.sdk.threads.queuedMessages.delete({ threadId: row.threadId, queuedMessageId: row.id });
          deleted += 1;
        } catch (error) {
          failed += 1;
          bb.log.warn(`prune-archived could not delete ${row.id}: ${String(error)}`);
        }
      }
      if (deleted > 0) {
        allQueueCache = null;
        invalidateCache();
        await bb.experimental_hooks.recheck("message.dispatch");
      }
    }
    return { scanned: rows.length, archived: archived.length, kept: kept.length, deleted, failed, sample, dryRun: dryRun || !yes };
  }

  bb.rpc.register(rpcContract, {
    getState: async () => publicState(),
    getConfiguration: () => config,
    setConfiguration: async (next) => {
      await saveConfiguration(next, "api");
      return config;
    },
    explain: async ({ threadId }) => explain(threadId),
    addRule: async (input) => {
      const candidate: Rule = {
        id: input.id?.trim() || newRuleId(), enabled: input.enabled ?? true,
        priority: input.priority, label: input.label, match: input.match,
      };
      ruleSchema.parse(candidate);
      await saveConfiguration({ ...config, rules: [...config.rules, candidate] }, "ui");
      return config;
    },
    moveRule: async ({ id, direction }) => {
      const rules = [...config.rules];
      const index = rules.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error(`Unknown rule ${id}`);
      const [moved] = rules.splice(index, 1);
      const target = direction === "up" ? index - 1 : direction === "down" ? index + 1 : direction === "top" ? 0 : rules.length;
      rules.splice(Math.max(0, Math.min(rules.length, target)), 0, moved!);
      await saveConfiguration({ ...config, rules }, "ui");
      return config;
    },
    toggleRule: async ({ id, enabled }) => {
      const rules = config.rules.map((entry) => (entry.id === id ? { ...entry, enabled } : entry));
      await saveConfiguration({ ...config, rules }, "ui");
      return config;
    },
    removeRule: async ({ id }) => {
      await saveConfiguration({ ...config, rules: config.rules.filter((entry) => entry.id !== id) }, "ui");
      return config;
    },
    searchThreads: async ({ query, limit }) => {
      const max = limit ?? 20;
      try {
        const [result, directory] = await Promise.all([
          bb.sdk.threads.search({ query, limitPerGroup: String(max) }),
          readDirectory(),
        ]);
        type SearchThread = { id: string; title: string | null; titleFallback?: string | null; projectId: string; sectionId: string | null; environmentHostId?: string | null };
        const groups = Object.values(result) as unknown as { results?: { thread: SearchThread }[] }[];
        const threads = groups
          .flatMap((group) => (group.results ?? []).map((entry) => entry.thread))
          .slice(0, max)
          .map((thread) => ({
            id: thread.id,
            title: thread.title ?? thread.titleFallback ?? thread.id,
            hostId: thread.environmentHostId ?? null,
            projectName: nameOf(directory.projects, thread.projectId),
            sectionName: nameOf(directory.sections, thread.sectionId),
          }));
        return { threads };
      } catch {
        return { threads: [] };
      }
    },
    shadowReport: () => ({
      lines: shadowLog.slice(-100).map((entry) => shadowHuman(entry)),
      decisions: (config.mode === "shadow" ? shadowLog.slice(-100) : []).map((entry) => ({ ...entry, human: shadowHuman(entry) })),
    }),
    pruneArchived: async ({ holder, dryRun, yes }) => pruneArchived(holder ?? null, dryRun ?? false, yes ?? false),
  });

  const CLI_USAGE = [
    "bb priority status [--json]",
    "bb priority on | off",
    "bb priority mode enforce | shadow",
    "bb priority default [<0-9|P0..P9>]",
    "bb priority set thread|project|section <id> <0-9|P0..P9> [--label TEXT]",
    "bb priority unset thread <id>",
    "bb priority rules list",
    "bb priority rules add --scope project|section|thread|title|pinned|plugin --id ID --priority N [--label TEXT] [--pattern REGEX]",
    "bb priority rules move <ruleId> up|down|top|bottom",
    "bb priority rules enable|disable|remove <ruleId>",
    "bb priority explain <threadId> [--json]",
    "bb priority next [--limit N] [--json]",
    "bb priority queue [--json]",
    "bb priority aging 20m|off [--min-tier 0-9]",
    "bb priority overrides [--json]",
    "bb priority prune-archived [--holder plugin:concurrency-limit] [--dry-run] [--yes]",
    "bb priority import-limits",
    "bb priority shadow-report",
    "bb priority reset",
  ].join("\n");

  function parseOptions(args: string[]): { positional: string[]; options: Record<string, string | boolean> } {
    const positional: string[] = [];
    const options: Record<string, string | boolean> = {};
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index]!;
      if (!token.startsWith("--")) {
        positional.push(token);
        continue;
      }
      const key = token.slice(2);
      const next = args[index + 1];
      if (key === "json" || next === undefined || next.startsWith("--")) options[key] = true;
      else {
        options[key] = next;
        index += 1;
      }
    }
    return { positional, options };
  }

  function emit(value: unknown, text: string, options: Record<string, string | boolean>) {
    return { exitCode: 0, stdout: options.json === true ? JSON.stringify(value) : text };
  }

  function fail(text: string) {
    return { exitCode: 1, stderr: text };
  }

  bb.cli.register({
    name: "priority",
    summary: "Configure thread priority scheduling and limits",
    commands: CLI_USAGE.split("\n").map((line) => ({ name: line.split(" ")[1] ?? "command", usage: `  ${line}`, summary: line.split(" ")[1] ?? "command" })),
    async run(argv) {
      const { positional, options } = parseOptions(argv);
      const [command, subcommand, ...rest] = positional;
      switch (command) {
        case undefined:
        case "help":
          return { exitCode: 0, stdout: CLI_USAGE };
        case "status": {
          const state = await publicState();
          const text = [
            `Priority scheduling: ${config.enabled ? (config.mode === "shadow" ? "on (shadow)" : "on (enforce)") : "off (limits only)"}`,
            `Overall: ${config.globalLimit === null ? "unlimited" : config.globalLimit}`,
            `Default priority: P${config.defaultPriority}`,
            `Rules: ${config.rules.length}; overrides: ${state.overrideStats.total}`,
            `Queued: ${state.queuedThreads} threads / ${state.queuedMessages} messages (${state.errorThreads} in error)`,
            `Saturation: ${state.saturation.running}/${state.saturation.limit ?? "unlimited"} · free ${state.saturation.free} · overSubscribed ${state.saturation.overSubscribed}`,
            ...state.hosts.map((host) => `  ${host.name}: ${host.effectiveLimit} (${host.override === null ? "auto" : "override"})`),
          ].join("\n");
          return emit(state, text, options);
        }
        case "on":
          await saveConfiguration({ ...config, enabled: true }, "cli");
          return emit({ enabled: true }, "Priority scheduling on", options);
        case "off":
          await saveConfiguration({ ...config, enabled: false }, "cli");
          return emit({ enabled: false }, "Priority scheduling off", options);
        case "mode": {
          if (subcommand !== "enforce" && subcommand !== "shadow") return fail("Mode must be enforce or shadow.");
          await saveConfiguration({ ...config, mode: subcommand }, "cli");
          return emit({ mode: config.mode }, `Mode: ${config.mode}`, options);
        }
        case "default": {
          if (subcommand === undefined) {
            return emit({ defaultPriority: config.defaultPriority }, `Default priority: P${config.defaultPriority}`, options);
          }
          const priority = parsePriorityArg(subcommand);
          if (priority === null) return fail("Default priority must be 0-9 or P0..P9.");
          await saveConfiguration({ ...config, defaultPriority: priority }, "cli");
          return emit({ defaultPriority: priority }, `Default priority: P${priority}`, options);
        }
        case "set": {
          const [scope, id, value] = [subcommand, rest[0], rest[1]];
          const priority = value === undefined ? null : parsePriorityArg(value);
          if (id === undefined || priority === null) return fail("Usage: bb priority set thread|project|section <id> <0-9|P0..P9>");
          if (scope === "thread") {
            await saveConfiguration({ ...config, overrides: { ...config.overrides, [id]: priority } }, "cli");
            return emit({ threadId: id, priority }, `Set ${id} to P${priority}`, options);
          }
          const field = scope === "project" ? "projectIds" : scope === "section" ? "sectionIds" : null;
          if (field === null) return fail("Scope must be thread, project or section.");
          const label = String(options.label ?? `${scope} ${id}`);
          const existing = config.rules.find((rule) => rule.label === label && rule.match[field]?.includes(id));
          const rules = existing
            ? config.rules.map((rule) => (rule === existing ? { ...rule, priority } : rule))
            : [...config.rules, { id: newRuleId(), enabled: true, priority, label, match: { [field]: [id] } } as Rule];
          await saveConfiguration({ ...config, rules }, "cli");
          return emit({ scope, id, priority }, `Set ${scope} ${id} to P${priority}`, options);
        }
        case "unset": {
          if (subcommand !== "thread" || rest[0] === undefined) return fail("Usage: bb priority unset thread <id>");
          const overrides = { ...config.overrides };
          delete overrides[rest[0]];
          await saveConfiguration({ ...config, overrides }, "cli");
          return emit({ removed: rest[0] }, `Unset ${rest[0]}`, options);
        }
        case "rules": {
          if (subcommand === "list") {
            const rows = config.rules.map((rule, index) => `${index + 1}. P${rule.priority} ${rule.enabled ? "" : "(off) "}${rule.label} [${rule.id}]`);
            return emit(config.rules, rows.join("\n") || "No rules.", options);
          }
          if (subcommand === "add") {
            const scope = String(options.scope ?? "");
            const priority = Number(options.priority);
            if (!Number.isInteger(priority) || priority < 0 || priority > 9) return fail("--priority must be 0-9");
            const match: Rule["match"] = {};
            if (scope === "thread") match.threadIds = [String(options.id ?? "")];
            else if (scope === "project") match.projectIds = [String(options.id ?? "")];
            else if (scope === "section") match.sectionIds = [String(options.id ?? "")];
            else if (scope === "title") match.titlePattern = String(options.pattern ?? "");
            else if (scope === "pinned") match.pinned = true;
            else if (scope === "plugin") match.originPluginId = String(options.id ?? "");
            else return fail("--scope must be thread, project, section, title, pinned or plugin");
            const candidate: Rule = { id: newRuleId(), enabled: true, priority, label: String(options.label ?? scope), match };
            ruleSchema.parse(candidate);
            await saveConfiguration({ ...config, rules: [...config.rules, candidate] }, "cli");
            return emit(candidate, `Added ${candidate.id} (P${priority})`, options);
          }
          const ruleId = rest[0];
          if (subcommand === "move") {
            const direction = rest[1];
            if (ruleId === undefined || !["up", "down", "top", "bottom"].includes(direction ?? "")) return fail("Usage: bb priority rules move <id> up|down|top|bottom");
            const rules = [...config.rules];
            const index = rules.findIndex((entry) => entry.id === ruleId);
            if (index < 0) return fail(`Unknown rule ${ruleId}`);
            const [moved] = rules.splice(index, 1);
            const target = direction === "up" ? index - 1 : direction === "down" ? index + 1 : direction === "top" ? 0 : rules.length;
            rules.splice(Math.max(0, Math.min(rules.length, target)), 0, moved!);
            await saveConfiguration({ ...config, rules }, "cli");
            return emit(rules, `Moved ${ruleId} ${direction}`, options);
          }
          if (subcommand === "enable" || subcommand === "disable") {
            if (ruleId === undefined) return fail(`Usage: bb priority rules ${subcommand} <id>`);
            const enabled = subcommand === "enable";
            await saveConfiguration({ ...config, rules: config.rules.map((entry) => (entry.id === ruleId ? { ...entry, enabled } : entry)) }, "cli");
            return emit({ id: ruleId, enabled }, `${subcommand === "enable" ? "Enabled" : "Disabled"} ${ruleId}`, options);
          }
          if (subcommand === "remove") {
            if (ruleId === undefined) return fail("Usage: bb priority rules remove <id>");
            await saveConfiguration({ ...config, rules: config.rules.filter((entry) => entry.id !== ruleId) }, "cli");
            return emit({ removed: ruleId }, `Removed ${ruleId}`, options);
          }
          return fail(CLI_USAGE);
        }
        case "explain": {
          if (subcommand === undefined) return fail("Usage: bb priority explain <threadId>");
          const result = await explain(subcommand);
          const text = [
            `${result.title}: P${result.effective} (base P${result.base}, boost ${result.boost})`,
            `Rule: ${result.rule ?? (result.override ? "thread override" : "default")}`,
            `Limiting: ${result.limitingResource ?? "none"}; free ${result.free}; higher ${result.higher}; equal-older ${result.equalAndOlder}`,
            `Reason: ${result.reason}`,
          ].join("\n");
          return emit(result, text, options);
        }
        case "next": {
          const limitRaw = Number(options.limit ?? 10);
          const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 10;
          const state = await publicState();
          const eligible = options["include-errors"] === true
            ? state.ranked
            : state.ranked.filter((row) => !state.errorQueued.some((error) => error.threadId === row.threadId));
          const rows = eligible.slice(0, limit);
          const text = rows.length === 0 ? "No pending threads." : rows.map((row, index) => `${index + 1}. P${row.effective} (base P${row.base}) ${row.title}`).join("\n");
          return emit(rows, text, options);
        }
        case "queue": {
          const state = await publicState();
          const tier = new Map(state.ranked.map((row) => [row.threadId, row.effective]));
          const rows = state.queuedByThread.map((group) => ({
            threadId: group.threadId, title: group.title, tier: tier.get(group.threadId) ?? null,
            hostName: group.hostName, messages: group.messages, waitMinutes: group.waitMinutes,
          }));
          const errorRows = state.errorQueued.map((group) => ({
            threadId: group.threadId, title: group.title, messages: group.messages, isError: true,
          }));
          const text = [
            ...rows.map((row) => `P${row.tier ?? "?"} ${row.title} (${row.messages} сообщ.)`),
            ...errorRows.map((row) => `ERROR ${row.title} (${row.messages} сообщ.)`),
          ].join("\n") || "Queue empty.";
          return emit({ threads: rows, errors: errorRows, totalThreads: state.queuedThreads, totalMessages: state.queuedMessages }, text, options);
        }
        case "overrides": {
          const entries = Object.entries(config.overrides).map(([threadId, priority]) => ({ threadId, priority }));
          const text = entries.length === 0 ? "No thread overrides." : entries.map((entry) => `P${entry.priority} ${entry.threadId}`).join("\n");
          const byTier: Record<string, number> = {};
          for (const entry of entries) byTier[`P${entry.priority}`] = (byTier[`P${entry.priority}`] ?? 0) + 1;
          return emit({ total: entries.length, byTier, entries }, text, options);
        }
        case "prune-archived": {
          const holder = typeof options.holder === "string" ? options.holder : null;
          const dryRun = options["dry-run"] === true;
          const yes = options.yes === true;
          const result = await pruneArchived(holder, dryRun, yes);
          const text = [
            `Scanned ${result.scanned} rows: ${result.archived} archived/deleted, ${result.kept} kept.`,
            `Deleted ${result.deleted}; failed ${result.failed}; mode ${result.dryRun ? "dry-run" : "apply"}.`,
            ...result.sample.map((row) => `  ${row.threadId} ${row.queuedMessageId} ${row.pluginId ?? "-"}`),
          ].join("\n");
          return emit(result, text, options);
        }
        case "aging": {
          const value = String(subcommand ?? "").toLowerCase();
          let minTier = config.aging.minTier;
          if (options["min-tier"] !== undefined) {
            const parsed = Number(options["min-tier"]);
            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 9) return fail("--min-tier must be 0-9");
            minTier = parsed;
          }
          const aging = value === "off" ? { ...config.aging, enabled: false, minTier } : value === "" ? { ...config.aging, minTier } : (() => {
            const match = /^(\d+)m?$/u.exec(value);
            if (match === null) return null;
            const minutes = Number(match[1]);
            if (minutes < 1 || minutes > 10080) return null;
            return { ...config.aging, enabled: true, afterMinutes: minutes, minTier };
          })();
          if (aging === null) return fail("Usage: bb priority aging 20m|off [--min-tier 0-9]");
          await saveConfiguration({ ...config, aging }, "cli");
          return emit(aging, `Aging: ${value === "off" ? "off" : aging.afterMinutes + "m"} · floor P${minTier}`, options);
        }
        case "import-limits": {
          try {
            const result = await bb.sdk.plugins.callRpc({
              pluginId: "concurrency-limit", method: "getConfiguration", input: null,
              outputSchema: z.object({
                globalLimit: z.number().int().nullable(),
                hostOverrides: z.array(z.object({ hostId: z.string(), limit: z.number().int() })),
              }).passthrough(),
            });
            await saveConfiguration({ ...config, globalLimit: result.globalLimit, hostOverrides: result.hostOverrides }, "import");
            return emit({ globalLimit: config.globalLimit, hostOverrides: config.hostOverrides }, `Imported global=${config.globalLimit}, hosts=${config.hostOverrides.length}`, options);
          } catch (error) {
            return fail(`Could not import limits: ${String(error)}`);
          }
        }
        case "shadow-report": {
          const lines = shadowLog.slice(-100);
          return emit(lines, lines.join("\n") || "No shadow decisions yet.", options);
        }
        case "reset": {
          await saveConfiguration({ ...DEFAULT_CONFIGURATION, updatedAt: Date.now() }, "cli");
          return emit(config, "Configuration reset", options);
        }
        default:
          return fail(CLI_USAGE);
      }
    },
  });

  bb.experimental_hooks.on("message.dispatch", decideHook);

  for (const event of ["thread.idle", "thread.failed", "thread.archived", "thread.deleted", "thread.active"] as const) {
    bb.events.on(event, ({ thread }) => {
      reservedGrants.release(thread.id);
      invalidateCache(thread.id);
      void bb.experimental_hooks.recheck("message.dispatch");
    });
  }
  for (const event of ["message.dispatched", "message.cancelled"] as const) {
    bb.events.on(event, ({ entry }) => {
      reservedGrants.release(entry.threadId);
      invalidateCache(entry.threadId);
    });
  }

  bb.background.service("janitor", {
    async start(signal) {
      await refreshCapacities(signal).catch((error) => {
        if (!signal.aborted) bb.log.warn(`Initial capacity probe failed: ${String(error)}`);
      });
      while (!signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 60_000);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (signal.aborted) break;
        try {
          await refreshCapacities(signal);
          const rows = await readQueue(Date.now());
          let removed = 0;
          for (const row of rows) {
            const thread = await readThread(row.threadId, Date.now());
            if (thread === null || !isStartable(thread)) {
              try {
                await bb.sdk.threads.queuedMessages.delete({ threadId: row.threadId, queuedMessageId: row.id });
                removed += 1;
              } catch (error) {
                bb.log.warn(`Janitor could not delete wait row ${row.id}: ${String(error)}`);
              }
            }
          }
          reservedGrants.prune(Date.now());
          if (removed > 0) {
            invalidateCache();
            await bb.experimental_hooks.recheck("message.dispatch");
          }
        } catch (error) {
          if (!signal.aborted) bb.log.warn(`Janitor pass failed: ${String(error)}`);
        }
      }
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
