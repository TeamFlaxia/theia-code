import type { Plugin } from "@opencode/plugin/tui"
import type { ModelInfo, SessionInboxInfo, SessionInfo, SessionMessageAssistant } from "@opencode/client"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { createMemo, createSignal } from "solid-js"
import { PromptMetadataRow } from "../../../component/prompt/metadata"
import { PromptFooter } from "../../prompt/footer"
import { StoryFooter } from "./footer"
import type { Story } from "./index"

const SESSION_ID = "fixture-session"

const modelProfiles = [
  {
    label: "standard",
    agent: "build",
    auto: false,
    model: "claude-sonnet-4-5",
    providerID: "anthropic",
    provider: "Anthropic",
    variant: undefined,
    speed: undefined,
    limit: undefined,
  },
  {
    label: "auto + variant + speed",
    agent: "plan",
    auto: true,
    model: "gpt-5.2-codex",
    providerID: "openai",
    provider: "OpenAI",
    variant: "high",
    speed: "fast",
    limit: undefined,
  },
  {
    label: "long provider + limit",
    agent: "explore",
    auto: false,
    model: "gemini-3.1-pro-preview-long-model-name-for-truncation",
    providerID: "google",
    provider: "Google AI / Vertex",
    variant: "max",
    speed: undefined,
    limit: { text: "82% context", danger: false },
  },
  {
    label: "danger limit",
    agent: "build",
    auto: true,
    model: "claude-opus-4-5",
    providerID: "anthropic",
    provider: "Anthropic",
    variant: "low",
    speed: "fast",
    limit: { text: "95% context", danger: true },
  },
] as const

type ModelProfile = (typeof modelProfiles)[number]

function fixtureInbox(sessionID: string, queued: number, steered: number): SessionInboxInfo[] {
  return [
    ...Array.from({ length: queued }, (_, index) => ({
      id: `fixture-queue-${index + 1}`,
      sessionID,
      time: { created: index },
      type: "user" as const,
      payload: { text: `Queued prompt ${index + 1}` },
      delivery: "queue" as const,
    })),
    ...Array.from({ length: steered }, (_, index) => ({
      id: `fixture-steer-${index + 1}`,
      sessionID,
      time: { created: index },
      type: "user" as const,
      payload: { text: `Steered prompt ${index + 1}` },
      delivery: "steer" as const,
    })),
  ]
}

