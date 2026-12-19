// The orchestration view: the same compact state overview and tier editor for the
// `/orchestration` dialog and the Settings page. All state comes from the normalized snapshot;
// every missing field is skipped or shown as none/unresolved.

const ui = require("@opencode/ui");
const state = require("./state");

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

const MONO = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-chrome",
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

function bodyText(content, key) {
    return ui.text(content, BODY, { key });
}

function mutedText(content, key) {
    return ui.text(content, MUTED, { key });
}

function monoText(content, key) {
    return ui.text(content, MONO, { key });
}

function card(key, title, description, children) {
    const header = [ui.text(title, TITLE, { key: `${key}-title` })];
    if (description) {
        header.push(ui.text(description, SMALL, { key: `${key}-description` }));
    }
    return ui.frame(
        { ...CARD, key },
        [ui.col({ key: `${key}-header`, w: "full", gap: 2 }, header), ...children]
    );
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

function overviewCard(I18n, snapshot) {
    const session = snapshot.sessionModel;
    const model = session.model || I18n.T("unresolved");
    const children = [
        bodyText(
            `${I18n.T("sessionModel")}: ${model} · ${I18n.T("source")}: ${session.source}`,
            "orchestration-overview-session"
        ),
        bodyText(
            `${I18n.T("activePreset")}: ${snapshot.activePreset || I18n.T("none")}`,
            "orchestration-overview-preset"
        ),
    ];
    return card("orchestration-overview", I18n.T("overview.title"), null, children);
}

function tierSummary(I18n, snapshot, tier) {
    const entry = snapshot.tiers[tier] || {};
    const configured = entry.configured || I18n.T("none");
    const resolved = entry.resolved || I18n.T("unresolved");
    const source = entry.source || "unresolved";
    return `${I18n.T(`tier.${tier}`)} — ${I18n.T("configured")}: ${configured} · ${I18n.T("resolved")}: ${resolved} · ${I18n.T("source")}: ${source}`;
}

function applyStatusNode(I18n, applyState) {
    if (!applyState) {
        return null;
    }
    const success = applyState === "success";
    const key =
        applyState === "success"
            ? "apply.success"
            : applyState === "invalid"
              ? "apply.invalid"
              : applyState === "offline"
                ? "apply.offline"
                : "apply.failed";
    return ui.text(I18n.T(key), {
        key: "orchestration-apply-status",
        size: 12,
        weight: "medium",
        lineHeight: 18,
        color: success ? "status-success" : "status-danger",
        role: success ? "status" : "alert",
        wrap: true,
    });
}

function tiersCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const children = [];
    for (const tier of state.TIERS) {
        children.push(
            ui.text(tierSummary(I18n, snapshot, tier), BODY, { key: `tier-summary-${tier}` })
        );
    }
    children.push(ui.divider({ key: "tiers-divider" }));
    children.push(ui.text(I18n.T("tier.hint"), MUTED, { key: "tier-hint" }));
    const fieldsDisabled = data.applying || !data.canWrite;
    for (const tier of state.TIERS) {
        children.push(
            ui.field({
                key: `tier-field-${tier}`,
                editor: data.editors[tier],
                label: I18n.T(`tier.${tier}`),
                placeholder: I18n.T("tier.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                disabled: fieldsDisabled,
            })
        );
    }
    children.push(
        ui.row({ key: "tier-actions", w: "full", gap: 8, align: "center", wrap: true }, [
            ui.button({
                key: "tier-apply",
                text: I18n.T("apply"),
                variant: "primary",
                loading: data.applying,
                disabled: data.applying || !data.canWrite,
                onPress: callbacks.onApply,
            }),
            applyStatusNode(I18n, data.applyState),
        ])
    );
    return card("orchestration-tiers", I18n.T("tiers.title"), I18n.T("tiers.description"), children);
}

function agentsCard(I18n, snapshot) {
    const agents = snapshot.agents.slice().sort((left, right) => left.id.localeCompare(right.id));
    const children = [];
    if (agents.length === 0) {
        children.push(mutedText(I18n.T("agents.empty"), "agents-empty"));
    }
    for (let index = 0; index < agents.length; index++) {
        const agent = agents[index];
        if (index > 0) {
            children.push(ui.divider({ key: `agent-divider-${agent.id}-${index}` }));
        }
        const item = [];
        const header = [
            ui.text(agent.name, STRONG, { key: `agent-${agent.id}-name`, grow: 1 }),
        ];
        if (agent.mode) {
            header.push(
                ui.text(`${I18n.T("mode")}: ${agent.mode}`, SMALL, { key: `agent-${agent.id}-mode` })
            );
        }
        item.push(
            ui.row({ key: `agent-${agent.id}-head`, w: "full", gap: 8, align: "center", wrap: true }, header)
        );
        const preset = agent.preset ? ` · ${I18n.T("preset")}: ${agent.preset}` : "";
        item.push(
            bodyText(
                `${I18n.T("resolved")}: ${agent.resolved || I18n.T("unresolved")} · ${I18n.T("source")}: ${agent.source}${preset}`,
                `agent-${agent.id}-resolved`
            )
        );
        if (agent.explanation) {
            item.push(mutedText(`${I18n.T("explanation")}: ${agent.explanation}`, `agent-${agent.id}-explanation`));
        }
        const meta = [];
        if (agent.hardModel) {
            meta.push(`${I18n.T("hardModel")}: ${agent.hardModel}`);
        }
        if (agent.tier) {
            meta.push(`${I18n.T("tierLabel")}: ${agent.tier}`);
        }
        if (agent.models.length > 0) {
            meta.push(`${I18n.T("candidates")}: ${agent.models.join(", ")}`);
        }
        if (agent.selection) {
            meta.push(`${I18n.T("selection")}: ${agent.selection}`);
        }
        if (meta.length > 0) {
            item.push(mutedText(meta.join(" · "), `agent-${agent.id}-meta`));
        }
        children.push(ui.col({ key: `agent-${agent.id}`, w: "full", gap: 4 }, item));
    }
    return card("orchestration-agents", I18n.T("agents.title"), I18n.T("agents.description"), children);
}

function presetsCard(I18n, snapshot) {
    const children = [
        bodyText(
            `${I18n.T("activePreset")}: ${snapshot.activePreset || I18n.T("none")}`,
            "presets-active"
        ),
    ];
    if (snapshot.presets.length === 0) {
        children.push(mutedText(I18n.T("presets.empty"), "presets-empty"));
    }
    for (let index = 0; index < snapshot.presets.length; index++) {
        const preset = snapshot.presets[index];
        if (index > 0) {
            children.push(ui.divider({ key: `preset-divider-${preset.name}-${index}` }));
        }
        const header = [ui.text(preset.name, STRONG, { key: `preset-${preset.name}-name`, grow: 1 })];
        if (snapshot.activePreset === preset.name) {
            header.push(
                ui.text(I18n.T("presets.active"), {
                    key: `preset-${preset.name}-active`,
                    size: 11,
                    weight: "medium",
                    lineHeight: 16,
                    color: "status-success",
                    wrap: true,
                })
            );
        }
        header.push(
            ui.text(I18n.T("presets.choices", { count: preset.choices.length }), MUTED, {
                key: `preset-${preset.name}-count`,
            })
        );
        children.push(ui.row({ key: `preset-${preset.name}-head`, w: "full", gap: 8, align: "center", wrap: true }, header));
        if (preset.choices.length > 0) {
            const choices = preset.choices.map((choice) => {
                const target = choice.model || (choice.tier ? `@${choice.tier}` : I18n.T("inherit"));
                return `${choice.agent}: ${target}`;
            });
            children.push(mutedText(choices.join(" · "), `preset-${preset.name}-choices`));
        }
    }
    return card("orchestration-presets", I18n.T("presets.title"), I18n.T("presets.description"), children);
}

function councilCard(I18n, snapshot) {
    const children = [];
    if (snapshot.council) {
        const models =
            snapshot.council.models.length > 0
                ? snapshot.council.models.join(", ")
                : I18n.T("none");
        children.push(bodyText(`${I18n.T("council.models")}: ${models}`, "council-models"));
        children.push(
            bodyText(
                `${I18n.T("council.synthesizer")}: ${snapshot.council.synthesizer || I18n.T("none")}`,
                "council-synthesizer"
            )
        );
    } else {
        children.push(mutedText(`${I18n.T("council.title")}: ${I18n.T("notConfigured")}`, "council-none"));
    }
    children.push(ui.divider({ key: "council-divider" }));
    children.push(
        bodyText(
            `${I18n.T("fallback.title")}: ${
                snapshot.fallback.length > 0 ? snapshot.fallback.join(" → ") : I18n.T("fallback.none")
            }`,
            "fallback-chain"
        )
    );
    return card("orchestration-council", I18n.T("council.title"), null, children);
}

function tasksCard(I18n, snapshot) {
    const children = [];
    if (snapshot.tasks.length === 0) {
        children.push(mutedText(I18n.T("tasks.empty"), "tasks-empty"));
    }
    for (let index = 0; index < snapshot.tasks.length; index++) {
        const task = snapshot.tasks[index];
        if (index > 0) {
            children.push(ui.divider({ key: `task-divider-${task.name}-${index}` }));
        }
        const parts = [`${I18n.T("source")}: ${task.source}`];
        if (task.agent) {
            parts.push(`${I18n.T("task.agent")}: ${task.agent}`);
        }
        if (task.tier) {
            parts.push(`${I18n.T("task.tier")}: @${task.tier}`);
        }
        if (task.model) {
            parts.push(`${I18n.T("task.model")}: ${task.model}`);
        }
        if (task.verify) {
            parts.push(`${I18n.T("task.verify")}: ${task.verify}`);
        }
        if (task.rank !== null) {
            parts.push(`${I18n.T("task.rank")}: ${task.rank}`);
        }
        children.push(
            ui.col({ key: `task-${task.name}`, w: "full", gap: 2 }, [
                ui.text(task.name, STRONG, { key: `task-${task.name}-name` }),
                mutedText(parts.join(" · "), `task-${task.name}-meta`),
            ])
        );
    }

    children.push(ui.divider({ key: "scheduler-divider" }));
    const scheduler = snapshot.scheduler;
    const summary = [];
    if (scheduler.max_concurrent !== null) {
        summary.push(`${I18n.T("scheduler.maxConcurrent")}: ${scheduler.max_concurrent}`);
    }
    if (scheduler.max_per_provider !== null) {
        summary.push(`${I18n.T("scheduler.maxPerProvider")}: ${scheduler.max_per_provider}`);
    }
    if (scheduler.task_timeout_minutes !== null) {
        summary.push(`${I18n.T("scheduler.timeout")}: ${scheduler.task_timeout_minutes}`);
    }
    if (scheduler.max_attempts !== null) {
        summary.push(`${I18n.T("scheduler.maxAttempts")}: ${scheduler.max_attempts}`);
    }
    if (scheduler.verification) {
        summary.push(`${I18n.T("scheduler.verification")}: ${scheduler.verification}`);
    }
    if (scheduler.max_parallel_verifications !== null) {
        summary.push(`${I18n.T("scheduler.maxParallelVerifications")}: ${scheduler.max_parallel_verifications}`);
    }
    if (summary.length > 0) {
        children.push(bodyText(`${I18n.T("scheduler.title")}: ${summary.join(" · ")}`, "scheduler-summary"));
    }
    const workspace = [];
    if (scheduler.isolation) {
        workspace.push(`${I18n.T("scheduler.isolation")}: ${scheduler.isolation}`);
    }
    if (scheduler.allow_parallel_without_paths !== null) {
        workspace.push(
            `${I18n.T("scheduler.allowParallelWithoutPaths")}: ${
                scheduler.allow_parallel_without_paths ? I18n.T("yes") : I18n.T("no")
            }`
        );
    }
    if (scheduler.workspace_root) {
        workspace.push(`${I18n.T("scheduler.workspaceRoot")}: ${scheduler.workspace_root}`);
    }
    if (scheduler.workspace_ttl_minutes !== null) {
        workspace.push(`${I18n.T("scheduler.workspaceTtl")}: ${scheduler.workspace_ttl_minutes}`);
    }
    if (scheduler.workspace_setup.length > 0) {
        workspace.push(`${I18n.T("scheduler.workspaceSetup")}: ${scheduler.workspace_setup.join(", ")}`);
    }
    if (scheduler.keep_failed_workspaces !== null) {
        workspace.push(
            `${I18n.T("scheduler.keepFailed")}: ${
                scheduler.keep_failed_workspaces ? I18n.T("yes") : I18n.T("no")
            }`
        );
    }
    if (scheduler.max_cost_per_task !== null) {
        workspace.push(`${I18n.T("scheduler.maxCost")}: ${scheduler.max_cost_per_task}`);
    }
    if (scheduler.max_tokens_per_task !== null) {
        workspace.push(`${I18n.T("scheduler.maxTokens")}: ${scheduler.max_tokens_per_task}`);
    }
    if (workspace.length > 0) {
        children.push(mutedText(`${I18n.T("scheduler.workspace")}: ${workspace.join(" · ")}`, "scheduler-workspace"));
    }
    return card("orchestration-tasks", I18n.T("tasks.title"), I18n.T("tasks.description"), children);
}

function flagsCard(I18n, snapshot) {
    const keys = Object.keys(snapshot.flags).sort();
    const enabled = keys.filter((key) => snapshot.flags[key]);
    const children = [
        mutedText(I18n.T("flags.summary", { enabled: enabled.length, total: keys.length }), "flags-summary"),
    ];
    if (enabled.length > 0) {
        children.push(monoText(enabled.join(", "), "flags-enabled"));
    } else {
        children.push(mutedText(I18n.T("flags.none"), "flags-none"));
    }
    return card("orchestration-flags", I18n.T("flags.title"), null, children);
}

function configCard(I18n, snapshot) {
    const children = [];
    if (snapshot.configPaths.length === 0) {
        children.push(mutedText(I18n.T("config.empty"), "config-empty"));
    }
    for (let index = 0; index < snapshot.configPaths.length; index++) {
        children.push(monoText(snapshot.configPaths[index], `config-path-${index}`));
    }
    return card("orchestration-config", I18n.T("config.title"), null, children);
}

view.body = function (I18n, data, callbacks) {
    const snapshot = data.snapshot;
    if (snapshot === null) {
        let node;
        if (data.loading) {
            node = loadingPanel(I18n, "orchestration-loading");
        } else if (data.error === "offline") {
            node = messagePanel(
                I18n,
                "orchestration-offline",
                I18n.T("offline.title"),
                I18n.T("offline.description"),
                I18n.T("retry"),
                callbacks.onRetry
            );
        } else if (data.error === "request" || data.error === "invalid") {
            node = messagePanel(
                I18n,
                "orchestration-error",
                I18n.T("error.title"),
                I18n.T("error.description"),
                I18n.T("retry"),
                callbacks.onRetry
            );
        } else {
            node = loadingPanel(I18n, "orchestration-idle");
        }
        return ui.col({ key: "orchestration-state-body", w: "full", gap: 14 }, [node]);
    }

    const children = [];
    if (data.error !== null) {
        const offline = data.error === "offline";
        children.push(
            messagePanel(
                I18n,
                "orchestration-stale-error",
                I18n.T(offline ? "offline.title" : "error.title"),
                I18n.T(offline ? "offline.description" : "error.description"),
                I18n.T("retry"),
                callbacks.onRetry
            )
        );
    }
    const toolbar = [
        ui.button({
            key: "orchestration-refresh",
            text: I18n.T("refresh"),
            variant: "ghost",
            size: "small",
            loading: data.loading,
            onPress: callbacks.onRefresh,
        }),
    ];
    if (data.loading) {
        toolbar.push(ui.text(I18n.T("refreshing"), MUTED, { key: "orchestration-refreshing" }));
    }
    children.push(
        ui.row({ key: "orchestration-toolbar", w: "full", gap: 8, align: "center", wrap: true }, toolbar)
    );
    children.push(overviewCard(I18n, snapshot));
    children.push(tiersCard(I18n, data, callbacks));
    children.push(agentsCard(I18n, snapshot));
    children.push(presetsCard(I18n, snapshot));
    children.push(councilCard(I18n, snapshot));
    children.push(tasksCard(I18n, snapshot));
    children.push(flagsCard(I18n, snapshot));
    children.push(configCard(I18n, snapshot));
    return ui.col({ key: "orchestration-content", w: "full", gap: 14 }, children);
};

view.dialog = function (I18n, data, callbacks) {
    return ui.col({ key: "orchestration-dialog", w: "full", h: "full", gap: 0 }, [
        ui.dialogHeader({
            key: "orchestration-dialog-header",
            title: I18n.T("title"),
            description: I18n.T("description"),
            closeLabel: I18n.T("common.close"),
            wrapTitle: false,
        }),
        ui.col({ key: "orchestration-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16 }, [
            view.body(I18n, data, callbacks),
        ]),
    ]);
};

view.page = function (I18n, data, callbacks) {
    return ui.col({ key: "orchestration-page", w: "full", gap: 14 }, [view.body(I18n, data, callbacks)]);
};

module.exports = view;
