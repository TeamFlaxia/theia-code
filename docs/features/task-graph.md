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

`/divide [--reviewer] [--security] [--] <instruction>` starts a Goal and a TaskRun
together: the kickoff asks the model to call `taskwrite` with 2–8 tasks shaped for
parallelism, the task scheduler dispatches ready tasks, and the goal reviewer keeps the
session working until the instruction is met and any configured completion audits pass.
`/goal pause`, `/goal resume`, and `/goal clear` control both halves. The dock and
full-pane view show the graph while it runs.

The three entry points are distinct:

- `/goal <objective>` is the Goal feature only (reviewer continuation loop plus optional
  configured completion audits). It never starts a TaskRun or the task scheduler, even
  when a task graph exists in the session.
- `/divide [--reviewer] [--security] [--] <instruction>` combines a Goal with a TaskRun:
  reviewer loop, configured completion audits (or explicit `--reviewer` / `--security`
  overrides), and the task scheduler all apply.
- `/ulw <instruction>` (see below) and the leading `ulw` / `ultrawork` keyword create a
  TaskRun only, with no Goal, reviewer judge, or completion audits.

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
`/divide` starts; they pause or resume both the Goal and its TaskRun dispatch.

`/divide` advertises leading option completion metadata (usage
`[--reviewer] [--security] [--] <instruction>`). Both the TUI and the desktop composer
complete the leading options with their descriptions; options are suggested only before
any instruction text and before `--`, and options already used are excluded.

### Starting with /ulw (TaskRun only)

`/ulw <instruction>` creates a TaskRun only: no Goal, no reviewer judge or continuation
loop, and no completion audits. The leading `ulw` / `ultrawork` keyword (first token of
a prompt, case-insensitive) takes the same TaskRun-only path when `orchestration_keyword`
is on. The keyword is stripped from the instruction, and the task-graph/orchestration
contract is injected once as a synthetic step message in durable history (not into the
system prompt). The run completes when the task graph is all terminal and verified by
the task scheduler/Core.

- `/ulw pause`, `/ulw resume`, and `/ulw clear` control dispatch of the TaskRun.
- After a server restart, an active TaskRun is paused; resume it with `/ulw resume`.
- `/ulw` requires the `task-graph` flag. The keyword path with `task-graph` off falls
  back to a one-turn plain orchestration directive without a TaskRun.
- The contract no longer mutates the system prompt, which reduces prompt-cache
  invalidation; `/divide` continuation likewise avoids re-injecting the full contract
  on every round.

### Completion audits from `/divide`

`/divide` accepts leading `--reviewer` and `--security` flags:

```text
/divide --reviewer --security Add the parser, cover it with tests, and update the changelog
```

- Flags may appear in any order before the instruction; duplicates are ignored.
- `--` ends option parsing, so an instruction that begins with `--` can be passed after it.
- An unknown leading option fails with the usage message and does not create a goal.
- Explicit flags override the configured `orchestration.completion.agents` list for that goal.
- With no flags, the goal inherits `orchestration.completion.agents`; if that is empty, completion is disabled.
- `/goal` and `/divide` inherit `orchestration.completion.agents`; `/ulw` (command and
  keyword) does not inherit or run completion audits.
- Completion review requires the fork-only `completion_review` flag (local/dev default on).

After all tasks and verification settle, Goal asks the configured read-only agents to audit
the result before it accepts completion. Reviewer and security run in parallel in the same
workspace. Each auditor must end its final response with a single line such as
`{"verdict":"pass","findings":[]}` or `{"verdict":"block","findings":["..."]}`.
All passes complete the goal. Blocking findings are sent back to the parent session for
fixes and the audits rerun after the goal is finished again, up to `max_rounds` (default 2);
hitting the limit pauses the goal. A failed, interrupted, deleted, or unparseable audit
also pauses the goal rather than accepting completion. See
[orchestration.md](../agent/orchestration.md) for the config shape.

## What it shows

The graph has three layers:

- **Goal** — the objective of an active `/goal` or `/divide` goal, if one is set. A
  `/ulw` TaskRun has no Goal layer.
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

