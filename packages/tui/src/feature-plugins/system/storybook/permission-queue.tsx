import type { Plugin } from "@opencode/plugin/tui"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { createSignal, For } from "solid-js"
import { RunPermissionBody } from "../../../mini/footer.permission"
import type { MiniPermissionRequest, PermissionReply } from "../../../mini/types"
import { RUN_THEME_FALLBACK } from "../../../mini/theme"
import { StoryFooter } from "./footer"
import type { Story } from "./index"

const fixtures: { label: string; request: MiniPermissionRequest }[] = [
  {
    label: "shell + always save",
    request: {
      id: "per_fixture_shell",
      sessionID: "ses_fixture",
      action: "shell",
      resources: ["bun run test"],
      save: ["shell"],
      metadata: { command: "bun run test", description: "Run the TUI test suite" },
    },
  },
  {
    label: "read without save option",
    request: {
      id: "per_fixture_read",
      sessionID: "ses_fixture",
      action: "read",
      resources: ["packages/tui/src/ui/dialog-help.tsx"],
    },
  },
  {
    label: "subagent + always save",
    request: {
      id: "per_fixture_subagent",
      sessionID: "ses_fixture",
      action: "subagent",
      resources: ["explore: inspect the permission storybook fixtures"],
      save: ["subagent"],
    },
  },
  {
    label: "task + always save",
    request: {
      id: "per_fixture_task",
      sessionID: "ses_fixture",
      action: "task",
      resources: ["Review the reject and cancel paths"],
      save: ["task"],
    },
  },
]

function PermissionQueueStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [fixtureIndex, setFixtureIndex] = createSignal(0)
  const [queue, setQueue] = createSignal(false)
  const [failNext, setFailNext] = createSignal(false)
  const [replyLog, setReplyLog] = createSignal<string>()
  const [revision, setRevision] = createSignal(1)
  const fixture = () => fixtures[fixtureIndex()]!
  const pending = () => (queue() ? { index: 2, count: 4 } : undefined)
  const panelWidth = () => Math.min(88, Math.max(32, dimensions().width - 4))
  const panelHeight = () => Math.min(18, Math.max(8, dimensions().height - 8))

  const selectFixture = (index: number) => {
    setFixtureIndex(index)
    setReplyLog(undefined)
    setRevision((value) => value + 1)
  }

  const reset = () => {
    setFixtureIndex(0)
    setQueue(false)
    setFailNext(false)
    setReplyLog(undefined)
    setRevision((value) => value + 1)
  }

  const onReply = async (reply: PermissionReply) => {
    if (failNext()) {
      setFailNext(false)
      throw new Error("fixture network timeout")
    }
    setReplyLog(`${reply.decision}${reply.message ? `: ${reply.message}` : ""}`)
  }

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Back to storybook",
        group: "Storybook",
        run: () => props.context.ui.router.navigate({ type: "plugin", name: "storybook" }),
      },
      ...fixtures.map((item, index) => ({
        bind: String(index + 1),
        title: `Select fixture: ${item.label}`,
        group: "Storybook",
        run: () => selectFixture(index),
      })),
      {
        bind: "p",
        title: "Toggle queued permission position",
        group: "Storybook",
        run: () => setQueue((value) => !value),
      },
      {
        bind: "x",
        title: "Fail or succeed the next reply",
        group: "Storybook",
        run: () => setFailNext((value) => !value),
      },
      { bind: "0", title: "Reset", group: "Storybook", run: reset },
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <box flexGrow={1} minHeight={0} paddingTop={1} paddingLeft={2} paddingRight={2}>
        <box width={panelWidth()} height={panelHeight()} backgroundColor={RUN_THEME_FALLBACK.footer.surface}>
          <For each={[revision()]}>
            {() => (
              <RunPermissionBody
                request={fixture().request}
                pending={pending()}
                theme={RUN_THEME_FALLBACK.footer}
                block={RUN_THEME_FALLBACK.block}
                onReply={onReply}
              />
            )}
          </For>
        </box>
      </box>
      <StoryFooter
        context={props.context}
        title="storybook / Permission queue"
        details={[fixture().label, queue() ? "2 of 4 pending" : "single request", failNext() ? "next reply fails" : "reply succeeds"]}
        status={replyLog() ? `last reply: ${replyLog()}` : "no reply yet"}
        controls={[
          { shortcut: "1-4", label: "fixture request" },
          { shortcut: "←/→", label: "select option" },
          { shortcut: "enter", label: "confirm" },
          { shortcut: "esc", label: "reject/cancel · back" },
          { shortcut: "r", label: "retry failed reply" },
          { shortcut: "p", label: "queue position" },
          { shortcut: "x", label: "fail next reply" },
          { shortcut: "0", label: "reset" },
        ]}
      />
    </box>
  )
}

export const permissionQueueStory: Story = {
  id: "permission-queue",
  title: "Permission queue",
  render: (context) => <PermissionQueueStory context={context} />,
}
