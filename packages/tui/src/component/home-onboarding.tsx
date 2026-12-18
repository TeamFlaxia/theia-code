import { useTerminalDimensions } from "../util/terminal-dimensions"
import { For, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"

const onboarding = [
  { command: "opencode.settings", key: "/settings", label: "Customize" },
  { command: "provider.connect", key: "/connect", label: "Provider setup" },
  { command: "flags", key: "/flags", label: "Experimental flags" },
  { command: "opencode.orchestration", key: "/orchestration", label: "Orchestration" },
] as const

const firstRow = onboarding.slice(0, 3)
const secondRow = onboarding.slice(3)

export function homeOnboardingVisibility(width: number, height: number) {
  const show = width >= 52 && height >= 16
  return {
    show,
    labels: show && width >= 68,
  }
}

export function HomeOnboarding() {
  const { t } = useI18n()
  const theme = useTheme()
  const keymap = Keymap.use()
  const shortcuts = Keymap.useShortcuts()
  const dimensions = useTerminalDimensions()
  const visibility = () => homeOnboardingVisibility(dimensions().width, dimensions().height)
  const help = () => shortcuts.all("help.show") || "f1"

  const Item = (props: { command: string; keys: string; label: string }) => (
    <box flexShrink={0} onMouseUp={() => keymap.dispatch(props.command)}>
      <text fg={theme.text.muted}>
        <span style={{ fg: theme.text.action.primary.selected }}>{props.keys}</span>
        {visibility().labels ? ` ${t(props.label)}` : ""}
      </text>
    </box>
  )

  return (
    <Show when={visibility().show}>
      <box paddingTop={1} flexDirection="column" alignItems="center">
        <Show when={visibility().labels}>
          <text fg={theme.text.base}>{t("Quick setup")}</text>
        </Show>
        <box flexDirection="row" gap={2} flexWrap="wrap" justifyContent="center">
          <For each={firstRow}>
            {(entry) => <Item command={entry.command} keys={entry.key} label={entry.label} />}
          </For>
        </box>
        <box flexDirection="row" gap={2} flexWrap="wrap" justifyContent="center">
          <For each={secondRow}>
            {(entry) => <Item command={entry.command} keys={entry.key} label={entry.label} />}
          </For>
          <Item command="help.show" keys={help()} label="Keybindings" />
        </box>
      </box>
    </Show>
  )
}
