// Task graph view shared by the `/task-graph` dialog and the Settings › Task graph page. Every
// field comes from the normalized snapshot graph; missing optional sections are omitted, optional
// RPC failures leave the tasks and session visible, task links can be edited or removed through
// the tasklinks RPC with inline loading, validation and error states, jj task actions run through
// the host Process capability with confirmations and errors, and completed Goal / TaskRun runs
// offer a `/commit` suggestion when the working copy is dirty.

const ui = require("@opencode/ui");
const data = require("./data");

const view = {};

const TITLE = Object.freeze({
    size: 13,
    weight: "semibold",
    lineHeight: 16,
    color: "text-strong",
    wrap: true,
});

const BODY = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 18,
    color: "text-base",
    wrap: true,
});

const STRONG = Object.freeze({
    size: 13,
    weight: "semibold",
    lineHeight: 18,
    color: "text-strong",
    wrap: true,
});

const SMALL = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-weak",
    wrap: true,
});

const MUTED = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 18,
    color: "text-weak",
    wrap: true,
});

const LABEL = Object.freeze({
    size: 12,
    weight: "medium",
    lineHeight: 16,
    color: "text-weak",
    wrap: true,
});

const MONO = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-chrome",
    mono: true,
    wrap: true,
    selectable: true,
});

const ID_STYLE = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-weak",
    mono: true,
    wrap: true,
    selectable: true,
});

const CARD = Object.freeze({
    w: "full",
    gap: 10,
    pad: 12,
    radius: 8,
    fill: "surface-1",
    border: "border-base",
    borderWidth: 0.5,
});

const TASK_CARD = Object.freeze({
    w: "full",
    gap: 6,
    pad: 10,
    radius: 8,
    fill: "bg-base",
    border: "border-base",
    borderWidth: 0.5,
});

const LINK_EDITOR = Object.freeze({
    w: "full",
    gap: 8,
    pad: 10,
    radius: 6,
    fill: "surface-2",
    border: "border-base",
    borderWidth: 0.5,
});

const LINK_ERROR = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "status-danger",
    wrap: true,
});

function bodyText(content, key) {
    return ui.text(content, BODY, { key });
}

function mutedText(content, key) {
    return ui.text(content, MUTED, { key });
}

function statusColor(status) {
    if (status === "done") return "status-success";
    if (status === "running") return "status-info";
    if (status === "waiting" || status === "stalled") return "status-warning";
    if (status === "blocked" || status === "failed") return "status-danger";
    if (status === "ready") return "text-base";
    return "text-muted";
}

function goalColor(status) {
    if (status === "complete") return "status-success";
    if (status === "paused") return "status-warning";
    return "status-info";
}

function sessionStatusColor(status) {
    if (status === "busy") return "status-info";
    if (status === "waiting-permission" || status === "waiting-question") return "status-warning";
    if (status === "error") return "status-danger";
    return "text-muted";
}

function verificationColor(status) {
    if (status === "passed") return "status-success";
    if (status === "failed") return "status-danger";
    if (status === "pending") return "status-warning";
    return "text-muted";
}

function workspaceColor(status) {
    if (status === "integrated" || status === "verified") return "status-success";
    if (status === "conflict" || status === "failed") return "status-danger";
    if (status === "active" || status === "ready" || status === "creating") return "status-info";
    return "text-muted";
}

function card(key, title, description, children) {
    const header = [ui.text(title, TITLE, { key: `${key}-title`, role: "heading" })];
    if (description) header.push(ui.text(description, SMALL, { key: `${key}-description` }));
    return ui.frame(
        { ...CARD, key },
        [ui.col({ key: `${key}-header`, w: "full", gap: 2 }, header), ...children.filter(Boolean)]
    );
}

function detailRow(key, label, value, options) {
    if (value === null || value === undefined || value === "") return null;
    const opts = options || {};
    const style = opts.mono ? MONO : BODY;
    const props = { key: `${key}-value`, grow: 1, minW: 0 };
    if (opts.color) props.color = opts.color;
    return ui.row({ key, w: "full", gap: 8, align: "start" }, [
        ui.text(label, LABEL, { key: `${key}-label`, w: 110, shrink: false }),
        ui.text(String(value), style, props),
    ]);
}

function fieldSection(key, title, rows) {
    const entries = rows.filter((row) => row && row.value !== null && row.value !== undefined && row.value !== "");
    if (entries.length === 0) return null;
    const children = [ui.text(title, LABEL, { key: `${key}-title`, role: "heading" })];
    for (let index = 0; index < entries.length; index++) {
        const row = entries[index];
        const node = detailRow(`${key}-${row.id || index}-${index}`, row.label, row.value, {
            mono: row.mono,
            color: row.color,
        });
        if (node) children.push(node);
    }
    return ui.col({ key, w: "full", gap: 4 }, children);
}

