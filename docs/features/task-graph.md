# Task graph

The task graph shows what the agent is doing as a dependency graph rather than a todo
checklist. It is experimental and enabled by default in the TUI; turn it off in
Settings → Features or by setting `experimental.task-graph` to `false`.

The core configuration schema leaves the experiment off by default, so non-TUI
clients must enable it explicitly. In `cli.json` or the Experiments dialog:

```json
{
  "experimental": {
    "task-graph": true
  }
}
```

## Starting with /divide

`/divide <instruction>` starts a goal that first splits the instruction into a task
graph, then works through it. It is the task-graph-first entry point: the kickoff asks
the model to call `taskwrite` with 2–8 tasks shaped for parallelism, and the goal
reviewer keeps the session working until the instruction is met. The dock and full-pane
view show the graph while it runs.

The graph is designed to be as parallel as the work allows. `dependsOn` is used only
when a task needs another task's output or edits the same files, so unrelated tasks land
in the same layer. When several tasks are ready, `/divide` starts them together: each
independent task is dispatched to its own subagent in the same step, while the parent
keeps work that touches the same files, needs its full context, or integrates and
verifies the results. Subagents run in the background, and the parent is notified as
each one finishes.

`/divide` requires the `task-graph` experiment. It accepts an instruction on the
same line, like `/goal`:

```text
/divide Add a parser, cover it with tests, and update the changelog
```

Use `/goal pause`, `/goal resume`, and `/goal clear` to control the goal that
`/divide` starts.

## What it shows

The graph has three layers:

- **Goal** — the objective of an active `/goal`, if one is set.
- **Tasks** — the declared units of work, with status and `dependsOn` links.
- **Execution** — the observed steps, tool calls, and subagents, updated in real time.

A task can be `pending`, `active`, `done`, `blocked`, or `cancelled`. The view derives
the display status:

| Display                       | Meaning                                                   |
| ----------------------------- | --------------------------------------------------------- |
| `pending`                     | Waiting on an unfinished dependency.                      |
| `ready`                       | Dependencies are done and the task can start.             |
| `running`                     | The session or one of its children is executing.          |
| `waiting`                     | A permission request or form is waiting for the user.     |
| `blocked`                     | Declared blocked, with a reason.                          |
| `stalled`                     | Active, but nothing is running. A paused goal lands here. |
| `skipped`                     | The goal completed before the task did.                   |
| `done`, `cancelled`, `failed` | Directly from the task or the observed step/tool.         |

## Where it lives

The Task graph dock sits above the VCS dock beside the tab bar. It is independent of
the VCS dock, so it still appears when the project has no repository. While the
experiment is enabled the dock is resident: it stays visible in sessions that have not
declared any tasks yet and shows `No tasks yet` until the graph arrives. The dock shows
a progress summary and the current task; click it to open the full-pane view.

The full-pane view keeps long detail values inside the Details pane by wrapping them at
the character level. Drag the divider between the task chart and Details to resize the
panes; double-click the divider to restore the default widths.

The full-pane view has:

- a header with the goal objective, counts, and the current round;
- a node chart of the declared tasks, with one box per task grouped into dependency
  layers and orthogonal edges joining each layer to the next;
- an execution list of steps, tools, and subagents;
- a details pane for the selected node, including dependencies, dependents, reason,
  timing, tokens, cost, and the linked session.

Each node shows its status marker and ID on the top border, its title inside the box, and
its status and jj badge on the bottom border. Layers wider than the pane wrap into
continuation bands instead of adding a horizontal scrollbar.

## Declaring tasks

The agent declares the graph with the `taskwrite` tool:

```json
{
  "tasks": [
    { "id": "design", "title": "Design the change", "status": "done", "dependsOn": [] },
    {
      "id": "build",
      "title": "Implement it",
      "status": "active",
      "dependsOn": ["design"],
      "bookmark": "task/build",
      "change": "znnsty"
    },
    { "id": "verify", "title": "Verify on CI", "status": "pending", "dependsOn": ["build"] }
  ]
}
```

Every call replaces the previous graph. IDs must be unique, dependencies must exist in
the same graph, and cycles are rejected. A graph is limited to 50 tasks.

The viewer reads the latest completed `taskwrite` call from the session transcript.
That keeps one durable source of truth and lets the view update with ordinary message
events. Sessions that predate the tool fall back to the latest `todowrite` list, without
dependencies.

## jj integration

In a jj repository, a task may carry a `bookmark` and a `change`. The viewer resolves
them from `jj` and shows the change state next to the task:

| Badge | Meaning                                        |
| ----- | ---------------------------------------------- |
| `@`   | The task's change is the current working copy. |
| `✓`   | Clean change.                                  |
| `!`   | Conflict.                                      |
| `∅`   | Empty change.                                  |
| `◇`   | Immutable change.                              |
| `?`   | The bookmark or change could not be found.     |

The task details pane shows the change ID, commit ID, bookmarks, parent changes, and the
result of an on-demand ancestry check. The bookmark convention is `task/<task-id>`;
an explicit `bookmark` in taskwrite wins, and a TUI link created by an action wins when
it is newer than the taskwrite call.

TUI actions write their bindings to the small `opencode.tasklinks` store instead of
editing the transcript. Declared task status remains model-owned.

### Actions

