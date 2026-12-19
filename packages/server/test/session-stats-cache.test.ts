import { expect, setDefaultTimeout } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Clock, Context, DateTime, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { TestDatabase } from "../../core/test/lib/database"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

setDefaultTimeout(30_000)

const encodeMessage = Schema.encodeSync(SessionMessage.Info)

type Gate = {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

type RecordedStatement = {
  readonly query: string
  readonly params: ReadonlyArray<unknown>
}

const makeDatabase = () => {
  const statements: Array<RecordedStatement> = []
  let gate: Gate | undefined
  let failNext = false
  const layer = Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      const connection = yield* client.reserve
      const before = Effect.suspend(() => {
        if (failNext) {
          failNext = false
          return Effect.die(new Error("injected SQL failure"))
        }
        const current = gate
        if (!current) return Effect.void
        return Deferred.succeed(current.reached, undefined).pipe(Effect.andThen(Deferred.await(current.release)))
      })
      const record = (query: string, params: ReadonlyArray<unknown>) => statements.push({ query, params })
      return yield* SqlClient.make({
        acquirer: Effect.succeed({
          ...connection,
          execute: (query, params, transform) =>
            before.pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  record(query, params)
                  return connection.execute(query, params, transform)
                }),
              ),
            ),
          executeValues: (query, params) =>
            before.pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  record(query, params)
                  return connection.executeValues(query, params)
                }),
              ),
            ),
        }),
        compiler: Statement.makeCompilerSqlite(),
        driver: client.driver,
        spanAttributes: [],
      })
    }),
  ).pipe(Layer.provide(TestDatabase.client), Layer.provide(Reactivity.layer), Layer.orDie)
  return {
    statements,
    layer,
    hold: (next: Gate | undefined) => {
      gate = next
    },
    failNext: () => {
      failNext = true
    },
  }
}

type StatsInfo = {
  readonly range: { readonly from: number; readonly to: number }
  readonly sessions: number
  readonly subagents: number
  readonly prompts: number
  readonly steps: number
  readonly activity: ReadonlyArray<{ readonly date: string; readonly steps: number }>
  readonly tools: { readonly mode: string }
}

type StatsResponse = {
  readonly status: number
  readonly body: {
    readonly data?: StatsInfo
    readonly _tag?: string
    readonly message?: string
  }
}

const statsOf = (response: StatsResponse) => {
  if (!response.body.data) throw new Error(`Expected stats data, got ${JSON.stringify(response.body)}`)
  return response.body.data
}

// Only the messages aggregation query selects `session_id AS sessionID`; one lookup runs it once per 31-day window.
const aggregationQueries = (statements: ReadonlyArray<RecordedStatement>) =>
  statements.filter((statement) => /\bsession_id\s+AS\s+sessionID\b/iu.test(statement.query))

const boot = Effect.fnUntraced(function* (initialNow: number) {
  const real = yield* Clock.Clock
  let now = initialNow
  const clock: Clock.Clock = Object.assign(Object.create(real), {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
  })
  const recorded = makeDatabase()
  const server = yield* ServerFetch.makeWithContext(
    {
      app: { version: "test" },
      database: { path: ":memory:" },
      config: { project: false, claude: false, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        Global.node.replace(tempGlobalLayer),
        Database.node.replace(Database.configuredClient(recorded.layer)),
      ],
    },
  ).pipe(Effect.provideService(Clock.Clock, clock))
  const db = Context.get(server.context, Database.Service).db
  const request = (params: Record<string, string | number | undefined> = {}) =>
    Effect.gen(function* () {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) search.set(key, String(value))
      }
      const query = search.toString()
      const response = yield* Effect.promise(() =>
        server.handler(
          new Request(`http://opencode.local/api/experimental/session/stats${query ? `?${query}` : ""}`),
        ),
      )
      const body = (yield* Effect.promise(() => response.json())) as StatsResponse["body"]
      return { status: response.status, body }
    })
  const addProject = Effect.fnUntraced(function* (id: string) {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.make(id), worktree: AbsolutePath.make("/stats"), name: id, sandboxes: [] })
      .run()
      .pipe(Effect.orDie)
  })
  const addSession = Effect.fnUntraced(function* (id: string, projectID: string) {
    yield* db
      .insert(SessionTable)
      .values({
        id: Session.ID.make(id),
        project_id: Project.ID.make(projectID),
        slug: id,
        directory: "/stats",
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
  })
  const addMessage = Effect.fnUntraced(function* (sessionID: string, seq: number, id: string, created: number) {
    const message = SessionMessage.Assistant.make({
      id: SessionMessage.ID.make(id),
      type: "assistant",
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("sonnet"), providerID: Provider.ID.make("anthropic") },
      content: [],
      cost: Money.USD.make(1.5),
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 4, write: 1 } },
      time: { created: DateTime.makeUnsafe(created), completed: DateTime.makeUnsafe(created + 2_000) },
    })
    const encoded = encodeMessage(message)
    const { id: messageID, type, ...data } = encoded
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.make(messageID),
        session_id: Session.ID.make(sessionID),
        type,
        seq,
        time_created: encoded.time.created,
        data,
      })
      .run()
      .pipe(Effect.orDie)
  })
  const hold = Effect.fnUntraced(function* () {
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    recorded.hold({ reached, release })
    return {
      reached,
      release: Effect.sync(() => recorded.hold(undefined)).pipe(Effect.andThen(Deferred.succeed(release, undefined))),
    }
  })
  return {
    statements: recorded.statements,
    request,
    addProject,
    addSession,
    addMessage,
    hold,
    failNext: () => recorded.failNext(),
    setTime: (value: number) => {
      now = value
    },
  }
})

