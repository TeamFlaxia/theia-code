import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { TaskGraph } from "@opencode/schema/task-graph"
import type { TaskScheduler } from "@opencode/schema/task-scheduler"
import {
  buildTaskGraph,
  graphColor,
  statusMarker,
  summarizeGraph,
  taskGraphDeclaredAt,
} from "../../src/util/task-graph"
import { translate } from "../../src/i18n"
import { jjLinkRevset, matchJjLinks, parseJjLinks } from "../../src/util/vcs"

const model = { id: "model", providerID: "provider" }
const t = (source: string, params?: Record<string, string | number | boolean>) => translate("en", source, params)

function assistant(
  id: string,
  content: SessionMessageAssistant["content"],
  input: { created?: number; completed?: number; tokens?: number } = {},
): SessionMessageInfo {
  return {
    type: "assistant",
    id,
    agent: "build",
    model,
    time: { created: input.created ?? 0, completed: input.completed },
    finish: input.completed === undefined ? undefined : "stop",
    content,
    tokens: input.tokens
      ? {
          input: input.tokens,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }
      : undefined,
  } satisfies SessionMessageInfo
}

function taskwrite(tasks: TaskGraph.Task[]): SessionMessageAssistantTool {
  return {
    type: "tool",
    id: "tool-taskwrite",
    name: "taskwrite",
    time: { created: 0, completed: 1 },
    state: {
      status: "completed",
      input: {
        tasks: tasks.map((task) => {
          const { dependsOn, paths, ...rest } = task
          return {
            ...rest,
            dependsOn: [...dependsOn],
            ...(paths === undefined ? {} : { paths: [...paths] }),
          }
        }),
      },
      content: [{ type: "text", text: "ok" }],
    },
  }
}

function completedTool(id: string, path: string): SessionMessageAssistantTool {
  return {
    type: "tool",
    id,
    name: "read",
    time: { created: 2, ran: 3, completed: 4 },
    state: {
      status: "completed",
      input: { path },
      content: [{ type: "text", text: "ok" }],
    },
  }
}

test("reads the latest completed taskwrite call", () => {
  const messages = [
    assistant("msg_1", [taskwrite([{ id: "a", title: "First", status: "done", dependsOn: [] }])]),
    assistant("msg_2", [taskwrite([{ id: "b", title: "Second", status: "active", dependsOn: ["a"], reason: "x" }])]),
  ]

  expect(TaskGraph.latest(messages)).toEqual([
    { id: "b", title: "Second", status: "active", dependsOn: ["a"], reason: "x" },
  ])
})

test("falls back to the latest todowrite list", () => {
  const messages = [
    assistant("msg_1", [
      {
        type: "tool",
        id: "tool-todo",
        name: "todowrite",
        time: { created: 0, completed: 1 },
        state: {
          status: "completed",
          input: {
            todos: [
              { content: "Read", status: "completed" },
              { content: "Write", status: "in_progress" },
            ],
          },
          content: [{ type: "text", text: "ok" }],
        },
      },
    ]),
  ]

  const graph = buildTaskGraph({ messages, running: true })
  expect(graph.tasks.map((task) => [task.title, task.status])).toEqual([
    ["Write", "running"],
    ["Read", "done"],
  ])
})

test("resolves readiness, dependencies, blocked and skipped tasks", () => {
  const messages = [
    assistant("msg_1", [
      taskwrite([
        { id: "design", title: "Design", status: "done", dependsOn: [] },
        { id: "build", title: "Build", status: "pending", dependsOn: ["design"] },
        { id: "verify", title: "Verify", status: "pending", dependsOn: ["build"] },
        { id: "blocked", title: "Blocked", status: "blocked", dependsOn: [], reason: "needs a key" },
      ]),
    ]),
  ]

  const graph = buildTaskGraph({ messages, running: true })
  const byId = Object.fromEntries(graph.tasks.map((task) => [task.id, task]))
  expect(byId.design!.status).toBe("done")
  expect(byId.build!.status).toBe("ready")
  expect(byId.verify!.status).toBe("pending")
  expect(byId.verify!.layer).toBe(2)
  expect(byId.blocked!.status).toBe("blocked")
  expect(byId.blocked!.reason).toBe("needs a key")
  expect(graph.dependents.design).toEqual(["build"])
  expect(graphColor(graph)).toBe("blocked")

  const complete = buildTaskGraph({
    messages,
    goal: {
      id: "goal",
      objective: "Ship",
      status: "complete",
      rounds: 1,
      maxRounds: 10,
      boot: "boot",
      updatedAt: 1,
    },
  })
  expect(complete.tasks.find((task) => task.id === "build")!.status).toBe("skipped")
  expect(complete.tasks.find((task) => task.id === "verify")!.status).toBe("skipped")
})

