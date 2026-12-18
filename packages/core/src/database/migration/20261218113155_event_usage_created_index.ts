import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261218113155_event_usage_created_index",
  statements: [
    `CREATE INDEX \`event_aggregate_type_created_idx\` ON \`event\` (\`aggregate_id\`,\`type\`,\`created\`);`,
  ],
}

export default migration
