/**
 * Model-facing file-write leaf. Relative paths resolve within the active
 * Location. Absolute paths inside that Location are accepted, while explicit
 * absolute external paths retain mutation capability through a separate
 * external_directory approval before edit approval.
 */
export * as WriteTool from "./write.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Bom } from "@opencode/util/bom"
import { Effect, Option, Schema } from "effect"
import { FileMutation } from "../../file-mutation.js"
import { FileWrite } from "../../file-write.js"
import { Config } from "../../config.js"
import { Flag } from "../../flag.js"
import { record } from "../../metrics/lsp.js"
import { anchorOf } from "../line-anchor.js"
import { toolFailure } from "../runtime.js"
import { fileDiff } from "./file-diff.js"
import { LSPTool } from "./lsp.js"

export const name = "write"

// TODO: Revisit whether model-facing mutation schemas should prefer absolute `filePath` naming for trained-in compatibility after evaluating model behavior.
export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to write to",
  }),
  content: Schema.String.annotate({ description: "Content to write to the file" }),
  anchor: Schema.optionalKey(Schema.String).annotate({
    description:
      "Content anchor of the file's current first line, from a read with anchors: true. When present and stale, the write is refused so an overwrite cannot land on a file that changed since it was read. A missing file ignores the anchor.",
  }),
})

export const Output = Schema.String
export type Output = typeof Output.Type

/** Deferred write UX integrations remain visible at the model-facing seam. */
// TODO: Publish watcher/file-edit events after watcher integration exists.
// TODO: Add snapshots / undo after design exists.
// TODO: Add LSP notification and diagnostics after LSP runtime exists.

export const Plugin = {
  id: "opencode.tool.write",
  effect: Effect.fn("WriteTool.Plugin")(function* (ctx: Context) {
    const fileMutation = yield* FileMutation.Service
    const fileWrite = yield* FileWrite.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Create a new file or overwrite an existing file on the local filesystem, creating missing parent directories automatically. Pass `anchor` from a read with `anchors: true` to fail early instead of overwriting a file whose first line changed. Prefer `edit` for partial changes to existing files.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description:
            "Writes a file to the local filesystem, overwriting if one exists.\n\nMissing parent directories are created automatically.\n\nUse this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.\n\nPass `anchor` from a read with `anchors: true` to refuse the write when the file's first line changed since it was read; a missing file ignores the anchor.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* fileWrite.target(input.path, context)
              const written = yield* Effect.gen(function* () {
                const current = yield* FileMutation.readOptionalText(target.environment.files, target.absolute)
                // An overwrite replaces every line, so the anchor guards the first line. A missing file has nothing
                // to guard and ignores the anchor.
                if (input.anchor !== undefined && current !== undefined) {
                  const firstLine = current.text.split("\n", 1)[0] ?? ""
                  const anchor = anchorOf(firstLine)
                  if (anchor !== input.anchor.trim()) {
                    return yield* new ToolFailure({
                      message: `${input.path} changed since it was read, so this write was not applied. current anchor: ${anchor}`,
                    })
                  }
                }
                yield* fileWrite.authorize(
                  target,
                  context,
                  fileDiff(
                    target.resource,
                    current?.text ?? "",
                    Bom.split(input.content).text,
                    current ? "modified" : "added",
                  ),
                )
                return yield* fileWrite.commit(target, input.content)
              }).pipe(fileMutation.withLock([target]))
              const allowCold = yield* flags.enabled("lsp_after_edit")
              const diagnostics = yield* LSPTool.diagnosticsFor(target.absolute, { allowCold }).pipe(
                Effect.provideService(Config.Service, config),
                Effect.catch(() => Effect.succeed([])),
                Effect.timeoutOption("2 seconds"),
                Effect.map(Option.getOrElse(() => [])),
              )
              record({ type: "edit", attached: diagnostics.length > 0, count: diagnostics.length })
              const base = `${written.existed ? "Wrote" : "Created"} file successfully: ${written.resource}`
              return {
                output: diagnostics.length
                  ? `${base}\n\nDiagnostics:\n${LSPTool.format(diagnostics, written.resource)}`
                  : base,
                ...(diagnostics.length ? { metadata: { diagnostics: diagnostics.length } } : {}),
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to write ${input.path}`))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