test("marks an active task stalled when no execution runs, and running when it does", () => {
  const messages = [
    assistant("msg_1", [taskwrite([{ id: "work", title: "Work", status: "active", dependsOn: [] }])]),
  ]

  expect(buildTaskGraph({ messages, running: false }).tasks[0]!.status).toBe("stalled")
  expect(buildTaskGraph({ messages, running: true }).tasks[0]!.status).toBe("running")
  expect(buildTaskGraph({ messages, running: true, waiting: true }).tasks[0]!.status).toBe("waiting")
})

test("derives step and tool execution nodes", () => {
  const messages = [
    assistant("msg_1", [taskwrite([{ id: "work", title: "Work", status: "active", dependsOn: [] }])], {
      created: 1,
      completed: 2,
      tokens: 10,
    }),
    assistant("msg_2", [completedTool("tool-1", "src/a.ts")], { created: 3, completed: 4 }),
  ]

  const graph = buildTaskGraph({ messages, running: false })
  expect(graph.execution.map((node) => [node.kind, node.title, node.status])).toEqual([
    ["step", "Step 1", "done"],
    ["step", "Step 2", "done"],
    ["tool", "read", "done"],
  ])
  expect(graph.execution[0]!.tokens).toBe(10)
  expect(graph.execution[2]!.detail).toBe("src/a.ts")
})

test("rejects duplicate ids, unknown dependencies, and cycles", () => {
  expect(TaskGraph.issues([{ id: "a", title: "A", status: "pending", dependsOn: [] }])).toBeUndefined()
  expect(
    TaskGraph.issues([
      { id: "a", title: "A", status: "pending", dependsOn: [] },
      { id: "a", title: "B", status: "pending", dependsOn: [] },
    ]),
  ).toContain("unique")
  expect(TaskGraph.issues([{ id: "a", title: "A", status: "pending", dependsOn: ["b"] }])).toContain("unknown")
  expect(
    TaskGraph.issues([
      { id: "a", title: "A", status: "pending", dependsOn: ["b"] },
      { id: "b", title: "B", status: "pending", dependsOn: ["a"] },
    ]),
  ).toContain("cycle")
})

test("summarizes the graph and picks an unambiguous marker", () => {
  const graph = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([
          { id: "a", title: "A", status: "done", dependsOn: [] },
          { id: "b", title: "B", status: "active", dependsOn: ["a"] },
        ]),
      ]),
    ],
    running: true,
  })

  expect(summarizeGraph(graph, t)).toContain("1/2 done")
  expect(summarizeGraph(graph, t)).toContain("1 running")
  expect(statusMarker("done")).toBe("[✓]")
  expect(statusMarker("blocked")).toBe("[!]")
})


test("parses jj links and resolves task references", () => {
  const output = [
    ["znnsty", "8f3a1c2", "task/build main", "task(build): Build", "true", "false", "false", "qpq"].join("\t"),
    ["qpq", "1111111", "", "base", "false", "true", "false", ""].join("\t"),
  ].join("\n")

  const links = parseJjLinks(output)
  expect(links).toEqual([
    {
      change: "znnsty",
      commit: "8f3a1c2",
      bookmarks: ["task/build", "main"],
      description: "task(build): Build",
      empty: true,
      conflict: false,
      immutable: false,
      parents: ["qpq"],
    },
    {
      change: "qpq",
      commit: "1111111",
      bookmarks: [],
      description: "base",
      empty: false,
      conflict: true,
      immutable: false,
      parents: [],
    },
  ])
  expect(jjLinkRevset([{ key: "build", bookmark: "task/build" }, { key: "base", change: "qpq" }])).toBe(
    'bookmarks("task/build") | qpq',
  )
  expect(matchJjLinks([{ key: "build", bookmark: "task/build" }, { key: "base", change: "qpq" }], links)).toEqual({
    build: links[0],
    base: links[1],
  })
})

