export * as FileMutation from "./file-mutation.js"

import { isUtf8 } from "node:buffer"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Bom } from "@opencode/util/bom"
import { Environment } from "./environment/index.js"
import type { Files } from "./environment/index.js"
import { FileAccess } from "./file-access.js"
import { Bus } from "./bus.js"
import { AbsolutePath } from "./schema.js"

export type Target = Pick<FileAccess.Target, "absolute" | "resource" | "environment">

export interface WriteInput {
  readonly target: Target
  readonly content: string | Uint8Array
  /**
   * Originating tool-call identity when the caller knows it. Advisory
   * publication deduplicates on this plus the absolute path, so retrying one
   * call for the same file does not publish twice.
   */
  readonly callID?: string
}

export interface TextWriteInput {
  readonly target: Target
  readonly content: string
  /** Originating tool-call identity; see `WriteInput.callID`. */
  readonly callID?: string
}

export interface WriteResult {
  readonly operation: "write"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

export interface TextWriteResult extends WriteResult {
  readonly bom: boolean
}

export type MutationOperation = "write" | "append"

/**
 * Advisory, in-process event published after a mutation settles. It is not
 * durable: consumers such as watcher invalidation or LSP diagnostics may
 * subscribe live but must not depend on history or replay.
 */
export const Mutated = Bus.ephemeral({
  type: "file.mutated",
  schema: {
    path: Schema.String,
    operation: Schema.Literals(["write", "append"]),
    callID: Schema.optional(Schema.String),
  },
})

/** Process-local cap for advisory deduplication; retries after restart may publish again. */
const mutationEventLimit = 1024

export interface Interface {
  /**
   * Serialize a complete read/prepare/write mutation transaction by file. A typed path is located first, so it
   * names its machine when the text does.
   */
  readonly withLock: (
    targets: ReadonlyArray<Environment.Place | string>,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Environment.Failed, R>
  readonly write: (input: WriteInput) => Effect.Effect<WriteResult, Environment.Failed>
  /** Add bytes to the end of a file, creating it when missing. */
  readonly append: (input: WriteInput) => Effect.Effect<WriteResult, Environment.Failed>
  /** Write text while retaining an existing UTF-8 BOM and emitting at most one BOM. */
  readonly writeTextPreservingBom: (
    input: TextWriteInput,
  ) => Effect.Effect<TextWriteResult, Environment.WrongKind | Environment.Failed>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileMutation") {}

export class InvalidUtf8Error extends Schema.TaggedError<InvalidUtf8Error>()("FileMutation.InvalidUtf8Error", {
  path: Schema.String,
}) {
  override get message() {
    return "file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first"
  }
}

export const readText = Effect.fn("FileMutation.readText")(function* (files: Files, target: string) {
  return Bom.decodeBytes((yield* files.read(target)).bytes)
})

/** Read text that will be rewritten. Decoding replaces invalid bytes with U+FFFD, so such files are refused. */
export const readEditableText = Effect.fn("FileMutation.readEditableText")(function* (files: Files, target: string) {
  const bytes = (yield* files.read(target)).bytes
  if (!isUtf8(bytes)) return yield* new InvalidUtf8Error({ path: target })
  return Bom.decodeBytes(bytes)
})

export const readOptionalText = Effect.fn("FileMutation.readOptionalText")(function* (files: Files, target: string) {
  const result = yield* files.read(target).pipe(Effect.catchTag("Environment.NotFound", () => Effect.undefined))
  return result ? Bom.decodeBytes(result.bytes) : undefined
})

export const syncTextBom = Effect.fn("FileMutation.syncTextBom")(function* (
  files: Files,
  target: string,
  bom: boolean,
) {
  const synced = Bom.syncBytes((yield* files.read(target)).bytes, bom)
  if (synced.bytes) yield* files.write(target, synced.bytes)
  return synced.text
})

/** Share transaction locks across Location graphs within the same host. */
class TransactionLocks extends Context.Service<TransactionLocks, KeyedMutex.KeyedMutex<string>>()(
  "@opencode/FileMutation.TransactionLocks",
) {}

const transactionLocksNode = makeGlobalNode({
  service: TransactionLocks,
  layer: Layer.effect(TransactionLocks, KeyedMutex.make<string>()),
  deps: [],
})

/**
 * Mutation locking is host-local and serializes cooperating OpenCode
 * changes; external writes can still race.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const transactionLocks = yield* TransactionLocks
    const locks = KeyedMutex.makeUnsafe<string>()
    const withLock: Interface["withLock"] = (targets) => (effect) =>
      Effect.gen(function* () {
        const places = yield* Effect.forEach(targets, (target) =>
          typeof target === "string" ? access.locate(target) : Effect.succeed(target),
        )
        return yield* [
          ...new Set(
            places.map((target) =>
              FileAccess.key({
                absolute: AbsolutePath.make(FSUtil.resolve(target.absolute)),
                environment: target.environment,
              }),
            ),
          ),
        ]
          .sort()
          .reduceRight((result, file) => transactionLocks.withLock(file)(result), effect)
      })
    const withTargetLock =
      (target: Target) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        locks.withLock(FileAccess.key(target))(Effect.uninterruptible(effect))

    const writeResult = (target: Target, existed: boolean): WriteResult => ({
      operation: "write",
      target: target.absolute,
      resource: target.resource,
      existed,
    })

    // Advisory publication is best-effort and runs after the target lock is
    // released, so a subscriber may reuse the service without deadlocking.
    const published = new Set<string>()
    const publishMutated = (input: {
      readonly callID?: string
      readonly operation: MutationOperation
      readonly target: Target
    }) =>
      Effect.gen(function* () {
        const key = input.callID ? `${input.callID}\u0000${input.target.absolute}` : undefined
        if (key) {
          if (published.has(key)) return
          published.add(key)
          if (published.size > mutationEventLimit) published.delete(published.values().next().value!)
        }
        const bus = Option.getOrUndefined(yield* Effect.serviceOption(Bus.Service))
        if (!bus) return
        yield* bus.publish(Mutated, {
          path: input.target.absolute,
          operation: input.operation,
          ...(input.callID ? { callID: input.callID } : {}),
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("FileMutation advisory event failed", cause)))
      })

    const put = (input: WriteInput, operation: MutationOperation) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const existed = yield* input.target.environment.files.stat(input.target.absolute).pipe(
            Effect.as(true),
            Effect.catchTag("Environment.NotFound", () => Effect.succeed(false)),
          )
          yield* input.target.environment.files[operation](
            input.target.absolute,
            typeof input.content === "string" ? new TextEncoder().encode(input.content) : input.content,
          )
          return writeResult(input.target, existed)
        }),
      ).pipe(Effect.tap(() => publishMutated({ callID: input.callID, operation, target: input.target })))

    const write = Effect.fn("FileMutation.write")((input: WriteInput) => put(input, "write"))

    const append = Effect.fn("FileMutation.append")((input: WriteInput) => put(input, "append"))

    const writeTextPreservingBom = Effect.fn("FileMutation.writeTextPreservingBom")((input: TextWriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const next = Bom.split(input.content)
          const current = yield* input.target.environment.files
            .read(input.target.absolute, { offset: 0, length: 3 })
            .pipe(
              Effect.map((result) => result.bytes),
              Effect.catchTag("Environment.NotFound", () => Effect.undefined),
            )
          const bom = Boolean(current && Bom.has(current)) || next.bom
          yield* input.target.environment.files.write(
            input.target.absolute,
            new TextEncoder().encode(Bom.join(next.text, bom)),
          )
          return { ...writeResult(input.target, current !== undefined), bom }
        }),
      ).pipe(Effect.tap(() => publishMutated({ callID: input.callID, operation: "write", target: input.target }))),
    )

    return Service.of({ withLock, write, append, writeTextPreservingBom })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [FileAccess.node, transactionLocksNode] })

/**
 * Deferred until the corresponding integrations exist. File-edit advisories
 * already publish as the non-durable `file.mutated` event above.
 */
// TODO: Publish watcher events after watcher integration exists.
// TODO: Add snapshots / undo after snapshot design exists.
// TODO: Notify LSP and collect diagnostics after LSP runtime exists.
// TODO: Design multi-file transactions / rollback if patch needs atomic edits.
// Until then, edits are sequential and report partial application.
// TODO: Define crash recovery and idempotency for side effects between Tool.Called and durable settlement.
