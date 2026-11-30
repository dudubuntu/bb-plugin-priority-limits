import type { State } from "./server";

const now = Date.now();

export const DEMO_STATE: State = {
  config: {
    version: 1,
    enabled: true,
    mode: "shadow",
    globalLimit: 24,
    hostOverrides: [
      { hostId: "host_build", limit: 8 },
      { hostId: "host_mac", limit: 6 },
    ],
    defaultPriority: 2,
    aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 0 },
    rules: [
      { id: "rl_demo_urgent", enabled: true, priority: 1, label: "Urgent ops", match: { sectionIds: ["sec_urgent"] } },
      { id: "rl_demo_launch", enabled: true, priority: 4, label: "Product launch", match: { sectionIds: ["sec_launch"] } },
      { id: "rl_demo_tests", enabled: true, priority: 9, label: "Tests and batches", match: { titlePattern: "test|batch" } },
    ],
    overrides: { thr_demo_incident: 0 },
    caps: {},
    reservationTtlMs: 20000,
    updatedAt: now,
    updatedBy: "ui",
  },
  hosts: [
    { id: "host_build", name: "build-01", status: "connected", availableParallelism: 12, automaticLimit: 12, effectiveLimit: 8, override: 8 },
    { id: "host_mac", name: "mac-studio", status: "connected", availableParallelism: 6, automaticLimit: 6, effectiveLimit: 6, override: 6 },
    { id: "host_offline", name: "offline-01", status: "disconnected", availableParallelism: 10, automaticLimit: 10, effectiveLimit: 1, override: null },
  ],
  running: [
    { id: "thr_demo_hero", hostId: "host_build", title: "Marketing site — hero rewrite", base: 3, effective: 3, waitMinutes: 0, hostName: "build-01", priorityLabel: "P3 Important" },
    { id: "thr_demo_design", hostId: "host_build", title: "Design system audit", base: 2, effective: 2, waitMinutes: 0, hostName: "build-01", priorityLabel: "P2 Urgent" },
    { id: "thr_demo_billing", hostId: "host_mac", title: "Billing migration", base: 4, effective: 4, waitMinutes: 0, hostName: "mac-studio", priorityLabel: "P4 Above normal" },
  ],
  queue: [
    { id: "q_demo_1", threadId: "thr_demo_incident", createdAt: now - 12 * 60_000, reason: "P1 pending: 1 higher; host 8/8", pluginId: "priority-limits", title: "Incident postmortem", projectName: "Internal Tools", sectionName: "Urgent ops", hostName: "build-01", waitMinutes: 12, reasonHuman: "Waiting for a slot on build-01" },
    { id: "q_demo_2", threadId: "thr_demo_checklist", createdAt: now - 8 * 60_000, reason: "P2 pending", pluginId: "priority-limits", title: "Launch checklist", projectName: "Acme Website", sectionName: "Product launch", hostName: "build-01", waitMinutes: 8, reasonHuman: "1 higher-priority thread is ahead" },
    { id: "q_demo_3", threadId: "thr_demo_docs", createdAt: now - 32 * 60_000, reason: "P5 pending", pluginId: "priority-limits", title: "Docs refresh", projectName: "Acme Website", sectionName: "Product launch", hostName: "build-01", waitMinutes: 32, reasonHuman: "Waiting for a slot on build-01" },
    { id: "q_demo_4", threadId: "thr_demo_research", createdAt: now - 64 * 60_000, reason: "P8 pending", pluginId: "priority-limits", title: "Background research", projectName: "Research", sectionName: "Background", hostName: "build-01", waitMinutes: 64, reasonHuman: "Waiting for a slot on build-01" },
  ],
  ranked: [
    { threadId: "thr_demo_incident", title: "Incident postmortem", base: 0, boost: 0, effective: 0, waitMinutes: 12, hostId: "host_build", rule: "Thread override", projectName: "Internal Tools", sectionName: "Urgent ops", hostName: "build-01", reasonHuman: "Waiting for a slot on build-01", priorityLabel: "P0 Critical" },
    { threadId: "thr_demo_checklist", title: "Launch checklist", base: 2, boost: 0, effective: 2, waitMinutes: 8, hostId: "host_build", rule: "Product launch", projectName: "Acme Website", sectionName: "Product launch", hostName: "build-01", reasonHuman: "1 higher-priority thread is ahead", priorityLabel: "P2 Urgent" },
    { threadId: "thr_demo_docs", title: "Docs refresh", base: 5, boost: 0, effective: 5, waitMinutes: 32, hostId: "host_build", rule: "Product launch", projectName: "Acme Website", sectionName: "Product launch", hostName: "build-01", reasonHuman: "Waiting for a slot on build-01", priorityLabel: "P5 Normal" },
    { threadId: "thr_demo_research", title: "Background research", base: 8, boost: 0, effective: 8, waitMinutes: 64, hostId: "host_build", rule: "Default", projectName: "Research", sectionName: "Background", hostName: "build-01", reasonHuman: "Waiting for a slot on build-01", priorityLabel: "P8 Background" },
  ],
  shadow: [
    { ts: now - 60_000, threadId: "thr_demo_incident", title: "Incident postmortem", base: 0, boost: 0, effective: 0, decision: "would-wait", reason: "no capacity: host 8/8", free: 0, human: "Would wait: host is full" },
    { ts: now - 120_000, threadId: "thr_demo_hero", title: "Marketing site — hero rewrite", base: 3, boost: 0, effective: 3, decision: "would-proceed", reason: "admitted", free: 1, human: "Would start now" },
  ],
  directory: {
    projects: [
      { id: "proj_demo_site", name: "Acme Website" },
      { id: "proj_demo_tools", name: "Internal Tools" },
      { id: "proj_demo_research", name: "Research" },
    ],
    sections: [
      { id: "sec_urgent", name: "Urgent ops" },
      { id: "sec_launch", name: "Product launch" },
      { id: "sec_background", name: "Background" },
    ],
    originPlugins: ["agent-roles", "automations"],
  },
  conflicts: { builtinConcurrencyLimit: true },
  shadowComplete: true,
  saturation: {
    running: 12, limit: 11, free: 0, overSubscribed: true,
    queuedThreads: 4, queuedMessages: 6, errorThreads: 1,
    resource: "build-01",
    banner: "Перегруз: 12/11. Новые треды не стартуют, пока не освободятся 2 слота.",
  },
  queuedThreads: 4,
  queuedMessages: 6,
  errorThreads: 1,
  errorQueued: [
    { threadId: "thr_demo_error", title: "Failed batch import", messages: 1, hostName: "build-01", sectionName: "Urgent ops" },
  ],
  queuedByThread: [
    { threadId: "thr_demo_incident", title: "Incident postmortem", messages: 2, waitMinutes: 12, hostName: "build-01", sectionName: "Urgent ops", isError: false },
    { threadId: "thr_demo_checklist", title: "Launch checklist", messages: 1, waitMinutes: 8, hostName: "build-01", sectionName: "Product launch", isError: false },
    { threadId: "thr_demo_docs", title: "Docs refresh", messages: 2, waitMinutes: 32, hostName: "build-01", sectionName: "Product launch", isError: false },
    { threadId: "thr_demo_research", title: "Background research", messages: 1, waitMinutes: 64, hostName: "build-01", sectionName: "Background", isError: false },
  ],
  overrideStats: { total: 27, byTier: { P0: 14, P1: 5, P2: 8 } },
};
