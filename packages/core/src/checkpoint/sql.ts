import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Checkpoint } from "@opencode/schema/checkpoint"
import type { Session } from "@opencode/schema/session"
import type { Snapshot } from "@opencode/schema/snapshot"
import { absoluteColumn } from "../database/path.js"
import { ProjectSchema } from "../project/schema.js"
import { ProjectTable } from "../project/sql.js"

export const CheckpointTable = sqliteTable("checkpoint", {
  id: text().$type<Checkpoint.ID>().primaryKey(),
  project_id: text()
    .$type<ProjectSchema.ID>()
    .notNull()
    .references(() => ProjectTable.id, { onDelete: "cascade" }),
  directory: absoluteColumn().notNull(),
  name: text().notNull(),
  session_id: text().$type<Session.ID>(),
  start_tree: text().$type<Snapshot.ID>().notNull(),
  end_tree: text().$type<Snapshot.ID>(),
  time_created: integer()
    .notNull()
    .$default(() => Date.now()),
})