function messagePanel(I18n, key, title, description, actionLabel, onAction) {
    const children = [
        ui.col({ key: `${key}-copy`, w: "full", gap: 4 }, [
            ui.text(title, {
                key: `${key}-title`,
                size: 13,
                weight: "semibold",
                lineHeight: 18,
                color: "text-strong",
                wrap: true,
                role: "heading",
            }),
            ui.text(description, {
                key: `${key}-description`,
                size: 12,
                weight: "regular",
                lineHeight: 18,
                color: "text-weak",
                wrap: true,
            }),
        ]),
    ];
    if (actionLabel && onAction) {
        children.push(
            ui.row({ key: `${key}-actions`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.button({
                    key: `${key}-action`,
                    text: actionLabel,
                    variant: "neutral",
                    size: "normal",
                    onPress: onAction,
                }),
            ])
        );
    }
    return ui.frame({ ...CARD, key, pad: 16 }, children);
}

function loadingPanel(I18n, key) {
    return ui.frame({ ...CARD, key, pad: 16 }, [
        ui.row({ key: `${key}-row`, w: "full", gap: 8, align: "center", justify: "center", wrap: true }, [
            ui.loader({ key: `${key}-spinner`, size: 18 }),
            ui.text(I18n.T("loading"), MUTED, { key: `${key}-label` }),
        ]),
    ]);
}

function errorCopy(I18n, reason) {
    if (reason === "invalid") {
        return { title: I18n.T("error.invalid.title"), description: I18n.T("error.invalid.description") };
    }
    if (reason === "offline") {
        return { title: I18n.T("offline.title"), description: I18n.T("offline.description") };
    }
    return { title: I18n.T("error.title"), description: I18n.T("error.description") };
}

function errorPanel(I18n, key, reason, callbacks) {
    const copy = errorCopy(I18n, reason);
    return messagePanel(I18n, key, copy.title, copy.description, I18n.T("retry"), callbacks.onRetry);
}

function sessionLabel(session) {
    const title = typeof session.title === "string" ? session.title : "";
    const id = typeof session.id === "string" ? session.id : "";
    if (title && title !== id) return `${title} (${id})`;
    return title || id || "?";
}

function sessionStatus(session) {
    if (typeof session.status === "string" && session.status !== "") return session.status;
    return session.busy === true ? "busy" : "idle";
}

function sessionCard(I18n, state, callbacks) {
    const selected = state.selected;
    const header = [
        ui.text(I18n.T("session.cardTitle"), TITLE, { key: "task-graph-session-title", role: "heading" }),
        ui.spacer({ key: "task-graph-session-spacer", grow: 1 }),
    ];
    if (state.loading) {
        header.push(ui.text(I18n.T("refreshing"), MUTED, { key: "task-graph-refreshing" }));
    }
    header.push(
        ui.button({
            key: "task-graph-refresh",
            text: I18n.T("refresh"),
            variant: "ghost",
            size: "small",
            loading: state.loading,
            disabled: state.loading || selected === null || selected === undefined,
            onPress: callbacks.onRefresh,
        })
    );
    const children = [
        ui.row({ key: "task-graph-session-header", w: "full", gap: 8, align: "center", wrap: true }, header),
        ui.select({
            key: "task-graph-session-select",
            label: I18n.T("session.select"),
            value: state.selectedKey || "",
            placeholder: I18n.T("session.placeholder"),
            options: state.sessions.map((item) => ({ value: item.key, label: sessionLabel(item.session) })),
            disabled: state.sessions.length === 0,
            w: "full",
            onChange: (event) => {
                if (event && typeof event === "object" && typeof event.value === "string") {
                    callbacks.onSelect(event.value);
                }
            },
        }),
    ];
    if (selected) {
        const status = sessionStatus(selected);
        const rows = [
            { id: "title", label: I18n.T("field.title"), value: selected.title || I18n.T("none") },
            { id: "id", label: I18n.T("field.id"), value: selected.id, mono: true },
            { id: "directory", label: I18n.T("field.directory"), value: selected.directory || I18n.T("none"), mono: true },
            {
                id: "status",
                label: I18n.T("field.status"),
                value: I18n.T(`session.status.${status}`),
                color: sessionStatusColor(status),
            },
        ];
        for (const row of rows) {
            const node = detailRow(`task-graph-session-${row.id}`, row.label, row.value, {
                mono: row.mono,
                color: row.color,
            });
            if (node) children.push(node);
        }
    } else {
        children.push(mutedText(I18n.T("session.noSessions.title"), "task-graph-session-none"));
    }
    return ui.frame({ ...CARD, key: "task-graph-session" }, children);
}

function reasonText(I18n, spec) {
    if (!spec) return null;
    if (spec.kind === "text") return spec.text;
    if (spec.kind === "key") return I18n.T(spec.key, spec.params || {});
    return null;
}

