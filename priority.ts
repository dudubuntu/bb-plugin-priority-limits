import type { Configuration, Rule } from "./config.js";

export interface PrioritySubject {
  id: string;
  title?: string | null;
  titleFallback?: string | null;
  projectId?: string | null;
  sectionId?: string | null;
  pinnedAt?: number | null;
  originPluginId?: string | null;
  createdAt: number;
  /** When the dispatch entered this plugin's wait queue; falls back to thread createdAt. */
  queuedAt?: number | null;
  hostId?: string | null;
}

/** Wait time is measured from the queued row, not from thread creation. */
export function waitSince(subject: PrioritySubject): number {
  return subject.queuedAt ?? subject.createdAt;
}

export interface PriorityMatch {
  base: number;
  rule: Rule | null;
  override: boolean;
}

export interface RankedSubject<T extends PrioritySubject> {
  subject: T;
  base: number;
  boost: number;
  effective: number;
  waitMinutes: number;
  rule: Rule | null;
  override: boolean;
}

function matchesRule(rule: Rule, subject: PrioritySubject): boolean {
  const match = rule.match;
  if (!rule.enabled) return false;
  if (match.threadIds !== undefined && !match.threadIds.includes(subject.id)) return false;
  if (match.projectIds !== undefined && (subject.projectId === null || subject.projectId === undefined || !match.projectIds.includes(subject.projectId))) return false;
  if (match.sectionIds !== undefined && (subject.sectionId === null || subject.sectionId === undefined || !match.sectionIds.includes(subject.sectionId))) return false;
  if (match.pinned !== undefined) {
    const pinned = subject.pinnedAt !== null && subject.pinnedAt !== undefined;
    if (pinned !== match.pinned) return false;
  }
  if (match.originPluginId !== undefined && subject.originPluginId !== match.originPluginId) return false;
  if (match.titlePattern !== undefined) {
    const text = `${subject.title ?? ""} ${subject.titleFallback ?? ""}`;
    let regex: RegExp;
    try {
      regex = new RegExp(match.titlePattern, "iu");
    } catch {
      return false;
    }
    if (!regex.test(text)) return false;
  }
  const hasAny = Object.values(match).some((value) => value !== undefined);
  return hasAny;
}

export function resolvePriority(subject: PrioritySubject, config: Configuration): PriorityMatch {
  const override = config.overrides[subject.id];
  if (override !== undefined) return { base: override, rule: null, override: true };
  for (const rule of config.rules) {
    if (matchesRule(rule, subject)) return { base: rule.priority, rule, override: false };
  }
  return { base: config.defaultPriority, rule: null, override: false };
}

/** How far a tier can age down: the floor may never make the base worse. */
export function agingCeiling(base: number, config: Configuration): number {
  return Math.max(0, base - Math.min(base, config.aging.minTier));
}

export function agingBoost(base: number, waitedMs: number, config: Configuration): number {
  const { aging } = config;
  if (!aging.enabled || waitedMs <= 0) return 0;
  const steps = Math.floor(waitedMs / (aging.afterMinutes * 60_000));
  return Math.max(0, Math.min(agingCeiling(base, config), steps * aging.step));
}

export function effectivePriority(base: number, waitedMs: number, config: Configuration): number {
  const boost = agingBoost(base, waitedMs, config);
  return Math.max(base - boost, Math.min(base, config.aging.minTier));
}

export function rank<T extends PrioritySubject>(
  subjects: T[],
  config: Configuration,
  now: number,
): RankedSubject<T>[] {
  return subjects
    .map((subject) => {
      const { base, rule, override } = resolvePriority(subject, config);
      const waitedMs = Math.max(0, now - waitSince(subject));
      const boost = agingBoost(base, waitedMs, config);
      return {
        subject,
        base,
        boost,
        effective: Math.max(base - boost, Math.min(base, config.aging.minTier)),
        waitMinutes: waitedMs / 60_000,
        rule,
        override,
      };
    })
    .sort((a, b) => {
      if (a.effective !== b.effective) return a.effective - b.effective;
      const waited = waitSince(a.subject) - waitSince(b.subject);
      if (waited !== 0) return waited;
      return a.subject.id.localeCompare(b.subject.id);
    });
}

export interface AdmissionInput {
  free: number;
  myEffective: number;
  myCreatedAt: number;
  pending: RankedSubject<PrioritySubject>[];
}

export type AdmissionDecision =
  | { action: "proceed" }
  | { action: "wait"; reason: string };

/** Admit by global ranking with FIFO inside one tier; gated by a free-slot count. */
export function admit(input: AdmissionInput): AdmissionDecision {
  const { free, myEffective, myCreatedAt, pending } = input;
  if (free <= 0) return { action: "wait", reason: "no free slot" };
  const higher = pending.filter((entry) => entry.effective < myEffective).length;
  const equalAndOlder = pending.filter(
    (entry) => entry.effective === myEffective && waitSince(entry.subject) < myCreatedAt,
  ).length;
  if (free <= higher) {
    return { action: "wait", reason: `reserving slot for P${higher} work` };
  }
  if (free <= higher + equalAndOlder) {
    return { action: "wait", reason: "FIFO within tier" };
  }
  return { action: "proceed" };
}
