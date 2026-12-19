// The fork and experimental flags the Theia Code Flags settings page shows, grouped so the list
// stays readable. Keys mirror packages/schema/src/config/flag.ts; titles and descriptions live
// in locales/<lang>.json under `flag.<key>.title` and `flag.<key>.description`.

const flag = (id) => ({ id, title: `flag.${id}.title`, description: `flag.${id}.description` });

const groups = [
    {
        id: "orchestration",
        title: "group.orchestration.title",
        flags: [
            flag("agent_roster"),
            flag("task_scheduler"),
            flag("completion_review"),
            flag("task-graph"),
            flag("orchestration_keyword"),
            flag("model_fallback"),
            flag("presets"),
            flag("council"),
            flag("setup_command"),
            flag("spec_command"),
        ],
    },
    {
        id: "verification",
        title: "group.verification.title",
        flags: [
            flag("verify_command"),
            flag("health_check"),
            flag("diagnostics"),
            flag("test_loop"),
            flag("budget_guard"),
        ],
    },
    {
        id: "prompt",
        title: "group.prompt.title",
        flags: [
            flag("prompt_trim"),
            flag("prompt_spotlight"),
            flag("hash_anchors"),
            flag("read_dedup"),
        ],
    },
    {
        id: "workspace",
        title: "group.workspace.title",
        flags: [
            flag("agent_workspaces"),
            flag("integration_review"),
            flag("shell_readonly"),
            flag("session_rewind"),
            flag("todo"),
        ],
    },
    {
        id: "tools",
        title: "group.tools.title",
        flags: [
            flag("lsp_tool"),
            flag("lsp_after_edit"),
            flag("ast_tool"),
            flag("native_tool_updates"),
        ],
    },
];

module.exports = { groups };
