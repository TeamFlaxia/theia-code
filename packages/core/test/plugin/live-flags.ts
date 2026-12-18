import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import type { Entry } from "@opencode/schema/config"
import { Effect, Stream } from "effect"

/** A Flag.Service over a live Config.Test so tests can update config entries and resolve flags again. */
export const liveFlag = (
  config: Pick<Config.Interface, "entries">,
  options: { readonly overrides?: string; readonly channel?: App.Info["channel"] } = {},
): Flag.Interface => {
  const resolve = (entries: readonly Entry[]) =>
    Flag.resolve({ entries, channel: options.channel ?? "latest", overrides: options.overrides })
  let current = resolve([])
  const sync = (entries: readonly Entry[]) => {
    current = resolve(entries)
    return current
  }
  return Flag.Service.of({
    current: () => current,
    changes: () => Stream.empty,
    all: Effect.map(config.entries(), sync),
    enabled: (key) => Effect.map(config.entries(), (entries) => sync(entries)[key].enabled),
  })
}

export const withLiveFlags = <A, E, R>(
  entries: Entry[],
  options: { readonly overrides?: string; readonly channel?: App.Info["channel"] },
  use: (input: {
    readonly flag: Flag.Interface
    readonly setEntries: (entries: Entry[]) => Effect.Effect<void>
  }) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Exclude<R, Flag.Service | Config.Service | Config.Test>> =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    const flag = liveFlag(config, options)
    return yield* use({ flag, setEntries: (next) => config.setEntries(next) }).pipe(
      Effect.provideService(Flag.Service, flag),
    )
  }).pipe(Effect.provide(Config.testLayer(entries, undefined, { update: true }))) as Effect.Effect<
    A,
    E,
    Exclude<R, Flag.Service | Config.Service | Config.Test>
  >
