export * as ToolInputRepairPlugin from "./tool-input-repair.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect, JsonSchema, Option, Predicate, Schema } from "effect"
import { toolExpression } from "@opencode/codemode"
import { isRecord } from "@opencode/util/record"
import { CodeModeTool } from "../codemode/tool.js"
import { definition, normalizeContent } from "../tool/runtime.js"

// Repairs apply only when the input schema unambiguously supports them:
// - Stringified root or nested object: '{"limit":"20"}' -> { limit: 20 }
// - Closed object: { limit: "20", extra: true } -> { limit: 20 }
// - Optional null or empty-object placeholder: { limit: null } -> {}
// - Numeric or boolean string: { limit: "20", enabled: "false" } -> { limit: 20, enabled: false }
// - Nullable field: { count: "2" } -> { count: 2 }
// - Stringified array or compatible item: { tags: '["a"]', count: "2" } -> { tags: ["a"], count: [2] }
// - Positional tuple: { pair: ["2", "false"] } -> { pair: [2, false] }
// - Typed dictionary: { counts: { first: "2" } } -> { counts: { first: 2 } }
// - Nested fields and local references: { items: [{ count: "2" }] } -> { items: [{ count: 2 }] }
// - Argument names from other harnesses: { old_string: "a" } -> { oldString: "a" }

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const maxDepth = 6

// Tool names models carry over from other harnesses, used only when no tool has that name.
const aliases = new Map([
  ["bash", "shell"],
  ["Bash", "shell"],
])

// Argument names other harnesses use, renamed only when the canonical property is declared and absent.
const argumentAliases: ReadonlyArray<readonly [string, string]> = [
  ["old_string", "oldString"],
  ["old_text", "oldString"],
  ["oldValue", "oldString"],
  ["old_content", "oldString"],
  ["new_string", "newString"],
  ["new_text", "newString"],
  ["newValue", "newString"],
  ["new_content", "newString"],
  ["file_path", "path"],
  ["filePath", "path"],
  ["absolute_path", "path"],
  ["absolutePath", "path"],
  ["dir_path", "path"],
  ["directory_path", "path"],
  ["cmd", "command"],
  ["command_line", "command"],
  ["query", "pattern"],
  ["regex", "pattern"],
  ["includes", "include"],
  ["num_lines", "limit"],
  ["line_count", "limit"],
  ["line_offset", "offset"],
  ["start_line", "offset"],
  ["file_text", "content"],
  ["timeout_ms", "timeout"],
  ["timeoutMs", "timeout"],
  ["replace_all", "replaceAll"],
]

