import type { Plugin } from "@opencode/plugin/tui"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { createMemo, createSignal, For } from "solid-js"
import { ConfigProvider, resolve, type Info } from "../../../config"
import { Keymap } from "../../../context/keymap"
import { DialogHelp } from "../../../ui/dialog-help"
import { StoryFooter } from "./footer"
import type { Story } from "./index"

const profiles = {
  default: { experimental: { "new-designs": true } },
  custom: {
    experimental: { "new-designs": true },
    keybinds: {
      leader: "space",
      "help.show": "f2",
      "theme.switch": "ctrl+t",
      "session.new": "f4",
    },
  },
} satisfies Record<string, Info>

type Profile = keyof typeof profiles

function HelpBrowserStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [profile, setProfile] = createSignal<Profile>("default")
  const [revision, setRevision] = createSignal(1)
  const config = createMemo(() => resolve(profiles[profile()], { terminalSuspend: true }))
  const remount = (next: Profile) => {
    setProfile(next)
    setRevision((value) => value + 1)
  }

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Back to storybook",
        group: "Storybook",
        run: () => props.context.ui.router.navigate({ type: "plugin", name: "storybook" }),
      },
      {
        bind: "ctrl+1",
        title: "Default fixture keybindings",
        group: "Storybook",
        run: () => remount("default"),
      },
      {
        bind: "ctrl+2",
        title: "Custom fixture keybindings",
        group: "Storybook",
        run: () => remount("custom"),
      },
      {
        bind: "ctrl+r",
        title: "Reset help browser",
        group: "Storybook",
        run: () => remount("default"),
      },
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <box flexGrow={1} minHeight={0} paddingTop={1} paddingLeft={2} paddingRight={2} flexDirection="column">
        <For each={[revision()]}>
          {() => (
            <ConfigProvider config={config()}>
              <Keymap.Provider>
                <DialogHelp />
              </Keymap.Provider>
            </ConfigProvider>
          )}
        </For>
      </box>
      <StoryFooter
        context={props.context}
        title="storybook / Help browser"
        details={[profile() === "default" ? "default keybinds" : "custom keybinds", "type to search"]}
        controls={[
          { shortcut: "type", label: "search keybindings" },
          { shortcut: "↑/↓", label: "select" },
          { shortcut: "ctrl+1", label: "default keybinds" },
          { shortcut: "ctrl+2", label: "custom keybinds" },
          { shortcut: "ctrl+r", label: "reset" },
          { shortcut: "esc", label: "back" },
        ]}
      />
    </box>
  )
}

export const helpBrowserStory: Story = {
  id: "help-browser",
  title: "Help browser",
  render: (context) => <HelpBrowserStory context={context} />,
}
