---
name: priority-limits
description: Change thread priority scheduling in BB with the `bb priority` CLI — raise or lower a thread, project, section, or title, see why a thread is waiting, inspect the next threads, and switch between shadow and enforce. Use when the user asks to raise one project above another, why a thread is not starting, to show the queue, to pin a section at P1, or otherwise asks about priority, limits, queueing, or aging.
---

# Priority Limits

Priority scheduling orders waiting threads by tier P0 (most urgent) … P9 (least),
not by creation time. Lower tier starts first; equal tiers are FIFO. Aging lifts a
long-waiting thread so low-priority work cannot starve.

## Safety

- Never change `globalLimit` or host limits without the owner's explicit approval. Only change priorities and rules.
- Do not disable the builtin `concurrency-limit` plugin without the owner's explicit approval.
- Run `bb priority mode shadow` first on a live server; enforce only after reviewing `bb priority shadow-report`.
- Never pass `--yes` to `bb priority prune-archived` without explicit owner approval; `--dry-run` is always safe.
- Do not retry error threads or delete live queued messages.

## Commands

| Command | Effect |
| --- | --- |
| `bb priority status [--json]` | Limits, mode, rules, waiting threads vs messages, saturation. |
| `bb priority overrides [--json]` | All per-thread overrides and their tier histogram. |
| `bb priority on \| off` | Enable/disable priority scheduling (when off, only legacy limits apply). |
| `bb priority mode enforce \| shadow` | Switch mode. Shadow logs decisions but blocks nothing. |
| `bb priority default <0..9> \| P0..P9` | Set the tier for threads that match no rule. |
| `bb priority set thread <id> P0..P9` | Fast per-thread override — remember this wins over all rules. |
| `bb priority set project <id> <n> [--label TEXT]` | Rule for a project. |
| `bb priority set section <id> <n> [--label TEXT]` | Rule for a section. |
| `bb priority unset thread <id>` | Remove a thread override. |
| `bb priority rules list` | Rules in match order (first match wins). |
| `bb priority rules add --scope project --id <id> --priority 1 --label "…"` | Persistent rule. Scopes: thread, project, section, title, pinned, plugin. |
| `bb priority rules move <ruleId> up\|down\|top\|bottom` | Reorder rules. |
| `bb priority rules enable\|disable\|remove <ruleId>` | Toggle/delete a rule. |
| `bb priority explain <threadId> [--json]` | Base, aging boost, matched rule, limiting resource, count ahead. |
| `bb priority next [--limit 10] [--include-errors]` | Threads that will start next; error threads hidden unless asked. |
| `bb priority queue` | One row per waiting thread with a message count; errors listed separately. |
| `bb priority aging 20m\|off [--min-tier 0-9]` | Anti-starvation setting and its floor. Set `--min-tier 2` when old threads wrongly reach P0. |
| `bb priority prune-archived [--holder ID] [--dry-run] [--yes]` | Report/delete queued rows whose thread is archived or deleted. `--yes` needs explicit owner approval. |
| `bb priority import-limits` | Copy limits from builtin `concurrency-limit` (read-only there). |
| `bb priority shadow-report` | Recent decisions from shadow mode. |
| `bb priority reset` | Back to safe defaults: off, shadow, no rules. |

Add `--json` when output drives code.

## Chat recipes

- "Raise Marketing above Backend" →
  `bb priority set project <marketing-project-id> P1` and
  `bb priority set project <backend-project-id> P3`.
- "Why is thread X not starting?" → `bb priority explain <id>`; read base,
  boost, matched rule, limiting resource, and how many higher-priority threads
  are ahead.
- "Show the queue" → `bb priority next --limit 15` (error threads excluded). For raw counts use `bb priority status`.
- "Old section work is jumping ordinary chats" → `bb priority aging 20m --min-tier 2`.
- "Dead archived rows pollute the queue" → `bb priority prune-archived --dry-run`, then ask the owner before `--yes`.
- "Make the test batch low priority" →
  `bb priority rules add --scope title --pattern 'test|batch' --priority 9 --label "Tests"`.

## Procedure

1. Read current state with `bb priority status` and `bb priority rules list` before editing.
2. Prefer project/section/title rules for lasting policy; use `set thread` for one-off fixes.
3. After any change the new order applies on the next dispatch — no restart needed. Verify with
   `bb priority explain <id>` and `bb priority next`.
4. When promoting one project, demote the competing one in the same breath; otherwise the default tier applies.
5. If asked to enforce, confirm shadow results first and get the owner's explicit approval before
   disabling builtin `concurrency-limit`.

## Rules

- Never edit plugin storage or bb.db directly — only `bb priority ...` commands and the Settings UI.
- A non-zero exit with "Unknown thread" means the id is stale: look it up again.
- Do not log message contents or secrets; priority decisions log ids and tiers only.
