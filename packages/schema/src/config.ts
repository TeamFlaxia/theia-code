export * as Config from "./config.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { Permission } from "./permission.js"
import { AbsolutePath, optional } from "./schema.js"
import { ConfigAgent } from "./config/agent.js"
import { ConfigBudget } from "./config/budget.js"
import { ConfigMedia } from "./config/media.js"
import { ConfigCompaction } from "./config/compaction.js"
import { ConfigCommand } from "./config/command.js"
import { ConfigCouncil } from "./config/council.js"
import { ConfigExperimental } from "./config/experimental.js"
import { ConfigFormatter } from "./config/formatter.js"
import { ConfigIdentity } from "./config/identity.js"
import { ConfigLSP } from "./config/lsp.js"
import { ConfigMCP } from "./config/mcp.js"
import { ConfigModel } from "./config/model.js"
import { ConfigOrchestration } from "./config/orchestration.js"
import { ConfigPlugin } from "./config/plugin.js"
import { ConfigPolicy } from "./config/policy.js"
import { ConfigPresets } from "./config/presets.js"
import { ConfigProvider } from "./config/provider.js"
import { ConfigReference } from "./config/reference.js"
import { ConfigWebSearch } from "./config/websearch.js"
import { ConfigToolOutput } from "./config/tool-output.js"
import { ConfigWatcher } from "./config/watcher.js"
import { ConfigWarming } from "./config/warming.js"
import { ConfigWorktree } from "./config/worktree.js"

export class Info extends Schema.Class<Info>("Config.Info")({
  $schema: optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.String.pipe(optional).annotate({
    description: "Default shell to use for terminal and shell tool execution",
  }),
  model: ConfigModel.Selection.pipe(optional).annotate({
    description: "Default model to use when no session or agent model is selected",
  }),
  fallback: Schema.Array(ConfigModel.Selection).pipe(optional).annotate({
    description:
      "Fallback candidates to escalate through when a request keeps failing. The session keeps its own model and the failed request retries on the next candidate; entries matching the current model are skipped.",
  }),
  default_agent: Schema.String.pipe(optional).annotate({
    description: "Default primary agent to use when no session agent is selected",
  }),
  update: Schema.Literals(["disable", "notify", "auto"]).pipe(optional).annotate({
    description: "Disable updates, notify when one is available, or install updates automatically",
  }),
  share: Schema.Literals(["manual", "auto", "disabled"]).pipe(optional).annotate({
    description: "Control whether sessions may be shared manually, automatically, or not at all",
  }),
  enterprise: Schema.Struct({
    url: Schema.String.pipe(optional),
  })
    .pipe(optional)
    .annotate({
      description: "Enterprise sharing service configuration",
    }),
  username: Schema.String.pipe(optional).annotate({
    description: "Username displayed in conversations and used for telemetry identity",
  }),
  timezone: Schema.String.pipe(optional).annotate({
    description: "IANA time zone for schedules, e.g. America/Los_Angeles. Defaults to the server's local zone",
  }),
  automations: Schema.Boolean.pipe(optional).annotate({
    description:
      "Run prompts, shell commands or Code Mode actions on a timer, on a cron schedule, or on push events from connected MCP servers. Defaults to true; set false to disable.",
  }),
  permissions: Permission.Ruleset.pipe(optional).annotate({
    description: "Ordered tool permission rules applied to agent tool use",
  }),
  policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
    description: "Ordered policies controlling access to providers, tools, and integrations",
  }),
  agents: Schema.Record(Schema.String, ConfigAgent.Info).pipe(optional).annotate({
    description: "Named built-in agent overrides and custom agent definitions",
  }),
  presets: ConfigPresets.Presets.annotate({
    description: "Named per-agent model sets that /preset applies at request time",
  }),
  council: ConfigCouncil.Info.pipe(optional).annotate({
    description: "Models for /council and the council tool, and an optional synthesizer",
  }),
  orchestration: ConfigOrchestration.Info.pipe(optional).annotate({
    description: "Task scheduler limits and per-task execution profiles for orchestrated goals",
  }),
  snapshots: Schema.Boolean.pipe(optional).annotate({
    description: "Enable snapshots used for undo and revert behavior",
  }),
  watcher: ConfigWatcher.Info.pipe(optional).annotate({
    description: "Filesystem watcher configuration",
  }),
  formatter: ConfigFormatter.Info.pipe(optional).annotate({
    description: "Enable built-in formatters or configure formatter overrides",
  }),
  lsp: ConfigLSP.Info.pipe(optional).annotate({
    description: "Enable built-in language servers or configure server overrides",
  }),
  media: ConfigMedia.Info.pipe(optional).annotate({
    description: "Media processing configuration",
  }),
  tool_output: ConfigToolOutput.Info.pipe(optional).annotate({
    description: "Tool output truncation thresholds",
  }),
  mcp: ConfigMCP.Info.pipe(optional).annotate({
    description: "MCP server configuration",
  }),
  compaction: ConfigCompaction.Info.pipe(optional).annotate({
    description: "Conversation compaction behavior",
  }),
  skills: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Additional paths or URLs to discover skills from",
  }),
  commands: Schema.Record(Schema.String, ConfigCommand.Info).pipe(optional).annotate({
    description: "Named slash command definitions",
  }),
  instructions: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Additional paths or URLs supplying ambient instructions",
  }),
  references: ConfigReference.Info.pipe(optional).annotate({
    description: "Named local directories or Git repositories available as external context",
  }),
  websearch: ConfigWebSearch.Selection.pipe(optional).annotate({
    description: "Web search provider selection",
  }),
  plugins: ConfigPlugin.Plugins.pipe(optional).annotate({
    description: "Ordered plugin enablement directives and external package declarations",
  }),
  worktree: ConfigWorktree.Info.pipe(optional).annotate({
    description: "Directory defaults for local worktree creation",
  }),
  warming: ConfigWarming.Warming.pipe(optional).annotate({
    description: "Keep recently active sessions warm with transient model requests (default: false)",
  }),
  providers: Schema.Record(Schema.String, ConfigProvider.Info).pipe(optional),
  identities: Schema.Record(Schema.String, ConfigIdentity.Info).pipe(optional).annotate({
    description:
      "Named ways to get a token from a company identity provider, which providers and remote MCP servers name in `identity`.",
  }),
  experimental: ConfigExperimental.Info.pipe(optional),
}) {}

