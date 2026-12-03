import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261203134309_session_workspace",
  statements: [
    `
        CREATE TABLE \`session_workspace\` (
          \`session_id\` text PRIMARY KEY,
          \`directory\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_session_workspace_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
