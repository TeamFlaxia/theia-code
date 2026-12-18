import { Global } from "@opencode/util/global"
import { Effect, Queue } from "effect"

export const listen = Effect.gen(function* () {
  const global = yield* Global.Service
  if (process.platform === "win32") return
  const signals = yield* Queue.dropping<void>(1)
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const handler = () => Queue.offerUnsafe(signals, undefined)
      process.on("SIGUSR1", handler)
      return handler
    }),
    (handler) => Effect.sync(() => process.off("SIGUSR1", handler)),
  )
  yield* Queue.take(signals).pipe(
    Effect.andThen(
      Effect.promise(() => import("@opencode/util/heap-snapshot")).pipe(
        Effect.flatMap((module) => module.HeapSnapshot.write(global.log)),
        Effect.catchCause((cause) => Effect.logError("failed to write heap snapshot", { cause })),
      ),
    ),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  )
})

export * as Heap from "./heap"