function goalCard(I18n, snapshot, callbacks) {
    const goal = snapshot.graph.goal;
    const taskRun = snapshot.graph.taskRun;
    const children = [];
    const rows = [];
    if (goal) {
        rows.push({ id: "objective", label: I18n.T("field.objective"), value: goal.objective });
        rows.push({
            id: "status",
            label: I18n.T("field.status"),
            value: I18n.T(`goal.status.${goal.status}`),
            color: goalColor(goal.status),
        });
        rows.push({
            id: "rounds",
            label: I18n.T("field.rounds"),
            value: I18n.T("goal.rounds", {
                round: I18n.Number(goal.rounds),
                max: I18n.Number(goal.maxRounds),
            }),
        });
        if (goal.reason) rows.push({ id: "reason", label: I18n.T("field.reason"), value: goal.reason });
        if (goal.stalls !== null && goal.stalls !== undefined) {
            rows.push({ id: "stalls", label: I18n.T("field.stalls"), value: I18n.Number(goal.stalls) });
        }
    } else if (taskRun) {
        rows.push({ id: "objective", label: I18n.T("field.objective"), value: taskRun.objective });
        rows.push({
            id: "source",
            label: I18n.T("field.source"),
            value: I18n.T(`taskrun.source.${taskRun.source}`),
        });
        rows.push({
            id: "status",
            label: I18n.T("field.status"),
            value: I18n.T(`goal.status.${taskRun.status}`),
            color: goalColor(taskRun.status),
        });
        if (taskRun.reason) rows.push({ id: "reason", label: I18n.T("field.reason"), value: taskRun.reason });
    } else {
        children.push(mutedText(I18n.T("goal.none"), "task-graph-goal-none"));
    }
    for (const row of rows) {
        const node = detailRow(`task-graph-goal-${row.id}`, row.label, row.value, { color: row.color });
        if (node) children.push(node);
    }
    const integration = snapshot.graph.integration;
    if (integration) {
        const integrationRows = [
            {
                id: "status",
                label: I18n.T("field.integration"),
                value: I18n.T(`verification.status.${integration.status}`),
                color: verificationColor(integration.status),
            },
        ];
        if (integration.attempts !== undefined && integration.attempts !== null) {
            integrationRows.push({
                id: "attempts",
                label: I18n.T("field.attempts"),
                value: I18n.Number(integration.attempts),
            });
        }
        if (integration.detail) {
            integrationRows.push({ id: "detail", label: I18n.T("field.detail"), value: integration.detail });
        }
        children.push(ui.divider({ key: "task-graph-goal-integration-divider" }));
        for (const row of integrationRows) {
            const node = detailRow(`task-graph-goal-integration-${row.id}`, row.label, row.value, {
                color: row.color,
            });
            if (node) children.push(node);
        }
    }
    if (snapshot.commitSuggestion) {
        const suggestionKey =
            snapshot.commitSuggestion === "goal" ? "commitSuggestion.goal" : "commitSuggestion.taskRun";
        children.push(
            ui.row(
                {
                    key: "task-graph-commit-suggestion-row",
                    w: "full",
                    gap: 8,
                    align: "center",
                    wrap: true,
                },
                [
                    ui.button({
                        key: "task-graph-commit-suggestion",
                        text: I18n.T(suggestionKey),
                        variant: "contrast",
                        size: "normal",
                        onPress: callbacks.onCommitSuggestion,
                    }),
                    ui.text(I18n.T("commitSuggestion.body"), MUTED, {
                        key: "task-graph-commit-suggestion-body",
                        grow: 1,
                        minW: 0,
                    }),
                ]
            )
        );
    }
    return card(
        "task-graph-goal",
        !goal && taskRun ? I18n.T("taskrun.cardTitle") : I18n.T("goal.cardTitle"),
        null,
        children
    );
}

function summaryText(I18n, counts) {
    const parts = [];
    if (counts.total > 0) {
        parts.push(I18n.T("summary.done", { done: I18n.Number(counts.done), total: I18n.Number(counts.total) }));
    } else {
        parts.push(I18n.T("summary.noTasks"));
    }
    for (const [key, value] of [
        ["summary.running", counts.running],
        ["summary.waiting", counts.waiting],
        ["summary.blocked", counts.blocked],
        ["summary.stalled", counts.stalled],
        ["summary.pending", counts.pending],
        ["summary.skipped", counts.skipped],
        ["summary.cancelled", counts.cancelled],
    ]) {
        if (value > 0) parts.push(I18n.T(key, { count: I18n.Number(value) }));
    }
    return parts.join(" · ");
}

