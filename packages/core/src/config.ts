export * as Config from "./config.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "@opencode/util/record"
import { applyEdits, modify, type ParseError, parse } from "jsonc-parser"
import { Context, Effect, FiberHandle, FiberMap, Layer, Option, PubSub, Ref, Schema, Semaphore, Stream } from "effect"
import { Directory, Document, Info, type Patch, type Entry, Event } from "@opencode/schema/config"
import { App } from "./app.js"
import { Credential } from "./credential.js"
import { FlagResolve } from "./flag/resolve.js"
import { Bus } from "./bus.js"
import { Watcher } from "./filesystem/watcher.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { EnvironmentHost } from "./environment/host.js"
import { Location } from "./location.js"
import { AbsolutePath } from "./schema.js"
import { ConfigVariable } from "./config/variable.js"
import { ConfigNormalize } from "./config/normalize.js"
import { ConfigDiscovery } from "./config/discovery.js"
import { ConfigWatch } from "./config/watch.js"
import { ConfigIntegration } from "./config/integration.js"
import { ManagedPolicy } from "./managed-policy.js"
import { Connection } from "@opencode/schema/connection"
import { ConfigPlugin } from "@opencode/schema/config/plugin"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { WellKnown } from "./wellknown.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { ConfigHost } from "#config-host"

const decodeOptions = { errors: "all", onExcessProperty: "ignore" } as const
const decodeInfo = Schema.decodeUnknownOption(Info, decodeOptions)

export function latest<K extends keyof Info>(entries: readonly Entry[], key: K): Info[K] | undefined {
  return entries.findLast((entry): entry is Document => entry.type === "document" && entry.info[key] !== undefined)
    ?.info[key]
}

/** Parses an inline JSON/JSONC config string into a Document without filesystem or Location services. */
export function parseInline(text: string): Option.Option<Document> {
  const errors: ParseError[] = []
  const input: unknown = parse(ConfigVariable.substituteEnv(text), errors, { allowTrailingComma: true })
  if (errors.length) return Option.none()
  const result = ConfigNormalize.normalize(input)
  if (result.type === "rejected") return Option.none()
  return Option.map(decodeInfo(result.encoded), (info) => new Document({ type: "document", info }))
}

export type IntegrationResult = ConfigIntegration.IntegrationResult

export interface Interface {
  /** Returns location config documents and discovery sources from lowest to highest priority. */
  readonly entries: () => Effect.Effect<Entry[]>
  /** Compatibility roots consumed by internal compatibility plugins. */
  readonly compatibility?: () => Effect.Effect<{
    readonly claude: readonly AbsolutePath[]
    readonly agents: readonly AbsolutePath[]
  }>
  /**
   * Streams raw filesystem updates under config roots. Config owns root
   * topology and watch reconciliation; domain owners filter this feed for the
   * source files they parse and rebuild their own state.
   */
  readonly changes: () => Stream.Stream<Watcher.Update>
  /** Updates supported config fields while preserving unrelated JSONC content. */
  readonly update?: (
    patch: Patch,
    target?: { readonly scope?: "global" | "project" },
  ) => Effect.Effect<void, FSUtil.Error>
  /**
   * Replaces, or clears with `undefined`, the document an integration connection contributes. It loads right after
   * managed policies: its settings layer below remote, user, and project config, while its policies outrank theirs.
   * Changing it reloads config like any other source.
   */
  readonly integration?: (
    integrationID: ConfigIntegration.Document["integrationID"],
    document: ConfigIntegration.Document | undefined,
  ) => Effect.Effect<IntegrationResult>
}

