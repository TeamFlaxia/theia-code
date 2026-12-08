import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, type Scope } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { and, eq } from "drizzle-orm"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, Session.node, LocationServiceMap.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

describe("Session.rewind", () => {
  it.live(
    "scope files restores the changed files and keeps every message",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare()
        const session = yield* Session.Service
        const before = yield* messageCount(fixture.sessionID)

        const result = yield* session.revert.rewind({
          sessionID: fixture.sessionID,
          messageID: fixture.messageID,
          scope: "files",
        })

        expect(result).toEqual({ scope: "files", paths: [fixture.tracked] })
        expect(yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "tracked.txt")).text())).toBe(
          "before\n",
        )
        expect(yield* messageCount(fixture.sessionID)).toBe(before)
        expect((yield* session.get(fixture.sessionID)).revert).toBeUndefined()
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 15_000 },
  )

  it.live(
    "scope conversation drops the messages from the boundary and keeps the files",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare()
        const session = yield* Session.Service

        const result = yield* session.revert.rewind({
          sessionID: fixture.sessionID,
          messageID: fixture.messageID,
          scope: "conversation",
        })

        expect(result).toEqual({ scope: "conversation", paths: [] })
        // The message before the boundary survives; only the boundary and everything after it is removed.
        expect(yield* messageCount(fixture.sessionID)).toBe(1)
        expect(yield* messageExists(fixture.sessionID, fixture.earlierMessageID)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "tracked.txt")).text())).toBe(
          "after\n",
        )
        expect((yield* session.get(fixture.sessionID)).revert).toBeUndefined()
      }),
    { timeout: 15_000 },
  )

  it.live(
    "scope conversation keeps files edited after a revert was staged",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare()
        const session = yield* Session.Service

        // Staging restores tracked.txt to its pre-change content and records the restore tree.
        yield* session.revert.stage({ sessionID: fixture.sessionID, messageID: fixture.messageID, files: true })
        // The user keeps editing after staging; rewinding only the conversation must not undo that edit.
        yield* Effect.promise(() => Bun.write(path.join(fixture.directory, "tracked.txt"), "edited\n"))

        const result = yield* session.revert.rewind({
          sessionID: fixture.sessionID,
          messageID: fixture.messageID,
          scope: "conversation",
        })

        expect(result).toEqual({ scope: "conversation", paths: [] })
        expect(yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "tracked.txt")).text())).toBe(
          "edited\n",
        )
        expect(yield* messageCount(fixture.sessionID)).toBe(1)
        expect(yield* messageExists(fixture.sessionID, fixture.earlierMessageID)).toBe(true)
        expect((yield* session.get(fixture.sessionID)).revert).toBeUndefined()
      }),
    { timeout: 15_000 },
  )

  it.live(
    "scope both restores the files before dropping the messages",
    () =>
      Effect.gen(function* () {
        const fixture = yield* prepare()
        const session = yield* Session.Service

        const result = yield* session.revert.rewind({
          sessionID: fixture.sessionID,
          messageID: fixture.messageID,
          scope: "both",
        })

        expect(result).toEqual({ scope: "both", paths: [fixture.tracked] })
        expect(yield* messageCount(fixture.sessionID)).toBe(1)
        expect(yield* messageExists(fixture.sessionID, fixture.earlierMessageID)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(path.join(fixture.directory, "tracked.txt")).text())).toBe(
          "before\n",
        )
        expect((yield* session.get(fixture.sessionID)).revert).toBeUndefined()
      }),
    { timeout: 15_000 },
  )
})

type Prepared = {
  readonly directory: string
  readonly sessionID: Session.ID
  readonly messageID: SessionMessage.ID
  readonly earlierMessageID: SessionMessage.ID
  readonly tracked: RelativePath
}

const prepare = (): Effect.Effect<
  Prepared,
  unknown,
  | Scope.Scope
  | Database.Service
  | Bus.Service
  | Session.Service
  | SessionInbox.Service
  | LocationServiceMap.Service
> =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const directory = path.join(tmp.path, "project")
    yield* Effect.promise(async () => {
      await fs.mkdir(directory)
      await Bun.write(path.join(directory, "tracked.txt"), "before\n")
      await $`git init -q`.cwd(directory).quiet()
      await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
    })

    const session = yield* Session.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
    // A message before the boundary so over-deletion is detectable, not just "everything is gone".
    const earlier = yield* session.prompt({ sessionID: created.id, text: "Earlier message", resume: false })
    yield* SessionInbox.promote(database.db, bus, created.id, "steer")
    const prompt = yield* session.prompt({ sessionID: created.id, text: "Change the file", resume: false })
    yield* SessionInbox.promote(database.db, bus, created.id, "steer")

    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const snapshot = yield* Snapshot.Service
      const before = yield* snapshot.capture()
      if (!before) throw new Error("Initial snapshot missing")
      const assistantMessageID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: created.id,
        assistantMessageID,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
        snapshot: before,
        started: 0,
      })
      yield* Effect.promise(() => Bun.write(path.join(directory, "tracked.txt"), "after\n"))
      const after = yield* snapshot.capture()
      if (!after) throw new Error("Changed snapshot missing")
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID: created.id,
        assistantMessageID,
        finish: "stop",
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        snapshot: after,
        files: yield* snapshot.files({ from: before, to: after }),
      })
    }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))

    return {
      directory,
      sessionID: created.id,
      messageID: prompt.id,
      earlierMessageID: earlier.id,
      tracked: RelativePath.make("tracked.txt"),
    }
  })

const messageExists = (sessionID: Session.ID, messageID: SessionMessage.ID) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const row = yield* database.db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, messageID)))
      .get()
      .pipe(Effect.orDie)
    return row !== undefined
  })

const messageCount = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const rows = yield* database.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .all()
      .pipe(Effect.orDie)
    return rows.length
  })
