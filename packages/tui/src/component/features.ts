import type { ConfigFlag } from "@opencode/schema/config/flag"

/** Metadata for features that can be enabled or disabled from Settings and the Experiments dialog. */
export type Feature = {
  id: string
  title: string
  description: string
  keywords?: readonly string[]
  /** Whether the feature is on when the config does not set it. */
  default?: boolean
  /** The feature flag the entry switches, whose id is its key in the TUI config. */
  flag?: ConfigFlag.Key
}

export const features: Feature[] = [
  {
    id: "vcs-dock",
    title: "Version control dock",
    description: "Show jj or git status beside the tab bar and manage changes in a built-in panel",
    keywords: ["vcs", "git", "jj", "mercurial", "bookmarks", "dock"],
  },
  {
    id: "task-graph",
    title: "Task graph",
    description: "Show the agent's tasks, dependencies, and live execution as a chart",
    keywords: ["tasks", "graph", "dependencies", "goal", "plan", "chart"],
  },
  {
    id: "project-dashboard",
    title: "Project dashboard",
    description: "Show project activity in its own top-level tab",
    keywords: ["dashboard", "stats", "project", "activity", "tab"],
  },
  {
    id: "client-mcp",
    title: "TUI tools",
    description: "Let the agent open terminals in this TUI (requires server support)",
    keywords: ["mcp", "tools", "terminal", "client"],
  },
  {
    id: "new-designs",
    title: "New designs",
    description: "Preview the new TUI designs",
    keywords: ["design", "preview", "ui"],
  },
]
