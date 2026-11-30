import { useCallback, useEffect, useMemo, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract, State, Explanation } from "./server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { DEMO_STATE } from "./demo";
import {
  PRIORITY_LABELS,
  priorityBand,
  priorityLabel,
  runningText,
  waitText,
} from "./ui-data";

const STATE_CHANNEL = "configuration-changed";
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type RpcMethod = "setConfiguration" | "addRule" | "moveRule" | "toggleRule" | "removeRule";
type Tab = "overview" | "rules" | "queue" | "explain";
type SearchThread = { id: string; title: string; hostId: string | null; projectName: string | null; sectionName: string | null };

const STATE_COPY: Record<string, { label: string; hint: string }> = {
  limits: { label: "Лимиты", hint: "Работают только лимиты. Приоритеты не влияют на запуск." },
  shadow: { label: "Тень", hint: "Решения записываются в журнал. Запуск не меняется." },
  enforce: { label: "Включено", hint: "Приоритеты и лимиты применяются к новым запускам." },
};

function modeOf(config: State["config"]): "limits" | "shadow" | "enforce" {
  if (!config.enabled) return "limits";
  return config.mode === "shadow" ? "shadow" : "enforce";
}

const DEMO = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("demo");

function usePluginState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State | null>(DEMO ? DEMO_STATE : null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    if (DEMO) return;
    rpc.call("getState").then((next) => {
      setState(next);
      setError(null);
    }, (cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [rpc]);
  useEffect(() => { refetch(); }, [refetch]);
  useEffect(() => {
    const timer = setInterval(refetch, 10_000);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime(STATE_CHANNEL, refetch);
  const mutate = useCallback((method: RpcMethod | "searchThreads", input: unknown) => {
    return rpc.call(method, input as never).then((result) => {
      if (method !== "searchThreads") refetch();
      return result;
    }, (cause: unknown) => {
      setError(`Не удалось сохранить: ${cause instanceof Error ? cause.message : String(cause)}`);
      throw cause;
    });
  }, [rpc, refetch]);
  return { rpc, state, error, refetch, mutate };
}

const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const tap = "min-h-11";

function PriorityBadge({ tier, muted, compact }: { tier: number; muted?: boolean; compact?: boolean }) {
  const band = priorityBand(tier);
  return (
    <span className={cn(
      "inline-flex shrink-0 items-center justify-center rounded-md border px-2 py-1 text-[11px] font-medium",
      compact ? "min-w-9" : "min-w-16",
      band === "critical" && "border-destructive/30 bg-destructive/15 text-destructive",
      band === "important" && "border-amber-500/30 bg-amber-500/15 text-amber-600 dark:text-amber-400",
      band === "normal" && "border-border bg-muted text-foreground",
      band === "background" && "border-border bg-muted/60 text-muted-foreground",
      muted && "opacity-55",
    )}>
      {compact ? `P${tier}` : priorityLabel(tier)}
    </span>
  );
}

function MonoTid({ id }: { id: string }) {
  return <span className="font-mono text-[10px] text-muted-foreground">{id}</span>;
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {hint === undefined ? null : <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function StatusHero({ state, mutate }: { state: State; mutate: ReturnType<typeof usePluginState>["mutate"] }) {
  const [confirm, setConfirm] = useState(false);
  const [ack, setAck] = useState(false);
  const current = modeOf(state.config);
  const copy = STATE_COPY[current]!;
  const runningCount = state.running.length;
  const waitingCount = state.queue.length;
  const limit = state.config.globalLimit ?? "∞";
  const apply = (next: "limits" | "shadow" | "enforce") => {
    if (next === "enforce") {
      setConfirm(true);
      return;
    }
    void mutate("setConfiguration", {
      ...state.config,
      enabled: next !== "limits",
      mode: next === "shadow" ? "shadow" : state.config.mode,
    }).catch(() => undefined);
  };
  const confirmEnforce = () => {
    void mutate("setConfiguration", { ...state.config, enabled: true, mode: "enforce" })
      .then(() => { setConfirm(false); setAck(false); })
      .catch(() => undefined);
  };
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-center gap-2">
          <span className={cn(
            "size-2.5 shrink-0 rounded-full",
            current === "limits" && "bg-muted-foreground",
            current === "shadow" && "bg-amber-500",
            current === "enforce" && "bg-emerald-500",
          )} />
          <span className="text-sm font-medium">{copy.label}</span>
        </div>
        <div role="group" aria-label="Режим приоритетов" className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
          {(["limits", "shadow", "enforce"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={current === key}
              onClick={() => apply(key)}
              className={cn(
                tap, "rounded-md px-2 text-xs font-medium transition-colors", focus,
                current === key ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {STATE_COPY[key]!.label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">{copy.hint}</p>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Сейчас: {runningCount} запущено · {waitingCount} ждёт · лимит {limit}
      </p>
      {confirm ? (
        <div className="mt-3 space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
          <p className="text-sm font-medium">Включить приоритеты?</p>
          <p className="text-xs text-muted-foreground">
            Плагин начнёт задерживать низкоприоритетные треды. Builtin concurrency-limit
            должен быть выключен, иначе лимиты будут считаться дважды.
          </p>
          <label className="flex min-h-11 items-center gap-2 text-xs">
            <input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} className="size-4 accent-primary" />
            Понимаю, что запуск тредов изменится
          </label>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" className={tap} onClick={() => { setConfirm(false); setAck(false); }}>Отмена</Button>
            <Button size="sm" className={tap} disabled={!ack} onClick={confirmEnforce}>Включить приоритеты</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ConflictBanner({ state }: { state: State }) {
  if (modeOf(state.config) !== "enforce" || !state.conflicts.builtinConcurrencyLimit) return null;
  return (
    <div role="alert" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
      <p>Builtin concurrency-limit всё ещё включён. Отключи его, иначе лимиты сработают дважды.</p>
      <code className="mt-2 block rounded bg-background/60 px-2 py-1 font-mono text-[10px]">bb plugin disable concurrency-limit</code>
    </div>
  );
}

function Tabs({ tab, setTab }: { tab: Tab; setTab: (tab: Tab) => void }) {
  const items: { key: Tab; label: string }[] = [
    { key: "overview", label: "Обзор" },
    { key: "rules", label: "Правила" },
    { key: "queue", label: "Очередь" },
    { key: "explain", label: "Разбор" },
  ];
  return (
    <div role="tablist" aria-label="Разделы Priority Limits" className="sticky top-0 z-10 -mx-4 border-b border-border bg-background/95 px-4 py-2 backdrop-blur">
      <div className="mx-auto flex w-full max-w-3xl gap-1">
        {items.map((item) => (
          <button
            key={item.key}
            role="tab"
            type="button"
            aria-selected={tab === item.key}
            onClick={() => setTab(item.key)}
            className={cn(
              tap, "flex-1 rounded-md px-2 text-xs font-medium transition-colors", focus,
              tab === item.key ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function OverView({ state, mutate, setTab }: {
  state: State; mutate: ReturnType<typeof usePluginState>["mutate"]; setTab: (tab: Tab) => void;
}) {
  const [shadowFilter, setShadowFilter] = useState<"all" | "wait" | "pass">("all");
  const top = state.ranked.slice(0, 3);
  const shadow = state.shadow.slice(-20).reverse().filter((entry) => {
    if (shadowFilter === "wait") return entry.decision === "would-wait";
    if (shadowFilter === "pass") return entry.decision !== "would-wait";
    return true;
  });
  const quickStart = (sectionName: string, tier: number) => {
    const section = state.directory.sections.find((entry) => entry.name.toLowerCase().includes(sectionName.toLowerCase()));
    if (section === undefined) {
      setTab("rules");
      return;
    }
    void mutate("addRule", {
      priority: tier,
      label: `Секция ${section.name}`,
      match: { sectionIds: [section.id] },
    }).catch(() => undefined);
  };
  return (
    <div className="space-y-5">
      <Section title="Что запустится дальше" hint="Порядок на следующем проходе диспетчера.">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          {top.length === 0 ? (
            <p className="p-4 text-xs text-muted-foreground">
              Сейчас очередь пуста — все слоты свободны или треды уже запущены.
            </p>
          ) : top.map((row, index) => (
            <button
              key={row.threadId}
              type="button"
              onClick={() => setTab("queue")}
              className={cn(
                tap, "flex w-full items-center gap-2 border-b border-border px-3 py-2 text-left last:border-b-0 hover:bg-muted/40", focus,
              )}
            >
              <span className="w-5 shrink-0 text-right font-mono text-[11px] text-muted-foreground">#{index + 1}</span>
              <PriorityBadge tier={row.effective} compact />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs">{row.title}</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {row.sectionName ?? row.projectName ?? row.hostName ?? "без секции"}
                </span>
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">{waitText(row.waitMinutes)}</span>
            </button>
          ))}
        </div>
      </Section>

      <LimitsEditor state={state} mutate={mutate} />

      <Section title="Шкала приоритетов" hint="Меньше число — раньше запуск.">
        <div className="grid grid-cols-2 gap-2">
          {[
            { tiers: "P0–P1", label: "Критично", cls: "border-destructive/30 bg-destructive/15 text-destructive" },
            { tiers: "P2–P3", label: "Важно", cls: "border-amber-500/30 bg-amber-500/15 text-amber-600 dark:text-amber-400" },
            { tiers: "P4–P6", label: "Обычно", cls: "border-border bg-muted text-foreground" },
            { tiers: "P7–P9", label: "Фон", cls: "border-border bg-muted/60 text-muted-foreground" },
          ].map((band) => (
            <div key={band.tiers} className={cn("rounded-lg border px-2 py-2 text-xs", band.cls)}>
              <span className="font-mono font-medium">{band.tiers}</span> {band.label}
            </div>
          ))}
        </div>
      </Section>

      <Section title="Быстрый старт" hint="Примеры правил — нажми, чтобы добавить готовое.">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" className={tap} onClick={() => quickStart("jobdemon", 1)}>Секция JobDemon → P1</Button>
          <Button variant="outline" size="sm" className={tap} onClick={() => quickStart("back", 3)}>Секция Back&Tick → P3</Button>
        </div>
      </Section>

      {state.config.mode === "shadow" ? (
        <Section title="Решения в тени" hint="Ничего не блокируется. Это решения, которые применил бы enforce.">
          <div className="flex gap-1" role="group" aria-label="Фильтр решений">
            {([["all", "Все"], ["wait", "Ждал бы"], ["pass", "Пропустил бы"]] as const).map(([key, label]) => (
              <button key={key} type="button" onClick={() => setShadowFilter(key)}
                aria-pressed={shadowFilter === key}
                className={cn(tap, "rounded-md border border-border px-2 text-[11px]", focus, shadowFilter === key ? "bg-muted text-foreground" : "text-muted-foreground")}>
                {label}
              </button>
            ))}
          </div>
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {shadow.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">Пока нет решений. Включи «Тень» и подожди новых сообщений.</p>
            ) : shadow.map((entry, index) => (
              <div key={index} className="border-b border-border px-3 py-2 text-xs last:border-b-0">
                <span className="block truncate">{entry.human}</span>
                <span className="block truncate text-[11px] text-muted-foreground">{entry.reason} · <MonoTid id={entry.threadId} /></span>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      <details className="rounded-xl border border-border bg-card p-3">
        <summary className={cn("flex min-h-11 cursor-pointer items-center text-sm font-medium", focus)}>Справка</summary>
        <div className="mt-2 space-y-2 text-xs text-muted-foreground">
          <p><strong className="text-foreground">Как работает допуск.</strong> Когда свободных слотов меньше, чем готовых тредов, первыми стартуют треды с меньшим P. Внутри одного P — кто раньше встал в очередь.</p>
          <p><strong className="text-foreground">Старение.</strong> Каждые {state.config.aging.afterMinutes} мин ожидания тред поднимается на шаг выше, но не выше P{state.config.aging.minTier}.</p>
          <p><strong className="text-foreground">Тень и включено.</strong> В тени решения только пишутся в журнал. Включённый режим реально задерживает треды.</p>
          <p><strong className="text-foreground">Из чата.</strong> <code>bb priority set thread &lt;id&gt; P1</code>, <code>bb priority explain &lt;id&gt;</code>, <code>bb priority next</code>.</p>
          <p><strong className="text-foreground">Безопасно.</strong> Не отключай builtin concurrency-limit без явного решения владельца.</p>
        </div>
      </details>
    </div>
  );
}

function LimitsEditor({ state, mutate }: { state: State; mutate: ReturnType<typeof usePluginState>["mutate"] }) {
  const config = state.config;
  const [globalInput, setGlobalInput] = useState(config.globalLimit === null ? "" : String(config.globalLimit));
  const [editingHost, setEditingHost] = useState<string | null>(null);
  const [hostInput, setHostInput] = useState("");
  useEffect(() => { setGlobalInput(config.globalLimit === null ? "" : String(config.globalLimit)); }, [config.globalLimit]);

  const saveGlobal = (explicit?: number | null) => {
    const trimmed = globalInput.trim();
    const value = explicit !== undefined ? explicit : trimmed === "" ? null : Number(trimmed);
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 10000)) return;
    void mutate("setConfiguration", { ...config, globalLimit: value }).catch(() => undefined);
  };
  const saveHost = (hostId: string, value: number | null) => {
    const others = config.hostOverrides.filter((entry) => entry.hostId !== hostId);
    void mutate("setConfiguration", {
      ...config,
      hostOverrides: value === null ? others : [...others, { hostId, limit: value }],
    }).then(() => setEditingHost(null)).catch(() => undefined);
  };

  return (
    <Section title="Лимиты" hint="Авто = 1 тред на доступный CPU.">
      <div className="rounded-xl border border-border bg-card p-3">
        <div className="space-y-2">
          <label htmlFor="global-limit" className="block text-xs text-muted-foreground">Общий лимит</label>
          <div className="flex items-center gap-2">
            <Input id="global-limit" inputMode="numeric" value={globalInput} onChange={(event) => setGlobalInput(event.target.value)} placeholder="без лимита" className="min-h-11 w-24" />
            <Button variant="outline" size="sm" className={tap} onClick={() => { setGlobalInput(""); saveGlobal(null); }}>Авто</Button>
            <Button size="sm" className={tap} onClick={() => saveGlobal()}>Сохранить</Button>
          </div>
        </div>
        <div className="mt-3 divide-y divide-border border-t border-border">
          {state.hosts.length === 0 ? <p className="py-2 text-xs text-muted-foreground">Нет подключённых машин.</p> : null}
          {state.hosts.map((host) => {
            const editing = editingHost === host.id;
            const offline = host.status === "disconnected";
            return (
              <div key={host.id} className="py-2">
                <div className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 py-1">
                  <span className={cn("size-2 shrink-0 rounded-full", offline ? "bg-muted-foreground" : "bg-emerald-500")} />
                  <span className="min-w-0 flex-1 break-all text-xs" title={host.name}>{host.name}</span>
                  <button type="button" className={cn(tap, "shrink-0 px-1 text-[11px] text-muted-foreground hover:text-foreground", focus)}
                    onClick={() => { setEditingHost(editing ? null : host.id); setHostInput(String(host.override ?? host.effectiveLimit)); }}>
                    {editing ? "Закрыть" : "Изменить"}
                  </button>
                  <span className="w-full pl-4 text-[11px] text-muted-foreground">
                    {offline ? "не в сети" : `${host.availableParallelism ?? "?"} CPU`} · лимит {host.effectiveLimit} · {host.override === null ? "авто" : "вручную"}
                  </span>
                </div>
                {editing ? (
                  <div className="mt-1 flex items-center gap-2 pl-4">
                    <Input inputMode="numeric" aria-label={`Лимит для ${host.name}`} value={hostInput} onChange={(event) => setHostInput(event.target.value)} className="min-h-11 w-24" />
                    <Button variant="outline" size="sm" className={tap} onClick={() => saveHost(host.id, null)}>Авто</Button>
                    <Button size="sm" className={tap} onClick={() => {
                      const value = Number(hostInput);
                      if (Number.isInteger(value) && value >= 0 && value <= 10000) saveHost(host.id, value);
                    }}>Сохранить</Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </Section>
  );
}

function ruleSummary(rule: State["config"]["rules"][number], state: State): string {
  const match = rule.match;
  const nameOf = (ids: string[] | undefined, list: { id: string; name: string }[]) =>
    ids?.map((id) => list.find((entry) => entry.id === id)?.name ?? id).join(", ") ?? "";
  if (match.threadIds?.length) return `Тред «${nameOf(match.threadIds, [])}»`;
  if (match.projectIds?.length) return `Проект «${nameOf(match.projectIds, state.directory.projects)}»`;
  if (match.sectionIds?.length) return `Секция «${nameOf(match.sectionIds, state.directory.sections)}»`;
  if (match.titlePattern !== undefined) return `Заголовок ~ /${match.titlePattern}/`;
  if (match.originPluginId !== undefined) return `Плагин ${match.originPluginId}`;
  if (match.pinned === true) return "Закреплённые треды";
  return rule.label;
}

type Scope = "project" | "section" | "thread" | "title" | "plugin" | "pinned";
const SCOPE_LABELS: Record<Scope, string> = {
  project: "Проект", section: "Секция", thread: "Тред", title: "Заголовок (regex)", plugin: "Плагин", pinned: "Закреплённые",
};

function RulesTab({ state, mutate, rpc, setTab }: {
  state: State; mutate: ReturnType<typeof usePluginState>["mutate"]; rpc: Rpc; setTab: (tab: Tab) => void;
}) {
  const [formOpen, setFormOpen] = useState(false);
  const [scope, setScope] = useState<Scope>("section");
  const [entityId, setEntityId] = useState("");
  const [pattern, setPattern] = useState("");
  const [priority, setPriority] = useState(5);
  const [label, setLabel] = useState("");
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<SearchThread[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [pluginText, setPluginText] = useState("");

  useEffect(() => {
    if (scope !== "thread" || search.trim() === "") { setResults([]); return; }
    let alive = true;
    const timer = setTimeout(() => {
      rpc.call("searchThreads", { query: search.trim(), limit: 20 }).then((result) => {
        if (alive) setResults(result.threads);
      }).catch(() => { if (alive) setResults([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [scope, search, rpc]);

  const openForm = (nextScope: Scope) => {
    setScope(nextScope);
    setEntityId("");
    setPattern("");
    setLabel("");
    setPriority(5);
    setSearch("");
    setResults([]);
    setFormError(null);
    setFormOpen(true);
  };

  const entities = scope === "project" ? state.directory.projects : scope === "section" ? state.directory.sections : [];
  const selectedName = entities.find((entry) => entry.id === entityId)?.name ?? "";
  const threadName = results.find((entry) => entry.id === entityId)?.title ?? (scope === "thread" ? entityId : "");
  const valueText = scope === "title" ? pattern : scope === "plugin" ? pluginText
    : scope === "section" || scope === "project" ? selectedName : scope === "thread" ? threadName : "—";
  const generated = `${SCOPE_LABELS[scope]}${valueText === "—" ? "" : ` ${valueText}`}`;
  const match: Record<string, unknown> = {};
  if (scope === "project" && entityId) match.projectIds = [entityId];
  if (scope === "section" && entityId) match.sectionIds = [entityId];
  if (scope === "thread" && entityId) match.threadIds = [entityId];
  if (scope === "title" && pattern) match.titlePattern = pattern;
  if (scope === "plugin" && pluginText) match.originPluginId = pluginText;
  if (scope === "pinned") match.pinned = true;
  const valid = Object.keys(match).length > 0 && (scope !== "title" || (() => { try { new RegExp(pattern, "iu"); return true; } catch { return false; } })());

  const submit = () => {
    if (!valid) {
      setFormError(scope === "title" ? "Некорректный regex" : "Выбери проект/секцию/тред");
      return;
    }
    void mutate("addRule", { priority, label: label.trim() || generated, match }).then(() => {
      setFormOpen(false);
      setFormError(null);
    }).catch((cause: unknown) => {
      setFormError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  const ladder: { key: string; tier: number; label: string; isDefault: boolean; order: number }[] = [
    ...state.config.rules.map((rule, index) => ({
      key: rule.id, tier: rule.priority, label: ruleSummary(rule, state), isDefault: false, order: index,
    })),
    { key: "default", tier: state.config.defaultPriority, label: "Все остальные чаты", isDefault: true, order: 9999 },
  ].filter((entry) => entry.isDefault || state.config.rules.find((rule) => rule.id === entry.key)?.enabled !== false)
    .sort((a, b) => a.tier - b.tier || (a.isDefault ? 1 : 0) - (b.isDefault ? 1 : 0) || a.order - b.order);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Правила</h3>
          <p className="text-[11px] text-muted-foreground">Срабатывает первое подходящее правило. Меньше число — раньше запуск.</p>
        </div>
        <Button size="sm" className={tap} onClick={() => openForm("section")}>+ Добавить правило</Button>
      </div>

      <div className="rounded-xl border border-border bg-card p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold">Порядок запуска</h4>
            <p className="text-[10px] text-muted-foreground">Кто получит слот раньше. Меньше число — выше.</p>
          </div>
        </div>
        <div className="space-y-1">
          {ladder.map((entry) => (
            <div key={entry.key} className={cn("flex items-center gap-2 rounded-md px-2 py-1.5", entry.isDefault && "border border-dashed border-border bg-muted/30")}>
              <PriorityBadge tier={entry.tier} compact />
              <span className="min-w-0 flex-1 break-words text-xs">{entry.label}</span>
              {entry.isDefault ? (
                <label className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                  по умолчанию
                  <select
                    aria-label="Приоритет по умолчанию для остальных чатов"
                    value={entry.tier}
                    onChange={(event) => void mutate("setConfiguration", { ...state.config, defaultPriority: Number(event.target.value) }).catch(() => undefined)}
                    className={cn(tap, "rounded-md border border-input bg-background px-1.5 text-[11px] text-foreground", focus)}
                  >
                    {PRIORITY_LABELS.map((_, tier) => <option key={tier} value={tier}>P{tier}</option>)}
                  </select>
                </label>
              ) : null}
            </div>
          ))}
        </div>
        <details className="mt-2 rounded-md border border-dashed border-border px-2 py-1.5">
          <summary className={cn("flex min-h-11 cursor-pointer items-center text-[11px] text-muted-foreground", focus)}>
            Индивидуальные: {state.overrideStats.total} · из них P0: {state.overrideStats.byTier.P0 ?? 0}
          </summary>
          <p className="pb-1 text-[10px] text-muted-foreground">
            Thread-оверрайды бьют правила и дефолт. Смотри <code>bb priority overrides</code>.
          </p>
        </details>
        <div className="mt-2 space-y-2 border-t border-border pt-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="font-medium">Старение:</span>
            <span className="text-muted-foreground">{state.config.aging.afterMinutes} мин · шаг {state.config.aging.step} · не ниже P{state.config.aging.minTier}</span>
            <label className="flex items-center gap-1 text-muted-foreground">
              пол
              <select
                aria-label="Пол старения (не ниже)"
                value={state.config.aging.minTier}
                onChange={(event) => void mutate("setConfiguration", {
                  ...state.config,
                  aging: { ...state.config.aging, minTier: Number(event.target.value) },
                }).catch(() => undefined)}
                className={cn(tap, "rounded-md border border-input bg-background px-1.5 text-[11px] text-foreground", focus)}
              >
                {PRIORITY_LABELS.map((_, tier) => <option key={tier} value={tier}>P{tier}</option>)}
              </select>
            </label>
          </div>
          <p className="text-[10px] text-muted-foreground">Строка «Все остальные чаты» — приоритет для тредов, которые не попали ни в одно правило.</p>
          {state.config.aging.minTier === 0 && state.config.defaultPriority <= 2 ? (
            <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-400">
              Все старые треды доходят до P0; поставь пол P2, чтобы секции не обгоняли обычные чаты.
            </p>
          ) : null}
        </div>
      </div>

      {formOpen ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-3">
          <div>
            <label htmlFor="rule-scope" className="mb-1 block text-[11px] text-muted-foreground">Когда</label>
            <select id="rule-scope" value={scope} onChange={(event) => { setScope(event.target.value as Scope); setEntityId(""); setFormError(null); }}
              className={cn(tap, "w-full rounded-md border border-input bg-background px-2 text-xs", focus)}>
              {(Object.keys(SCOPE_LABELS) as Scope[]).map((key) => <option key={key} value={key}>{SCOPE_LABELS[key]}</option>)}
            </select>
          </div>

          {(scope === "project" || scope === "section") ? (
            <div>
              <label htmlFor="rule-entity" className="mb-1 block text-[11px] text-muted-foreground">Значение</label>
              <select id="rule-entity" value={entityId} onChange={(event) => setEntityId(event.target.value)}
                className={cn(tap, "w-full rounded-md border border-input bg-background px-2 text-xs", focus)}>
                <option value="">— выбери —</option>
                {entities.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select>
            </div>
          ) : null}

          {scope === "thread" ? (
            <div className="space-y-2">
              <label htmlFor="thread-search" className="mb-1 block text-[11px] text-muted-foreground">Найти тред по названию</label>
              <Input id="thread-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Название или id треда" className="min-h-11" />
              <div className="max-h-44 overflow-y-auto rounded-md border border-border">
                {search.trim() === "" ? <p className="p-2 text-[11px] text-muted-foreground">Введи часть названия.</p>
                  : results.length === 0 ? <p className="p-2 text-[11px] text-muted-foreground">Ничего не найдено.</p>
                  : results.map((thread) => (
                    <button key={thread.id} type="button" onClick={() => { setEntityId(thread.id); setSearch(thread.title); }}
                      className={cn(tap, "flex w-full flex-col items-start border-b border-border px-2 py-1.5 text-left last:border-b-0 hover:bg-muted/40", focus, entityId === thread.id && "bg-muted")}>
                      <span className="block w-full truncate text-xs">{thread.title}</span>
                      <span className="block w-full truncate text-[10px] text-muted-foreground">
                        {thread.projectName ?? thread.sectionName ?? thread.hostId ?? thread.id} · <MonoTid id={thread.id} />
                      </span>
                    </button>
                  ))}
              </div>
            </div>
          ) : null}

          {scope === "title" ? (
            <div>
              <label htmlFor="rule-pattern" className="mb-1 block text-[11px] text-muted-foreground">Заголовок (regex)</label>
              <Input id="rule-pattern" value={pattern} onChange={(event) => { setPattern(event.target.value); setFormError(null); }} placeholder="тест|пачка" className="min-h-11" />
            </div>
          ) : null}

          {scope === "plugin" ? (
            <div>
              <label htmlFor="rule-plugin" className="mb-1 block text-[11px] text-muted-foreground">Плагин-источник</label>
              <Input id="rule-plugin" list="origin-plugins" value={pluginText} onChange={(event) => setPluginText(event.target.value)} placeholder="agent-roles" className="min-h-11" />
              <datalist id="origin-plugins">
                {state.directory.originPlugins.map((plugin) => <option key={plugin} value={plugin} />)}
              </datalist>
            </div>
          ) : null}

          {scope === "pinned" ? <p className="text-[11px] text-muted-foreground">Правило будет применяться ко всем закреплённым тредам.</p> : null}

          <div>
            <label htmlFor="rule-priority" className="mb-1 block text-[11px] text-muted-foreground">Приоритет</label>
            <select id="rule-priority" value={priority} onChange={(event) => setPriority(Number(event.target.value))}
              className={cn(tap, "w-full rounded-md border border-input bg-background px-2 text-xs", focus)}>
              {PRIORITY_LABELS.map((name, index) => <option key={index} value={index}>P{index} {name}</option>)}
            </select>
          </div>

          <div>
            <label htmlFor="rule-label" className="mb-1 block text-[11px] text-muted-foreground">Название правила (необязательно)</label>
            <Input id="rule-label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder={generated || "Авто"} className="min-h-11" />
          </div>

          <div className="rounded-md bg-muted/50 px-2 py-2 text-xs">
            <span className="font-medium">{SCOPE_LABELS[scope]} «{valueText}»</span> → <PriorityBadge tier={priority} compact /> · такие треды будут запускаться раньше
          </div>
          {formError === null ? null : <p role="alert" className="text-xs text-destructive">{formError}</p>}

          <div className="flex gap-2">
            <Button variant="outline" size="sm" className={tap} onClick={() => setFormOpen(false)}>Отмена</Button>
            <Button size="sm" className={tap} disabled={!valid} onClick={submit}>Добавить правило</Button>
          </div>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        {state.config.rules.length === 0 ? (
          <div className="space-y-3 p-4">
            <p className="text-xs text-muted-foreground">Правил пока нет. Все треды получают P5 — обычный.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" className={tap} onClick={() => openForm("section")}>Секция → приоритет</Button>
              <Button variant="outline" size="sm" className={tap} onClick={() => openForm("project")}>Проект → приоритет</Button>
            </div>
          </div>
        ) : state.config.rules.map((rule, index) => (
          <div key={rule.id} className={cn("border-b border-border px-3 py-3 last:border-b-0", !rule.enabled && "opacity-60")}>
            <div className="flex items-start gap-2">
              <PriorityBadge tier={rule.priority} muted={!rule.enabled} />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="break-words text-xs">{ruleSummary(rule, state)}</div>
                <div className="break-words text-[10px] text-muted-foreground">правило #{index + 1} · {rule.enabled ? "включено" : "выкл"}<span className="hidden sm:inline"> · <MonoTid id={rule.id} /></span></div>
              </div>
            </div>
            <div className="mt-2 flex items-center justify-end gap-0.5">
              <button type="button" aria-label="Выше" title="Выше" className={cn(tap, "w-9 text-muted-foreground hover:text-foreground", focus)} onClick={() => void mutate("moveRule", { id: rule.id, direction: "up" }).catch(() => undefined)}>↑</button>
              <button type="button" aria-label="Ниже" title="Ниже" className={cn(tap, "w-9 text-muted-foreground hover:text-foreground", focus)} onClick={() => void mutate("moveRule", { id: rule.id, direction: "down" }).catch(() => undefined)}>↓</button>
              <button type="button" aria-label={rule.enabled ? "Выключить правило" : "Включить правило"} className={cn(tap, "px-2 text-[11px] text-muted-foreground hover:text-foreground", focus)} onClick={() => void mutate("toggleRule", { id: rule.id, enabled: !rule.enabled }).catch(() => undefined)}>{rule.enabled ? "Вкл" : "Выкл"}</button>
              <button type="button" aria-label="Удалить правило" className={cn(tap, "w-9 text-muted-foreground hover:text-destructive", focus)} onClick={() => void mutate("removeRule", { id: rule.id }).catch(() => undefined)}><Icon name="Trash2" className="size-4" /></button>
            </div>
          </div>
        ))}
      </div>
      <button type="button" className={cn(tap, "text-xs text-muted-foreground hover:text-foreground", focus)} onClick={() => { setTab("overview"); }}>К обзору</button>
    </div>
  );
}

function QueueTab({ state, setTab }: { state: State; setTab: (tab: Tab) => void }) {
  const waiting = state.queuedByThread;
  const globalLimit = state.config.globalLimit;
  const saturation = state.saturation;
  const hostSummary = state.hosts
    .filter((host) => state.running.some((entry) => entry.hostId === host.id))
    .map((host) => `${host.name} ${state.running.filter((entry) => entry.hostId === host.id).length}/${host.effectiveLimit}`)
    .join(" · ");
  const tierById = new Map(state.ranked.map((row) => [row.threadId, row]));
  const reasonById = new Map(state.ranked.map((row) => [row.threadId, row.reasonHuman]));
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Очередь</h3>
        <span className="text-[11px] text-muted-foreground">
          {state.running.length} запущено · {state.queuedThreads} тредов / {state.queuedMessages} сообщений
        </span>
      </div>

      {saturation.banner === null ? null : (
        <div role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          <p className="font-medium text-amber-800 dark:text-amber-300">{saturation.banner}</p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Ресурс: {saturation.resource} · свободно {saturation.free} · в ошибке {saturation.errorThreads}
          </p>
        </div>
      )}

      <Section title="Ждут слота" hint="Одна строка — один тред. Сообщения вторичным счётчиком.">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          {waiting.length === 0 ? (
            <div className="space-y-2 p-4">
              <p className="text-xs text-muted-foreground">Ничего не ждёт.</p>
              {state.config.mode === "shadow" ? (
                <p className="text-[11px] text-muted-foreground">В тени очередь может быть пустой: строки держит builtin. Плагин показывает все ожидающие строки, если SDK это позволяет.</p>
              ) : null}
            </div>
          ) : waiting.map((row, index) => {
            const ranked = tierById.get(row.threadId);
            return (
              <div key={row.threadId} className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 last:border-b-0">
                <span className="w-6 shrink-0 font-mono text-[11px] text-muted-foreground">#{index + 1}</span>
                <PriorityBadge tier={ranked?.effective ?? state.config.defaultPriority} compact />
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs">{row.title}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {row.sectionName ?? row.hostName ?? "без секции"} · {waitText(row.waitMinutes)} · {row.messages} сообщ.
                  </span>
                  <span className="block truncate text-[10px] text-muted-foreground">{reasonById.get(row.threadId) ?? "Ждёт слот"}</span>
                </div>
                <button type="button" className={cn(tap, "shrink-0 px-1 text-[11px] text-muted-foreground hover:text-foreground", focus)} onClick={() => setTab("explain")}>Разобрать</button>
              </div>
            );
          })}
        </div>
      </Section>

      {state.errorQueued.length > 0 ? (
        <Section title="Не запустятся без retry" hint="Треды в статусе error: пока не ретрайны, слот не займут.">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {state.errorQueued.map((row) => (
              <div key={row.threadId} className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 last:border-b-0">
                <span className="rounded-md border border-destructive/30 bg-destructive/15 px-2 py-1 text-[10px] text-destructive">ОШИБКА</span>
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs">{row.title}</span>
                  <span className="block truncate text-[10px] text-muted-foreground">{row.sectionName ?? row.hostName ?? "без секции"} · {row.messages} сообщ.</span>
                </div>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      <Section title="Сейчас запущены">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          {state.running.length === 0 ? <p className="p-4 text-xs text-muted-foreground">Ничего не запущено.</p> : state.running.map((thread) => (
            <div key={thread.id} className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 last:border-b-0">
              <PriorityBadge tier={thread.effective} compact />
              <div className="min-w-0 flex-1">
                <span className="block truncate text-xs">{thread.title}</span>
                <span className="block truncate text-[11px] text-muted-foreground">{thread.hostName ?? "без хоста"} · <MonoTid id={thread.id} /></span>
              </div>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {hostSummary === "" ? "Лимиты не задействованы." : hostSummary}
          {globalLimit === null ? " · всего без лимита" : ` · всего ${state.running.length}/${globalLimit}`}
        </p>
      </Section>
    </div>
  );
}

function ExplainTab({ rpc, state, initialThreadId }: { rpc: Rpc; state: State; initialThreadId: string | null }) {
  const [query, setQuery] = useState(initialThreadId ?? "");
  const [results, setResults] = useState<SearchThread[]>([]);
  const [result, setResult] = useState<Explanation | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialThreadId !== null) {
      setQuery(initialThreadId);
      rpc.call("explain", { threadId: initialThreadId }).then(setResult, (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    }
  }, [initialThreadId, rpc]);

  useEffect(() => {
    if (query.trim() === "") { setResults([]); return; }
    let alive = true;
    const timer = setTimeout(() => {
      rpc.call("searchThreads", { query: query.trim(), limit: 20 }).then((value) => {
        if (alive) setResults(value.threads);
      }).catch(() => { if (alive) setResults([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, rpc]);

  const choose = (thread: SearchThread) => {
    setQuery(thread.title);
    setResults([]);
    setError(null);
    rpc.call("explain", { threadId: thread.id }).then(setResult, (cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  return (
    <div className="space-y-3">
      <div className="relative">
        <label htmlFor="explain-search" className="mb-1 block text-sm font-semibold">Разбор треда</label>
        <Input id="explain-search" value={query} onChange={(event) => { setQuery(event.target.value); setResult(null); }} placeholder="Название или id треда" className="min-h-11" />
        {results.length > 0 ? (
          <div className="absolute inset-x-0 top-full z-20 mt-1 max-h-56 overflow-y-auto rounded-md border border-border bg-card shadow-lg">
            {results.map((thread) => (
              <button key={thread.id} type="button" onClick={() => choose(thread)}
                className={cn(tap, "flex w-full flex-col items-start border-b border-border px-2 py-1.5 text-left last:border-b-0 hover:bg-muted/40", focus)}>
                <span className="block w-full truncate text-xs">{thread.title}</span>
                <span className="block w-full truncate text-[10px] text-muted-foreground">
                  {thread.projectName ?? thread.sectionName ?? thread.hostId ?? thread.id} · <MonoTid id={thread.id} />
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {error === null ? null : <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result === null ? (
        <p className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
          Выбери тред, чтобы увидеть, почему он запустится сейчас или позже.
        </p>
      ) : (
        <div className="space-y-3 rounded-xl border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{result.title}</span>
            <PriorityBadge tier={result.effective} />
          </div>
          {result.running ? (
            <p className="rounded-md bg-muted/50 px-2 py-2 text-[11px] text-muted-foreground">Уже запущен — приоритет влияет только на ожидающие.</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1 text-xs">
            <span className="rounded-md border border-border bg-muted px-2 py-1">База P{result.base}</span>
            <span className="text-muted-foreground">→</span>
            <span className="rounded-md border border-amber-500/30 bg-amber-500/15 px-2 py-1 text-amber-600 dark:text-amber-400">Старение −{result.boost}</span>
            <span className="text-muted-foreground">→</span>
            <span className="rounded-md border border-destructive/30 bg-destructive/15 px-2 py-1 text-destructive">Итог P{result.effective}</span>
          </div>
          <dl className="space-y-2 text-xs">
            <div><dt className="text-[11px] text-muted-foreground">Правило</dt><dd>{result.rule ?? (result.override ? "индивидуально задан" : "по умолчанию")}</dd></div>
            <div><dt className="text-[11px] text-muted-foreground">Почему</dt><dd>{result.reasonHuman}</dd></div>
            <div>
              <dt className="text-[11px] text-muted-foreground">Впереди</dt>
              <dd>
                {result.ahead.length === 0 ? "никого" : (
                  <ul className="mt-1 space-y-1">
                    {result.ahead.map((entry) => (
                      <li key={entry.threadId} className="flex items-center gap-2">
                        <PriorityBadge tier={entry.effective} compact />
                        <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] text-muted-foreground">Ресурс</dt>
              <dd>
                {result.limitingResource === "host"
                  ? `хост ${result.hostName ?? "неизвестный"}: ${Math.max(0, state.hosts.find((host) => host.name === result.hostName)?.effectiveLimit ?? 0) - Math.max(0, result.free)}/${state.hosts.find((host) => host.name === result.hostName)?.effectiveLimit ?? "?"}`
                  : `все хосты: ${state.running.length}/${state.config.globalLimit ?? "∞"}`}
                · свободно {result.free}
              </dd>
            </div>
          </dl>
          <p className="text-[10px] text-muted-foreground"><MonoTid id={result.threadId} /></p>
        </div>
      )}
    </div>
  );
}

function SettingsPage() {
  const { rpc, state, error, refetch, mutate } = usePluginState();
  const [tab, setTab] = useState<Tab>("overview");
  const [explainId, setExplainId] = useState<string | null>(null);
  const metrics = useMemo(() => state === null ? "" : `${state.running.length} запущено · ${state.queue.length} ждёт`, [state]);

  return (
    <div className="mx-auto box-border w-full max-w-3xl px-4 pb-24 pt-3">
      {error === null ? null : (
        <div role="alert" className="mb-3 flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs">
          <span className="flex-1">Не удалось загрузить состояние. Повторить</span>
          <Button variant="outline" size="sm" className={tap} onClick={refetch}>Обновить</Button>
        </div>
      )}
      {state === null ? (
        <p role="status" className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">Загрузка…</p>
      ) : (
        <>
          <StatusHero state={state} mutate={mutate} />
          <ConflictBanner state={state} />
          <div className="mt-3">
            <Tabs tab={tab} setTab={(next) => { setExplainId(null); setTab(next); }} />
          </div>
          <div className="mt-4" role="tabpanel">
            {tab === "overview" ? <OverView state={state} mutate={mutate} setTab={setTab} /> : null}
            {tab === "rules" ? <RulesTab state={state} mutate={mutate} rpc={rpc} setTab={setTab} /> : null}
            {tab === "queue" ? <QueueTab state={state} setTab={(next) => { if (next === "explain") setExplainId(state.ranked[0]?.threadId ?? null); setTab(next); }} /> : null}
            {tab === "explain" ? <ExplainTab rpc={rpc} state={state} initialThreadId={explainId} /> : null}
          </div>
          <p className="mt-6 text-center text-[10px] text-muted-foreground">{metrics}</p>
        </>
      )}
    </div>
  );
}

function PanelPage() {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <SettingsPage />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "priority-limits",
    title: "Приоритеты",
    component: SettingsPage,
  });
  app.slots.navPanel({
    id: "priority",
    title: "Priority Concurrency",
    icon: "SlidersHorizontal",
    path: "priority",
    component: PanelPage,
  });
});
