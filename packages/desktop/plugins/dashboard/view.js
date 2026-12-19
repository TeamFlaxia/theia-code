// What the Project dashboard draws, for both the `/dashboard` dialog and the
// Settings page: filters, summary totals, top models and agents, budget guard
// limits, and recent sessions grouped by status. All data comes pre-parsed from
// `data.js`; missing pieces render as empty states, never as placeholders.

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

const MICRO = Object.freeze({
    size: 11,
    weight: "regular",
    lineHeight: 16,
    color: "text-faint",
    tabular: true,
    wrap: true,
});

function num(I18n, value) {
    try {
        return I18n.Number(value);
    } catch {
        return String(value);
    }
}

function compact(I18n, value) {
    try {
        return I18n.Number(value, { notation: "compact" });
    } catch {
        return num(I18n, value);
    }
}

function money(I18n, value) {
    const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
    try {
        if (amount > 0 && amount < 0.01) {
            return (
                "<" +
                I18n.Number(0.01, {
                    style: "currency",
                    currency: "USD",
                    maxFraction: 2,
                    localePattern: true,
                })
            );
        }
        return I18n.Number(amount, {
            style: "currency",
            currency: "USD",
            maxFraction: 2,
            localePattern: true,
        });
    } catch {
        return `$${amount.toFixed(2)}`;
    }
}

function when(I18n, ms) {
    if (ms == null) return "—";
    try {
        return I18n.Date(ms, "monthDayTime");
    } catch {
        return String(ms);
    }
}

function card(key, title, children) {
    return ui.frame({ ...CARD, key }, [
        ui.text(title, TITLE, { key: `${key}-title` }),
        ...children,
    ]);
}