function overviewCard(I18n, snapshot) {
    const graph = snapshot.graph;
    const children = [];
    const unavailable = snapshot.unavailable || {};
    if (unavailable.goal || unavailable.taskRun || unavailable.scheduler || unavailable.links) {
        children.push(mutedText(I18n.T("optional.unavailable"), "task-graph-optional-unavailable"));
    }
    children.push(bodyText(summaryText(I18n, graph.counts), "task-graph-summary"));
    children.push(
        mutedText(
            I18n.T("counts.summary", {
                total: I18n.Number(graph.counts.total),
                done: I18n.Number(graph.counts.done),
                running: I18n.Number(graph.counts.running),
                waiting: I18n.Number(graph.counts.waiting),
                blocked: I18n.Number(graph.counts.blocked),
                stalled: I18n.Number(graph.counts.stalled),
                pending: I18n.Number(graph.counts.pending),
                cancelled: I18n.Number(graph.counts.cancelled),
                skipped: I18n.Number(graph.counts.skipped),
            }),
            "task-graph-counts"
        )
    );
    if (graph.current) {
        const current = detailRow(
            "task-graph-current",
            I18n.T("overview.current"),
            `${graph.current.title} (${graph.current.id}) · ${I18n.T(data.statusLabelKey(graph.current.status))}`,
            { color: statusColor(graph.current.status) }
        );
        if (current) children.push(current);
    } else {
        children.push(
            mutedText(`${I18n.T("overview.current")}: ${I18n.T("overview.currentNone")}`, "task-graph-current-none")
        );
    }
    return card("task-graph-overview", I18n.T("overview.title"), null, children);
}

function conflictSummary(I18n, files) {
    if (!Array.isArray(files) || files.length === 0) return null;
    const shown = files.slice(0, 3).join(", ");
    if (files.length <= 3) return shown;
    return `${shown} ${I18n.T("workspace.moreFiles", { count: I18n.Number(files.length - 3) })}`;
}

function workspaceIntegration(I18n, task) {
    const workspace = task.taskWorkspace;
    if (!workspace) return null;
    if (workspace.integratedAt !== undefined || workspace.state === "integrated") {
        return I18n.T("workspace.integrated");
    }
    if (workspace.state === "verified" || task.integrationPending) {
        return I18n.T(task.merge === "auto" ? "workspace.pendingAuto" : "workspace.pendingManual");
    }
    return null;
}

function linkField(I18n, key, labelKey, placeholderKey, editor, disabled, invalid) {
    return ui.col({ key, w: "full", gap: 4 }, [
        ui.text(I18n.T(labelKey), LABEL, { key: `${key}-label` }),
        ui.field({
            key: `${key}-field`,
            editor,
            label: I18n.T(labelKey),
            placeholder: I18n.T(placeholderKey),
            w: "full",
            dir: "ltr",
            mono: true,
            disabled,
            invalid,
        }),
    ]);
}

function linkEditorGroup(I18n, state, task, base, callbacks) {
    const edit = state.linkEdit;
    const busy = edit.phase === "saving" || edit.phase === "removing";
    const fields = [
        ["bookmark", "links.edit.field.bookmark", "links.edit.placeholder.bookmark", state.linkEditors.bookmark],
        ["change", "links.edit.field.change", "links.edit.placeholder.change", state.linkEditors.change],
        ["workspace", "links.edit.field.workspace", "links.edit.placeholder.workspace", state.linkEditors.workspace],
        ["session", "links.edit.field.session", "links.edit.placeholder.session", state.linkEditors.session],
    ];
    const requiredError =
        edit.phase === "editing" &&
        edit.error &&
        edit.error.kind === "key" &&
        edit.error.key === "links.edit.error.required";
    const children = [
        ui.text(I18n.T("links.edit.title"), STRONG, {
            key: `${base}-links-edit-title`,
            role: "heading",
        }),
        ui.text(I18n.T("links.edit.description"), MUTED, { key: `${base}-links-edit-description` }),
    ];
    if (busy) {
        children.push(
            ui.row({ key: `${base}-links-edit-loading`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.loader({ key: `${base}-links-edit-spinner`, size: 16 }),
                ui.text(
                    I18n.T(edit.phase === "saving" ? "links.edit.saving" : "links.edit.removing"),
                    MUTED,
                    { key: `${base}-links-edit-loading-text`, role: "status" }
                ),
            ])
        );
    }
    if (edit.phase === "editing" && edit.error) {
        const text =
            edit.error.kind === "key"
                ? I18n.T(edit.error.key)
                : edit.error.text || I18n.T("links.edit.error.request");
        children.push(
            ui.text(text, LINK_ERROR, { key: `${base}-links-edit-error`, role: "alert" })
        );
    }
    children.push(
        ui.col(
            { key: `${base}-links-edit-fields`, w: "full", gap: 8 },
            fields.map(([key, labelKey, placeholderKey, editor]) =>
                linkField(
                    I18n,
                    `${base}-links-edit-${key}`,
                    labelKey,
                    placeholderKey,
                    editor,
                    busy,
                    requiredError === true
                )
            )
        )
    );
    const actions = [
        ui.button({
            key: `${base}-links-edit-save`,
            text: I18n.T("links.edit.save"),
            variant: "primary",
            size: "normal",
            loading: edit.phase === "saving",
            disabled: busy,
            onPress: () => callbacks.onSaveLink(task.id),
        }),
        ui.button({
            key: `${base}-links-edit-cancel`,
            text: I18n.T("links.edit.cancel"),
            variant: "neutral",
            size: "normal",
            disabled: busy,
            onPress: () => callbacks.onCancelLinkEdit(),
        }),
    ];
    if (task.link && task.link.updatedAt !== null && task.link.updatedAt !== undefined) {
        actions.push(
            ui.button({
                key: `${base}-links-edit-remove`,
                text: I18n.T("links.edit.remove"),
                variant: "danger",
                size: "normal",
                loading: edit.phase === "removing",
                disabled: busy,
                onPress: () => callbacks.onRemoveLink(task.id),
            })
        );
    }
    children.push(
        ui.row({ key: `${base}-links-edit-actions`, w: "full", gap: 8, align: "center", wrap: true }, actions)
    );
    return ui.frame({ ...LINK_EDITOR, key: `${base}-links-edit` }, children);
}