The Rune desktop client provides a read-only task graph through
`packages/desktop/plugins/task-graph`: `/task-graph` (hidden alias `/tasks`) and
Settings › Task graph show the latest declared tasks, dependency layers, scheduler
execution/workspace state, goal progress, and task links for the selected session. See
[docs/features/desktop.md](desktop.md).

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

### Optional execution fields

Besides `id`, `title`, `status`, `dependsOn`, `bookmark`, `change`, and `reason`, a task
may declare how the scheduler should run and verify it:

| Field | Meaning |
| --- | --- |
| `agent` | Subagent name to run the task. Defaults to the profile's agent, then `general`. |
| `profile` | Named task profile from `orchestration.tasks` (supports `agent`, `tier`, `model`, `rank`, and `verify`). Built-in defaults exist even when `orchestration.tasks` is omitted: `research` (`explore` / `small`), `implement` (`general` / `medium` / verify `task`), `review` (`reviewer` / `strong` / verify `typecheck`), and `docs` (`general` / `small` / verify `off`). Setting `orchestration.tasks.<name>` overrides those fields field-by-field, custom names add profiles, and `null` deletes a field or profile. Omitted `verify` falls back to scheduler `verification` (default `task`). |
| `tier` | Provider-relative model size hint: `small`, `medium`, or `strong`. |
| `model` | Explicit `provider/model` or `provider/model#variant` reference. When the effective agent has configured candidate `models`, it must be one of those candidates. |
| `modelReason` | Optional short reason for choosing this task's model (up to 500 characters). |
| `paths` | Relative write-scope hints, up to 64, used to avoid parallel path conflicts. |
| `acceptance` | What must be true for the task to count as complete (up to 500 characters). |
| `verify` | Verification mode for this task: `off`, `typecheck`, `task`, or `integration`. |
| `priority` | Scheduling priority: `low`, `normal` (default), or `high`. |
| `isolation` | Isolated workspace mode for this task: `share`, `worktree`, `jj`, or `auto`. Overrides `orchestration.scheduler.isolation`; omitted uses the scheduler default, and config `"none"` maps to `share`. |
| `merge` | How the task workspace is integrated after completion: `manual` (default) or `auto`. |

`paths` entries must be relative (no leading `/`, drive letter, or `..`). Paths conflict
when they are equal or one is a directory prefix of the other; conflicting ready tasks
are not started concurrently. When a task declares no paths, `allow_parallel_without_paths`
(default `true`) controls whether it can run beside other tasks. Tasks that both request
an isolated workspace may run concurrently even when their `paths` overlap, because each
has its own working copy. A shared task and an isolated task with overlapping paths
still serialize, and tasks without `paths` keep the `allow_parallel_without_paths` rule
regardless of isolation.

When an agent declares candidate `models`, `taskwrite` validates any explicit task
`model` against the effective agent's candidates (task `agent`, then profile `agent`,
then `general`); a model outside the list is rejected with the allowed candidates, while
omission is allowed and resolves to the agent's default candidate. `subagent` applies
the same validation for an explicit `model` and resolves the ordered default candidate
when omitted for candidate agents; switching an existing child keeps that default
resolution. `modelReason` is optional and limited to 500 characters.

When several tasks are ready, higher `priority` starts first; tasks with the same
priority keep their graph order. A completed task's bounded `result` summary (up to
2,000 characters) and verification status are handed to dependent task prompts, marked
as scheduler data rather than instructions.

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
(local/dev default on, release off; fork-only). It activates for an active TaskRun
(temporary `/ulw`) or a legacy Goal marked `orchestration: true` (for example `/divide`)
with `task-graph` enabled. An ordinary `/goal` does not start it, even when a task graph
exists, and ordinary prompts and flag-off behavior are unchanged.

When active, the scheduler caches the latest task graph incrementally — invalidated by
`taskwrite`, compaction, revert, and cancelled inbox items — instead of replaying the
full transcript on every tick, and merges it with the durable
state stored per session in KV (`scheduler:<sessionID>`), preserving
Core-owned statuses, attempt counts, verification records, results, last failures, and
active execution metadata, and persists each transition. Malformed stored state is
discarded and rebuilt from the latest graph.

Core is the completion authority. A model-declared `done` is not trusted unless the
task has scheduler-owned verification that passed or was skipped; an unverified
declaration is demoted, or kept active while its child is still running. Core-owned
`active` / `done` / `blocked` transitions survive later `taskwrite` updates.