function messagePanel(I18n, key, titleKey, descriptionKey, actionLabel, onAction) {
    const children = [
        ui.col({ key: `${key}-copy`, w: "full", gap: 4 }, [
            ui.text(I18n.T(titleKey), {
                key: `${key}-title`,
                size: 13,
                weight: "semibold",
                lineHeight: 18,
                color: "text-strong",
                wrap: true,
                role: "heading",
            }),
            ui.text(I18n.T(descriptionKey), {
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

function loadingPanel(I18n, key, labelKey) {
    return ui.frame({ ...CARD, key, pad: 16 }, [
        ui.row({ key: `${key}-row`, w: "full", gap: 8, align: "center", justify: "center", wrap: true }, [
            ui.loader({ key: `${key}-spinner`, size: 18 }),
            ui.text(I18n.T(labelKey || "state.loading"), MUTED, { key: `${key}-label` }),
        ]),
    ]);
}

function statsRefreshingPanel(I18n, key) {
    return ui.frame({ ...CARD, key, pad: 10 }, [
        ui.row({ key: `${key}-row`, w: "full", gap: 8, align: "center", wrap: true }, [
            ui.loader({ key: `${key}-spinner`, size: 16 }),
            ui.text(I18n.T("state.statsRefreshing"), MUTED, { key: `${key}-label` }),
        ]),
    ]);
}

function filtersRow(I18n, state, callbacks) {
    const ranges = data.RANGES.map((range) =>
        ui.button({
            key: `dashboard-range-${range}`,
            text: I18n.T(`range.${range}`),
            variant: state.range === range ? "primary" : "ghost",
            size: "small",
            disabled: state.loading,
            onPress: () => {
                callbacks.onRange(range);
            },
        })
    );
    const options = [{ value: "", label: I18n.T("filter.allProjects") }];
    for (const project of state.projects) {
        options.push({ value: project.id, label: project.label });
    }
    return ui.col({ key: "dashboard-filters", w: "full", gap: 8 }, [
        ui.row({ key: "dashboard-range-row", w: "full", gap: 6, align: "center", wrap: true }, [
            ui.text(I18n.T("filter.range"), MUTED, { key: "dashboard-range-label" }),
            ...ranges,
            ui.spacer(),
            ui.button({
                key: "dashboard-refresh",
                text: I18n.T("action.refresh"),
                variant: "ghost",
                size: "small",
                loading: state.refreshing,
                disabled: state.loading,
                onPress: () => {
                    callbacks.onRefresh();
                },
            }),
        ]),
        ui.row({ key: "dashboard-project-row", w: "full", gap: 8, align: "center" }, [
            ui.text(I18n.T("filter.project"), MUTED, { key: "dashboard-project-label" }),
            ui.select({
                key: "dashboard-project",
                label: I18n.T("filter.project"),
                value: state.project,
                options,
                disabled: state.loading || options.length < 2,
                shrink: true,
                minW: 0,
                onChange: (event) => {
                    if (event != null && typeof event === "object" && typeof event.value === "string") {
                        callbacks.onProject(event.value);
                    }
                },
            }),
        ]),
        state.refreshing
            ? ui.text(I18n.T("state.refreshing"), MUTED, { key: "dashboard-refreshing" })
            : null,
    ]);
}

function statRow(I18n, key, labelKey, value) {
    return ui.row({ key, w: "full", gap: 8, align: "center", justify: "between" }, [
        ui.text(I18n.T(labelKey), SMALL, { key: `${key}-label` }),
        ui.text(value, { ...BODY, tabular: true }, { key: `${key}-value` }),
    ]);
}

function summaryCard(I18n, stats) {
    return card("dashboard-summary", I18n.T("summary.title"), [
        statRow(I18n, "dashboard-total-tokens", "summary.tokens", num(I18n, stats.tokens)),
        statRow(I18n, "dashboard-total-cost", "summary.cost", money(I18n, stats.cost)),
        statRow(I18n, "dashboard-total-sessions", "summary.sessions", num(I18n, stats.sessions)),
        statRow(I18n, "dashboard-total-subagents", "summary.subagents", num(I18n, stats.subagents)),
        statRow(I18n, "dashboard-total-prompts", "summary.prompts", num(I18n, stats.prompts)),
        statRow(I18n, "dashboard-total-steps", "summary.steps", num(I18n, stats.steps)),
        statRow(I18n, "dashboard-total-active-days", "summary.activeDays", num(I18n, stats.activeDays)),
        statRow(I18n, "dashboard-total-streak", "summary.streak", num(I18n, stats.streak)),
        statRow(I18n, "dashboard-total-tool-calls", "summary.toolCalls", num(I18n, stats.toolCalls)),
    ]);
}

function usageRow(I18n, key, row) {
    return ui.col({ key, w: "full", gap: 2 }, [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "center", justify: "between" }, [
            ui.text(row.label, { ...STRONG, truncate: true, shrink: true, minW: 0 }, {
                key: `${key}-label`,
                grow: 1,
            }),
            ui.text(compact(I18n, row.tokens), { ...MICRO, tabular: true }, { key: `${key}-tokens` }),
        ]),
        ui.text(
            I18n.T("row.usageDetail", {
                tokens: num(I18n, row.tokens),
                cost: money(I18n, row.cost),
                steps: num(I18n, row.steps),
            }),
            SMALL,
            { key: `${key}-detail` }
        ),
    ]);
}

function modelsCard(I18n, stats) {
    const rows = stats.models.slice(0, data.MAX_ROWS).map((row, index) =>
        usageRow(I18n, `dashboard-model-${index}`, row)
    );
    const children =
        rows.length > 0
            ? rows
            : [ui.text(I18n.T("models.empty"), MUTED, { key: "dashboard-models-empty" })];
    if (stats.models.length > data.MAX_ROWS) {
        children.push(
            ui.text(I18n.T("row.more", { count: num(I18n, stats.models.length - data.MAX_ROWS) }), SMALL, {
                key: "dashboard-models-more",
            })
        );
    }
    return card("dashboard-models", I18n.T("models.title"), children);
}

function agentsCard(I18n, stats) {
    const rows = stats.agents.slice(0, data.MAX_ROWS).map((row, index) =>
        usageRow(I18n, `dashboard-agent-${index}`, row)
    );
    const children =
        rows.length > 0
            ? rows
            : [ui.text(I18n.T("agents.empty"), MUTED, { key: "dashboard-agents-empty" })];
    if (stats.agents.length > data.MAX_ROWS) {
        children.push(
            ui.text(I18n.T("row.more", { count: num(I18n, stats.agents.length - data.MAX_ROWS) }), SMALL, {
                key: "dashboard-agents-more",
            })
        );
    }
    return card("dashboard-agents", I18n.T("agents.title"), children);
}

function budgetLines(I18n, key, budget, hasProject) {
    const children = [];
    const head = [ui.text(I18n.T(`budgets.${budget.scope}`), STRONG, { key: `${key}-scope` })];
    if (budget.scope === "global" && hasProject) {
        head.push(ui.badge({ key: `${key}-overridden`, text: I18n.T("budgets.overridden") }));
    }
    children.push(ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "center", wrap: true }, head));
    const lines = [
        [
            "budgets.sessionTokens",
            budget.sessionTokens,
            (value) => num(I18n, value),
        ],
        [
            "budgets.sessionCost",
            budget.sessionCost,
            (microcents) => money(I18n, microcents / 100000000),
        ],
        [
            "budgets.onExceed",
            budget.onExceed,
            (value) => I18n.T(`budgets.onExceed.${value}`),
        ],
        [
            "budgets.fanoutChildren",
            budget.fanoutChildren,
            (value) => num(I18n, value),
        ],
        [
            "budgets.fanoutTokens",
            budget.fanoutTokens,
            (value) => num(I18n, value),
        ],
    ];
    for (const [labelKey, value, format] of lines) {
        if (value == null) continue;
        children.push(
            statRow(I18n, `${key}-${labelKey}`, labelKey, format(value))
        );
    }
    if (lines.every(([, value]) => value == null)) {
        children.push(ui.text(I18n.T("budgets.unlimited"), MUTED, { key: `${key}-unlimited` }));
    }
    return ui.col({ key, w: "full", gap: 4 }, children);
}

function budgetsCard(I18n, budgets) {
    if (!budgets || budgets.length === 0) {
        return card("dashboard-budgets", I18n.T("budgets.title"), [
            ui.text(I18n.T("budgets.empty"), MUTED, { key: "dashboard-budgets-empty" }),
        ]);
    }
    const hasProject = budgets.some((budget) => budget.scope === "project");
    return card(
        "dashboard-budgets",
        I18n.T("budgets.title"),
        budgets.map((budget, index) => {
            const node = budgetLines(I18n, `dashboard-budget-${budget.scope}-${index}`, budget, hasProject);
            return index === 0
                ? node
                : ui.col({ key: `dashboard-budget-wrap-${index}`, w: "full", gap: 4 }, [
                      ui.divider({ key: `dashboard-budget-divider-${index}` }),
                      node,
                  ]);
        })
    );
}

function sessionRow(I18n, key, session) {
    const head = [
        ui.text(session.title || I18n.T("sessions.untitled"), { ...STRONG, truncate: true, shrink: true, minW: 0 }, {
            key: `${key}-title`,
            grow: 1,
        }),
        ui.badge({ key: `${key}-status`, text: I18n.T(`sessions.${session.status}`) }),
    ];
    if (session.parentID) {
        head.push(ui.badge({ key: `${key}-subagent`, text: I18n.T("sessions.subagent") }));
    }
    const children = [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "center", wrap: true }, head),
        ui.text(
            I18n.T("sessions.detail", {
                cost: money(I18n, session.cost),
                time: when(I18n, session.time.updated != null ? session.time.updated : session.time.created),
            }),
            SMALL,
            { key: `${key}-detail` }
        ),
    ];
    if (session.directory) {
        children.push(ui.text(session.directory, MONO, { key: `${key}-directory` }));
    }
    return ui.col({ key, w: "full", gap: 2 }, children);
}