function linksSection(I18n, state, task, base, callbacks) {
    const linkRows = [];
    if (task.link) {
        if (task.link.bookmark) {
            linkRows.push({ id: "bookmark", label: I18n.T("link.bookmark"), value: task.link.bookmark, mono: true });
        }
        if (task.link.change) {
            linkRows.push({ id: "change", label: I18n.T("link.change"), value: task.link.change, mono: true });
        }
        if (task.link.workspace) {
            linkRows.push({ id: "workspace", label: I18n.T("link.workspace"), value: task.link.workspace, mono: true });
        }
        if (task.link.sessionID) {
            linkRows.push({ id: "session", label: I18n.T("link.session"), value: task.link.sessionID, mono: true });
        }
    }
    const children = [
        ui.text(I18n.T("links.title"), LABEL, { key: `${base}-links-title`, role: "heading" }),
    ];
    if (linkRows.length === 0) {
        children.push(mutedText(I18n.T("links.edit.empty"), `${base}-links-empty`));
    } else {
        for (let index = 0; index < linkRows.length; index++) {
            const row = linkRows[index];
            const node = detailRow(`${base}-links-${row.id}-${index}`, row.label, row.value, { mono: row.mono });
            if (node) children.push(node);
        }
    }
    const editing =
        state.linkEdit &&
        state.linkEdit.phase !== "closed" &&
        state.linkEdit.taskID === task.id &&
        state.linkEdit.sessionKey === state.selectedKey;
    if (editing) {
        children.push(linkEditorGroup(I18n, state, task, base, callbacks));
    } else {
        children.push(
            ui.row({ key: `${base}-links-actions`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.button({
                    key: `${base}-links-edit-button`,
                    text: I18n.T("links.edit.button"),
                    variant: "neutral",
                    size: "small",
                    disabled: !state.selected,
                    onPress: () => callbacks.onEditLink(task.id),
                }),
            ])
        );
    }
    return ui.col({ key: `${base}-links`, w: "full", gap: 4 }, children);
}

function taskRef(task) {
    const link = task.link || {};
    return link.change || link.bookmark || task.change || task.bookmark || "";
}

function jjActionsSection(I18n, state, task, base, callbacks) {
    const snapshot = state.snapshot;
    const vcs = snapshot && snapshot.vcs;
    if (!vcs || vcs.kind !== "jj") return null;
    const ref = taskRef(task);
    const action =
        state.taskAction &&
        state.taskAction.phase !== "idle" &&
        state.taskAction.sessionKey === state.selectedKey &&
        state.taskAction.taskID === task.id
            ? state.taskAction
            : null;
    const busy = Boolean(
        state.taskAction &&
            state.taskAction.phase === "running" &&
            state.taskAction.sessionKey === state.selectedKey
    );
    const children = [
        ui.text(I18n.T("actions.title"), LABEL, { key: `${base}-actions-title`, role: "heading" }),
    ];
    if (action && action.phase === "running") {
        children.push(
            ui.row({ key: `${base}-actions-running`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.loader({ key: `${base}-actions-spinner`, size: 16 }),
                ui.text(
                    I18n.T(action.action === "ancestry" ? "actions.ancestry.checking" : "actions.running"),
                    MUTED,
                    { key: `${base}-actions-running-text`, role: "status" }
                ),
            ])
        );
    }
    if (action && action.phase === "failed" && action.message) {
        children.push(
            ui.text(action.message, LINK_ERROR, {
                key: `${base}-actions-error`,
                role: "alert",
            })
        );
    }
    const buttons = [
        ui.button({
            key: `${base}-actions-new`,
            text: I18n.T("actions.newChange"),
            variant: "contrast",
            size: "small",
            disabled: busy,
            onPress: () => callbacks.onNewChange(task.id),
        }),
    ];
    if (ref !== "") {
        buttons.push(
            ui.button({
                key: `${base}-actions-describe`,
                text: I18n.T("actions.describe"),
                variant: "neutral",
                size: "small",
                disabled: busy,
                onPress: () => callbacks.onDescribeTask(task.id),
            }),
            ui.button({
                key: `${base}-actions-bookmark`,
                text: I18n.T("actions.bookmark"),
                variant: "neutral",
                size: "small",
                disabled: busy,
                onPress: () => callbacks.onBookmarkTask(task.id),
            }),
            ui.button({
                key: `${base}-actions-squash`,
                text: I18n.T("actions.squash"),
                variant: "neutral",
                size: "small",
                disabled: busy,
                onPress: () => callbacks.onSquashTask(task.id),
            }),
            ui.button({
                key: `${base}-actions-abandon`,
                text: I18n.T("actions.abandon"),
                variant: "danger",
                size: "small",
                disabled: busy,
                onPress: () => callbacks.onAbandonTask(task.id),
            }),
            ui.button({
                key: `${base}-actions-ancestry`,
                text: I18n.T("actions.ancestry"),
                variant: "neutral",
                size: "small",
                disabled: busy,
                onPress: () => callbacks.onCheckAncestry(task.id),
            })
        );
    }
    children.push(
        ui.row({ key: `${base}-actions-buttons`, w: "full", gap: 8, align: "center", wrap: true }, buttons)
    );
    const checked =
        state.ancestry &&
        state.ancestry.phase === "ready" &&
        state.ancestry.sessionKey === state.selectedKey &&
        state.ancestry.taskID === task.id
            ? state.ancestry
            : null;
    if (checked) {
        const entries = Object.keys(checked.results)
            .sort()
            .map(
                (id) =>
                    `${id}: ${I18n.T(checked.results[id] ? "actions.ancestry.ancestor" : "actions.ancestry.notAncestor")}`
            );
        if (entries.length > 0) {
            children.push(
                detailRow(
                    `${base}-actions-ancestry-result`,
                    I18n.T("actions.ancestry.label"),
                    entries.join(" · ")
                )
            );
        }
    }
    return ui.col({ key: `${base}-actions`, w: "full", gap: 4 }, children);
}