it.live("serves a repeated recent stats query within the same 30s bucket from cache", () =>
  Effect.gen(function* () {
    const server = yield* boot(Date.UTC(2026, 0, 10, 0, 1, 10))
    yield* server.addProject("p1")
    yield* server.addSession("ses_s1", "p1")
    const created = Date.UTC(2026, 0, 10, 0, 0, 30)
    yield* server.addMessage("ses_s1", 1, "msg_m1", created)

    server.statements.length = 0
    const first = yield* server.request()
    expect(first.status).toBe(200)
    const stats = statsOf(first)
    expect(stats.range).toEqual({ from: created, to: Date.UTC(2026, 0, 10, 0, 1, 0) })
    expect(stats.steps).toBe(1)
    expect(aggregationQueries(server.statements)).toHaveLength(1)

    // Change the underlying rows after the cached lookup, without crossing the bucket boundary.
    server.statements.length = 0
    yield* server.addMessage("ses_s1", 2, "msg_m2", created + 10)
    const second = yield* server.request()
    expect(second.status).toBe(200)
    expect(statsOf(second)).toEqual(stats)
    expect(aggregationQueries(server.statements)).toEqual([])
  }),
)

it.live("coalesces concurrent identical recent stats queries into one lookup", () =>
  Effect.gen(function* () {
    const server = yield* boot(Date.UTC(2026, 0, 10, 0, 1, 10))
    yield* server.addProject("p1")
    yield* server.addSession("ses_s1", "p1")
    yield* server.addMessage("ses_s1", 1, "msg_m1", Date.UTC(2026, 0, 10, 0, 0, 30))

    const gate = yield* server.hold()
    server.statements.length = 0
    const first = yield* server.request({ project: "p1" }).pipe(Effect.forkChild)
    yield* Deferred.await(gate.reached)
    const second = yield* server.request({ project: "p1" }).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    expect(aggregationQueries(server.statements)).toEqual([])

    yield* gate.release
    const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(second)], { concurrency: 2 })
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(statsOf(a)).toEqual(statsOf(b))
    expect(aggregationQueries(server.statements)).toHaveLength(1)
  }),
)

