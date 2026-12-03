/** @jsxImportSource @opentui/solid */
import { Show } from "solid-js"
import { useTheme } from "../context/theme"

/** The worktree a subagent execution runs in; empty for children that share the parent's directory. */
export function ExecutionWorkspace(props: { name?: string; width: number }) {
  const theme = useTheme()
  return (
    <Show when={props.name && props.width > 0}>
      <text width={props.width} fg={theme.text.muted} wrapMode="none" truncate selectable={false}>
        {`⌂ ${props.name}`}
      </text>
    </Show>
  )
}
