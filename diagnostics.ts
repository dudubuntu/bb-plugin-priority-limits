export interface QueueRowLike {
  id: string;
  threadId: string;
  createdAt: number;
  pluginId: string | null;
  reason: string | null;
}

export interface ThreadRowLike {
  id: string;
  status?: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
}

export interface SaturationInput {
  runningGlobal: number;
  globalLimit: number | null;
  runningHost: number;
  hostLimit: number | null;
  hostName: string | null;
  queuedThreads: number;
  queuedMessages: number;
  errorThreads: number;
}

export interface Saturation {
  running: number;
  limit: number | null;
  free: number;
  overSubscribed: boolean;
  queuedThreads: number;
  queuedMessages: number;
  errorThreads: number;
  resource: string;
  banner: string | null;
}

export function computeSaturation(input: SaturationInput): Saturation {
  const freeGlobal = input.globalLimit === null ? Number.POSITIVE_INFINITY : input.globalLimit - input.runningGlobal;
  const freeHost = input.hostLimit === null ? Number.POSITIVE_INFINITY : input.hostLimit - input.runningHost;
  const hostIsLimiting = freeHost < freeGlobal;
  const limit = hostIsLimiting ? input.hostLimit : input.globalLimit;
  const running = hostIsLimiting ? input.runningHost : input.runningGlobal;
  const free = Math.max(0, Math.min(freeGlobal, freeHost));
  const overSubscribed = input.hostLimit !== null && input.runningHost > input.hostLimit;
  const resource = hostIsLimiting ? (input.hostName ?? "host") : "all hosts";
  let banner: string | null = null;
  if (overSubscribed && limit !== null) {
    const mustFinish = running - limit + 1;
    banner = `Перегруз: ${running}/${limit}. Новые треды не стартуют, пока не освободятся ${mustFinish} слота.`;
  } else if (free <= 0 && limit !== null) {
    banner = `Все ${limit} слотов заняты. Следующий стартует, когда завершится один тред.`;
  } else if (input.errorThreads > 0) {
    banner = `${input.errorThreads} тредов в ошибке не запустятся без retry.`;
  }
  return {
    running,
    limit,
    free: Number.isFinite(free) ? free : 9999,
    overSubscribed,
    queuedThreads: input.queuedThreads,
    queuedMessages: input.queuedMessages,
    errorThreads: input.errorThreads,
    resource,
    banner,
  };
}

export interface GroupedThread<T extends QueueRowLike> {
  threadId: string;
  messages: number;
  firstCreatedAt: number;
  rows: T[];
}

export function groupByThread<T extends QueueRowLike>(rows: T[]): GroupedThread<T>[] {
  const groups = new Map<string, GroupedThread<T>>();
  for (const row of rows) {
    const group = groups.get(row.threadId);
    if (group === undefined) {
      groups.set(row.threadId, { threadId: row.threadId, messages: 1, firstCreatedAt: row.createdAt, rows: [row] });
    } else {
      group.messages += 1;
      group.firstCreatedAt = Math.min(group.firstCreatedAt, row.createdAt);
      group.rows.push(row);
    }
  }
  return [...groups.values()].sort((a, b) => a.firstCreatedAt - b.firstCreatedAt || a.threadId.localeCompare(b.threadId));
}

export function isArchived(thread: ThreadRowLike | null | undefined): boolean {
  return thread === null || thread === undefined || thread.status === "deleted" || thread.archivedAt != null || thread.deletedAt != null;
}

export interface PruneResult {
  scanned: number;
  archived: number;
  kept: number;
  deleted: number;
  failed: number;
  sample: { threadId: string; queuedMessageId: string; pluginId: string | null }[];
}

export function planPrune<T extends QueueRowLike>(
  rows: T[],
  threads: Map<string, ThreadRowLike | null>,
  holder: string | null,
): { archived: T[]; kept: T[] } {
  const archived: T[] = [];
  const kept: T[] = [];
  const wanted = holder?.startsWith("plugin:") ? holder.slice("plugin:".length) : holder;
  for (const row of rows) {
    const rowHolder = row.pluginId?.startsWith("plugin:") ? row.pluginId.slice("plugin:".length) : row.pluginId;
    const holderMatches = wanted === null || rowHolder === wanted;
    if (holderMatches && isArchived(threads.get(row.threadId))) archived.push(row);
    else kept.push(row);
  }
  return { archived, kept };
}
