# Priority Concurrency

Keep the same global, per-host, and automatic limits you already use, but stop
starting work in the order it happened to arrive.

Priority Concurrency is a drop-in replacement for the builtin
`concurrency-limit` plugin. It implements the same capacity math, then orders
waiting threads by an explicit P0–P9 tier. Urgent work gets the next free slot;
background work waits. Aging lifts long waiters so low-priority work cannot
starve. Every decision is explainable, and shadow mode lets you watch the
decisions for a day before anything is blocked.

## What you get

- **P0–P9 priority** per thread, project, section, title pattern, pinned state,
  or origin plugin. First matching rule wins; a per-thread override always wins.
  Threads that match no rule use a visible, editable default tier, so ordinary
  chats can sit above or below a section on the same ladder.
- **Same limits as the builtin**: global limit, per-host overrides, and an
  automatic host limit of one thread per available processor.
- **Safe admission**: global and per-host capacity, ranked waiters, FIFO inside
  one tier, and short-lived reservations so a burst of rechecks cannot overrun
  a limit.
- **Aging**: a waiter moves up one tier every 20 minutes by default.
- **Shadow mode**: log what would happen, block nothing.
- **Explainability**: `bb priority explain <thread>` shows the base tier, aging
  boost, matched rule, limiting resource, free slots, and how many threads are
  ahead.
- **A Settings UI and a sidebar entry**: switch between Limits / Shadow /
  Enforce, edit limits and hosts, build rules with project and section pickers,
  inspect the live queue, and search a thread by title. The same page opens from
  the left navigation rail.
- **A CLI and a bundled skill**: the same controls from an agent chat.

## How it works

At every `message.dispatch`, the plugin computes the effective tier, counts
running threads and its own waiting rows, and admits the thread only when a
free slot is not needed by a higher tier or an older waiter in the same tier.
The core recheck loop still walks queued rows in creation order; the plugin's
gate makes the actual start order priority-aware without patching `bb-app`.

## Safety

- Start in `shadow` and review `bb priority shadow-report`.
- Switch to `enforce` from Settings or with `bb priority mode enforce`.
- Disable the builtin `concurrency-limit` only after enforce is on and the
  limits match; otherwise both plugins enforce and the stricter one wins.
- Roll back by enabling the builtin and setting `bb priority off`.

## For agents

The bundled `priority-limits` skill teaches an agent to inspect state, set
rules, explain a wait, and show the next threads. The plugin never changes
limits or disables the builtin without explicit owner approval.