- **Dependencies, priority, and concurrency** — only `pending` tasks whose dependencies
  are all `done` are ready. Higher `priority` tasks start before lower ones, preserving
  graph order within the same priority. Up to `max_concurrent` children (default 3) and
  `max_per_provider` children per provider (default 2) run at once. Ready tasks with
  conflicting `paths` do not run in parallel; tasks without paths follow
  `allow_parallel_without_paths`. Missing dependencies, cycles, and tasks depending on
  invalid tasks are never started.
- **Attempts, timeout, retries, cost caps** — each start increments `attempts`, records
  the resolved agent/model/provider, the child session, `startedAt`, and a deadline
  (`task_timeout_minutes`, default 10). A timeout interrupts the child. Failed,
  interrupted, timed-out, verification-failed, over-cost, or over-token attempts retry
  while `attempts < max_attempts` (default 3), then mark the task `blocked` with a
  reason. Optional `max_cost_per_task` and `max_tokens_per_task` cap one task.
- **Resolution** — task `agent` / `profile` / `tier` / `model` / `modelReason` /
  `verify` fields apply first, then the named `orchestration.tasks` profile (built-in
  defaults exist when `orchestration.tasks` is omitted; explicit config fields merge onto
  them field-by-field and `null` deletes a field or profile), then the agent
  configuration / scheduler default, then the parent model. Agent model resolution uses
  the standard precedence: call/session override (`pinned`) → active preset (`model`
  wins over `tier` inside a preset) → agent `model` hard pin → candidate `models`
  (`ordered` default or `primary` fallback) → agent `tier` → cheap-role default
  (`explore` / `librarian` / `observer` = `small` when `agent_roster` is on) → tier
  resolution → session model. A tier resolves to `orchestration.tiers[tier]` first; if
  unset or unavailable/disabled it falls back to the existing provider-relative
  heuristic against the provider of the agent or parent model, and if still unresolved
  the current model is left unchanged. Agents without candidate `models` require
  explicit models to parse and be available chat models and otherwise inherit
  `agent.model` or the parent model. Active presets therefore beat an agent `model` hard
  pin. Optional numeric `rank` on agents and task profiles enforces the nested-subagent
  ceiling independent of `experimental.subagent_depth` (root unrestricted; subagent
  children must have equal or lower effective rank; defaults from `tier` as
  `small`=0 / `medium`=1 / `strong`=2).
  Candidate-configured agents resolve through `ModelSelection`: an agent `model` hard
  pin wins, an explicit task/profile `model` must be in the candidate list, `ordered`
  picks the first usable (text-capable) candidate in configured order, and `primary`
  without a selected candidate falls back to the same ordered default. Invalid or
  unavailable candidates fail preflight deterministically and block the task with the
  candidate list and rejection reasons (`maxAttempts: 0`, failure kind `spawn`).
  Execution metadata persists `agent`, `model`, `provider`, `profile`, `selection`
  (`primary` / `ordered` / `explicit` / `fallback` / `tier`), `modelReason`, and
  `fallbackFrom`. On transient retries candidate agents rotate to the next usable
  candidate via `ModelSelection.fallback` (wrapping once) and use the global `fallback`
  chain as a final fallback; verification failures retry with the same model and
  workspace. Scheduler fallback use is not gated by `model_fallback`, and provider
  limits and workspace isolation are unchanged.
- **Children** — spawned through the standard subagent path, recording a SubagentJob
  and preventing duplicate spawns for an already-active task. Shared tasks stay in the
  parent session's location. Isolated tasks are pinned and moved into their task
  workspace before the child prompt is sent, and the prompt reports the workspace path,
  kind, branch/bookmark/change, base revision, previous result revision, and merge mode.
  Explicit or configured non-shared isolation requires the opt-in `agent_workspaces`
  flag; when it is off, an isolated task is blocked with a reason instead of silently
  falling back to the shared tree. The default scheduler isolation `"none"` keeps the
  shared behavior and works without that flag.