export const Plugin = define({
  id: "opencode.tool.input.repair",
  effect: (ctx) =>
    Effect.gen(function* () {
      // Calls run under another tool or inside Code Mode, so the result can say how to call it next time. Keyed by the
      // call's own copy of its input, which execute.after receives, so a call that never runs leaves nothing behind.
      const notes = new WeakMap<
        object,
        {
          readonly called: string
          readonly tool: string
          readonly expression: string
          readonly aliased: boolean
          readonly renamed: ReadonlyArray<readonly [string, string]>
        }
      >()
      yield* ctx.tool.hook("execute.before", (event) =>
        Effect.gen(function* () {
          // The outer Code Mode tool is built per snapshot rather than registered; its `{ code }`
          // input is trivial, and the tools it calls are repaired normally.
          if (event.tool === "execute") return
          const tools = event.info ? [] : yield* ctx.tool.list()
          const alias = aliases.get(event.tool)
          const aliased = alias === undefined ? undefined : tools.find((tool) => tool.id === alias)
          // A call to a Code Mode tool at the top level runs as a Code Mode call; see Tool's snapshot.execute.
          const target =
            aliased ?? tools.find((tool) => tool.id === event.tool || CodeModeTool.qualifiedName(tool) === event.tool)
          const tool = event.info ?? target
          if (!tool) return
          const called = event.tool
          if (aliased) event.tool = aliased.id
          const schema = definition(tool, event.codemode).inputSchema
          const renaming =
            schema.type === "object" ? renameArguments(event.input, schema) : { input: event.input, renamed: [] }
          if (schema.type === "object") event.input = repair(renaming.input, schema, schema, 0)
          if (!target || !isRecord(event.input)) return
          const input = { ...event.input }
          event.input = input
          notes.set(input, {
            called,
            tool: target.id,
            expression: toolExpression(CodeModeTool.qualifiedName(target)),
            aliased: aliased !== undefined,
            renamed: renaming.renamed,
          })
        }),
      )
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          const call = isRecord(event.input) ? notes.get(event.input) : undefined
          if (call === undefined) return
          const inProgram = event.codemode
          const toolLine = inProgram
            ? call.aliased
              ? `There is no "${call.called}" tool, so this ran inside execute as ${call.expression}(input). Call it there next time.`
              : `${call.called} is a Code Mode tool, so this ran inside execute as ${call.expression}(input). Call it there next time.`
            : call.aliased
              ? `There is no "${call.called}" tool, so this ran as "${call.tool}". Call "${call.tool}" next time.`
              : undefined
          if (toolLine === undefined && call.renamed.length === 0) return
          // First, so it survives when a long result is cut at the tool output limit.
          const note = `<tool-repair>\n${[
            ...(toolLine === undefined ? [] : [toolLine]),
            ...call.renamed.map(([alias, canonical]) => `Renamed ${alias} → ${canonical}. Use ${canonical} next time.`),
          ].join("\n")}\n</tool-repair>`
          if (event.status === "error") {
            event.error = new ToolFailure({
              message: `${note}\n\n${event.error.message}`,
              error: event.error.error,
              metadata: event.error.metadata,
            })
            return
          }
          event.result = {
            ...event.result,
            content: [{ type: "text", text: note }, ...normalizeContent(event.result.content, event.result.output)],
          }
        }),
      )
    }),
})

function repair(value: unknown, schema: JsonSchema.JsonSchema, root: JsonSchema.JsonSchema, depth: number): unknown {
  if (depth > maxDepth) return value

  if (typeof schema.$ref === "string") {
    const definitions = /^#\/\$defs\/[^/]+$/.test(schema.$ref)
      ? root.$defs
      : /^#\/definitions\/[^/]+$/.test(schema.$ref)
        ? root.definitions
        : undefined
    if (!Predicate.isObject(definitions)) return value
    const target = Object.fromEntries(
      Object.entries(definitions).filter((entry): entry is [string, JsonSchema.JsonSchema] =>
        Predicate.isObject(entry[1]),
      ),
    )[
      schema.$ref
        .slice(schema.$ref.lastIndexOf("/") + 1)
        .replaceAll("~1", "/")
        .replaceAll("~0", "~")
    ]
    return target ? repair(value, target, root, depth + 1) : value
  }

  if (Array.isArray(schema.type)) {
    if (value === null && schema.type.includes("null")) return value
    if (schema.type.includes(typeof value)) return value
    const types = schema.type.filter((type) => type !== "null")
    return types.length === 1 ? repair(value, { ...schema, type: types[0] }, root, depth + 1) : value
  }

  if (schema.type === undefined) {
    if (Array.isArray(schema.anyOf) && Array.isArray(schema.oneOf)) return value
    const branches = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf
    if (!Array.isArray(branches) || value === null) return value
    if (branches.some((branch) => !Predicate.isObject(branch) || branch.type === typeof value)) return value
    const candidates = branches.filter((branch) => Predicate.isObject(branch) && branch.type !== "null")
    return candidates.length === 1 ? repair(value, candidates[0], root, depth + 1) : value
  }

  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "string" || value.trim() === "") return value
    const parsed = Number(value)
    return Number.isFinite(parsed) && (schema.type !== "integer" || Number.isSafeInteger(parsed)) ? parsed : value
  }
  if (schema.type === "boolean") return value === "true" ? true : value === "false" ? false : value
  if (schema.type === "object") return repairObject(value, schema, root, depth)
  if (schema.type === "array") return repairArray(value, schema, root, depth)
  return value
}

