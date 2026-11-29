import type { PluginInfo } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { ConfigPlugin } from "@opencode/schema/config/plugin"
import path from "path"
import { createEffect, createMemo, createResource, createSignal, onCleanup, onMount, Show } from "solid-js"
import { DialogErrorDetails } from "../../component/dialog-error-details"
import { Spinner } from "../../component/spinner"
import { usePlugin } from "../../plugin/context"
import { DialogSelect, type DialogSelectOption } from "../../ui/dialog-select"
import { useDialog } from "../../ui/dialog"
import { errorMessage } from "../../util/error"
import { pluginName, readPluginEnabled, setPluginEnabled } from "../../util/plugin-config"

const id = "opencode.plugins"

type Entry =
  | { readonly key: string; readonly runtime: "server"; readonly internal: boolean; readonly plugin: PluginInfo }
  | {
      readonly key: string
      readonly runtime: "tui"
      readonly internal: boolean
      readonly id?: string
      readonly target: string
      readonly status: "active" | "inactive" | "failed"
      readonly error?: string
    }
  | {
      readonly key: string
      readonly runtime: "package"
      readonly internal: false
      readonly target: string
      readonly name: string
      readonly enabled: boolean
    }

export function PluginsDialog(props: { context: Plugin.Context; plugins: ReturnType<typeof usePlugin> }) {
  const dialog = useDialog()
  const [locked, setLocked] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [focused, setFocused] = createSignal<string>()
  const [detail, setDetail] = createSignal<Entry>()
  const [showInternal, setShowInternal] = createSignal(false)
  const [pending, setPending] = createSignal<readonly string[]>([])
  const [server, { refetch, mutate }] = createResource(
    () => props.context.location ?? props.context.data.location.default(),
    (location) => props.context.client.plugin.list({ location }).then((result) => result.data),
  )
  // Default packages are installed on the server but inactive until the user
  // opts in, so the server inventory does not list them. Read the local
  // server config to show them and to toggle them.
  const [configured, { refetch: refetchConfigured, mutate: mutateConfigured }] = createResource(async () => {
    const result: Record<string, boolean> = {}
    for (const entry of ConfigPlugin.defaultPackages) {
      const name = pluginName(typeof entry === "string" ? entry : entry.package)
      result[name] = await readPluginEnabled(name)
    }
    return result
  })
  onMount(() => dialog.setSize("large"))
  onCleanup(props.context.data.on("plugin.updated", () => void refetch()))
  const updating = (entry: Entry) =>
    pending().includes(entry.key) ||
    (entry.runtime === "server" && entry.plugin.source.type === "package" && entry.plugin.source.updating === true)
  const updatable = (entry: Entry | undefined) => entry !== undefined && outdated(entry) && !updating(entry)
  const entries = createMemo<Entry[]>(() => {
    const builtins: Entry[] = props.plugins
      .registered()
      .filter((plugin) => plugin.id !== id && plugin.source === "builtin")
      .map((plugin) => ({
        key: `tui:${plugin.id}`,
        runtime: "tui" as const,
        internal: true,
        id: plugin.id,
        target: plugin.id,
        status: plugin.active ? ("active" as const) : ("inactive" as const),
      }))
    const external: Entry[] = props.plugins
      .list()
      .filter((plugin) => plugin.status !== "unsupported")
      .map((plugin) => ({
        key: `tui:${plugin.id ?? plugin.target}`,
        runtime: "tui" as const,
        internal: false,
        id: plugin.id,
        target: plugin.target,
        status: plugin.status,
        error: plugin.status === "failed" ? plugin.error : undefined,
      }))
    // A package without a server part runs nothing there; its TUI part has its own row.
    const serverEntries: Entry[] = (server() ?? [])
      .filter((plugin) => plugin.features.server || plugin.state.status === "failed")
      .map((plugin) => ({
        key: `server:${plugin.id ?? source(plugin, props.context)}`,
        runtime: "server" as const,
        internal: plugin.source.type === "builtin",
        plugin,
      }))
    const activePackages = new Set(
      serverEntries.flatMap((entry) =>
        entry.runtime === "server" && entry.plugin.source.type === "package"
          ? [pluginName(entry.plugin.source.target)]
          : [],
      ),
    )
    const packageEntries: Entry[] = ConfigPlugin.defaultPackages
      .map((entry) => (typeof entry === "string" ? entry : entry.package))
      .map((spec) => ({ spec, name: pluginName(spec) }))
      .filter(({ name }) => !activePackages.has(name))
      .map(({ spec, name }) => ({
        key: `package:${name}`,
        runtime: "package" as const,
        internal: false as const,
        target: spec,
        name,
        enabled: configured()?.[name] ?? false,
      }))
    return [
      ...[...builtins, ...external].sort((a, b) => label(a, props.context).localeCompare(label(b, props.context))),
      ...serverEntries.sort((a, b) => label(a, props.context).localeCompare(label(b, props.context))),
      ...packageEntries.sort((a, b) => label(a, props.context).localeCompare(label(b, props.context))),
    ]
  })
  const visibleEntries = createMemo(() =>
    entries().filter((entry) => showInternal() || !entry.internal || status(entry) === "failed"),
  )
  createEffect(() => {
    const entries = visibleEntries()
    const current = entries.find((entry) => entry.key === focused())
    // A synthetic default-package row is only a fallback focus; once a real
    // TUI or server entry appears, move back to it.
    if (current && current.runtime !== "package") return
    const first = entries.find((entry) => entry.runtime === "tui") ?? entries.find((entry) => entry.runtime === "server") ?? entries[0]
    setFocused(first?.key)
  })

  const options = createMemo(() =>
    visibleEntries().map(
      (entry): DialogSelectOption<string> => ({
        title: label(entry, props.context),
        value: entry.key,
        category: entry.runtime === "tui" ? "TUI" : "Server",
        searchText: pluginSource(entry, props.context),
        footer: updating(entry) ? "updating" : footer(entry),
        footerColor:
          status(entry) === "failed"
            ? props.context.theme.text.feedback.error.base
            : outdated(entry)
              ? props.context.theme.text.feedback.info.base
              : props.context.theme.text.muted,
        gutter: updating(entry)
          ? (color) => <Spinner color={color} />
          : status(entry) === "failed"
            ? () => <text fg={props.context.theme.text.feedback.error.base}>x</text>
            : undefined,
      }),
    ),
  )
  const focusedEntry = createMemo(() => entries().find((entry) => entry.key === focused()))
  const focusedPackage = createMemo(() => {
    const entry = focusedEntry()
    return entry?.runtime === "package" ? entry : undefined
  })
  const focusedTui = createMemo(() => {
    const entry = focusedEntry()
    if (entry?.runtime !== "tui" || !entry.id) return
    return entry
  })
  const toggleTitle = createMemo(() => {
    const entry = focusedTui()
    if (!entry) return "toggle"
    return props.plugins.registered().find((plugin) => plugin.id === entry.id)?.active ? "disable" : "enable"
  })
  const toggle = (entry: Entry | undefined) => {    if (locked() || entry?.runtime !== "tui" || !entry.id) return
    const current = props.plugins.registered().find((plugin) => plugin.id === entry.id)
    if (!current) return
    setLocked(true)
    void (current.active ? props.plugins.deactivate(current.id) : props.plugins.activate(current.id))
      .then((ok) => {
        if (ok) return
        props.context.ui.toast.show({ variant: "error", message: `Failed to update plugin ${current.id}` })
      })
      .catch((cause) => {
        props.context.ui.toast.show({
          variant: "error",
          message: errorMessage(cause),
        })
      })
      .finally(() => setLocked(false))
  }
  const togglePackage = (entry: Entry | undefined) => {
    if (locked() || entry?.runtime !== "package") return
    const enabled = !entry.enabled
    setLocked(true)
    void setPluginEnabled(entry.name, enabled)
      .then(() => {
        props.context.ui.toast.show({
          message: `${enabled ? "Enabled" : "Disabled"} ${entry.name}`,
          variant: "success",
        })
        mutateConfigured({ ...(configured() ?? {}), [entry.name]: enabled })
        return Promise.all([refetch(), refetchConfigured()])
      })
      .catch((cause) => {
        props.context.ui.toast.show({
          variant: "error",
          message: errorMessage(cause),
        })
      })
      .finally(() => setLocked(false))
  }
  const update = (entry: Entry | undefined) => {
    if (entry?.runtime !== "server" || entry.plugin.source.type !== "package" || !updatable(entry)) return
    const location = props.context.location ?? props.context.data.location.default()
    setPending((keys) => [...keys, entry.key])
    props.context.client.plugin
      .update({
        location,
        targets: [entry.plugin.source.target],
      })
      .then(() => refetch())
      .catch((cause) => {
        props.context.ui.toast.show({
          variant: "error",
          message: errorMessage(cause),
        })
      })
      .finally(() => setPending((keys) => keys.filter((key) => key !== entry.key)))
  }
  // The server only re-checks package sources on startup and then caches the
  // result for a day, so a merge pushed after launch stays invisible until the
  // user asks. The check response carries fresh `outdated` flags for the whole
  // inventory; apply it directly instead of waiting for a `plugin.updated`
  // event, which only fires when a flag actually changes.
  const check = () => {
    if (checking()) return
    setChecking(true)
    props.context.client.plugin
      .check({ location: props.context.location ?? props.context.data.location.default() })
      .then((result) => {
        mutate(result.data)
      })
      .catch((cause) => {
        props.context.ui.toast.show({
          variant: "error",
          message: errorMessage(cause),
        })
      })
      .finally(() => setChecking(false))
  }

  return (
    <box>
      <Show
        when={detail()}
        fallback={
          <DialogSelect
            title="Plugins"
            options={options()}
            current={visibleEntries().find((entry) => entry.runtime !== "package")?.key}
            locked={locked()}
            preserveSelection={true}
            bindings={[
              {
                bind: "ctrl+a",
                title: "Toggle internal plugins",
                group: "Plugins",
                run: () => {
                  setShowInternal((value) => !value)
                },
              },
            ]}
            footerHints={[
              ...(focusedPackage()
                ? [
                    {
                      title: focusedPackage()?.enabled ? "disable" : "enable",
                      label: "enter",
                      group: "primary" as const,
                    },
                  ]
                : []),
              ...(pluginError(focusedEntry()) && !focusedTui()
                ? [{ title: "view error", label: "enter", group: "primary" as const }]
                : []),
              { title: `${showInternal() ? "hide" : "show"} internal`, label: "ctrl+a" },
            ]}
            onMove={(option) => setFocused(option.value)}
            onSelect={(option) => {
              const entry = entries().find((entry) => entry.key === option.value)
              if (entry?.runtime === "package") return togglePackage(entry)
              if (
                entry?.runtime === "tui" &&
                entry.id &&
                props.plugins.registered().some((plugin) => plugin.id === entry.id)
              )
                return toggle(entry)
              if (pluginError(entry)) setDetail(entry)
            }}
            actions={[
              {
                title: checking() ? "checking for updates" : "check for updates",
                command: "dialog.plugins.check",
                selection: "none",
                hidden: !entries().some(
                  (entry) => entry.runtime === "server" && entry.plugin.source.type === "package",
                ),
                disabled: checking(),
                onTrigger: check,
              },
              {
                title: "view error",
                command: "dialog.plugins.error",
                hidden: !pluginError(focusedTui()),
                onTrigger: (option) => {
                  const entry = entries().find((entry) => entry.key === option.value)
                  if (pluginError(entry)) setDetail(entry)
                },
              },
              {
                title: toggleTitle(),
                command: "plugins.toggle",
                side: "right",
                hidden: !focusedTui(),
                onTrigger: (option) => toggle(entries().find((entry) => entry.key === option.value)),
              },
              {
                title: "update",
                command: "dialog.plugins.update",
                side: "right",
                hidden: !updatable(focusedEntry()),
                onTrigger: (option) => update(entries().find((entry) => entry.key === option.value)),
              },
            ]}
          />
        }
      >
        {(entry) => (
          <DialogErrorDetails
            title={`${entry().runtime === "tui" ? "TUI" : "Server"} plugin error`}
            source={pluginSource(entry(), props.context)}
            error={pluginError(entry()) ?? "Unknown plugin error"}
            diagnosticRef={pluginErrorRef(entry())}
            context={`Plugin: ${label(entry(), props.context)}\nStatus: failed\nRuntime: ${entry().runtime}\nSource: ${pluginSource(entry(), props.context)}`}
            onBack={() => {
              setDetail()
              dialog.setSize("large")
            }}
          />
        )}
      </Show>
    </box>
  )
}