it.live("separates cache keys by project, timezone, tools, and recent spans", () =>
  Effect.gen(function* () {
    const now = Date.UTC(2026, 0, 10, 0, 1, 10)
    const server = yield* boot(now)
    yield* server.addProject("p1")
    yield* server.addProject("p2")
    yield* server.addSession("ses_s1", "p1")
    yield* server.addSession("ses_s2", "p2")
    // Across UTC midnight, but both on Jan 9 in Los Angeles.
    yield* server.addMessage("ses_s1", 1, "msg_m1", Date.UTC(2026, 0, 9, 23, 59, 0))
    yield* server.addMessage("ses_s1", 2, "msg_m1b", Date.UTC(2026, 0, 10, 0, 0, 40))
    yield* server.addMessage("ses_s2", 1, "msg_m2", Date.UTC(2026, 0, 10, 0, 0, 20))

    const lookup = Effect.fnUntraced(function* (params: Record<string, string | number | undefined>) {
      server.statements.length = 0
      const response = yield* server.request(params)
      expect(response.status).toBe(200)
      return { stats: statsOf(response), lookups: aggregationQueries(server.statements).length }
    })

    const p1 = yield* lookup({ project: "p1" })
    expect(p1.stats.sessions).toBe(1)
    expect(p1.lookups).toBe(1)
    const p2 = yield* lookup({ project: "p2" })
    expect(p2.stats.sessions).toBe(1)
    expect(p2.lookups).toBe(1)
    const p1Cached = yield* lookup({ project: "p1" })
    expect(p1Cached.stats).toEqual(p1.stats)
    expect(p1Cached.lookups).toBe(0)

    const all = yield* lookup({})
    expect(all.stats.sessions).toBe(2)
    expect(all.stats.activity.map((day) => day.date).toSorted()).toEqual(["2026-01-09", "2026-01-10"])
    expect(all.lookups).toBe(1)
    // Default timezone and tools resolve to the same cache key as explicit UTC and summary.
    const allDefaults = yield* lookup({ timezone: "UTC", tools: "summary" })
    expect(allDefaults.stats).toEqual(all.stats)
    expect(allDefaults.lookups).toBe(0)

    const la = yield* lookup({ timezone: "America/Los_Angeles" })
    expect(la.stats.activity.map((day) => day.date).toSorted()).toEqual(["2026-01-09"])
    expect(la.lookups).toBe(1)
    const noTools = yield* lookup({ timezone: "UTC", tools: "none" })
    expect(noTools.stats.tools.mode).toBe("none")
    expect(noTools.lookups).toBe(1)
    const detail = yield* lookup({ timezone: "UTC", tools: "detail" })
    expect(detail.stats.tools.mode).toBe("detail")
    expect(detail.lookups).toBe(1)

    // Recent bounds quantize down to 30s: two raw `from` values in the same bucket share one entry.
    const fromA = yield* lookup({ from: Date.UTC(2026, 0, 10, 0, 0, 45), to: now, tools: "none" })
    expect(fromA.stats.range).toEqual({
      from: Date.UTC(2026, 0, 10, 0, 0, 30),
      to: Date.UTC(2026, 0, 10, 0, 1, 0),
    })
    expect(fromA.stats.sessions).toBe(1)
    expect(fromA.lookups).toBe(1)
    const fromB = yield* lookup({ from: Date.UTC(2026, 0, 10, 0, 0, 50), to: now, tools: "none" })
    expect(fromB.stats).toEqual(fromA.stats)
    expect(fromB.lookups).toBe(0)
    const wider = yield* lookup({ from: Date.UTC(2026, 0, 10, 0, 0, 15), to: now, tools: "none" })
    expect(wider.stats.range).toEqual({
      from: Date.UTC(2026, 0, 10, 0, 0, 0),
      to: Date.UTC(2026, 0, 10, 0, 1, 0),
    })
    expect(wider.stats.sessions).toBe(2)
    expect(wider.lookups).toBe(1)
    const earlierTo = yield* lookup({ to: Date.UTC(2026, 0, 10, 0, 0, 40), tools: "none" })
    expect(earlierTo.stats.range.to).toBe(Date.UTC(2026, 0, 10, 0, 0, 30))
    expect(earlierTo.lookups).toBe(1)
  }),
)

it.live("recomputes across a 30s bucket boundary and after the cache TTL expires", () =>
  Effect.gen(function* () {
    const now = Date.UTC(2026, 0, 10, 0, 1, 10)
    const server = yield* boot(now)
    yield* server.addProject("p1")
    yield* server.addSession("ses_s1", "p1")
    yield* server.addMessage("ses_s1", 1, "msg_m1", Date.UTC(2026, 0, 10, 0, 0, 30))

    const implicit = yield* server.request()
    expect(implicit.status).toBe(200)
    expect(statsOf(implicit).range.to).toBe(Date.UTC(2026, 0, 10, 0, 1, 0))

    // Populate an explicit recent entry whose bounds quantize to [00:00:30, 00:01:00].
    const explicitParams = { from: Date.UTC(2026, 0, 10, 0, 0, 45), to: now }
    const explicit = yield* server.request(explicitParams)
    expect(explicit.status).toBe(200)
    expect(statsOf(explicit).range).toEqual({
      from: Date.UTC(2026, 0, 10, 0, 0, 30),
      to: Date.UTC(2026, 0, 10, 0, 1, 0),
    })
    expect(statsOf(explicit).steps).toBe(1)

    // A row inside the cached window is hidden while the entry is fresh.
    yield* server.addMessage("ses_s1", 2, "msg_m2", Date.UTC(2026, 0, 10, 0, 0, 50))
    server.statements.length = 0
    const cached = yield* server.request(explicitParams)
    expect(cached.status).toBe(200)
    expect(statsOf(cached).steps).toBe(1)
    expect(aggregationQueries(server.statements)).toEqual([])

    // Cross the 30s boundary: the implicit query gets a new quantized `to` and recomputes.
    server.setTime(Date.UTC(2026, 0, 10, 0, 1, 40))
    yield* server.addMessage("ses_s1", 3, "msg_m3", Date.UTC(2026, 0, 10, 0, 1, 20))
    server.statements.length = 0
    const nextBucket = yield* server.request()
    expect(nextBucket.status).toBe(200)
    expect(statsOf(nextBucket).range.to).toBe(Date.UTC(2026, 0, 10, 0, 1, 30))
    expect(statsOf(nextBucket).steps).toBe(3)
    expect(aggregationQueries(server.statements)).toHaveLength(1)

    // The explicit entry keeps the same key while still recent, but expires after 60s.
    server.setTime(now + 61_000)
    server.statements.length = 0
    const expired = yield* server.request(explicitParams)
    expect(expired.status).toBe(200)
    expect(statsOf(expired).range).toEqual({
      from: Date.UTC(2026, 0, 10, 0, 0, 30),
      to: Date.UTC(2026, 0, 10, 0, 1, 0),
    })
    expect(statsOf(expired).steps).toBe(2)
    expect(aggregationQueries(server.statements)).toHaveLength(1)
  }),
)

