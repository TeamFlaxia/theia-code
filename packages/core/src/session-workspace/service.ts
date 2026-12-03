import { eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { Session } from "@opencode/schema/session"
import { Database } from "../database/database.js"
import type { AbsolutePath } from "../schema.js"
import { SessionWorkspaceTable } from "./sql.js"

// A Location node: session rows are Location-scoped in the same database, and
// the pin hangs off session_v2 through a foreign key. Building it with the rest
// of the Location graph keeps pin identity aligned with session identity.
// The worktree table has no id, so a pin stores only the worktree directory.

export interface PinInput {
  readonly sessionID: Session.ID
  readonly directory: AbsolutePath
}

export interface Info {
  readonly sessionID: Session.ID
  readonly directory: AbsolutePath
  readonly createdAt: DateTime.Utc
}

export interface Interface {
  /** Upsert: re-pinning a session replaces its directory and creation time. */
  readonly pin: (input: PinInput) => Effect.Effect<Info>
  /** Removes the pin when present; absent sessions are a no-op. */
  readonly unpin: (input: { readonly sessionID: Session.ID }) => Effect.Effect<void>
  readonly get: (input: { readonly sessionID: Session.ID }) => Effect.Effect<Info | undefined>
  readonly list: (input: { readonly directory: AbsolutePath }) => Effect.Effect<readonly Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionWorkspace") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db

    const info = (row: typeof SessionWorkspaceTable.$inferSelect): Info => ({
      sessionID: row.session_id,
      directory: row.directory,
      createdAt: DateTime.makeUnsafe(row.time_created),
    })

    const pin = Effect.fn("SessionWorkspace.pin")(function* (input: PinInput) {
      const row = yield* db
        .insert(SessionWorkspaceTable)
        .values({ session_id: input.sessionID, directory: input.directory })
        .onConflictDoUpdate({
          target: SessionWorkspaceTable.session_id,
          set: { directory: input.directory, time_created: Date.now() },
        })
        .returning()
        .get()
        .pipe(Effect.orDie)
      return info(row)
    })

    const unpin = Effect.fn("SessionWorkspace.unpin")(function* (input: { readonly sessionID: Session.ID }) {
      yield* db.delete(SessionWorkspaceTable).where(eq(SessionWorkspaceTable.session_id, input.sessionID)).run().pipe(
        Effect.orDie,
      )
    })

    const get = Effect.fn("SessionWorkspace.get")(function* (input: { readonly sessionID: Session.ID }) {
      const row = yield* db
        .select()
        .from(SessionWorkspaceTable)
        .where(eq(SessionWorkspaceTable.session_id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!row) return undefined
      return info(row)
    })

    const list = Effect.fn("SessionWorkspace.list")(function* (input: { readonly directory: AbsolutePath }) {
      const rows = yield* db
        .select()
        .from(SessionWorkspaceTable)
        .where(eq(SessionWorkspaceTable.directory, input.directory))
        .all()
        .pipe(Effect.orDie)
      return rows.map(info)
    })

    return Service.of({ pin, unpin, get, list })
  }).pipe(Effect.withSpan("SessionWorkspace.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node],
})