function fixtureSession(profile: ModelProfile): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "fixture-project",
    agent: "build",
    title: "Prompt status fixture",
    location: { directory: "/tmp/opencode/project" },
    cost: 0.42,
    tokens: { input: 12_400, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

function fixtureMessage(profile: ModelProfile): SessionMessageAssistant {
  return {
    id: "fixture-message",
    type: "assistant",
    agent: profile.agent,
    model: { providerID: profile.providerID, id: profile.model },
    time: { created: 0, completed: 1 },
    content: [],
    tokens: { input: 12_400, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
}

function fixtureModel(profile: ModelProfile): ModelInfo {
  return {
    id: profile.model,
    modelID: profile.model,
    providerID: profile.providerID,
    name: profile.model,
    status: "active",
    enabled: true,
    capabilities: { input: ["text", "image"], output: ["text"], tools: true },
    cost: [],
    limit: { context: 200_000, output: 16_000 },
    time: { released: 0 },
    variants: [],
  }
}

function PromptStatusStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [profileIndex, setProfileIndex] = createSignal(0)
  const [mode, setMode] = createSignal<"normal" | "shell">("normal")
  const [queued, setQueued] = createSignal(1)
  const [steered, setSteered] = createSignal(0)
  const [details, setDetails] = createSignal(true)
  const [narrow, setNarrow] = createSignal(false)
  const profile = () => modelProfiles[profileIndex()]!
  const width = () => (narrow() ? Math.min(52, dimensions().width) : Math.min(92, dimensions().width))

  const fixture = createMemo((): Plugin.Context => {
    const base = props.context.data
    const current = profile()
    const session = fixtureSession(current)
    const message = fixtureMessage(current)
    const model = fixtureModel(current)
    return {
      ...props.context,
      data: {
        ...base,
        session: {
          ...base.session,
          family: () => [SESSION_ID],
          status: () => "running",
          get: (sessionID) => (sessionID === SESSION_ID ? session : base.session.get(sessionID)),
          cost: (sessionID) => (sessionID === SESSION_ID ? session.cost : base.session.cost(sessionID)),
          message: {
            ...base.session.message,
            list: (sessionID) => (sessionID === SESSION_ID ? [message] : base.session.message.list(sessionID)),
          },
          pending: {
            ...base.session.pending,
            list: (sessionID) =>
              sessionID === SESSION_ID ? fixtureInbox(sessionID, queued(), steered()) : base.session.pending.list(sessionID),
          },
        },
        location: {
          ...base.location,
          model: { ...base.location.model, list: () => [model] },
        },
        job: { ...base.job, list: () => [] },
        shell: { ...base.shell, list: () => [] },
      },
    }
  })

  const reset = () => {
    setProfileIndex(0)
    setMode("normal")
    setQueued(1)
    setSteered(0)
    setDetails(true)
    setNarrow(false)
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
        bind: "m",
        title: "Toggle prompt mode",
        group: "Storybook",
        run: () => setMode((value) => (value === "normal" ? "shell" : "normal")),
      },
      {
        bind: "v",
        title: "Cycle model metadata",
        group: "Storybook",
        run: () => setProfileIndex((index) => (index + 1) % modelProfiles.length),
      },
      { bind: "q", title: "Cycle queued prompts", group: "Storybook", run: () => setQueued((value) => (value + 1) % 4) },
      { bind: "s", title: "Cycle steered prompts", group: "Storybook", run: () => setSteered((value) => (value + 1) % 3) },
      { bind: "d", title: "Toggle details", group: "Storybook", run: () => setDetails((value) => !value) },
      { bind: "w", title: "Toggle narrow width", group: "Storybook", run: () => setNarrow((value) => !value) },
      { bind: "r", title: "Reset", group: "Storybook", run: reset },
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <box flexGrow={1} minHeight={0} paddingTop={2} paddingLeft={2} paddingRight={2} flexDirection="column">
        <box width={width()} flexDirection="column" gap={1}>
          <box flexDirection="column" backgroundColor={theme.background.raised.base} padding={1} gap={1}>
            <text fg={theme.text.muted}>Prompt metadata row</text>
            <PromptMetadataRow
              mode={mode()}
              agent={profile().agent}
              auto={profile().auto}
              model={profile().model}
              provider={profile().provider}
              variant={profile().variant}
              speed={profile().speed}
              limit={profile().limit}
              muted={false}
              highlight={theme.text.base}
              agentAlpha={1}
              modelAlpha={1}
              variantAlpha={1}
            />
          </box>
          <box flexDirection="column" backgroundColor={theme.background.raised.base} padding={1} gap={1}>
            <text fg={theme.text.muted}>Prompt footer</text>
            <box flexDirection="row" gap={2} justifyContent="space-between">
              <PromptFooter
                context={fixture()}
                sessionID={SESSION_ID}
                mode={mode()}
                showDetails={details()}
              />
            </box>
          </box>
          <text fg={theme.text.muted}>
            Fixture state: {mode()} mode, {queued()} queued, {steered()} steered, {profile().label}
          </text>
        </box>
      </box>
      <StoryFooter
        context={props.context}
        title="storybook / Prompt status"
        details={[
          `${width()} cols`,
          mode(),
          profile().label,
          details() ? "details" : "compact",
        ]}
        status={`${queued()} queued · ${steered()} steered`}
        controls={[
          { shortcut: "m", label: "normal/shell mode" },
          { shortcut: "v", label: "metadata profile" },
          { shortcut: "q", label: "queued count" },
          { shortcut: "s", label: "steered count" },
          { shortcut: "d", label: "details" },
          { shortcut: "w", label: "narrow/wide" },
          { shortcut: "r", label: "reset" },
          { shortcut: "esc", label: "back" },
        ]}
      />
    </box>
  )
}

export const promptStatusStory: Story = {
  id: "prompt-status",
  title: "Prompt status",
  render: (context) => <PromptStatusStory context={context} />,
}