const PatchSelection = Schema.Union([
  ConfigModel.Short,
  Schema.Struct({
    providerID: Schema.String,
    model: Schema.String,
    variant: Schema.optional(Schema.String),
  }),
])
const PatchChoice = Schema.Struct({
  model: Schema.optional(PatchSelection),
  tier: Schema.optional(ConfigModel.Tier),
})
const PatchAgent = Schema.Struct({
  ...ConfigAgent.Info.fields,
  model: Schema.optional(Schema.NullOr(PatchSelection)),
})
const PatchCouncil = Schema.Struct({
  models: Schema.optional(Schema.Array(PatchSelection)),
  synthesizer: Schema.optional(PatchSelection),
})
export const Patch = Schema.Struct({
  shell: Schema.optional(Schema.NullOr(Schema.String)),
  experimental: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Schema.Boolean))),
  budget: Schema.optional(Schema.NullOr(ConfigBudget.Info)).annotate({
    description:
      "Replace the experimental budget block. Null removes it; omitted fields leave that part of the budget unset.",
  }),
  agents: Schema.optional(Schema.NullOr(Schema.Record(Schema.NonEmptyString, PatchAgent))).annotate({
    description: "Merge named agent definitions into the document. Null removes the whole agents block.",
  }),
  presets: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Record(Schema.String, PatchChoice)))).annotate({
    description: "Replace the named model presets. Null removes them.",
  }),
  council: Schema.optional(Schema.NullOr(PatchCouncil)).annotate({
    description: "Replace the council block. Null removes it.",
  }),
  fallback: Schema.optional(Schema.NullOr(Schema.Array(PatchSelection))).annotate({
    description: "Replace the model fallback chain. Null removes it.",
  }),
  orchestration: Schema.optional(Schema.NullOr(ConfigOrchestration.Info)).annotate({
    description: "Replace the orchestration block. Null removes it.",
  }),
}).annotate({ identifier: "Config.Patch" })
export interface Patch extends Schema.Schema.Type<typeof Patch> {}

export class Document extends Schema.Class<Document>("Config.Document")({
  type: Schema.Literal("document"),
  path: AbsolutePath.pipe(optional),
  info: Info,
}) {}

export class Directory extends Schema.Class<Directory>("Config.Directory")({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
}) {}

export const Entry = Schema.Union([Document, Directory]).annotate({
  identifier: "Config.Entry",
})
export type Entry = typeof Entry.Type

const Updated = ephemeral({
  type: "config.updated",
  schema: {},
})

export const Event = { Updated, Definitions: inventory(Updated) }
