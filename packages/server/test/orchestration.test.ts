import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const setup = Effect.gen(function* () {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-orchestration-endpoint-")))
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "project")
  const config = path.join(project, "opencode.json")
  yield* Effect.promise(() => Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]))
  yield* Effect.promise(() =>
    fs.writeFile(config, JSON.stringify({ $schema: "https://example.com/custom.json", model: "openai/mid" })),
  )
  const handler = yield* ServerFetch.make({
    app: { channel: "dev", version: "test" },
    database: { path: ":memory:" },
    config: { directory: global, claude: false },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  return { handler, project, config }
})

interface ResponseBody {
  readonly flags?: Record<string, boolean>
  readonly tasks?: unknown
  readonly scheduler?: unknown
  readonly configPaths?: unknown
  readonly patch?: Record<string, unknown>
  readonly diagnostics?: unknown
}

const request = (handler: (request: Request) => Promise<Response>, input: {
  readonly path: string
  readonly project: string
  readonly method?: string
  readonly body?: object
}) =>
  Effect.promise(async () => {
    const url = new URL(input.path, "http://opencode.local")
    url.searchParams.set("location[directory]", input.project)
    const response = await handler(
      new Request(url, {
        method: input.method ?? "GET",
        headers: input.body === undefined ? undefined : { "content-type": "application/json" },
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: text ? (JSON.parse(text) as ResponseBody) : undefined }
  })

it.live("returns orchestration state and the setup plan patch without applying it", () =>
  Effect.gen(function* () {
    const { handler, project, config } = yield* setup
    const before = yield* Effect.promise(() => fs.readFile(config, "utf8"))

    const state = yield* request(handler, { path: "/api/experimental/orchestration", project })
    expect(state.status).toBe(200)
    expect(state.body?.flags).toMatchObject({
      setup_command: true,
      health_check: true,
      verify_command: true,
      council: true,
      presets: true,
      agent_roster: true,
      model_fallback: true,
      orchestration_keyword: true,
      task_scheduler: true,
      "task-graph": true,
      agent_workspaces: false,
    })
    expect(state.body?.tasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "research", source: "builtin" })]),
    )
    expect(state.body?.scheduler).toMatchObject({ max_concurrent: 3, verification: "task" })
    expect(Array.isArray(state.body?.configPaths)).toBe(true)

    const plan = yield* request(handler, {
      path: "/api/experimental/orchestration/plan",
      project,
      method: "POST",
      body: { small: "openai/missing", candidates: true },
    })
    expect(plan.status).toBe(200)
    expect(plan.body?.patch?.experimental).toEqual({
      agent_roster: true,
      presets: true,
      council: true,
      model_fallback: true,
      orchestration_keyword: true,
      completion_review: true,
      verify_command: true,
      health_check: true,
      task_scheduler: true,
      "task-graph": true,
    })
    expect(plan.body?.patch).not.toHaveProperty("$schema")
    expect(plan.body?.patch).not.toHaveProperty("orchestration")
    expect(plan.body?.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tier: "small", code: "unavailable-selection" }),
        expect.objectContaining({ code: "no-usable-model" }),
      ]),
    )
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).toBe(before)
  }),
)