export const Options = Schema.Struct({
  project: Schema.optional(Schema.Boolean),
  // false skips the system and global config dirs, ~/.claude, and ~/.agents;
  // wellknown, file, and content entries still load.
  global: Schema.optional(Schema.Boolean),
  system: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
  // false skips ~/.claude and project .claude dirs.
  claude: Schema.optional(Schema.Boolean),
  file: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  // Packages the CLI installs unless config disables or replaces them. They load
  // below every config document, so a project or global removal still wins.
  defaultPlugins: Schema.optional(ConfigPlugin.Plugins),
  debounce: Schema.optional(Schema.DurationFromString),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export interface TestInterface extends Interface {
  /** Replaces the entries returned by subsequent entries() calls. */
  readonly setEntries: (entries: Entry[]) => Effect.Effect<void>
  /** Emits one filesystem update to every changes() subscriber. */
  readonly emitChange: (update: Watcher.Update) => Effect.Effect<void>
}

export class Test extends Context.Service<Test, TestInterface>()("@opencode/Config/Test") {}

/** In-memory config for tests: static entries with replaceable state and a test-driven change feed. */
export const testLayer = (
  initial: Entry[] = [],
  compatibility: { readonly claude: readonly AbsolutePath[]; readonly agents: readonly AbsolutePath[] } = {
    claude: [],
    agents: [],
  },
  options: { readonly update?: boolean } = {},
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const entries = yield* Ref.make(initial)
      const integrations = yield* Ref.make(new Map<string, ConfigIntegration.Document>())
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const service = Test.of({
        entries: () =>
          Effect.all([Ref.get(integrations), Ref.get(entries)]).pipe(
            Effect.map(([documents, entries]) => [...documents.values(), ...entries]),
          ),
        compatibility: () => Effect.succeed(compatibility),
        changes: () => Stream.fromPubSub(updates),
        ...(options.update
          ? {
              // Applies merge-patch edits to the highest-priority document in memory for tests that need live updates.
              update: (patch: Patch) =>
                Ref.update(entries, (current) => {
                  const latest = current.findLast((entry): entry is Document => entry.type === "document")
                  const text = latest === undefined ? "{}\n" : JSON.stringify(Schema.encodeSync(Info)(latest.info), null, 2)
                  const updated = Option.getOrThrow(parseInline(applyPatch(text, patch)))
                  return latest === undefined
                    ? [...current, updated]
                    : current.map((entry) => (entry === latest ? updated : entry))
                }),
            }
          : {}),
        setEntries: (next) => Ref.set(entries, next),
        emitChange: (update) => PubSub.publish(updates, update).pipe(Effect.asVoid),
        integration: (integrationID, document) =>
          Ref.update(integrations, (current) => {
            // Like config, keeps the document it holds when handed a deep-equal one.
            if (isDeepStrictEqual(current.get(integrationID), document)) return current
            const next = new Map(current)
            next.delete(integrationID)
            return document ? next.set(integrationID, document) : next
          }).pipe(
            Effect.andThen(Ref.get(integrations)),
            Effect.map((documents): IntegrationResult => {
              const document = documents.get(integrationID)
              return document ? { _tag: "Applied", document } : { _tag: "Cleared" }
            }),
          ),
      })
      return Context.empty().pipe(Context.add(Service, service), Context.add(Test, service))
    }),
  )

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const host = yield* EnvironmentHost.Service
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const globalService = yield* Global.Service
      const wellknown = yield* WellKnown.Service
      const processes = yield* AppProcess.Service
      const app = yield* App.Service
      const overrides = yield* FlagResolve.Overrides
      const integrations = new Map<string, ConfigIntegration.Document>()
      // Integrations set their documents from outside this layer, so their reloads run with its services.
      const context = yield* Effect.context<FSUtil.Service | Global.Service | Location.Service>()
      const reloadLock = Semaphore.makeUnsafe(1)
      const updateLock = Semaphore.makeUnsafe(1)
      const parseInfo = Effect.fn("Config.parseInfo")(function* (text: string, source: string) {
        const errors: ParseError[] = []
        const input: unknown = parse(text, errors, { allowTrailingComma: true })
        if (errors.length) {
          yield* Effect.logWarning("configuration normalization diagnostic", {
            source,
            path: "$",
            kind: "invalid",
            action: "rejected malformed JSON or JSONC document",
          })
          return
        }
        const result = ConfigNormalize.normalize(input)
        // Every reload repeats routine notes. Rejected configs and dropped, conflicting, or unsupported settings warn.
        yield* Effect.forEach(result.diagnostics, (diagnostic) =>
          Effect.logWarning("configuration normalization diagnostic", {
            source,
            path: diagnostic.path[0] === "$" ? "$" : `$.${diagnostic.path.join(".")}`,
            kind: diagnostic.kind,
            action: diagnostic.message,
          }),
        )
        if (result.type === "rejected") return
        const info = Option.getOrUndefined(decodeInfo(result.encoded))
        if (info) return info
        yield* Effect.logWarning("configuration normalization diagnostic", {
          source,
          path: "$",
          kind: "invalid",
          action: "rejected canonical configuration after final validation",
        })
      })

      const loadFile = Effect.fnUntraced(function* (filepath: string, references: Set<string>) {
        const text = yield* fs.readFileStringSafe(filepath)
        if (text === undefined) return
        references.add(filepath)
        const substituted = yield* ConfigVariable.substitute({ type: "path", path: filepath, text, references })
        const info = yield* parseInfo(substituted, filepath)
        if (!info) return
        return new Document({ type: "document", path: AbsolutePath.make(filepath), info })
      })

      const loadWellknownEntry = Effect.fnUntraced(function* (entry: WellKnown.Entry, references: Set<string>) {
        const auth = entry.manifest.auth
        const credential = (yield* credentials.list(entry.integrationID)).at(-1)
        const variables = auth && credential?.value.type === "key" ? { [auth.env]: credential.value.key } : undefined
        // Logging out drops the saved remote config, so the source supplies nothing until a fresh fetch succeeds.
        if (!variables) return yield* wellknown.clearCached(entry.origin).pipe(Effect.as([]))
        // A failed refresh keeps the last resolved config so remote providers and allowlists do not disappear.
        const configs = yield* wellknown
          .resolve(entry, variables)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to load wellknown config", { source: entry.origin, error }).pipe(
                Effect.andThen(wellknown.cached(entry.origin)),
              ),
            ),
          )
        return yield* Effect.forEach(configs, (config) =>
          ConfigVariable.substitute({
            type: "virtual",
            source: entry.origin,
            dir: entry.origin,
            text: JSON.stringify(config),
            env: variables,
            references,
          }).pipe(
            Effect.flatMap((text) => parseInfo(text, entry.origin)),
            Effect.map((info) =>
              info
                ? new ConfigIntegration.WellKnownDocument({
                    type: "document",
                    info,
                    integrationID: entry.integrationID,
                  })
                : undefined,
            ),
          ),
        ).pipe(Effect.map((documents) => documents.filter((document) => document !== undefined)))
      })

      const loadWellknown = Effect.fn("Config.loadWellknown")(function* (references: Set<string>) {
        const entries = yield* wellknown
          .entries()
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to discover wellknown config", { error }).pipe(Effect.as([] as const)),
            ),
          )
        return yield* Effect.forEach(entries, (entry) =>
          loadWellknownEntry(entry, references).pipe(
            Effect.map((documents) => ({ integrationID: entry.integrationID, documents })),
          ),
        )
      })

      // `integration.use` decides whether an integration may supply anything. Only managed policies can withhold the
      // documents an integration delivers, so a project file can never strip the Console document carrying org policy.
      // A withheld document keeps its policies, so denying an integration never lifts the restrictions it carries.
      const supplies = Effect.fnUntraced(function* (
        lockdown: ReturnType<typeof ManagedPolicy.statements>,
        integrationID: string,
        connection?: Connection.Info,
      ) {
        const stored =
          connection?.type === "credential" ? yield* credentials.get(Credential.ID.make(connection.id)) : undefined
        const resource = ManagedPolicy.integrationResource(
          integrationID,
          stored ? ManagedPolicy.account(stored.value) : undefined,
        )
        return ManagedPolicy.decision(lockdown, "integration.use", resource) !== "deny"
      })

      const loadPreferences = Effect.fn("Config.loadPreferences")(function* (
        plist: AbsolutePath,
        references: Set<string>,
      ) {
        const result = yield* processes
          .run(ChildProcess.make("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { stdin: "ignore" }), {
            timeout: "10 seconds",
          })
          .pipe(Effect.flatMap(AppProcess.requireSuccess), Effect.option)
        if (Option.isNone(result)) {
          yield* Effect.logWarning("failed to convert managed preferences", { source: plist })
          return []
        }
        references.add(plist)
        const text = yield* ConfigVariable.substitute({
          type: "virtual",
          source: plist,
          dir: path.dirname(plist),
          text: ConfigDiscovery.stripPreferenceMetadata(result.value.stdout.toString()),
          references,
        })
        const info = yield* parseInfo(text, plist)
        return info ? [new Document({ type: "document", path: plist, info })] : []
      })

      const loadRegistry = Effect.fn("Config.loadRegistry")(function* (references: Set<string>) {
        const value = yield* Effect.tryPromise({ try: () => ConfigHost.registryConfig(), catch: String }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to read managed registry config", {
              source: ConfigDiscovery.registryKey,
              error,
            }).pipe(Effect.as(undefined)),
          ),
        )
        if (value === undefined) return []
        const text = yield* ConfigVariable.substitute({
          type: "virtual",
          source: ConfigDiscovery.registryKey,
          dir: ConfigDiscovery.systemDirectory(),
          text: value,
          references,
        })
        const info = yield* parseInfo(text, ConfigDiscovery.registryKey)
        return info ? [new Document({ type: "document", info })] : []
      })

      const loadDirectory = Effect.fnUntraced(function* (directory: AbsolutePath, references: Set<string>) {
        return [
          ...(yield* Effect.forEach(ConfigDiscovery.names, (file) =>
            loadFile(path.join(directory, file), references),
          ).pipe(Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)))),
          new Directory({ type: "directory", path: directory }),
        ]
      })

      const load = Effect.fn("Config.load")(function* (sources: ConfigDiscovery.Sources) {
        const references = new Set<string>()
        const direct = yield* Effect.forEach(sources.direct, (filepath) => loadFile(filepath, references)).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.filter((entry): entry is Document => entry !== undefined)),
        )

        const explicit = sources.explicit
          ? yield* loadFile(sources.explicit, references).pipe(
              Effect.map((config) => (config ? [config] : [])),
              Effect.orDie,
            )
          : []
        const content =
          options?.content !== undefined
            ? yield* ConfigVariable.substitute({
                type: "virtual",
                source: "OPENCODE_CONFIG_CONTENT",
                dir: location.directory,
                text: options.content,
                references,
              }).pipe(
                Effect.flatMap((text) => parseInfo(text, "OPENCODE_CONFIG_CONTENT")),
                Effect.map((info) => (info ? [new Document({ type: "document", info })] : [])),
                Effect.orDie,
              )
            : []

        // Managed settings load last so they override everything, and MDM
        // preferences and Group Policy outrank the system directory as in V1.
        // Policies evaluate in reverse load order, so managed policies split
        // off and load first to keep final file-based authority.
        const managed = [
          ...(sources.system?.present ? yield* loadDirectory(sources.system.path, references).pipe(Effect.orDie) : []),
          ...(sources.preferences ? yield* loadPreferences(sources.preferences, references).pipe(Effect.orDie) : []),
          ...(sources.registry ? yield* loadRegistry(references).pipe(Effect.orDie) : []),
        ]
        const managedPolicies = managed
          .flatMap((entry) =>
            entry.type === "document" && entry.info.policies
              ? [
                  new Document({
                    type: "document",
                    path: entry.path,
                    info: new Info({ policies: entry.info.policies }),
                  }),
                ]
              : [],
          )
          .toReversed()
        const managedSettings = managed.map((entry) =>
          entry.type === "document"
            ? new Document({ ...entry, info: new Info({ ...entry.info, policies: undefined }) })
            : entry,
        )
        // Integration documents load right after managed policies: every remote, user, and project layer overrides
        // their settings, and since policies evaluate earliest-loaded first, only managed policies outrank theirs.
        // Global entries sit below explicit and direct files; project directories rank above them.
        const globalSupplementary = sources.global
          ? yield* loadDirectory(sources.global, references).pipe(Effect.orDie)
          : []
        const projectSupplementary = yield* Effect.forEach(
          sources.project.filter((root) => root.present),
          (root) => loadDirectory(root.path, references),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.flat()),
        )
        const lockdown = ManagedPolicy.statements(managedPolicies)
        const integrated = yield* Effect.forEach(integrations.values(), (document) =>
          supplies(lockdown, document.integrationID, document.connection).pipe(
            Effect.map((allowed) => ConfigIntegration.result(document, allowed)),
          ),
        )
        const wellknownDocuments = yield* Effect.forEach(yield* loadWellknown(references).pipe(Effect.orDie), (entry) =>
          supplies(lockdown, entry.integrationID).pipe(
            Effect.map((allowed) =>
              allowed
                ? entry.documents
                : entry.documents.map(
                    (document) =>
                      new ConfigIntegration.WellKnownDocument({
                        ...document,
                        info: new Info({ policies: document.info.policies }),
                      }),
                  ),
            ),
          ),
        )
        const defaults =
          options?.defaultPlugins && options.defaultPlugins.length > 0
            ? [
                new Document({
                  type: "document",
                  info: new Info({ plugins: [...options.defaultPlugins] }),
                }),
              ]
            : []
        const below = [
          ...defaults,
          ...managedPolicies,
          ...integrated.map((result) => result.document),
          ...wellknownDocuments.flat(),
          ...globalSupplementary,
          ...explicit,
          ...direct,
          ...projectSupplementary,
        ]
        const above = [...content, ...managedSettings]
        // Config can't read the Flag service, which reads Config, so it resolves project_overlay from everything but
        // the overlay itself.
        const overlay = FlagResolve.resolve({ entries: [...below, ...above], channel: app.channel, overrides })
          .project_overlay.enabled
          ? yield* ConfigDiscovery.overlay(options)
          : undefined
        const effective = overlay ? { ...sources, project: [...sources.project, overlay] } : sources
        return {
          integrationResults: new Map(integrated.map((result) => [result.document.integrationID, result])),
          configs: [
            ...below,
            ...(overlay?.present ? yield* loadDirectory(overlay.path, references).pipe(Effect.orDie) : []),
            ...above,
          ],
          sources: effective,
          isInput: yield* ConfigWatch.inputs(effective, references),
        }
      })

      const initial = yield* ConfigDiscovery.discover(options)
      let { configs, isInput, sources, integrationResults } = yield* load(initial)
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const reloads = yield* PubSub.sliding<void>(1)
      // Readiness rescans recover writes made before a watch attached.
      const requestReload = PubSub.publish(reloads, undefined).pipe(Effect.asVoid)
      const watched = yield* FiberMap.make<string>()
      const reconcile = Effect.fn("Config.reconcileWatches")(function* (sources: ConfigDiscovery.Sources) {
        // Config.node builds concurrently with FileSystem.node; skip watching ancestor/global roots when a local
        // location directory is missing so failed Location boots do not subscribe before FileSystem rejects them.
        if (location.workspaceID === undefined && host.available && !(yield* fs.isDir(location.directory))) {
          yield* FiberMap.clear(watched)
          return
        }
        const plan = ConfigWatch.plan(sources)
        for (const key of Array.from(watched, ([key]) => key)) {
          if (!plan.has(key)) yield* FiberMap.remove(watched, key)
        }
        for (const [key, target] of plan) {
          let real = target.path
          const ready = Effect.gen(function* () {
            real = yield* fs.resolve(target.path)
            yield* requestReload
          })
          yield* watcher.subscribe(target, ready).pipe(
            Effect.flatMap(
              Stream.runForEach((update) =>
                Effect.gen(function* () {
                  yield* PubSub.publish(updates, update)
                  if (isInput(update.path)) return yield* requestReload
                  // Native watches can report the canonical path even after the root was deleted.
                  if (real === target.path || !FSUtil.contains(real, update.path)) return
                  if (isInput(path.join(target.path, path.relative(real, update.path)))) yield* requestReload
                }),
              ),
            ),
            FiberMap.run(watched, key, { onlyIfMissing: true, startImmediately: true }),
          )
        }
      })

      const reloadUnlocked = Effect.fn("Config.reload")(function* () {
        const next = yield* load(yield* ConfigDiscovery.discover(options))
        isInput = next.isInput
        integrationResults = next.integrationResults
        yield* reconcile(next.sources)
        const compatibilityChanged =
          !isDeepStrictEqual(sources.claude, next.sources.claude) ||
          !isDeepStrictEqual(sources.agents, next.sources.agents)
        if (isDeepStrictEqual(configs, next.configs) && !compatibilityChanged) return
        sources = next.sources
        configs = next.configs
        yield* bus.publish(Event.Updated, {})
      })

      const reload = () => reloadLock.withPermit(reloadUnlocked())

      // Subscribe eagerly so synchronous watch readiness isn't dropped.
      const pendingReloads = yield* PubSub.subscribe(reloads)
      yield* Stream.fromSubscription(pendingReloads).pipe(
        Stream.debounce(options?.debounce ?? "100 millis"),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* bus.subscribe(Credential.Event.Switched).pipe(
        Stream.filterEffect((event) =>
          wellknown.entries().pipe(
            Effect.map((entries) => entries.some((entry) => entry.integrationID === event.data.integrationID)),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload wellknown config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const wellknownPolling = yield* FiberHandle.make<void, never>()
      const wellknownLoop = Effect.gen(function* () {
        while (wellknown.snapshot().length > 0) {
          yield* Effect.sleep("10 minutes")
          if (!wellknown.snapshot().length) return
          yield* Effect.gen(function* () {
            const changed = yield* wellknown
              .refresh()
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to refresh wellknown manifests", { error }).pipe(Effect.as(false)),
                ),
              )
            if (!changed) yield* reload()
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to refresh wellknown config", { cause })))
        }
      })
      const syncWellknownPoll = Effect.suspend(() =>
        wellknown.snapshot().length > 0
          ? FiberHandle.run(wellknownPolling, wellknownLoop, { onlyIfMissing: true })
          : FiberHandle.clear(wellknownPolling),
      )
      yield* bus.subscribe(WellKnown.Event.Updated).pipe(
        Stream.runForEach(() =>
          reload().pipe(
            Effect.catchCause((cause) => Effect.logError("failed to reload wellknown sources", { cause })),
            Effect.andThen(syncWellknownPoll),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* syncWellknownPoll
      yield* reloadLock.withPermit(reconcile(sources))

      const update = Effect.fn("Config.update")(
        function* (patch: Patch, target?: { readonly scope?: "global" | "project" }) {
          const directory = initial.global ?? AbsolutePath.make(globalService.config)
          const filepath =
            target?.scope === "project"
              ? yield* ConfigDiscovery.projectDocument(location.directory, options).pipe(Effect.provide(context))
              : ((yield* Effect.filter(
                  ConfigDiscovery.names.map((name) => path.join(directory, name)),
                  fs.isFile,
                )).at(-1) ?? path.join(directory, "theiacode.jsonc"))
          const text = (yield* fs.readFileStringSafe(filepath)) ?? "{}\n"
          const updated = yield* Effect.try({
            try: () => applyPatch(text, patch),
            catch: (cause) => new FSUtil.FileSystemError({ method: "config.update", cause }),
          })
          yield* fs.writeWithDirs(filepath, updated.endsWith("\n") ? updated : `${updated}\n`)
          yield* reload().pipe(
            Effect.provide(context),
            Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause })),
          )
        },
        (effect) => updateLock.withPermit(effect),
      )

      return Service.of({
        entries: Effect.fnUntraced(function* () {
          return configs
        }),
        compatibility: () =>
          Effect.all({
            claude: Effect.filter(sources.claude, fs.isDir),
            agents: Effect.filter(sources.agents, fs.isDir),
          }),
        changes: () => Stream.fromPubSub(updates),
        update,
        integration: Effect.fn("Config.integration")(
          function* (integrationID, document) {
            if (!isDeepStrictEqual(integrations.get(integrationID), document)) {
              const previous = integrations.get(integrationID)
              integrations.delete(integrationID)
              if (document) integrations.set(integrationID, document)
              const failed = yield* reloadUnlocked().pipe(
                Effect.provide(context),
                Effect.as(false),
                Effect.catchCause((cause) =>
                  Effect.logError("failed to reload integration config", { integrationID, cause }).pipe(
                    Effect.as(true),
                  ),
                ),
              )
              if (failed) {
                integrations.delete(integrationID)
                if (previous) integrations.set(integrationID, previous)
                // Fail closed with a stripped policies-only document so a failed reload never registers denied providers.
                return document ? ConfigIntegration.result(document, false) : { _tag: "Cleared" as const }
              }
            }
            return integrationResults.get(integrationID) ?? { _tag: "Cleared" as const }
          },
          (effect) => reloadLock.withPermit(effect),
        ),
      })
    }),
  )

export function configured(options?: Options) {
  return makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [
      Watcher.node,
      Bus.node,
      EnvironmentHost.node,
      FSUtil.node,
      Global.node,
      Location.node,
      Credential.node,
      WellKnown.node,
      AppProcess.node,
      App.node,
    ],
  })
}