| Key     | Action                                           |
| ------- | ------------------------------------------------ |
| `space` | Open the task action menu                        |
| `n`     | Create a change and set `task/<id>` for the task |
| `d`     | Describe the linked change with the task title   |
| `b`     | Set or move the linked bookmark                  |
| `e`     | Edit the linked change (switch `@`)              |
| `s`     | Squash the linked change into its parent         |
| `a`     | Abandon the linked change                        |
| `v`     | Validate dependency changes against jj ancestry  |
| `y`     | Copy the change ID or bookmark                   |
| `o`     | Open the VCS view                                |

Squash and abandon require confirmation. The TUI never changes a task's declared status;
ask the agent to update the graph after a mutation if the status changed.

### Core task scheduler

The lightweight Core task scheduler is implemented behind the `task_scheduler` flag
(local/dev default on, release off; fork-only). It activates only for an active Goal
marked `orchestration: true` with `task-graph` enabled, such as an `ultrawork` / `ulw`
prompt or `/divide` when `orchestration_keyword` is on. Ordinary prompts, explicit
`/goal`, and flag-off behavior are unchanged.

When active, the scheduler reads the latest graph from the transcript and the durable
state stored per session in KV (`scheduler:<sessionID>`), merges them while preserving
Core-owned statuses, attempt counts, verification records, and active execution
metadata, and persists each transition. Malformed stored state is discarded and rebuilt
from the latest graph.

- **Dependencies and concurrency** — only `pending` tasks whose dependencies are all
  `done` spawn, up to 3 concurrent children by default. Missing dependencies, cycles,
  and tasks depending on invalid tasks are never started.
- **Attempts, timeout, retries** — each start increments `attempts` and records the child
  session, `startedAt`, and a 10 minute deadline by default. A timeout interrupts the
  child session. Failure, interruption, timeout, or failed verification retries while
  `attempts < 3` by default, then marks the task `blocked` with a reason.
- **Children** — spawned through the standard subagent path with the `general` agent in
  the parent session's location, recording a SubagentJob and preventing duplicate spawns
  for an already-active task. `agent_workspaces` worktrees are not used in this phase.
- **Observation and wake-up** — child execution success/failure/interrupted events,
  `session.step.ended`, deadline timers, and SubagentJob recovery drive ticks. The parent
  is woken with a synthetic resume message when a task settles, and the scheduler
  re-scans stored state on startup for active orchestrated goals.
- **Verification** — when `verify_command` is on, Core runs affected tests and the
  nearest package `typecheck` after a child succeeds and records `passed`, `failed`, or
  `skipped` with bounded detail on the task. A failed verification retries or blocks
  under the same attempt limit. With `verify_command` off, verification is recorded as
  `skipped` and success marks the task `done`.
- **Goal integration** — the judge/continuation reads scheduler task statuses and waits
  while tasks are active or dependency-ready pending work remains. Goal judge/completion
  consumes the scheduler statuses; blocked and cancelled tasks do not prevent the goal
  from completing. Creating a new goal or `/goal clear` clears stale scheduler state.

Status:

| Phase | Status | Notes |
| --- | --- | --- |
| Lightweight Core scheduler (dependency order, concurrency, retries, verification) | Implemented (`task_scheduler`) | Runs children in the parent location; no per-task workspaces |
| C1 — run one task in a `jj workspace` with a linked session | Planned | Not implemented |
| C2 — run a subagent in a task workspace and report completion to the parent | Planned | Not implemented |
| C3 — schedule independent tasks in parallel workspaces | Planned | Not implemented |

Remaining limits: no task worktrees yet; startup recovery scans KV state in one pass
without pagination; limits are constants plus injectable tick dependencies rather than
config options; integration is verified through tick/plugin tests, not a live subagent
end-to-end run.

## Goal integration

`/goal` asks the model to split the objective into 2–8 tasks before starting. Each
continuation includes the current graph and asks the model to update it as work starts,
finishes, or becomes blocked. For `/goal` (non-orchestrated), the model owns task
statuses; for an orchestrated goal with `task_scheduler` on, Core owns execution status
transitions and the judge consumes those statuses.

When the goal completes, unfinished tasks display as skipped. When it pauses, an active
task displays as stalled with the goal's reason.

## Keys

| Key                   | Action                                     |
| --------------------- | ------------------------------------------ |
| `<leader>j`           | Open the task graph                        |
| `/tasks`              | Open from the prompt                       |
| `↑` / `↓`, `j` / `k`  | Select a node                              |
| `pageup` / `pagedown` | Move by one page                           |
| `tab`, `←` / `→`      | Switch between tasks and execution         |
| `enter`               | Open the selected subagent session         |
| `space`               | Open the task action menu                  |
| `o`                   | Open the VCS view                          |
| `y`                   | Copy the change ID or bookmark             |
| `r`                   | Refresh the goal, links, and session state |
| `q`, `esc`            | Close                                      |

## Implementation notes

- Declared tasks come from `TaskGraph.latest(...)` in `@opencode/schema/task-graph`.
- Observed nodes are derived in `packages/tui/src/util/task-graph.ts`; they are never
  persisted.
- The TUI subscribes to the existing data store, so updates are event-driven. The view
  preserves the selected node ID and only scrolls when the selection leaves the
  viewport.
- TUI-created jj bindings live in `opencode.tasklinks`, keyed by session and task. The
  store is merged with the taskwrite fields using the `updatedAt` timestamp.
- jj links are resolved in one `jj log` call, with a per-reference fallback when one
  reference is malformed.
- Both panels scroll vertically only. The task chart wraps wide layers and truncates long
  titles rather than adding a horizontal scrollbar.