function taskCard(I18n, state, graph, task, index) {
    const base = `task-graph-task-${index}`;
    const color = statusColor(task.status);
    const children = [
        ui.row({ key: `${base}-head`, w: "full", gap: 8, align: "center", wrap: true }, [
            ui.text(data.statusMarker(task.status), MONO, {
                key: `${base}-marker`,
                color,
            }),
            ui.text(task.title, STRONG, { key: `${base}-title`, grow: 1, minW: 0 }),
            ui.text(I18n.T(data.statusLabelKey(task.status)), LABEL, { key: `${base}-status`, color }),
        ]),
        ui.text(I18n.T("tasks.id", { id: task.id }), ID_STYLE, { key: `${base}-id` }),
    ];
    const dependents = graph.dependents.get(task.id) || [];
    const relationRows = [
        {
            id: "depends",
            label: I18n.T("tasks.dependsOn"),
            value: task.dependsOn.length > 0 ? task.dependsOn.join(", ") : I18n.T("none"),
            mono: true,
        },
        {
            id: "dependents",
            label: I18n.T("tasks.dependents"),
            value: dependents.length > 0 ? dependents.join(", ") : I18n.T("none"),
            mono: true,
        },
    ];
    for (const row of relationRows) {
        const node = detailRow(`${base}-relation-${row.id}`, row.label, row.value, { mono: row.mono });
        if (node) children.push(node);
    }
    const reason = reasonText(I18n, task.reasonSpec);
    if (reason) {
        children.push(ui.text(`${I18n.T("field.reason")}: ${reason}`, BODY, { key: `${base}-reason` }));
    }

    const metadataRows = [];
    const addMeta = (id, labelKey, value, options) => {
        if (value === null || value === undefined || value === "") return;
        metadataRows.push({
            id,
            label: I18n.T(labelKey),
            value: String(value),
            mono: options && options.mono,
        });
    };
    if (task.agent !== null) addMeta("agent", "field.agent", task.agent);
    if (task.model !== null) addMeta("model", "field.model", task.model);
    if (task.modelReason !== null) addMeta("model-reason", "field.modelReason", task.modelReason);
    if (task.profile !== null) addMeta("profile", "field.profile", task.profile);
    if (task.tier !== null) addMeta("tier", "field.tier", I18n.T(`tier.${task.tier}`));
    if (task.verify !== null) addMeta("verify", "field.verify", I18n.T(`verify.${task.verify}`));
    if (task.priority !== null) addMeta("priority", "field.priority", I18n.T(`priority.${task.priority}`));
    if (task.isolation !== null) addMeta("isolation", "field.isolation", I18n.T(`isolation.${task.isolation}`));
    if (task.merge !== null) addMeta("merge", "field.merge", I18n.T(`merge.${task.merge}`));
    if (task.bookmark !== null) addMeta("bookmark", "field.bookmark", task.bookmark, { mono: true });
    if (task.change !== null) addMeta("change", "field.change", task.change, { mono: true });
    if (task.acceptance !== null) addMeta("acceptance", "field.acceptance", task.acceptance);
    if (task.paths.length > 0) addMeta("paths", "field.paths", task.paths.join(", "), { mono: true });
    const metadataNode = fieldSection(`${base}-metadata`, I18n.T("metadata.title"), metadataRows);
    if (metadataNode) children.push(metadataNode);

    children.push(linksSection(I18n, state, task, base, callbacks));
    const actionsNode = jjActionsSection(I18n, state, task, base, callbacks);
    if (actionsNode) children.push(actionsNode);

    if (task.schedulerPresent) {
        const schedulerRows = [];
        if (task.attempts !== null && task.attempts !== undefined) {
            schedulerRows.push({ id: "attempts", label: I18n.T("field.attempts"), value: I18n.Number(task.attempts) });
        }
        if (task.childSessionID) {
            schedulerRows.push({
                id: "child",
                label: I18n.T("field.childSession"),
                value: task.childSessionID,
                mono: true,
            });
        }
        if (task.startedAt !== null && task.startedAt !== undefined) {
            schedulerRows.push({
                id: "started",
                label: I18n.T("field.startedAt"),
                value: I18n.Date(task.startedAt, "dateTime"),
            });
        }
        if (task.deadlineAt !== null && task.deadlineAt !== undefined) {
            schedulerRows.push({
                id: "deadline",
                label: I18n.T("field.deadlineAt"),
                value: I18n.Date(task.deadlineAt, "dateTime"),
            });
        }
        if (task.resultAt !== null && task.resultAt !== undefined) {
            schedulerRows.push({
                id: "result-at",
                label: I18n.T("field.resultAt"),
                value: I18n.Date(task.resultAt, "dateTime"),
            });
        }
        if (task.verification) {
            schedulerRows.push({
                id: "verification",
                label: I18n.T("field.verification"),
                value: I18n.T(`verification.status.${task.verification.status}`),
                color: verificationColor(task.verification.status),
            });
            if (task.verification.detail) {
                schedulerRows.push({
                    id: "verification-detail",
                    label: I18n.T("field.detail"),
                    value: task.verification.detail,
                });
            }
        }
        if (task.result) {
            schedulerRows.push({ id: "result", label: I18n.T("field.result"), value: task.result });
        }
        if (task.lastFailure) {
            schedulerRows.push({
                id: "failure",
                label: I18n.T("field.failure"),
                value: `${I18n.T(`failure.kind.${task.lastFailure.kind}`)} — ${task.lastFailure.reason}`,
                color: "status-danger",
            });
        }
        const schedulerNode = fieldSection(`${base}-scheduler`, I18n.T("scheduler.title"), schedulerRows);
        if (schedulerNode) children.push(schedulerNode);
    }

    if (task.taskExecution) {
        const execution = task.taskExecution;
        const executionRows = [];
        if (execution.agent) {
            executionRows.push({ id: "agent", label: I18n.T("field.agent"), value: execution.agent });
        }
        if (execution.model) {
            executionRows.push({ id: "model", label: I18n.T("field.model"), value: execution.model });
        }
        if (execution.provider) {
            executionRows.push({ id: "provider", label: I18n.T("field.provider"), value: execution.provider });
        }
        if (execution.profile) {
            executionRows.push({ id: "profile", label: I18n.T("field.profile"), value: execution.profile });
        }
        if (execution.selection) {
            executionRows.push({
                id: "selection",
                label: I18n.T("field.selection"),
                value: I18n.T(`selection.${execution.selection}`),
            });
        }
        if (execution.modelReason) {
            executionRows.push({
                id: "model-reason",
                label: I18n.T("field.modelReason"),
                value: execution.modelReason,
            });
        }
        if (execution.fallbackFrom) {
            executionRows.push({
                id: "fallback-from",
                label: I18n.T("field.fallbackFrom"),
                value: execution.fallbackFrom,
            });
        }
        const executionNode = fieldSection(`${base}-execution`, I18n.T("field.execution"), executionRows);
        if (executionNode) children.push(executionNode);
    }

    if (task.taskWorkspace) {
        const workspace = task.taskWorkspace;
        const workspaceRows = [
            {
                id: "state",
                label: I18n.T("field.state"),
                value: `${I18n.T(`workspace.state.${workspace.state}`)} · ${I18n.T(`workspace.kind.${workspace.kind}`)}`,
                color: workspaceColor(workspace.state),
            },
        ];
        if (workspace.branch) {
            workspaceRows.push({ id: "branch", label: I18n.T("field.branch"), value: workspace.branch, mono: true });
        }
        if (workspace.bookmark) {
            workspaceRows.push({
                id: "bookmark",
                label: I18n.T("field.bookmark"),
                value: workspace.bookmark,
                mono: true,
            });
        }
        if (workspace.change) {
            workspaceRows.push({ id: "change", label: I18n.T("field.change"), value: workspace.change, mono: true });
        }
        workspaceRows.push({ id: "path", label: I18n.T("field.path"), value: workspace.path, mono: true });
        if (workspace.reason) {
            workspaceRows.push({
                id: "reason",
                label: I18n.T("field.reason"),
                value: workspace.reason,
                color: workspace.state === "conflict" || workspace.state === "failed" ? "status-danger" : "status-warning",
            });
        }
        const conflicts = conflictSummary(I18n, workspace.conflictFiles);
        if (conflicts) {
            workspaceRows.push({
                id: "conflicts",
                label: I18n.T("field.conflictFiles"),
                value: conflicts,
                mono: true,
            });
        }
        const integrationLabel = workspaceIntegration(I18n, task);
        if (integrationLabel) {
            workspaceRows.push({
                id: "integration",
                label: I18n.T("field.integration"),
                value: integrationLabel,
                color: workspaceColor(workspace.state),
            });
        }
        const workspaceNode = fieldSection(`${base}-workspace`, I18n.T("field.workspace"), workspaceRows);
        if (workspaceNode) children.push(workspaceNode);
    }

    return ui.frame({ ...TASK_CARD, key: base }, children.filter(Boolean));
}

