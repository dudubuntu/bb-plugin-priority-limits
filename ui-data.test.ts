import { describe, expect, it } from "vitest";
import {
  PRIORITY_LABELS,
  humanReason,
  priorityBand,
  priorityLabel,
  runningText,
  shadowHuman,
  shortHostName,
  waitText,
} from "./ui-data.js";

describe("ui-data", () => {
  it("priority labels cover P0..P9", () => {
    expect(PRIORITY_LABELS).toHaveLength(10);
    expect(priorityLabel(0)).toBe("P0 Критично");
    expect(priorityLabel(5)).toBe("P5 Обычный");
    expect(priorityLabel(9)).toBe("P9 Самый низкий");
  });

  it("priority bands map to four visual groups", () => {
    expect([0, 1, 2, 3, 4, 6, 7, 9].map(priorityBand)).toEqual([
      "critical", "critical", "important", "important", "normal", "normal", "background", "background",
    ]);
  });

  it("humanizes admission reasons", () => {
    expect(humanReason("no capacity: all hosts 26/26")).toBe("Свободных слотов нет.");
    expect(humanReason("P0 pending: 2 higher; host 11/12")).toContain("Впереди 2");
    expect(humanReason("FIFO within tier")).toContain("FIFO");
    expect(humanReason("admitted")).toBe("Может запуститься.");
    expect(humanReason(null)).toBe("Ждёт свободный слот.");
  });

  it("formats wait and running times", () => {
    expect(waitText(0)).toBe("только что");
    expect(waitText(12.8)).toBe("ждёт 12 мин");
    expect(runningText(8.2)).toBe("идёт 8 мин");
  });

  it("shortens host names and formats shadow decisions", () => {
    expect(shortHostName(null)).toBe("без хоста");
    expect(shortHostName("  contabo-vps  ")).toBe("contabo-vps");
    const line = shadowHuman({
      ts: Date.parse("2026-11-29T12:04:00Z"),
      threadId: "thr_1", title: "JobDemon: собрать процесс", base: 5,
      boost: 4, effective: 1, decision: "would-wait", reason: "x", free: 7,
    });
    expect(line).toContain("JobDemon");
    expect(line).toContain("P1");
    expect(line).toContain("ждал бы");
    expect(line).toContain("свободно 7");
  });
});
