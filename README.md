# Priority Concurrency (`bb priority`)

A BB plugin that replaces FIFO dispatch with a deterministic P0–P9 priority
queue. It implements the same global, per-host, and automatic limits as the
builtin `concurrency-limit`, then adds priority, aging, reservations,
per-resource ranking, an explainable admission gate, shadow mode, and a
Settings UI. It does not fork `bb-app` and it does not patch the builtin
plugin: when you are ready, disable `concurrency-limit` and let this plugin be
the only limiter.

**Status:** v0.2.0. Production-ready; run it in `shadow` first, then switch to
`enforce` after reviewing the decisions.

## Install

From a Git repository:

```bash
bb plugin install git:https://github.com/dudubuntu/bb-plugin-priority-limits.git@^0.2.0
bb plugin list
bb priority status
```

From a local checkout:

```bash
bb plugin install /path/to/bb-plugin-priority-limits
```

On install, priority scheduling is **off** and mode is `shadow`. The plugin
mirrors the builtin limits while off, and logs what it *would* do while in
shadow.

## Modes

| `enabled` | `mode` | Behavior |
| --- | --- | --- |
| `false` | any | Only the builtin-equivalent limits apply (FIFO). |
| `true` | `shadow` | Decisions are computed and logged. Nothing is blocked. |
| `true` | `enforce` | Lower tiers wait; higher tiers start first; equal tiers are FIFO. |

Switch with `bb priority mode shadow|enforce` and `bb priority on|off`.

## How priority is resolved

For a thread at dispatch time:

1. `overrides[thread.id]` (set with `bb priority set thread …`), otherwise
2. the **first enabled rule** whose `match` is satisfied, otherwise
3. `defaultPriority` (P5; set with `bb priority default P2`).

Inside one rule, all set fields are ANDed; several ids inside one field are
ORed. Rule order in `bb priority rules list` is the only specificity — there
is no computed score. Scopes: `threadIds`, `projectIds`, `sectionIds`,
`titlePattern` (JS regex, case-insensitive), `pinned`, and `originPluginId`.

Lower numbers start earlier: P0 is the most urgent, P9 the least. Equal
priority is FIFO by queue time.

### Aging

`effective = max(minTier, base - floor(waitMinutes / afterMinutes) * step)`

Defaults: on, 20 minutes, step 1, `minTier` 0. Wait time is measured from the
queued row, not from thread creation. `bb priority aging 20m|off`.

## Admission

On every `message.dispatch`:

- `join-turn`, `active`, and `starting` → `proceed`.
- Count running threads (`sdk.threads.listRunning`) and this plugin's waiting
  rows (`sdk.threads.queue.list({ waitHolder: "plugin:priority-limits" })`).
- `free = min(globalLimit - runningTotal, hostLimit - runningHost) - reservations`.
- Per-resource ranking: when a host limit binds, only pending threads on the
  same host count as "ahead"; when the global limit binds, all pending counts.
- `higher` = waiters with a smaller effective tier; `equalAndOlder` = same tier
  with an older queued row. Admit only when `free > higher + equalAndOlder`.
- Every `proceed` reserves a slot for `reservationTtlMs` (20 s), so parallel
  rechecks cannot overrun the limit. Reservations are released on
  `thread.active/idle/failed/archived/deleted` and
  `message.dispatched/cancelled`.
- Archived and deleted threads never receive a plugin wait. A janitor service
  removes own wait rows for such threads every 60 seconds and rechecks.
- SDK failures are fail-open (`proceed`), except for a deliberate capacity
  wait.

## CLI

```bash
bb priority status                       # limits, mode, rules, queue
bb priority on | off
bb priority mode enforce | shadow
bb priority default P2                   # tier for threads that match no rule

bb priority set thread thr_abc P1
bb priority set project proj_site P3 --label "Marketing site"
bb priority set section sec_ops P1 --label "Urgent ops"
bb priority unset thread thr_abc

bb priority rules list
bb priority rules add --scope title --pattern "test|batch" --priority 9 --label "Tests"
bb priority rules move rl_a1b2c3d4 up
bb priority rules enable|disable|remove rl_a1b2c3d4

bb priority explain thr_abc              # base, boost, rule, limiting resource, queue ahead
bb priority next --limit 15
bb priority queue
bb priority aging 20m | off
bb priority import-limits                # read the builtin config; never writes to it
bb priority shadow-report
bb priority reset
```

All commands accept `--json`. Changes take effect on the next dispatch pass —
no restart and no reinstall.

## Settings UI

Settings → Installed plugins → **Priority Concurrency** has four
tabs:

1. **Overview** — a three-state switch (`Limits` / `Shadow` / `Enforce`), limit
   summary, the priority legend, and the next three threads.
2. **Rules** — ordered list with up/down, toggle, remove, and an Add form with
   project/section/thread pickers instead of raw ids.
3. **Queue** — running threads and ranked waiters with titles, priority labels,
   wait time, host, and a human reason.
4. **Explain** — search a thread by title, then see `base → aging → effective`,
   the matched rule, the limiting resource, and what is ahead.

The page refetches every 10 seconds and on the plugin's realtime signal.
Enforce requires an explicit confirmation and warns when the builtin limiter
is still enabled.

## Agents

The plugin ships a `priority-limits` skill. Example requests:

- “Raise Marketing above Backend” → `bb priority set project <id> P1` / `P3`.
- “Why is X not starting?” → `bb priority explain <id>`.
- “Show the queue” → `bb priority next --limit 15`.

Agents must not change limits or disable the builtin plugin without explicit
owner approval.

## Migration to enforce

1. Install and run `bb priority import-limits`; compare `bb priority status`
   with the builtin.
2. `bb priority on` + `bb priority mode shadow`; review `bb priority shadow-report`.
3. `bb priority mode enforce`.
4. With the owner's explicit approval, disable the builtin `concurrency-limit`.
   Both plugins can coexist (waits are ANDed), but wait reasons are then
   duplicated and limits can be counted twice.
5. Rollback: enable the builtin, then `bb priority off` (or `bb priority reset`).

## Screenshots

Demo data, not a real workspace:

| Overview | Rules | Queue |
| --- | --- | --- |
| ![Overview](docs/screenshots/overview.png) | ![Rules](docs/screenshots/rules.png) | ![Queue](docs/screenshots/queue.png) |

## Known limitations (v1)

- No preemption of already running threads and no migration between hosts.
- Per-tier `caps` exist in the config schema but are not enforced yet (phase 2).
- Host auto-limits depend on the janitor's capacity probe; before the first
  probe, auto = 1.
- Priority is resolved at dispatch, not at thread creation; running threads
  keep their slot until they finish.
- The queue UI lists rows held by this plugin. Rows held by other waits are
  counted but not re-ranked.
- The Settings UI is currently in Russian; CLI and documentation are English.

## Development

```bash
npm test               # vitest: unit + harness tests
npm run typecheck      # tsc --noEmit
bb plugin build        # dist/server.js + dist/app.js
bb plugin install .
```

## License

MIT