it.live("bypasses cache for historical, collapsed, invalid, and failed stats lookups", () =>
  Effect.gen(function* () {
    const server = yield* boot(Date.UTC(2026, 0, 10, 12, 0, 0))
    yield* server.addProject("p1")
    yield* server.addSession("ses_s1", "p1")
    const historicalFrom = Date.UTC(2026, 0, 10, 11, 49, 31)
    const historicalTo = Date.UTC(2026, 0, 10, 11, 50, 15)
    yield* server.addMessage("ses_s1", 1, "msg_m1", Date.UTC(2026, 0, 10, 11, 49, 50))

    // Historical explicit ranges stay exact and are not cached.
    const historical = yield* server.request({ from: historicalFrom, to: historicalTo, tools: "none" })
    expect(historical.status).toBe(200)
    expect(statsOf(historical).range).toEqual({ from: historicalFrom, to: historicalTo })
    expect(statsOf(historical).steps).toBe(1)
    yield* server.addMessage("ses_s1", 2, "msg_m2", Date.UTC(2026, 0, 10, 11, 50, 5))
    server.statements.length = 0
    const historicalAgain = yield* server.request({ from: historicalFrom, to: historicalTo, tools: "none" })
    expect(historicalAgain.status).toBe(200)
    expect(statsOf(historicalAgain).range).toEqual({ from: historicalFrom, to: historicalTo })
    expect(statsOf(historicalAgain).steps).toBe(2)
    expect(aggregationQueries(server.statements)).toHaveLength(1)

    // A tiny recent range whose bounds collapse into one bucket skips the cache and keeps exact bounds.
    const tinyFrom = Date.UTC(2026, 0, 10, 11, 59, 45)
    const tinyTo = Date.UTC(2026, 0, 10, 11, 59, 55)
    const tiny = yield* server.request({ from: tinyFrom, to: tinyTo, tools: "none" })
    expect(tiny.status).toBe(200)
    expect(statsOf(tiny).range).toEqual({ from: tinyFrom, to: tinyTo })
    expect(statsOf(tiny).steps).toBe(0)
    yield* server.addMessage("ses_s1", 3, "msg_m3", Date.UTC(2026, 0, 10, 11, 59, 50))
    server.statements.length = 0
    const tinyAgain = yield* server.request({ from: tinyFrom, to: tinyTo, tools: "none" })
    expect(tinyAgain.status).toBe(200)
    expect(statsOf(tinyAgain).range).toEqual({ from: tinyFrom, to: tinyTo })
    expect(statsOf(tinyAgain).steps).toBe(1)
    expect(aggregationQueries(server.statements)).toHaveLength(1)

    // Invalid timezone and invalid ranges still map to InvalidRequestError.
    const badTimezone = yield* server.request({ timezone: "Not/AZone" })
    expect(badTimezone.status).toBe(400)
    expect(badTimezone.body).toMatchObject({ _tag: "InvalidRequestError", message: "Invalid time zone: Not/AZone" })
    const invalidRange = yield* server.request({
      from: Date.UTC(2026, 0, 10, 12, 0, 30),
      to: Date.UTC(2026, 0, 10, 12, 0, 20),
    })
    expect(invalidRange.status).toBe(400)
    expect(invalidRange.body).toMatchObject({
      _tag: "InvalidRequestError",
      message: "Stats range must end after it starts",
    })
    const invalidRangeAgain = yield* server.request({
      from: Date.UTC(2026, 0, 10, 12, 0, 30),
      to: Date.UTC(2026, 0, 10, 12, 0, 20),
    })
    expect(invalidRangeAgain.status).toBe(400)
    expect(invalidRangeAgain.body).toMatchObject({
      _tag: "InvalidRequestError",
      message: "Stats range must end after it starts",
    })

    // A failed cached-range lookup is not retained: the retry runs the lookup again.
    server.failNext()
    const failed = yield* server.request({ tools: "none" })
    expect(failed.status).toBe(500)
    server.statements.length = 0
    const retried = yield* server.request({ tools: "none" })
    expect(retried.status).toBe(200)
    expect(statsOf(retried).steps).toBe(3)
    expect(aggregationQueries(server.statements)).toHaveLength(1)
  }),
)
