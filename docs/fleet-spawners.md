# Where BB spawns threads (W0.2)

How each spawner creates a thread, whether it can name a machine, and what the
fleet router has to wrap. Line numbers are from 08.12.2026.

| Spawner | Spawn site | Own code or builtin | Can it pass a machine? |
| --- | --- | --- | --- |
| agent-roles | `/root/work/bb-plugin-agent-roles/server.ts:852` (`bb.sdk.threads.spawn`), environment built at `:843` | own code (local checkout) | Not today. The CLI has `--environment` (reuse an existing environment) or falls back to `{type:"project-default"}`. Machine-aware options: call the priority-limits `place` RPC first and build `{type:"host", hostId, workspace}` for the chosen host, or reuse an environment that already lives there. |
| graph-studio | `bb-plugin-graph-studio/server.ts:898` (`bb.sdk.threads.spawn`), `environment: {type:"reuse", environmentId}` at `:905` | own code (third-party, `sajov/bb-plugins`) | Not directly. Every node reuses the run's environment, so the machine is wherever that environment was created. Needs a `place` call before the run environment is created, or an environment on the target host. |
| crew | `bb-plugin-crew/lib/thread-port.ts:248` (`sdkEnvironment`), spawn at `lib/sync.ts:411`; spec `environmentSchema` at `lib/spec.ts:33` | own code (third-party, `sajov/bb-plugins`) | Yes. `crew.yaml` accepts `environment: host:<hostId>` or `{type: host, hostId}`; members then spawn with a host environment (managed worktree) on that machine. |
| automations | builtin `automations` (runs inside the BB server) | builtin | No `--machine`. Agent runs accept `--environment <id-or-path>` / `--new-environment worktree` (the latter uses the project's default source host) and script runs accept `--host`. The machine is only reachable through the environment. |
| subthread | `/root/work/bb-plugin-subthread/server.ts` (`thread.created` listener, `bb.sdk.threads.update`) | own code (local checkout) | It never spawns. The user creates the thread from the composer (machine picked there); the plugin only links it to the parent afterwards. |
| agents / CLI | `bb thread spawn --machine <id-or-name>` | core CLI | Yes, directly. This is what `bb priority spawn` wraps. |

Consequence: phase 3 wiring is needed in agent-roles, graph-studio and
automations before the router changes where ordinary spawns land. crew already
has a host field, and subthread inherits the composer's choice.