- **Workspace isolation** — when a task's effective isolation is not `share`
  (task `isolation` first, otherwise `orchestration.scheduler.isolation`, where
  `"none"` means shared), the scheduler creates or reuses a `git-worktree` or
  `jj-workspace` (see [Task workspaces](#task-workspaces)). Provisioning, setup,
  finalization, integration, cleanup, and workspace state transitions are durable.
- **Observation and wake-up** — child execution success/failure/interrupted events,
  `session.step.ended`, deadline timers, and SubagentJob recovery drive ticks. The parent
  is woken with a synthetic resume message when a task settles, and the scheduler
  re-scans stored state on startup for active TaskRuns and legacy orchestrated goals;
  a TaskRun that was active at shutdown restarts paused (`/ulw resume` re-enables
  dispatch).
- **Verification** — verification mode resolves as task `verify` > profile `verify` >
  scheduler `verification` (default `"task"`): `off`, `typecheck`, `task` (affected tests
  and nearest package `typecheck`), or `integration` (deferred to goal-level integration
  verification). With `verify_command` off, verification is recorded as `skipped` and
  success marks the task done. Core runs verification after a child succeeds and records
  `passed`, `failed`, or `skipped` with bounded detail on the task; a failed verification
  retries or blocks under the attempt limit. Goal-level integration verification runs
  once after all tasks settle, is recorded in scheduler state with attempt count, and a
  failure wakes the goal with the detail rather than retrying an individual task; a
  failed integration check can rerun on a later tick until passed or skipped, and
  re-running a task clears the integration record.
- **Runtime state** — each task tracks `attempts`, `childSessionID`, `startedAt`,
  `deadlineAt`, `execution` (`agent`, `model`, `provider`, optional `profile`,
  `selection`, `modelReason`, `fallbackFrom`), `verification`, `result` /
  `resultAt` handoff, `lastFailure`, and optional `workspace` metadata (`kind`, `state`,
  `path`, `name`, `root`, `repository`, `taskID`, `branch`, `bookmark`, `change`,
  `baseRevision`, `resultRevision`, `integratedAt`, `removedAt`, `manualNotifiedAt`,
  `conflictFiles`, `reason`, `createdAt`, `updatedAt`). Goal state records `integration`
  when any task defers to integration.
- **Failure taxonomy** — failures are classified as `transient` (rate limits and
  retryable provider errors), `verification`, `timeout`, `execution`, `spawn`, or
  `unknown`.
- **Goal integration (for `/divide` and legacy orchestrated goals)** — the
  judge/continuation reads scheduler task statuses. When the scheduler state can decide,
  the Goal settles without an LLM judge: it waits while tasks are active, verification is
  pending, work is ready, or integration is pending, and completes deterministically once
  the tasks are settled and verified. Ambiguous or empty graphs fall back to the normal
  reviewer judge. Blocked and cancelled tasks do not prevent goal completion. Creating a
  new `/divide` goal or `/goal clear` clears stale scheduler state. A `/ulw` TaskRun has
  no judge: it completes when the graph is all terminal and verified by Core, and
  `/ulw clear` clears its scheduler state. An ordinary `/goal` never enters this path.

### Task workspaces

Isolated task execution is implemented in `packages/core/src/session/task-workspace.ts`
and wired into the scheduler in `packages/core/src/plugin/scheduler.ts`. It requires
both `task_scheduler` and the opt-in `agent_workspaces` flag when any task resolves to a
non-shared mode.

**Configuration** (`orchestration.scheduler`):

| Field | Default | Meaning |
| --- | --- | --- |
| `isolation` | `"none"` | Default for tasks without `isolation`: `none` (shared), `auto`, `worktree`, or `jj`. |
| `workspace_root` | `<data>/task-workspace` | Directory for task workspaces. It is created if needed, resolved with realpath, and must be outside the repository. |
| `workspace_ttl_minutes` | `60` | How long an unused failed, blocked workspace is kept before TTL cleanup. |
| `workspace_setup` | none | Up to 8 sequential setup commands, each at most 500 characters. |
| `keep_failed_workspaces` | `true` | Keep a failed workspace for inspection instead of removing it when the task blocks. |

**Detection, naming, and setup**:

- `auto` detects the repository: jj repositories (including colocated jj + git) use a
  `jj-workspace`, and git repositories use a `git-worktree`. Explicit `worktree` in a
  jj repository and explicit `jj` in a git repository fail as unsupported preflight.
  Mercurial and directories without Git/jj are rejected. Mercurial support for task
  workspaces is a permanent non-goal and will not be added (existing VCS dock and core
  VCS provider Mercurial behavior is unchanged).
- Names are deterministic and traversal-safe: a slug of the task ID or requested name
  (lowercase alphanumerics and hyphens, bounded to 40 characters, fallback `task`) plus
  an 8-character SHA-256 digest; collisions add `-2`, `-3`, … up to 100 attempts. Git
  branches and jj bookmarks use `task/<name>`.
- `workspace_root` and every workspace path must be outside the repository. Metadata is
  written under `<root>/.opencode-task-workspaces/<name>.json`.
- Commands in `workspace_setup` run sequentially in the new workspace with a clean
  environment allowlist, a 120-second per-command timeout, and rollback of the worktree
  / jj workspace, branch, and metadata if a command fails. Setup runs only when creating
  a workspace; a retry that reuses an existing workspace does not rerun it.
- Repository-scoped locks serialize create/finalize/integrate/remove operations for the
  same repository. Deterministic preflight errors (unsupported VCS, invalid root,
  missing base revision, etc.) block immediately; transient setup failures retry under
  `max_attempts`.

**Git and jj behavior**:

- Git uses `git worktree add -b task/<name> <revision>` and finalizes by committing all
  changes (`git add -A` plus a commit with the built-in `OpenCode
  <opencode@local>` author when the tree is dirty). With no changes it does not create
  an empty commit and leaves `resultRevision` at the base/HEAD revision.
- jj creates the workspace with `jj workspace add --name <name> --revision <base> -- <path>`,
  records the `@` change ID, and finalizes by updating stale state, describing `@` when
  there are changes or an explicit message is supplied, and setting the `task/<name>`
  bookmark only when the change is non-empty. An empty `@` keeps the base
  `resultRevision`, drops the transient change ID, and sets no task bookmark.
- Base revisions are the repository's current detection revision at workspace creation.
  Dependent tasks start after predecessors settle, so a workspace created after a
  predecessor's automatic integration starts from the target state that includes it.

**Finalize, integrate, and conflicts**:

- After the child succeeds, the scheduler finalizes the workspace (recording
  `resultRevision` and, for jj, `change`) and verifies in the workspace directory. Task
  execution/verification retries reuse the existing workspace rather than creating a
  new one; if the recorded directory is missing before a retry, its metadata is cleaned
  and a fresh workspace is created.
- `merge` defaults to `manual`. After verification, a manual workspace stays `verified`
  and the task stays `active` (with no active child or deadline) until the parent tree
  integrates it. The scheduler reports the workspace path, branch/bookmark/change, and
  result revision to the parent once (`manualNotifiedAt`), then detects integration on a
  later tick with `isIntegrated` (Git: `git merge-base --is-ancestor`; jj: whether the
  change/revision is in `::@`) and marks the task done.
- `merge: "auto"` merges the Git task branch into the target with a merge commit, or
  rebases the jj task change onto the target `@` and edits it as the new working copy.
  Integration is idempotent and reports `alreadyIntegrated` when the result is already
  present. No remote fetch/push is performed; only local VCS state is used.
- If the target tree is dirty, auto integration returns `target-dirty` without touching
  it. Git checks `git status --porcelain`; jj checks `jj diff --summary`. This means in a
  colocated jj repository any uncommitted target `@` content is treated as target-dirty.
  The task stays `verified` and the scheduler retries integration on later ticks without
  spawning the task again.
- A merge/rebase conflict restores the target (Git aborts the merge and resets to the
  original HEAD; jj restores the prior operation) and records `conflict` plus bounded
  `conflictFiles` and reason. The task is blocked immediately, the workspace is kept for
  inspection, and the Task graph details pane shows the conflict files.
- On successful automatic integration the workspace is marked `integrated` and then
  removed (`removed`); if cleanup fails, it stays `integrated` with a cleanup reason.
- A blocked/failed workspace is kept when `keep_failed_workspaces` is true; when false,
  the scheduler attempts forced removal when the task blocks. Failed blocked workspaces
  older than `workspace_ttl_minutes` are force-removed by TTL cleanup and marked
  `removed` (`Workspace removed after TTL`). Conflict workspaces are retained.
- Recovery inspects managed workspaces. Only owned orphans (metadata present in the
  managed root but path missing) are removed; unowned/foreign VCS workspaces under the
  root are listed but never removed. A missing active workspace on recovery interrupts
  the child and blocks the task with a failed workspace.

**States and lifecycle**: `creating` → `ready` → `active` → `verified` → `integrated`
→ `removed`, with `conflict` or `failed` side states. Blocked/failed tasks can retain a
workspace for retry, inspection, or TTL cleanup; cancelled tasks detach their workspace.

**RPC, TUI, and metrics**:

- `TaskScheduler.Definition` defines the read-only `opencode.scheduler` RPC: method
  `get({ sessionID })` returns the persisted scheduler state or `null`, and event
  `changed({ sessionID, state })` is emitted whenever state changes. It is registered
  only while the scheduler plugin is active (`task_scheduler` enabled).
- The TUI subscribes to `changed`, fetches state with `get` (including on goal changes,
  reconnect, and refresh), and matches workspace metadata by task ID. The task chart's
  details pane shows declared `Agent` / `Model` / `Profile` / `Tier` metadata when no
  execution exists, and an Execution section (`Agent`, `Model`, `Provider`, `Profile`,
  `Selection`, `Model reason`, `Fallback from`) from the latest execution metadata. It
  also shows declared `Isolation` / `Merge` / `Bookmark` / `Change` metadata and
  a Workspace section with state/kind, branch, bookmark, change, bounded path, reason,
  bounded conflict-files summary, and integration status (`integrated`,
  `pending (manual)`, or `pending (auto)`). The goal line includes integration status
  when present. When the RPC fails or returns `null` (server without the plugin or flag),
  workspace sections stay hidden. Selection history is not retained; only the latest
  execution is shown.
- Scheduler metrics record optional `profile`, `selection`, `fallbackFrom`, and
  `modelReason` on task events, plus `workspace` events with `action` (`created`,
  `finalized`, `integrated`, `conflict`, `target-dirty`, `removed`, `cleanup-failed`,
  `orphan-removed`, `setup-failed`), optional `kind` (`git-worktree` / `jj-workspace`),
  `taskId`, `ok`, `ms`, and `reason`. `bun run metrics` summarizes counts per action,
  ok/failed results, success rate, and median/p90 duration, adds a `selection:` line
  with counts for `primary` / `ordered` / `explicit` / `fallback` / `tier` / `unknown`,
  and an `agent/models:` breakdown per agent/model (started / completed / failed /
  retried / blocked / cancelled, tokens, cost, median/p90, first 10 entries) in
  `=== 5. Scheduler ===`.

**Goal completion gating** (for `/divide` and legacy orchestrated goals; a `/ulw`
TaskRun has no judge but likewise does not complete while a workspace is pending): the
Goal judge is skipped with reason `scheduler-workspace` while any task has workspace
metadata whose state is not `integrated` or `removed`. A verified workspace awaiting
manual integration, a conflict, or a kept failure therefore keeps the goal open until
integrated/removed or the block is otherwise resolved.

Status:

| Phase | Status | Notes |
| --- | --- | --- |
| Lightweight Core scheduler (dependency order, concurrency, retries, verification) | Implemented (`task_scheduler`) | Shared tasks run in the parent location |
| C1 — run one task in a `jj workspace` with a linked session | Implemented | Also Git worktrees; opt-in via `agent_workspaces` |
| C2 — run a subagent in a task workspace and report completion to the parent | Implemented | Child session pinned and moved; finalize/verify in workspace; manual notify once |
| C3 — schedule independent tasks in parallel workspaces | Implemented | Overlapping isolated paths may run in parallel; shared-vs-isolated paths still serialize; durable lifecycle and cleanup |

Remaining limits: task workspaces are local only (no fetch/push/remote synchronization),
there is no special handling for Git LFS or submodules (the underlying VCS behavior
applies), Mercurial is unsupported for task workspaces as a permanent non-goal, jj colocated targets treat any non-empty target `@`
as dirty, `workspace_setup` has an 8-command/500-character limit, startup recovery scans
KV state in one pass without pagination, integration verification is goal-level and
cannot be retried separately, scheduler fallback is not gated by `model_fallback`, and
workspace + scheduler behavior is covered by unit, tick/plugin, and TUI tests rather
than a live subagent end-to-end sandbox run. Candidate model selection happens at
taskwrite time for `primary` with no extra LLM call, defaults to `ordered` when omitted,
and has no automatic model-quality learning. Candidate lists hold up to 16 refs of 256
characters each; `modelReason` is optional and capped at 500 characters; primary prompt
guidance is bounded to 10 agents and 8 candidate refs per line. The task graph displays
latest execution metadata only, not selection history, and `/orchestration` hub (alias
`/roster`) candidate metadata comes from config documents (programmatic agents without
config entries may omit candidates until the server projects runtime fields).

## Task profiles, setup, and checks

The scheduler limits can be set under `orchestration.scheduler` (all optional; defaults
`max_concurrent` 3, `max_per_provider` 2, `task_timeout_minutes` 10, `max_attempts` 3,
`verification` `task`, `max_parallel_verifications` 1,
`allow_parallel_without_paths` true, `isolation` `none`, `workspace_ttl_minutes` 60,
`keep_failed_workspaces` true, optional `workspace_root`, optional `workspace_setup` up
to 8 commands of 500 characters, and optional `max_cost_per_task` / `max_tokens_per_task`).
Task profiles live under `orchestration.tasks`: built-in `research`, `implement`,
`review`, and `docs` defaults are available even when the key is omitted; setting a
profile merges fields onto an existing/built-in profile, a new name adds a custom
profile, and `null` deletes a field or profile. Workspace isolation requires
`orchestration.scheduler.isolation` (or a task `isolation`) plus the opt-in-only
`agent_workspaces` flag, with optional `workspace_setup`.

`/setup` writes only the minimal `orchestration.tiers` mapping and the flags its
generated config needs; it no longer expands task profiles or scheduler blocks, and
applies via the merge patch. The TUI `/orchestration` hub (aliases `/roster`, `/router`,
`/model-router`) has a Tasks section for editing built-in/custom profiles and scheduler
settings, and all edits go through the merge patch endpoint. `/check` reports invalid
preset/task agent references, tier resolution, missing prerequisite flags, malformed
candidate refs, `model` + `models` conflicts when both fields remain in an entry, and isolation vs `agent_workspaces`
mismatches, with `Fix:` suggestions. See [orchestration.md](../agent/orchestration.md)
for the config reference and troubleshooting.

## Goal integration

`/goal` is the Goal feature only: the reviewer continuation loop (plus optional
configured completion audits) keeps the session working, and the model owns any task
statuses it declares. `/goal` never starts a TaskRun or the task scheduler, even when a
task graph exists.

`/divide` combines that Goal with a TaskRun. Its kickoff asks the model to split the
instruction into 2–8 tasks before starting on task work; each continuation includes the
current graph and asks the model to update it as work starts, finishes, or becomes
blocked. With `task_scheduler` on, Core owns execution status transitions for the run
and the judge consumes those statuses; `/goal pause` / `resume` / `clear` control both
the Goal and dispatch.

`/ulw` is a TaskRun only. There is no Goal, reviewer judge, or completion audit: the run
completes when the task graph is all terminal (`done` / `blocked` / `cancelled`) and
verified by the task scheduler/Core. `/ulw pause` / `resume` / `clear` control dispatch,
and an active run restarts paused after a server restart.

For a `/divide` goal (or legacy orchestrated goal) using task workspaces, completion
also waits until every workspace is `integrated` or `removed`; a verified manual
workspace, a conflict, or a kept failed workspace keeps the goal open.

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
- The TUI subscribes to the existing data store, so updates are event-driven. It also
  subscribes to the `opencode.scheduler` RPC (`get` and `changed`) for workspace state
  when the scheduler plugin is active, and hides that state gracefully when unavailable.
  The view preserves the selected node ID and only scrolls when the selection leaves the
  viewport.
- TUI-created jj bindings live in `opencode.tasklinks`, keyed by session and task. The
  store is merged with the taskwrite fields using the `updatedAt` timestamp.
- jj links are resolved in one `jj log` call, with a per-reference fallback when one
  reference is malformed.
- Both panels scroll vertically only. The task chart wraps wide layers and truncates long
  titles rather than adding a horizontal scrollbar.