test("merges a TUI link over the taskwrite link when it is newer", () => {
  const messages = [
    assistant(
      "msg_1",
      [taskwrite([{ id: "build", title: "Build", status: "active", dependsOn: [], bookmark: "task/old" }])],
      { created: 10, completed: 11 },
    ),
  ]
  const vcsLinks = {
    build: {
      change: "znnsty",
      commit: "8f3a1c2",
      bookmarks: ["task/build"],
      description: "task(build): Build",
      empty: false,
      conflict: true,
      immutable: false,
      parents: ["qpq"],
    },
  }

  expect(taskGraphDeclaredAt(messages)).toBe(10)
  const graph = buildTaskGraph({
    messages,
    running: true,
    declaredAt: 10,
    links: { build: { change: "znnsty", bookmark: "task/build", updatedAt: 20 } },
    vcsLinks,
    vcsHead: "znnsty",
  })
  expect(graph.tasks[0]!.vcs).toMatchObject({
    change: "znnsty",
    ref: "task/build",
    current: true,
    conflict: true,
  })

  const older = buildTaskGraph({
    messages,
    running: true,
    declaredAt: 10,
    links: { build: { bookmark: "task/stale", updatedAt: 5 } },
    vcsLinks,
    vcsHead: "znnsty",
  })
  expect(older.tasks[0]!.vcs).toMatchObject({ ref: "task/build", current: true })
})

test("marks an explicitly linked but missing change as broken", () => {
  const messages = [
    assistant(
      "msg_1",
      [taskwrite([{ id: "build", title: "Build", status: "active", dependsOn: [], change: "missing" }])],
    ),
  ]
  const graph = buildTaskGraph({ messages, running: true })
  expect(graph.tasks[0]!.vcs).toMatchObject({ ref: "missing", broken: true, current: false })
})

function subagentTool(
  id: string,
  metadata: {
    sessionID: string
    status: "running"
    workspace?: { name: string; directory: string; sessionID: string }
  },
): SessionMessageAssistantTool {
  return {
    type: "tool",
    id,
    name: "subagent",
    time: { created: 1, completed: 2 },
    state: {
      status: "completed",
      input: { agent: "explore", description: "Check auth" },
      content: [{ type: "text", text: "ok" }],
      metadata,
    },
  }
}

test("shows a workspace subagent's worktree name and leaves plain subagents unchanged", () => {
  const workspace = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        subagentTool("tool-workspace", {
          sessionID: "ses_child",
          status: "running",
          workspace: { name: "auth-review", directory: "/tmp/auth-review", sessionID: "ses_worktree" },
        }),
      ]),
    ],
  })
  expect(workspace.execution.find((node) => node.id === "tool:tool-workspace")?.workspace).toBe("auth-review")

  const plain = buildTaskGraph({
    messages: [assistant("msg_1", [subagentTool("tool-plain", { sessionID: "ses_child", status: "running" })])],
  })
  expect(plain.execution.find((node) => node.id === "tool:tool-plain")?.workspace).toBeUndefined()
})

test("surfaces declared task isolation, merge, bookmark, and change metadata", () => {
  const graph = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([
          {
            id: "build",
            title: "Build",
            status: "active",
            dependsOn: [],
            isolation: "worktree",
            merge: "auto",
            bookmark: "task/build",
            change: "znnsty",
          },
          { id: "legacy", title: "Legacy", status: "pending", dependsOn: [] },
        ]),
      ]),
    ],
    running: true,
  })
  expect(graph.tasks.find((task) => task.id === "build")).toMatchObject({
    isolation: "worktree",
    merge: "auto",
    bookmark: "task/build",
    change: "znnsty",
  })
  const legacy = graph.tasks.find((task) => task.id === "legacy")!
  expect(legacy.isolation).toBeUndefined()
  expect(legacy.merge).toBeUndefined()
  expect(legacy.bookmark).toBeUndefined()
  expect(legacy.change).toBeUndefined()
  expect(legacy.taskWorkspace).toBeUndefined()
})