function label(entry: Entry, context: Plugin.Context) {
  if (entry.runtime === "package") return entry.name
  if (entry.runtime === "tui") return entry.id ?? entry.target
  return entry.plugin.id ?? source(entry.plugin, context)
}

function pluginSource(entry: Entry, context: Plugin.Context) {
  if (entry.runtime === "package") return entry.target
  if (entry.runtime === "tui") return entry.target
  return source(entry.plugin, context)
}

function source(plugin: PluginInfo, context: Plugin.Context) {
  if (plugin.source.type === "package") return plugin.source.target
  if (plugin.source.type === "local") return context.ui.format.path(plugin.source.path)
  return plugin.source.type
}

function isLocal(entry: Entry) {
  if (entry.runtime === "package") return false
  if (entry.runtime === "server") return entry.plugin.source.type === "local"
  const target = entry.target
  return target.startsWith("file://") || target.startsWith("./") || target.startsWith("../") || path.isAbsolute(target)
}

function status(entry: Entry) {
  if (entry.runtime === "package") return entry.enabled ? "active" : "inactive"
  if (entry.runtime === "server") return entry.plugin.state.status
  return entry.status
}

function outdated(entry: Entry) {
  return entry.runtime === "server" && entry.plugin.source.type === "package" && entry.plugin.source.outdated === true
}