function tasksSection(I18n, state, snapshot) {
    const graph = snapshot.graph;
    const children = [];
    if (graph.tasks.length === 0) {
        const emptyKey = !graph.goal && graph.taskRun ? "tasks.emptyTaskRun" : "tasks.empty";
        children.push(mutedText(I18n.T(emptyKey), "task-graph-tasks-empty"));
    } else {
        const layerCounts = new Map();
        for (const task of graph.tasks) {
            layerCounts.set(task.layer, (layerCounts.get(task.layer) || 0) + 1);
        }
        let lastLayer = null;
        for (let index = 0; index < graph.tasks.length; index++) {
            const task = graph.tasks[index];
            if (task.layer !== lastLayer) {
                lastLayer = task.layer;
                const title =
                    task.layer === 0
                        ? I18n.T("tasks.layer.ready")
                        : I18n.T("tasks.layer.depends", { n: I18n.Number(task.layer) });
                children.push(
                    ui.row(
                        {
                            key: `task-graph-layer-${task.layer}`,
                            w: "full",
                            gap: 8,
                            align: "center",
                            wrap: true,
                            pt: index === 0 ? 0 : 4,
                        },
                        [
                            ui.text(title, STRONG, {
                                key: `task-graph-layer-${task.layer}-title`,
                                role: "heading",
                            }),
                            ui.text(
                                I18n.T("tasks.count", { count: I18n.Number(layerCounts.get(task.layer) || 0) }),
                                MUTED,
                                { key: `task-graph-layer-${task.layer}-count` }
                            ),
                        ]
                    )
                );
            }
            children.push(taskCard(I18n, state, graph, task, index));
        }
    }
    return card("task-graph-tasks", I18n.T("tasks.title"), null, children);
}

