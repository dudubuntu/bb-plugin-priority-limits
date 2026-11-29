import { z } from "zod";

export const CONFIG_VERSION = 1;

export const prioritySchema = z.number().int().min(0).max(9);
export const limitSchema = z.number().int().min(0).max(10000);
export const idSchema = z.string().regex(/^[a-z0-9_-]+$/, "id must contain only a-z, 0-9, _ and -");

const hostOverrideSchema = z
  .object({ hostId: z.string().min(1).max(256), limit: limitSchema })
  .strict();

const ruleMatchSchema = z
  .object({
    threadIds: z.array(z.string().min(1)).max(256).optional(),
    projectIds: z.array(z.string().min(1)).max(256).optional(),
    sectionIds: z.array(z.string().min(1)).max(256).optional(),
    titlePattern: z.string().max(512).optional(),
    pinned: z.boolean().optional(),
    originPluginId: z.string().min(1).max(256).optional(),
  })
  .strict();

export const ruleSchema = z
  .object({
    id: idSchema,
    enabled: z.boolean(),
    priority: prioritySchema,
    label: z.string().min(1).max(200),
    match: ruleMatchSchema,
  })
  .strict();

export type Rule = z.infer<typeof ruleSchema>;
export type RuleMatch = z.infer<typeof ruleMatchSchema>;

const agingSchema = z
  .object({
    enabled: z.boolean(),
    afterMinutes: z.number().int().min(1).max(10080),
    step: z.number().int().min(1).max(9),
    minTier: prioritySchema,
  })
  .strict();

const capSchema = z
  .object({ minRunning: z.number().int().min(0).max(10000).optional(), maxRunning: z.number().int().min(0).max(10000).optional() })
  .strict();

export const configurationSchema = z
  .object({
    version: z.literal(CONFIG_VERSION),
    enabled: z.boolean(),
    mode: z.enum(["enforce", "shadow"]),
    globalLimit: limitSchema.nullable(),
    hostOverrides: z.array(hostOverrideSchema).max(256),
    defaultPriority: prioritySchema,
    aging: agingSchema,
    rules: z.array(ruleSchema).max(256),
    overrides: z.record(z.string().min(1), prioritySchema),
    caps: z.record(z.string().regex(/^P[0-9]$/), capSchema),
    reservationTtlMs: z.number().int().min(1000).max(300000),
    updatedAt: z.number().int().nonnegative(),
    updatedBy: z.enum(["ui", "cli", "api", "import"]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const override of value.hostOverrides) {
      if (seen.has(override.hostId)) {
        ctx.addIssue({ code: "custom", message: `Duplicate host override for ${override.hostId}`, path: ["hostOverrides"] });
      }
      seen.add(override.hostId);
    }
    const ruleIds = new Set<string>();
    for (const rule of value.rules) {
      if (ruleIds.has(rule.id)) {
        ctx.addIssue({ code: "custom", message: `Duplicate rule id ${rule.id}`, path: ["rules"] });
      }
      ruleIds.add(rule.id);
      if (rule.match.titlePattern !== undefined) {
        try {
          new RegExp(rule.match.titlePattern, "iu");
        } catch {
          ctx.addIssue({ code: "custom", message: `Invalid titlePattern in rule ${rule.id}`, path: ["rules"] });
        }
      }
    }
  });

export type Configuration = z.infer<typeof configurationSchema>;

export const DEFAULT_CONFIGURATION: Configuration = {
  version: CONFIG_VERSION,
  enabled: false,
  mode: "shadow",
  globalLimit: null,
  hostOverrides: [],
  defaultPriority: 5,
  aging: { enabled: true, afterMinutes: 20, step: 1, minTier: 0 },
  rules: [],
  overrides: {},
  caps: {},
  reservationTtlMs: 20000,
  updatedAt: 0,
  updatedBy: "api",
};

const legacyConfigurationSchema = z
  .object({
    globalLimit: limitSchema.nullable().optional(),
    hostOverrides: z.array(hostOverrideSchema).optional(),
  })
  .strict();

/** Accept v1 config as-is, import builtin-shaped v0, or fall back to defaults. */
export function loadConfiguration(raw: unknown): Configuration {
  const current = configurationSchema.safeParse(raw);
  if (current.success) return current.data;
  const legacy = legacyConfigurationSchema.safeParse(raw);
  if (legacy.success) {
    return {
      ...DEFAULT_CONFIGURATION,
      globalLimit: legacy.data.globalLimit ?? DEFAULT_CONFIGURATION.globalLimit,
      hostOverrides: legacy.data.hostOverrides ?? [],
    };
  }
  return { ...DEFAULT_CONFIGURATION };
}

export function normalizeConfiguration(input: Configuration): Configuration {
  return {
    ...input,
    hostOverrides: [...input.hostOverrides].sort((a, b) => a.hostId.localeCompare(b.hostId)),
    rules: input.rules.map((rule) => ({
      ...rule,
      match: Object.fromEntries(
        Object.entries(rule.match).filter(([, value]) => value !== undefined && value !== null),
      ) as RuleMatch,
    })),
  };
}

/** Automatic host limit: one running thread per available processor. */
export function automaticHostLimit(processors: number | null): number {
  return processors === null ? 1 : processors;
}

export function resolveHostLimit(config: Configuration, hostId: string, processors: number | null): number {
  const override = config.hostOverrides.find((entry) => entry.hostId === hostId);
  return override === undefined ? automaticHostLimit(processors) : override.limit;
}

export function parsePriorityArg(value: string): number | null {
  if (/^P[0-9]$/iu.test(value)) return Number(value.slice(1));
  if (/^\d+$/u.test(value)) {
    const number = Number(value);
    return number <= 9 ? number : null;
  }
  return null;
}