export const node = configured()

type MergeResult = { readonly text: string; readonly value: unknown }
type MergeEntry = (text: string, path: readonly string[], existing: unknown, patch: object) => MergeResult

function applyPatch(text: string, patch: Patch) {
  let next = text
  if (patch.$schema !== undefined) next = editConfigJson(next, ["$schema"], patch.$schema ?? undefined)
  if (patch.shell !== undefined) next = editConfigJson(next, ["shell"], patch.shell ?? undefined)
  if (patch.budget !== undefined) next = editConfigJson(next, ["experimental", "budget"], patch.budget ?? undefined)
  if (patch.presets !== undefined) {
    if (patch.presets === null) next = editConfigJson(next, ["presets"], undefined)
    else
      next = mergeMapOf(mergeMapOf(mergeFields))(
        next,
        ["presets"],
        rawAtPath(next, ["presets"]),
        patch.presets,
      ).text
  }
  if (patch.preset !== undefined) next = editConfigJson(next, ["preset"], patch.preset ?? undefined)
  if (patch.council !== undefined) {
    if (patch.council === null) next = editConfigJson(next, ["council"], undefined)
    else next = mergeFields(next, ["council"], rawAtPath(next, ["council"]), patch.council).text
  }
  if (patch.fallback !== undefined) next = editConfigJson(next, ["fallback"], patch.fallback ?? undefined)
  if (patch.orchestration !== undefined) {
    if (patch.orchestration === null) next = editConfigJson(next, ["orchestration"], undefined)
    else next = mergeOrchestration(next, ["orchestration"], rawAtPath(next, ["orchestration"]), patch.orchestration).text
  }
  if (patch.agents !== undefined) {
    if (patch.agents === null) next = editConfigJson(next, ["agents"], undefined)
    else {
      const genericAgents: Record<string, unknown> = {}
      for (const [id, agent] of Object.entries(patch.agents)) {
        if (agent === null) {
          genericAgents[id] = null
          continue
        }
        const defined = Object.entries(agent).filter(([, value]) => value !== undefined)
        if (defined.length === 1 && defined[0]![0] === "model" && (agent.model === null || typeof agent.model === "string")) {
          next = applyAgentModelPatch(next, id, agent.model)
        } else {
          genericAgents[id] = agent
        }
      }
      // Agents merge per id so a setup patch does not drop fields or agents the user already wrote by hand.
      if (Object.keys(genericAgents).length > 0)
        next = mergeMapOf(mergeFields)(next, ["agents"], rawAtPath(next, ["agents"]), genericAgents).text
    }
  }
  // Flags are limited to registry keys: the experimental object is not a general config writer.
  for (const [key, value] of Object.entries(patch.experimental ?? {})) {
    if (key === "mcp_apps" || key === "env_secrets") continue
    if (!(key in ConfigFlag.registry)) continue
    next = editConfigJson(next, ["experimental", key], value ?? undefined)
  }
  if (patch.experimental?.mcp_apps !== undefined)
    next = editConfigJson(next, ["experimental", "mcp_apps"], patch.experimental.mcp_apps ?? undefined)
  if (patch.experimental?.env_secrets !== undefined)
    next = editConfigJson(next, ["experimental", "env_secrets"], patch.experimental.env_secrets ?? undefined)
  return next
}