view.body = function (I18n, state, callbacks) {
    const children = [sessionCard(I18n, state, callbacks)];
    if (!state.selected) {
        if (state.phase === "offline") {
            children.push(errorPanel(I18n, "task-graph-offline", "offline", callbacks));
        } else if (state.phase === "failed") {
            children.push(errorPanel(I18n, "task-graph-error", state.error, callbacks));
        } else if (state.phase === "loading" || state.phase === "idle") {
            children.push(loadingPanel(I18n, "task-graph-loading"));
        } else {
            children.push(
                messagePanel(
                    I18n,
                    "task-graph-no-session",
                    I18n.T("session.noSessions.title"),
                    I18n.T("session.noSessions.description"),
                    null,
                    null
                )
            );
        }
        return ui.col({ key: "task-graph-content", w: "full", gap: 14 }, children);
    }
    if (!state.snapshot) {
        if (state.phase === "offline") {
            children.push(errorPanel(I18n, "task-graph-offline", "offline", callbacks));
        } else if (state.phase === "failed") {
            children.push(errorPanel(I18n, "task-graph-error", state.error, callbacks));
        } else {
            children.push(loadingPanel(I18n, "task-graph-loading"));
        }
        return ui.col({ key: "task-graph-content", w: "full", gap: 14 }, children);
    }
    if (state.phase === "offline") {
        children.push(errorPanel(I18n, "task-graph-stale-offline", "offline", callbacks));
    } else if (state.phase === "failed") {
        children.push(errorPanel(I18n, "task-graph-stale-error", state.error, callbacks));
    }
    children.push(goalCard(I18n, state.snapshot, callbacks));
    children.push(overviewCard(I18n, state.snapshot));
    children.push(tasksSection(I18n, state, state.snapshot));
    return ui.col({ key: "task-graph-content", w: "full", gap: 14 }, children);
};

view.dialog = function (I18n, state, callbacks) {
    return ui.col({ key: "task-graph-dialog", w: "full", h: "full", gap: 0 }, [
        ui.dialogHeader({
            key: "task-graph-dialog-header",
            title: I18n.T("title"),
            description: I18n.T("description"),
            closeLabel: I18n.T("common.close"),
            wrapTitle: false,
        }),
        ui.col({ key: "task-graph-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16 }, [
            view.body(I18n, state, callbacks),
        ]),
    ]);
};

view.page = function (I18n, state, callbacks) {
    return ui.col({ key: "task-graph-page", w: "full", gap: 14, scrollY: true }, [
        view.body(I18n, state, callbacks),
    ]);
};

module.exports = view;