function renameArguments(
  value: unknown,
  schema: JsonSchema.JsonSchema,
): { readonly input: unknown; readonly renamed: ReadonlyArray<readonly [string, string]> } {
  // A composed root schema (`$ref`, `allOf`, ...) declares no `properties`, so it is skipped on purpose.
  const properties = Predicate.isObject(schema.properties) ? schema.properties : undefined
  if (!isRecord(value) || properties === undefined) return { input: value, renamed: [] }

  const renamed: Array<readonly [string, string]> = []
  const input = argumentAliases.reduce<Record<string, unknown>>((result, [alias, canonical]) => {
    if (
      !Object.hasOwn(properties, canonical) ||
      Object.hasOwn(result, canonical) ||
      Object.hasOwn(properties, alias) ||
      !Object.hasOwn(result, alias)
    )
      return result
    renamed.push([alias, canonical])
    const { [alias]: moved, ...rest } = result
    return { ...rest, [canonical]: moved }
  }, value)

  return { input, renamed }
}

function repairObject(
  value: unknown,
  schema: JsonSchema.JsonSchema,
  root: JsonSchema.JsonSchema,
  depth: number,
): unknown {
  const parsed = typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value
  if (!Predicate.isObject(parsed)) return value

  const properties = Predicate.isObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  const missing = required.some((key) => !Object.hasOwn(parsed, key))
  const patterned = Predicate.isObject(schema.patternProperties)
  const composed = Array.isArray(schema.allOf) || Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)

  return Object.keys(parsed).reduce<Record<string, unknown>>((result, key) => {
    const current = result[key]
    const declared = Object.hasOwn(properties, key)
    const property = declared ? properties[key] : !patterned ? schema.additionalProperties : undefined

    if (!declared && schema.additionalProperties === false && !patterned && !composed && !missing) {
      const next = { ...result }
      delete next[key]
      return next
    }
    if (!Predicate.isObject(property)) return result

    // Only a bare single-type property provably rejects null and `{}`. Compositions, enums,
    // constants, references and nullable flags may accept them, so those are left alone.
    const plain =
      typeof property.type === "string" &&
      property.type !== "null" &&
      !composed &&
      ["anyOf", "oneOf", "allOf", "enum", "const", "$ref", "nullable"].every((keyword) => !(keyword in property))
    const placeholder = Predicate.isObject(current) && Object.keys(current).length === 0 && property.type !== "object"
    if (declared && !required.includes(key) && plain && (current === null || placeholder)) {
      const next = { ...result }
      delete next[key]
      return next
    }

    const repaired = repair(current, property, root, depth + 1)
    return repaired === current ? result : { ...result, [key]: repaired }
  }, parsed)
}

function repairArray(
  value: unknown,
  schema: JsonSchema.JsonSchema,
  root: JsonSchema.JsonSchema,
  depth: number,
): unknown {
  const parsed = typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value
  const tuple = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined

  if (Array.isArray(parsed)) {
    const repaired = parsed.map((item, index) => {
      const member = tuple
        ? (tuple[index] ?? (Array.isArray(schema.prefixItems) ? schema.items : schema.additionalItems))
        : schema.items
      return Predicate.isObject(member) ? repair(item, member, root, depth + 1) : item
    })
    return repaired.every((item, index) => item === parsed[index]) ? parsed : repaired
  }

  if (tuple || !Predicate.isObject(schema.items)) return value
  const repaired = repair(value, schema.items, root, depth + 1)
  const type = schema.items.type
  const compatible =
    type === "object"
      ? Predicate.isObject(repaired)
      : type === "array"
        ? Array.isArray(repaired)
        : type === "integer"
          ? typeof repaired === "number" && Number.isSafeInteger(repaired)
          : type === "number"
            ? typeof repaired === "number" && Number.isFinite(repaired)
            : (type === "string" || type === "boolean") && typeof repaired === type
  return compatible ? [repaired] : value
}