function sessionsCard(I18n, sessions) {
    const groups = data.groupSessions(sessions);
    const order = ["active", "idle", "closed"];
    const children = [];
    for (const status of order) {
        const list = groups[status];
        if (list.length === 0) continue;
        children.push(
            ui.text(I18n.T(`sessions.${status}`), TITLE, { key: `dashboard-sessions-${status}-title` })
        );
        list.slice(0, data.MAX_ROWS).forEach((session, index) => {
            children.push(sessionRow(I18n, `dashboard-session-${status}-${index}`, session));
        });
        if (list.length > data.MAX_ROWS) {
            children.push(
                ui.text(
                    I18n.T("row.more", { count: num(I18n, list.length - data.MAX_ROWS) }),
                    SMALL,
                    { key: `dashboard-sessions-${status}-more` }
                )
            );
        }
    }
    if (children.length === 0) {
        children.push(ui.text(I18n.T("sessions.empty"), MUTED, { key: "dashboard-sessions-empty" }));
    }
    return card("dashboard-sessions", I18n.T("sessions.title"), children);
}

// `state` is the init half's snapshot view: { snapshot, loading, error, range,
// project, projects, refreshing, statsPending, statsError, statsTargetKey }.
// Error kinds: "offline" | "request" | "invalid"; a ready snapshot may still
// carry `partial: true`. Stats load and fail inside their own section so the
// fast dashboard stays usable.
function statsSection(I18n, state, callbacks) {
    const snapshot = state.snapshot;
    const shown = snapshot.stats;
    const targetStats =
        shown != null && snapshot.statsKey === state.statsTargetKey ? shown : null;
    if (state.statsError != null) {
        const nodes = [
            messagePanel(
                I18n,
                "dashboard-stats-error",
                "error.stats.title",
                "error.stats.description",
                I18n.T("action.retryStats"),
                callbacks.onRetryStats
            ),
        ];
        if (targetStats != null) {
            nodes.push(summaryCard(I18n, targetStats));
            nodes.push(modelsCard(I18n, targetStats));
            nodes.push(agentsCard(I18n, targetStats));
        }
        return nodes;
    }
    if (shown != null) {
        const nodes = [];
        if (state.statsPending) {
            nodes.push(statsRefreshingPanel(I18n, "dashboard-stats-refreshing"));
        }
        nodes.push(summaryCard(I18n, shown));
        nodes.push(modelsCard(I18n, shown));
        nodes.push(agentsCard(I18n, shown));
        return nodes;
    }
    return [loadingPanel(I18n, "dashboard-stats-loading", "state.statsLoading")];
}

