import { resolve, type Info, type Resolved } from "../../src/config"
import { TuiKeybind } from "../../src/config/keybind"

type ResolvedInput = Omit<Info, "attention" | "keybinds" | "leader"> & {
  attention?: Partial<Resolved["attention"]>
  keybinds?: Partial<TuiKeybind.Keybinds>
  leader?: { timeout?: number }
}

// Component tests use opencode-classic unless they choose another theme.
export function createTuiResolvedConfig(input: ResolvedInput = {}) {
  return resolve(
    {
      language: "en",
      ...input,
      theme: { mode: "system", name: "opencode-classic", ...input.theme },
      session: { sidebar: "auto", scrollbar: false, ...input.session },
      tabs: { mode: "auto", layout: "horizontal", ...input.tabs },
      experimental: {
        "vcs-dock": false,
        "task-graph-dock": false,
        "client-mcp": false,
        ...input.experimental,
      },
    },
    { terminalSuspend: process.platform !== "win32", environment: {} },
  )
}