function rawAtPath(text: string, path: readonly string[]): unknown {
  let current: unknown = parse(text, [], { allowTrailingComma: true })
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

/** Merge-patch a block's fields: null deletes a field, any other defined value replaces it. */
function mergeFields(text: string, path: readonly string[], existing: unknown, patch: object): MergeResult {
  return mergeObject(text, path, existing, patch)
}

/** Merge-patch a keyed map whose entries are themselves merge-patched. */
function mergeMapOf(entry: MergeEntry): MergeEntry {
  return (text, path, existing, patch) => mergeObject(text, path, existing, patch, () => entry)
}

function mergeOrchestration(text: string, path: readonly string[], existing: unknown, patch: object): MergeResult {
  return mergeObject(text, path, existing, patch, (key) =>
    key === "scheduler" || key === "tiers" || key === "completion"
      ? mergeFields
      : key === "tasks"
        ? mergeMapOf(mergeFields)
        : undefined,
  )
}

function mergeObject(
  text: string,
  path: readonly string[],
  existing: unknown,
  patch: object,
  nested?: (key: string) => MergeEntry | undefined,
): MergeResult {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return { text, value: existing }
  const base = isRecord(existing) ? existing : undefined
  const result: Record<string, unknown> = { ...(base ?? {}) }
  let next = text
  for (const [key, value] of entries) {
    const childPath = [...path, key]
    if (value === null) {
      if (base && Object.hasOwn(base, key)) {
        next = editConfigJson(next, childPath, undefined)
        delete result[key]
      }
      continue
    }
    if (isRecord(value)) {
      const child = nested?.(key)
      if (child) {
        const merged = child(next, childPath, base?.[key], value)
        next = merged.text
        if (merged.value === undefined) delete result[key]
        else result[key] = merged.value
        continue
      }
    }
    next = editConfigJson(next, childPath, value)
    result[key] = value
  }
  // Empty objects removed by deletion also disappear from their parent so JSONC stays clean.
  if (Object.keys(result).length === 0) {
    if (base !== undefined) return { text: editConfigJson(next, [...path], undefined), value: undefined }
    return { text: next, value: undefined }
  }
  return { text: next, value: result }
}

function applyAgentModelPatch(text: string, id: string, model: string | null) {
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  if (!isRecord(parsed)) return model !== null ? editConfigJson(text, ["agents", id, "model"], model) : text
  const nativeAgent = ownRecord(parsed.agents, id)
  const legacyRoots = legacyAgentRoots(parsed, id)

  // Edit legacy V1 `agent.<id>` / `mode.<id>` entries in place when no native `agents.<id>` exists,
  // avoiding a duplicate native block that would silently shadow later edits to the legacy entry.
  if (!nativeAgent && legacyRoots.length > 0) {
    if (model !== null) {
      const target = legacyRoots[0]!
      const entry = ownRecord(parsed[target], id)!
      const [base, variant] = splitModelVariant(model)
      const withModel = editConfigJson(text, [target, id, "model"], base)
      if (variant) return editConfigJson(withModel, [target, id, "variant"], variant)
      return Object.hasOwn(entry, "variant") ? editConfigJson(withModel, [target, id, "variant"], undefined) : withModel
    }

    const cleared = legacyRoots.reduce((current, root) => {
      const entry = ownRecord(parsed[root], id)
      const withoutModel =
        entry && Object.hasOwn(entry, "model") ? editConfigJson(current, [root, id, "model"], undefined) : current
      const withoutVariant =
        entry && Object.hasOwn(entry, "variant")
          ? editConfigJson(withoutModel, [root, id, "variant"], undefined)
          : withoutModel
      return pruneEmptyObjectPath(withoutVariant, [root, id])
    }, text)
    if (id === "title" && typeof parsed.small_model === "string")
      return editConfigJson(cleared, ["agents", "title"], {})
    return cleared
  }

  if (model !== null) return editConfigJson(text, ["agents", id, "model"], model)

  const withoutModel =
    nativeAgent && Object.hasOwn(nativeAgent, "model") ? editConfigJson(text, ["agents", id, "model"], undefined) : text
  // Keep an explicit native `agents.<id>` when legacy V1 keys still supply a model (such as `small_model`
  // for `title`, or a legacy block alongside a native one) without deleting the legacy keys.
  if (hasLegacyAgentModel(parsed, id))
    return nativeAgent ? withoutModel : editConfigJson(withoutModel, ["agents", id], {})
  return nativeAgent ? pruneEmptyObjectPath(withoutModel, ["agents", id]) : withoutModel
}

function ownRecord(parent: unknown, key: string) {
  if (!isRecord(parent) || !Object.hasOwn(parent, key)) return undefined
  const value = parent[key]
  return isRecord(value) ? value : undefined
}

function legacyAgentRoots(parsed: Record<string, unknown>, id: string): readonly ("mode" | "agent")[] {
  // `mode` outranks `agent` in ConfigNormalize, so list it first.
  const roots: ("mode" | "agent")[] = []
  if (ownRecord(parsed.mode, id)) roots.push("mode")
  if (ownRecord(parsed.agent, id)) roots.push("agent")
  return roots
}

function hasLegacyAgentModel(parsed: Record<string, unknown>, id: string) {
  if (id === "title" && typeof parsed.small_model === "string") return true
  return legacyAgentRoots(parsed, id).some((root) => ownRecord(parsed[root], id)?.model !== undefined)
}

function splitModelVariant(model: string): readonly [string, string | undefined] {
  const hash = model.indexOf("#")
  if (hash === -1) return [model, undefined]
  return [model.slice(0, hash), model.slice(hash + 1) || undefined]
}

function pruneEmptyObjectPath(text: string, [rootKey, childKey]: readonly [string, string]) {
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  if (!isRecord(parsed)) return text
  const root = parsed[rootKey]
  if (!isRecord(root)) return text
  const child = root[childKey]
  const emptyChild = isRecord(child) && Object.keys(child).length === 0
  const withoutChild = emptyChild ? editConfigJson(text, [rootKey, childKey], undefined) : text
  const remaining = Object.keys(root).filter((key) => key !== childKey || !emptyChild)
  return remaining.length === 0 ? editConfigJson(withoutChild, [rootKey], undefined) : withoutChild
}

function editConfigJson(text: string, jsonPath: string[], value: unknown) {
  if (value === undefined && !hasConfigPath(text, jsonPath)) return text
  return applyEdits(text, modify(text, jsonPath, value, { formattingOptions: { tabSize: 2, insertSpaces: true } }))
}

function hasConfigPath(text: string, jsonPath: string[]) {
  let current: unknown = parse(text, [], { allowTrailingComma: true })
  for (const segment of jsonPath) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return false
    current = current[segment]
  }
  return true
}