view.body = function (I18n, state, callbacks) {
    if (state.snapshot == null) {
        let node;
        if (state.loading) {
            node = loadingPanel(I18n, "dashboard-loading");
        } else if (state.error === "offline") {
            node = messagePanel(
                I18n,
                "dashboard-offline",
                "state.offline.title",
                "state.offline.description",
                I18n.T("action.retry"),
                callbacks.onRetry
            );
        } else if (state.error === "invalid") {
            node = messagePanel(
                I18n,
                "dashboard-invalid",
                "error.title",
                "error.malformed",
                I18n.T("action.retry"),
                callbacks.onRetry
            );
        } else if (state.error === "request") {
            node = messagePanel(
                I18n,
                "dashboard-error",
                "error.title",
                "error.description",
                I18n.T("action.retry"),
                callbacks.onRetry
            );
        } else {
            node = loadingPanel(I18n, "dashboard-idle");
        }
        return ui.col({ key: "dashboard-state-body", w: "full", gap: 14 }, [node]);
    }

    const snapshot = state.snapshot;
    const children = [filtersRow(I18n, state, callbacks)];
    if (state.error !== null) {
        const offline = state.error === "offline";
        children.push(
            messagePanel(
                I18n,
                "dashboard-stale-error",
                offline ? "state.offline.title" : "error.title",
                offline ? "state.offline.description" : snapshot.partial ? "error.partial" : "error.description",
                I18n.T("action.retry"),
                callbacks.onRetry
            )
        );
    } else if (snapshot.partial) {
        children.push(ui.text(I18n.T("error.partial"), MUTED, { key: "dashboard-partial" }));
    }
    children.push(...statsSection(I18n, state, callbacks));
    children.push(budgetsCard(I18n, snapshot.budgets));
    children.push(sessionsCard(I18n, snapshot.sessions));
    return ui.col({ key: "dashboard-content", w: "full", gap: 14 }, children);
};

view.dialog = function (I18n, state, callbacks) {
    return ui.col({ key: "dashboard-dialog", w: "full", h: "full", gap: 0 }, [
        ui.dialogHeader({
            key: "dashboard-dialog-header",
            title: I18n.T("title"),
            description: I18n.T("description"),
            closeLabel: I18n.T("common.close"),
            wrapTitle: false,
        }),
        ui.col({ key: "dashboard-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16 }, [
            view.body(I18n, state, callbacks),
        ]),
    ]);
};

view.page = function (I18n, state, callbacks) {
    return ui.col({ key: "dashboard-page", w: "full", gap: 14 }, [view.body(I18n, state, callbacks)]);
};

module.exports = view;