test("attaches scheduler workspace state and tracks pending integration", () => {
  const messages = [
    assistant("msg_1", [
      taskwrite([
        { id: "build", title: "Build", status: "done", dependsOn: [], merge: "manual" },
        { id: "ship", title: "Ship", status: "done", dependsOn: ["build"], merge: "auto" },
      ]),
    ]),
  ]
  const scheduler: TaskScheduler.State = {
    tasks: [
      {
        id: "build",
        title: "Build",
        status: "done",
        dependsOn: [],
        merge: "manual",
        attempts: 1,
        workspace: {
          kind: "git-worktree",
          state: "verified",
          path: "/workspace/task-build",
          branch: "task/build",
          reason: "Awaiting manual integration",
          conflictFiles: ["src/a.ts", "src/b.ts"],
          createdAt: 1,
          updatedAt: 2,
        },
      },
      {
        id: "ship",
        title: "Ship",
        status: "done",
        dependsOn: ["build"],
        merge: "auto",
        attempts: 1,
        workspace: {
          kind: "jj-workspace",
          state: "verified",
          path: "/workspace/task-ship",
          bookmark: "task/ship",
          createdAt: 1,
          updatedAt: 2,
        },
      },
    ],
    integration: { status: "pending", attempts: 0 },
    updatedAt: 2,
  }
  const graph = buildTaskGraph({ messages, running: false, scheduler })
  const build = graph.tasks.find((task) => task.id === "build")!
  expect(build.taskWorkspace).toMatchObject({
    kind: "git-worktree",
    state: "verified",
    branch: "task/build",
    conflictFiles: ["src/a.ts", "src/b.ts"],
  })
  expect(build.integrationPending).toBe(true)
  expect(graph.tasks.find((task) => task.id === "ship")!.integrationPending).toBe(true)
  expect(graph.integration).toEqual({ status: "pending", attempts: 0 })

  const integrated = buildTaskGraph({
    messages,
    running: false,
    scheduler: {
      ...scheduler,
      tasks: [
        {
          ...scheduler.tasks[0]!,
          workspace: { ...scheduler.tasks[0]!.workspace!, state: "integrated", integratedAt: 3 },
        },
        scheduler.tasks[1]!,
      ],
    },
  })
  expect(integrated.tasks.find((task) => task.id === "build")!.integrationPending).toBeUndefined()
})

test("maps declared agent, model, profile, and tier metadata with legacy fallbacks", () => {
  const messages = [
    assistant("msg_1", [
      taskwrite([
        {
          id: "build",
          title: "Build",
          status: "active",
          dependsOn: [],
          agent: "builder",
          profile: "fast",
          tier: "small",
          model: "provider/model#high",
        },
        { id: "legacy", title: "Legacy", status: "pending", dependsOn: [] },
      ]),
    ]),
  ]
  const graph = buildTaskGraph({ messages, running: true })
  expect(graph.tasks.find((task) => task.id === "build")).toMatchObject({
    agent: "builder",
    profile: "fast",
    tier: "small",
    model: "provider/model#high",
  })
  expect(graph.tasks.find((task) => task.id === "build")!.taskExecution).toBeUndefined()
  const legacy = graph.tasks.find((task) => task.id === "legacy")!
  expect(legacy.agent).toBeUndefined()
  expect(legacy.model).toBeUndefined()
  expect(legacy.profile).toBeUndefined()
  expect(legacy.tier).toBeUndefined()
  expect(legacy.taskExecution).toBeUndefined()
})

test("maps scheduler execution selection metadata for every selection source", () => {
  const selections = ["primary", "ordered", "explicit", "fallback", "tier"] as const
  const declared: TaskGraph.Task[] = selections.map((selection) => ({
    id: `task-${selection}`,
    title: `Task ${selection}`,
    status: "active",
    dependsOn: [],
  }))
  const messages = [assistant("msg_1", [taskwrite(declared)])]
  const scheduler: TaskScheduler.State = {
    tasks: selections.map((selection) => ({
      id: `task-${selection}`,
      title: `Task ${selection}`,
      status: "active",
      dependsOn: [],
      attempts: 1,
      execution: {
        agent: "builder",
        model: `provider/${selection}#high`,
        provider: "provider",
        selection,
        profile: `${selection}-profile`,
        ...(selection === "primary" ? { modelReason: "Picked the best capable candidate" } : {}),
        ...(selection === "fallback" ? { fallbackFrom: "provider/primary#high" } : {}),
      },
    })),
    updatedAt: 2,
  }
  const graph = buildTaskGraph({ messages, running: true, scheduler })
  for (const selection of selections) {
    expect(graph.tasks.find((task) => task.id === `task-${selection}`)!.taskExecution).toMatchObject({
      agent: "builder",
      model: `provider/${selection}#high`,
      provider: "provider",
      selection,
      profile: `${selection}-profile`,
    })
  }
  expect(graph.tasks.find((task) => task.id === "task-primary")!.taskExecution).toMatchObject({
    selection: "primary",
    modelReason: "Picked the best capable candidate",
  })
  expect(graph.tasks.find((task) => task.id === "task-fallback")!.taskExecution).toMatchObject({
    selection: "fallback",
    fallbackFrom: "provider/primary#high",
  })
})
