import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Session } from "@opencode/schema/session"
import { absoluteColumn } from "../database/path.js"
import { SessionTable } from "../session/sql.js"

// One pin per session. The worktree table is keyed by (project_id, directory)
// and has no id column, so the pin stores the directory itself rather than a
// foreign key to a worktree row.
export const SessionWorkspaceTable = sqliteTable("session_workspace", {
  session_id: text()
    .$type<Session.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  directory: absoluteColumn().notNull(),
  time_created: integer()
    .notNull()
    .$default(() => Date.now()),
})
