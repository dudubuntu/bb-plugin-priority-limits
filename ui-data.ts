export const PRIORITY_LABELS: readonly string[] = [
  "Критично",
  "Очень срочно",
  "Срочно",
  "Важно",
  "Выше обычного",
  "Обычный",
  "Ниже обычного",
  "Низкий",
  "Фон",
  "Самый низкий",
];

export function priorityLabel(tier: number): string {
  return `P${tier} ${PRIORITY_LABELS[tier] ?? "Обычный"}`;
}

export function priorityBand(tier: number): "critical" | "important" | "normal" | "background" {
  if (tier <= 1) return "critical";
  if (tier <= 3) return "important";
  if (tier <= 6) return "normal";
  return "background";
}

export function shortHostName(name: string | null | undefined): string {
  if (name === null || name === undefined || name.trim() === "") return "без хоста";
  return name.replace(/\s+/gu, " ").trim();
}

/** Turn an admission reason into one short Russian sentence. */
export function humanReason(reason: string | null | undefined): string {
  if (reason === null || reason === undefined || reason.trim() === "") return "Ждёт свободный слот.";
  const text = reason.toLowerCase();
  if (text.includes("no capacity") || text.includes("running on")) return "Свободных слотов нет.";
  const ahead = /(\d+)\s+higher/u.exec(reason);
  if (ahead !== null) return `Впереди ${ahead[1]} тред(ов) с более высоким приоритетом.`;
  if (text.includes("fifo")) return "Очередь внутри того же приоритета (FIFO).";
  if (text.includes("reserving slot")) return "Слот зарезервирован для более важной работы.";
  if (text.includes("admitted") || text.includes("proceed")) return "Может запуститься.";
  return reason.length > 160 ? `${reason.slice(0, 159)}…` : reason;
}

export function waitText(minutes: number): string {
  const rounded = Math.floor(minutes);
  if (rounded < 1) return "только что";
  return `ждёт ${rounded} мин`;
}

export function runningText(minutes: number): string {
  const rounded = Math.floor(minutes);
  if (rounded < 1) return "только что";
  return `идёт ${rounded} мин`;
}

export interface ShadowDecisionLike {
  ts: number;
  threadId: string;
  title: string;
  base: number;
  boost: number;
  effective: number;
  decision: string;
  reason: string;
  free: number;
}

export function shadowHuman(entry: ShadowDecisionLike): string {
  const time = new Date(entry.ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const verdict = entry.decision === "would-wait" ? "ждал бы" : "запустился бы";
  const title = entry.title.length > 48 ? `${entry.title.slice(0, 47)}…` : entry.title;
  return `${time}  ${title}  P${entry.effective}  →  ${verdict}  (свободно ${entry.free})`;
}