function footer(entry: Entry) {
  if (entry.runtime === "package") return entry.enabled ? "enabled" : "disabled"
  const details = [
    ...(status(entry) === "active" ? [] : [status(entry)]),
    ...(isLocal(entry) ? ["local"] : []),
    ...(entry.runtime === "server" && entry.plugin.source.type === "package" && entry.plugin.source.version
      ? [displayVersion(entry.plugin.source.version)]
      : []),
    ...(outdated(entry) ? ["update available"] : []),
  ]
  return details.length ? details.join(", ") : undefined
}

function displayVersion(version: string) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(version) ? version.slice(0, 7) : version
}

function pluginError(entry: Entry | undefined) {
  if (entry?.runtime === "server") return entry.plugin.state.status === "failed" ? entry.plugin.state.error : undefined
  if (entry?.runtime === "tui") return entry.error
  return undefined
}

function pluginErrorRef(entry: Entry) {
  if (entry.runtime === "server" && entry.plugin.state.status === "failed") return entry.plugin.state.ref
}

function Commands(props: { context: Plugin.Context }) {
  const plugins = usePlugin()
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "plugins.list",
        title: "Plugins",
        group: "System",
        slash: { name: "plugins" },
        palette: true,
        run() {
          props.context.ui.dialog.show(() => <PluginsDialog context={props.context} plugins={plugins} />)
        },
      },
    ],
  }))
  return null
}

export default Plugin.define({
  id,
  setup(context) {
    context.ui.slot({ append: "app", render: () => <Commands context={context} /> })
  },
})
