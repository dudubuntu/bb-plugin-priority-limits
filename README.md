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
queued row, not from thread creation.

`minTier` is the aging floor. With the default floor of 0, any waiter older
than two hours reaches P0 and competes purely by FIFO, so old section threads
can overtake newer ordinary chats. Set a floor of 2 to keep old work from
collapsing into P0:

```bash
bb priority aging 20m --min-tier 2   # set interval and floor
bb priority aging --min-tier 2       # change floor only
bb priority aging off                # keep the floor, disable aging
```

The Settings UI exposes the same floor under Rules → "Порядок запуска" and
shows a warning when the floor is 0 and the default tier is P2 or better.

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
bb priority status                       # limits, mode, rules, threads/messages, saturation
bb priority overrides                    # every per-thread override and tier histogram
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
bb priority next --limit 15              # error threads excluded by default
bb priority next --include-errors        # include threads in error status
bb priority queue                        # one row per thread, message counts secondary
bb priority aging 20m | off [--min-tier 0-9]
bb priority prune-archived --dry-run     # report dead rows, delete nothing
bb priority prune-archived --holder plugin:concurrency-limit --yes  # explicit owner approval only
bb priority import-limits                # read the builtin config; never writes to it
bb priority shadow-report
bb priority reset

bb priority place --project P --class portable:think --json   # where would it go, and why
bb priority spawn --project P --prompt "…" --class portable:code --key build-42
bb priority fleet status
bb priority fleet mode off | shadow | enforce
bb priority fleet set-labels host_x --labels worker,browser --assets browser:gmail
bb priority fleet drain host_x | undrain host_x
bb priority fleet project-home proj_x host_vps --portable true
bb priority fleet telemetry
bb priority fleet report --hours 24
```

All commands accept `--json`. Changes take effect on the next dispatch pass —
no restart and no reinstall.

## Fleet routing

`fleet.ts` decides **which machine** a new thread belongs on; the admission hook
still decides only **whether** it may start. Registry, per-machine labels,
assets, browser budgets and project homes live in the plugin's settings, so
nothing is hard-coded to a particular server or laptop.

- Classes: `bound:prod`, `bound:asset:<name>`, `portable:code`,
  `portable:think`, `heavy`, and anything unknown (unknown goes home).
- Hard filters: connected, fresh telemetry (≤ 120 s), not drained, class and
  asset requirements, provider installed, project source present, browser slot,
  RAM and disk floors.
- Then weighted scores: free admission slots, available RAM, CPU load, disk,
  home and parent affinity, error rate. Ties rotate round-robin.
- Modes: `off` (no journal), `shadow` (journal only, every new thread is
  evaluated in the background), `enforce` (used by `bb priority spawn`).
- `decisions.jsonl`-shaped entries are kept in plugin storage; `bb priority
  fleet report` aggregates them and `bb priority explain <thread>` appends the
  last placement for that thread.

Telemetry is sampled once a minute per connected machine through one short
terminal command (`/proc/loadavg`, `MemAvailable`, `df -Pk /`, chrome count,
`nproc`); every probe terminal is closed in a `finally`. `bb priority spawn`
needs an existing project source on the chosen machine, so clone first with
`bb project source add <proj> --machine <m> --clone`.

## Queue diagnostics

`bb priority status` and `getState` expose `queuedThreads` (distinct threads),
`queuedMessages` (rows), `errorThreads`, and a `saturation` object with `running`,
`limit`, `free`, `overSubscribed`, and a human `banner`. The Queue tab shows
one row per thread with a message count, separates threads in `error` status
under "Не запустятся без retry", and displays the saturation banner first.

When the limit was lowered below the number of already running threads,
`overSubscribed` is true and the banner says how many slots must free before a
new thread can start. This is reported, never silently corrected: existing
threads keep their slot and no limit is changed by this plugin.

`bb priority prune-archived` reports queued rows whose thread is archived or
deleted. It never touches live rows and never deletes unless `--yes` is passed.
The default scope is all holders; `--holder plugin:concurrency-limit` narrows it
to the disabled builtin limiter's stale rows. Run `--dry-run` first. The
background janitor still cleans only this plugin's own wait rows.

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
