import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261203104935_checkpoint",
  statements: [
    `
        CREATE TABLE \`checkpoint\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`name\` text NOT NULL,
          \`session_id\` text,
          \`start_tree\` text NOT NULL,
          \`end_tree\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_checkpoint_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
