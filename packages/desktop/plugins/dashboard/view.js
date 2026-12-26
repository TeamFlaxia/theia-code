// What the Project dashboard draws, for both the `/dashboard` dialog and the
// Settings page: filters, overview totals, activity calendar, metrics, top
// models and token usage bars, plans and usage (`usage.limits`), agents, budget
// guard limits, and recent sessions grouped by status. All data comes pre-parsed
// from `data.js`; loading, empty, error, refresh, and narrow states are explicit.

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

const COMPACT_UNITS = Object.freeze([
    { size: 1, suffix: "" },
    { size: 1e3, suffix: "K" },
    { size: 1e6, suffix: "M" },
    { size: 1e9, suffix: "B" },
    { size: 1e12, suffix: "T" },
]);

function compact(I18n, value) {
    const amount = typeof value === "number" && Number.isFinite(value) ? value : 0;
    const magnitude = Math.abs(amount);
    const unit = COMPACT_UNITS.filter((item) => magnitude >= item.size).pop() || COMPACT_UNITS[0];
    try {
        const scaled = amount / unit.size;
        return `${I18n.Number(scaled, { maxFraction: unit.size === 1 ? 0 : 1 })}${unit.suffix}`;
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

function pct(I18n, percent) {
    const amount = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
    try {
        return I18n.Number(amount / 100, { style: "percent", maxFraction: 0 });
    } catch {
        return `${Math.round(amount)}%`;
    }
}

function pctShare(I18n, part, total) {
    return pct(I18n, total > 0 ? (part / total) * 100 : 0);
}

function clampRatio(value) {
    const amount = Number.isFinite(value) ? value : 0;
    return Math.min(1, Math.max(0, amount));
}

function resetTime(I18n, at) {
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
    try {
        return I18n.Date(at, "monthDayTime");
    } catch {
        return String(at);
    }
}

function dayLabel(I18n, date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof date === "string" ? date : "");
    if (!match) return typeof date === "string" ? date : "—";
    const ms = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12).getTime();
    try {
        return I18n.Date(ms, "monthDay");
    } catch {
        return date;
    }
}

function modelName(row) {
    if (row.modelID) return row.variant ? `${row.modelID} (${row.variant})` : row.modelID;
    return row.label;
}

// A horizontal fill bar on a quiet track. The grow split responds to the available width, so
// the same row works in the large dialog, the settings page, and a narrow window.
function track(key, ratio, color) {
    const fill = clampRatio(ratio);
    return ui.row(
        { key, w: "full", h: 8, radius: 2, fill: "surface-3", clip: true },
        [
            ui.box({ key: `${key}-fill`, h: 8, grow: fill, fill: color }),
            ui.spacer({ key: `${key}-rest`, grow: 1 - fill }),
        ]
    );
}

function meterColor(percent, danger) {
    if (danger || percent >= 100) return "status-danger";
    if (percent >= 75) return "status-warning";
    return "accent";
}

function meter(I18n, key, label, percent, detail, danger) {
    const amount = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
    return ui.col({ key, w: "full", gap: 4 }, [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "center", wrap: true }, [
            ui.text(label, STRONG, { key: `${key}-label`, grow: 1, shrink: true, minW: 0 }),
            ui.text(pct(I18n, amount), { ...BODY, tabular: true }, { key: `${key}-percent` }),
        ]),
        detail ? ui.text(detail, MUTED, { key: `${key}-detail` }) : null,
        track(`${key}-track`, amount / 100, meterColor(amount, danger === true)),
    ]);
}

function inlineRetry(I18n, key, message, actionLabel, onAction) {
    return ui.row({ key, w: "full", gap: 8, align: "center", wrap: true }, [
        ui.text(message, { ...SMALL, color: "status-danger" }, { key: `${key}-text`, grow: 1, shrink: true, minW: 0 }),
        ui.button({
            key: `${key}-action`,
            text: actionLabel,
            variant: "neutral",
            size: "small",
            onPress: onAction,
        }),
    ]);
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
        ui.row({ key: "dashboard-project-row", w: "full", gap: 8, align: "center", wrap: true }, [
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
        statRow(I18n, "dashboard-total-prompts", "summary.prompts", num(I18n, stats.prompts)),
        statRow(I18n, "dashboard-total-steps", "summary.steps", num(I18n, stats.steps)),
    ]);
}

function metricsCard(I18n, stats, narrow) {
    const metrics = [
        { key: "subagents", labelKey: "summary.subagents", value: num(I18n, stats.subagents) },
        { key: "prompts", labelKey: "summary.prompts", value: num(I18n, stats.prompts) },
        { key: "steps", labelKey: "summary.steps", value: num(I18n, stats.steps) },
        { key: "active-days", labelKey: "summary.activeDays", value: num(I18n, stats.activeDays) },
        {
            key: "streak",
            labelKey: "summary.streak",
            value: I18n.T("metrics.streak", { count: num(I18n, stats.streak) }),
        },
        { key: "tool-calls", labelKey: "summary.toolCalls", value: num(I18n, stats.toolCalls) },
    ];
    return card(
        "dashboard-metrics",
        I18n.T("metrics.title"),
        [
            ui.col(
                { key: "dashboard-metrics-grid", w: "full", cols: narrow ? 2 : 3, gap: 8 },
                metrics.map((metric) =>
                    ui.col(
                        {
                            key: `dashboard-metric-${metric.key}`,
                            w: "full",
                            gap: 2,
                            pad: 10,
                            radius: 6,
                            fill: "surface-2",
                        },
                        [
                            ui.text(metric.value, { ...TITLE, tabular: true }, { key: `dashboard-metric-${metric.key}-value` }),
                            ui.text(I18n.T(metric.labelKey), SMALL, { key: `dashboard-metric-${metric.key}-label` }),
                        ]
                    )
                )
            ),
        ]
    );
}

function activityFill(level) {
    if (level < 0) return "surface-2";
    if (level === 0) return "surface-3";
    return "accent";
}

function activityOpacity(level) {
    if (level < 0) return 0.4;
    if (level === 0) return 1;
    return [0, 0.3, 0.55, 0.78, 1][level] || 1;
}

function activitySwatch(key, level) {
    return ui.box(
        {
            key,
            w: 10,
            h: 10,
            radius: 2,
            fill: activityFill(level),
            opacity: activityOpacity(level),
        },
        []
    );
}

function activityCard(I18n, stats, narrow) {
    const calendar = data.activityCalendar(stats, narrow ? 26 : 53);
    if (calendar.count === 0 || calendar.totalSteps === 0) {
        return card("dashboard-activity", I18n.T("activity.title"), [
            ui.text(I18n.T("activity.empty"), MUTED, { key: "dashboard-activity-empty" }),
        ]);
    }
    const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const labels = ui.col(
        { key: "dashboard-activity-weekdays", w: 26, gap: 2, shrink: true },
        days.map((day, index) =>
            ui.text(
                I18n.T(`activity.weekday.${day}`),
                { ...MICRO, lineHeight: 12, wrap: false },
                { key: `dashboard-activity-weekday-${index}`, h: 12 }
            )
        )
    );
    const cells = [];
    for (let day = 0; day < 7; day++) {
        for (let week = 0; week < calendar.count; week++) {
            const cell = calendar.weeks[week][day];
            cells.push(
                ui.box(
                    {
                        key: `dashboard-activity-cell-${cell.date}`,
                        w: "full",
                        h: 12,
                        radius: 2,
                        fill: activityFill(cell.level),
                        opacity: activityOpacity(cell.level),
                    },
                    []
                )
            );
        }
    }
    const gridWidth = calendar.count * 14 + Math.max(0, calendar.count - 1) * 2;
    const grid = ui.col(
        {
            key: "dashboard-activity-grid",
            w: "full",
            grow: 1,
            minW: 0,
            maxW: gridWidth,
            cols: calendar.count,
            gap: 2,
        },
        cells
    );
    const flat = calendar.weeks.flat().filter((day) => day.level >= 0);
    const first = flat[0];
    const last = flat[flat.length - 1];
    const summary = [
        first && last ? I18n.T("activity.range", { from: dayLabel(I18n, first.date), to: dayLabel(I18n, last.date) }) : null,
        I18n.T("activity.peak", { count: num(I18n, calendar.peak) }),
        I18n.T("activity.avg", { count: num(I18n, calendar.avg) }),
    ]
        .filter(Boolean)
        .join(" · ");
    const children = [
        ui.row({ key: "dashboard-activity-body", w: "full", gap: 8, align: "start", wrap: false }, [labels, grid]),
        ui.text(summary, SMALL, { key: "dashboard-activity-summary" }),
    ];
    if (calendar.clipped) {
        children.push(
            ui.text(I18n.T("activity.clipped", { weeks: num(I18n, calendar.count) }), SMALL, {
                key: "dashboard-activity-clipped",
            })
        );
    }
    children.push(
        ui.row({ key: "dashboard-activity-legend", w: "full", gap: 4, align: "center", wrap: true }, [
            ui.text(I18n.T("activity.less"), MICRO, { key: "dashboard-activity-less" }),
            ...([0, 1, 2, 3, 4].map((level) => activitySwatch(`dashboard-activity-swatch-${level}`, level))),
            ui.text(I18n.T("activity.more"), MICRO, { key: "dashboard-activity-more" }),
        ])
    );
    return card("dashboard-activity", I18n.T("activity.title"), children);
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

function modelRow(I18n, key, row) {
    return ui.col({ key, w: "full", gap: 2 }, [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "start", wrap: true }, [
            ui.col({ key: `${key}-name`, grow: 1, shrink: true, minW: 0, gap: 0 }, [
                row.providerID
                    ? ui.text(row.providerID, MICRO, { key: `${key}-provider`, wrap: true })
                    : null,
                ui.text(modelName(row), STRONG, { key: `${key}-model`, wrap: true }),
            ]),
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
        modelRow(I18n, `dashboard-model-${index}`, row)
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

function tokenUsageRow(I18n, key, row, total) {
    const share = total > 0 ? clampRatio(row.tokens / total) : 0;
    return ui.col({ key, w: "full", gap: 4 }, [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "start", wrap: true }, [
            ui.col({ key: `${key}-name`, grow: 1, shrink: true, minW: 0, gap: 0 }, [
                row.providerID
                    ? ui.text(row.providerID, MICRO, { key: `${key}-provider`, wrap: true })
                    : null,
                ui.text(modelName(row), STRONG, { key: `${key}-model`, wrap: true }),
            ]),
            ui.row({ key: `${key}-numbers`, gap: 10, align: "center", shrink: true, wrap: true }, [
                ui.text(compact(I18n, row.tokens), { ...SMALL, tabular: true }, { key: `${key}-tokens` }),
                ui.text(money(I18n, row.cost), { ...SMALL, tabular: true }, { key: `${key}-cost` }),
                ui.text(pctShare(I18n, row.tokens, total), { ...SMALL, tabular: true }, { key: `${key}-share` }),
            ]),
        ]),
        track(`${key}-track`, share, "accent"),
    ]);
}

function tokenUsageCard(I18n, stats) {
    const rows = stats.models.slice(0, data.MAX_ROWS).map((row, index) =>
        tokenUsageRow(I18n, `dashboard-token-usage-${index}`, row, stats.tokens)
    );
    if (rows.length === 0) {
        return card("dashboard-token-usage", I18n.T("tokenUsage.title"), [
            ui.text(I18n.T("tokenUsage.empty"), MUTED, { key: "dashboard-token-usage-empty" }),
        ]);
    }
    const children = [...rows];
    if (stats.models.length > data.MAX_ROWS) {
        children.push(
            ui.text(I18n.T("row.more", { count: num(I18n, stats.models.length - data.MAX_ROWS) }), SMALL, {
                key: "dashboard-token-usage-more",
            })
        );
    }
    children.push(ui.text(I18n.T("tokenUsage.hint"), SMALL, { key: "dashboard-token-usage-hint" }));
    return card("dashboard-token-usage", I18n.T("tokenUsage.title"), children);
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

function planStatusLabel(I18n, status) {
    if (!status) return null;
    const normalized = String(status).toLowerCase().replace(/[_-]+/g, " ").trim();
    const known = {
        active: "usage.planStatus.active",
        trialing: "usage.planStatus.trialing",
        "past due": "usage.planStatus.pastDue",
        canceled: "usage.planStatus.canceled",
        cancelled: "usage.planStatus.canceled",
        incomplete: "usage.planStatus.incomplete",
        unpaid: "usage.planStatus.unpaid",
        paused: "usage.planStatus.paused",
    };
    if (known[normalized]) return I18n.T(known[normalized]);
    if (normalized.length === 0) return null;
    return normalized[0].toUpperCase() + normalized.slice(1);
}

function planLabel(id) {
    const known = {
        "individual-go": "Go",
        "individual-goat": "GOAT",
        "individual-pro": "Pro",
        "individual-max-10x": "Max 10×",
        "individual-max-20x": "Max 20×",
        "team-pro": "Team Pro",
    };
    if (known[id]) return known[id];
    return String(id)
        .replace(/^(?:individual|team)-/, "")
        .split(/[-_]+/)
        .filter(Boolean)
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(" ");
}

function budgetScopeText(I18n, budget, workspaceName) {
    const who =
        budget.scope === "each"
            ? I18n.T("usage.scope.you")
            : budget.shared
              ? I18n.T("usage.scope.everyone", {
                    workspace: workspaceName || I18n.T("usage.workspaceFallback"),
                })
              : I18n.T("usage.scope.others");
    if (budget.per === "model") return who;
    let models = null;
    if (budget.coverage === "all") {
        models = I18n.T("usage.models.all");
    } else if (budget.vendors.length > 0) {
        const vendors = I18n.List(budget.vendors);
        models =
            budget.inputPriceAtLeast != null
                ? I18n.T("usage.models.vendorsPrice", {
                      vendors,
                      price: money(I18n, budget.inputPriceAtLeast),
                  })
                : I18n.T("usage.models.vendors", { vendors });
    } else if (budget.inputPriceAtLeast != null) {
        models = I18n.T("usage.models.price", { price: money(I18n, budget.inputPriceAtLeast) });
    } else if (budget.picked && budget.models.length > 0) {
        const names = budget.models.map((model) => model.name);
        models =
            names.length > 3
                ? I18n.T("usage.models.more", {
                      models: I18n.List(names.slice(0, 3)),
                      count: num(I18n, names.length - 3),
                  })
                : I18n.List(names);
    }
    if (!models) return who;
    return `${who} · ${models}`;
}

function usageBudgetMeter(I18n, key, budget, workspaceName) {
    const reached = budget.limit > 0 ? budget.spent >= budget.limit : budget.spent > 0;
    const percent = budget.limit > 0 ? (budget.spent / budget.limit) * 100 : reached ? 100 : 0;
    return meter(
        I18n,
        key,
        `${money(I18n, budget.spent)} / ${money(I18n, budget.limit)}`,
        percent,
        `${I18n.T("usage.used", { percent: pct(I18n, percent) })} · ${budgetScopeText(I18n, budget, workspaceName)}`,
        reached
    );
}

function usageMeterDetail(I18n, items) {
    return items.filter((item) => item != null && item !== "").join(" · ");
}

function usageGoMeter(I18n, key, labelKey, value) {
    const resets = resetTime(I18n, value.resetsAt);
    return meter(
        I18n,
        key,
        I18n.T(labelKey),
        value.percent,
        usageMeterDetail(I18n, [
            I18n.T("usage.used", { percent: pct(I18n, value.percent) }),
            resets ? I18n.T("usage.resets", { time: resets }) : null,
            value.limited ? I18n.T("usage.limited") : null,
        ]),
        value.limited
    );
}

function usageCommandCodeWindow(I18n, key, labelKey, window, limited) {
    if (!window) return null;
    const resets = resetTime(I18n, window.resetsAt);
    return meter(
        I18n,
        key,
        I18n.T(labelKey),
        window.percent,
        usageMeterDetail(I18n, [
            I18n.T("usage.used", { percent: pct(I18n, window.percent) }),
            resets ? I18n.T("usage.resets", { time: resets }) : null,
            window.exceeded ? I18n.T("usage.exceeded") : null,
        ]),
        limited === true || window.exceeded === true || window.percent >= 100
    );
}

function plansLoadingCard(I18n) {
    return card("dashboard-usage", I18n.T("plans.title"), [
        ui.row({ key: "dashboard-usage-loading-row", w: "full", gap: 8, align: "center", wrap: true }, [
            ui.loader({ key: "dashboard-usage-loading-spinner", size: 16 }),
            ui.text(I18n.T("state.plansLoading"), MUTED, { key: "dashboard-usage-loading-label" }),
        ]),
    ]);
}

function plansCard(I18n, state, callbacks) {
    const usage = state.usage;
    if (usage === undefined) {
        if (state.usageError != null) {
            const description =
                state.usageError === "offline"
                    ? "plans.error.offline"
                    : state.usageError === "invalid"
                      ? "plans.error.invalid"
                      : "plans.error.description";
            return messagePanel(
                I18n,
                "dashboard-usage-error",
                "plans.error.title",
                description,
                I18n.T("action.retryUsage"),
                callbacks.onRetryUsage
            );
        }
        return plansLoadingCard(I18n);
    }

    const children = [];
    if (state.usagePending) {
        children.push(
            ui.row({ key: "dashboard-usage-refreshing", w: "full", gap: 8, align: "center", wrap: true }, [
                ui.loader({ key: "dashboard-usage-refreshing-spinner", size: 14 }),
                ui.text(I18n.T("state.plansRefreshing"), MUTED, { key: "dashboard-usage-refreshing-label" }),
            ])
        );
    }
    if (state.usageError != null) {
        children.push(
            inlineRetry(
                I18n,
                "dashboard-usage-stale-error",
                I18n.T("plans.error.inline"),
                I18n.T("action.retryUsage"),
                callbacks.onRetryUsage
            )
        );
    }

    const workspaceName =
        usage.workspace && (usage.workspace.name || usage.workspace.id)
            ? usage.workspace.name || usage.workspace.id
            : null;
    const goHead = [ui.text(I18n.T("usage.go"), TITLE, { key: "dashboard-usage-go-title" })];
    if (workspaceName) {
        goHead.push(
            ui.text(`· ${workspaceName}`, MUTED, {
                key: "dashboard-usage-workspace",
                shrink: true,
                minW: 0,
            })
        );
    }
    const goChildren = [
        ui.row({ key: "dashboard-usage-go-head", w: "full", gap: 6, align: "center", wrap: true }, goHead),
    ];
    if (usage.workspace || usage.go) {
        if (usage.go) {
            goChildren.push(usageGoMeter(I18n, "dashboard-usage-go-rolling", "usage.window.fiveHour", usage.go.rolling));
            goChildren.push(usageGoMeter(I18n, "dashboard-usage-go-weekly", "usage.window.weekly", usage.go.weekly));
            goChildren.push(usageGoMeter(I18n, "dashboard-usage-go-monthly", "usage.window.monthly", usage.go.monthly));
        } else if (usage.workspace) {
            goChildren.push(ui.text(I18n.T("usage.noGo"), MUTED, { key: "dashboard-usage-no-go" }));
        }
    } else {
        goChildren.push(ui.text(I18n.T("usage.signedOut"), MUTED, { key: "dashboard-usage-signed-out" }));
    }
    children.push(ui.col({ key: "dashboard-usage-go", w: "full", gap: 8 }, goChildren));

    if (usage.budgets.length > 0) {
        children.push(ui.divider({ key: "dashboard-usage-divider-budgets" }));
        const budgetChildren = [
            ui.text(I18n.T("usage.consoleBudgets"), SMALL, { key: "dashboard-usage-budgets-title" }),
        ];
        usage.budgets.slice(0, 2).forEach((budget, index) => {
            budgetChildren.push(
                usageBudgetMeter(I18n, `dashboard-usage-budget-${index}`, budget, workspaceName)
            );
        });
        if (usage.budgets.length > 2) {
            budgetChildren.push(
                ui.text(I18n.T("usage.budgetMore", { count: num(I18n, usage.budgets.length - 2) }), SMALL, {
                    key: "dashboard-usage-budgets-more",
                })
            );
        }
        children.push(ui.col({ key: "dashboard-usage-budgets", w: "full", gap: 8 }, budgetChildren));
    }

    children.push(ui.divider({ key: "dashboard-usage-divider-commandcode" }));
    const cc = usage.commandcode;
    const ccHead = [ui.text(I18n.T("usage.commandCode"), TITLE, { key: "dashboard-usage-cc-title" })];
    if (cc && cc.plan) {
        ccHead.push(
            ui.text(`· ${planLabel(cc.plan.id)}`, MUTED, {
                key: "dashboard-usage-cc-plan",
                shrink: true,
                minW: 0,
            })
        );
    }
    const ccChildren = [
        ui.row({ key: "dashboard-usage-cc-head", w: "full", gap: 6, align: "center", wrap: true }, ccHead),
    ];
    if (usage.commandcodeError) {
        ccChildren.push(
            ui.text(I18n.T("usage.commandCodeError", { error: usage.commandcodeError }), {
                ...SMALL,
                color: "status-danger",
            }, { key: "dashboard-usage-cc-error" })
        );
    }
    if (cc) {
        if (cc.plan) {
            const status = planStatusLabel(I18n, cc.plan.status);
            const renews = resetTime(I18n, cc.plan.renewsAt);
            const timing = renews
                ? cc.plan.cancelAtPeriodEnd
                    ? I18n.T("usage.planEnds", { time: renews })
                    : I18n.T("usage.planRenews", { time: renews })
                : null;
            const line = usageMeterDetail(I18n, [status, timing]);
            if (line) {
                ccChildren.push(ui.text(line, MUTED, { key: "dashboard-usage-cc-plan-detail" }));
            }
        }
        const limited =
            cc.limited === true ||
            (cc.fiveHour && cc.fiveHour.exceeded === true) ||
            (cc.weekly && cc.weekly.exceeded === true) ||
            (cc.monthly && cc.monthly.exceeded === true);
        if (limited) {
            ccChildren.push(
                ui.text(I18n.T("usage.usageLimited"), { ...STRONG, color: "status-danger" }, {
                    key: "dashboard-usage-cc-limited",
                })
            );
        }
        const windows = [
            usageCommandCodeWindow(I18n, "dashboard-usage-cc-five-hour", "usage.window.fiveHour", cc.fiveHour, cc.limited),
            usageCommandCodeWindow(I18n, "dashboard-usage-cc-weekly", "usage.window.weekly", cc.weekly, cc.limited),
            usageCommandCodeWindow(I18n, "dashboard-usage-cc-monthly", "usage.window.monthly", cc.monthly, cc.limited),
        ].filter(Boolean);
        if (windows.length > 0) {
            ccChildren.push(ui.col({ key: "dashboard-usage-cc-windows", w: "full", gap: 8 }, windows));
        }
        if (cc.credits) {
            ccChildren.push(
                ui.text(
                    I18n.T("usage.creditsRemaining", { amount: money(I18n, cc.credits.remaining) }),
                    MUTED,
                    { key: "dashboard-usage-cc-credits" }
                )
            );
        }
    } else if (!usage.commandcodeError) {
        ccChildren.push(ui.text(I18n.T("usage.commandCodeNotConfigured"), MUTED, { key: "dashboard-usage-cc-empty" }));
    }
    children.push(ui.col({ key: "dashboard-usage-commandcode", w: "full", gap: 8 }, ccChildren));

    return card("dashboard-usage", I18n.T("plans.title"), children);
}

// `state` is the init half's snapshot view: { snapshot, loading, error, range,
// project, projects, refreshing, statsPending, statsError, statsTargetKey,
// usage, usagePending, usageError, narrow }.
// Error kinds: "offline" | "request" | "invalid"; a ready snapshot may still
// carry `partial: true`. Stats load and fail inside their own section so the
// fast dashboard stays usable; usage loads and fails in its own card.
function statsCards(I18n, stats, narrow) {
    return [
        summaryCard(I18n, stats),
        activityCard(I18n, stats, narrow),
        metricsCard(I18n, stats, narrow),
        modelsCard(I18n, stats),
        tokenUsageCard(I18n, stats),
        agentsCard(I18n, stats),
    ];
}

function statsSection(I18n, state, callbacks, narrow) {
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
            nodes.push(...statsCards(I18n, targetStats, narrow));
        }
        return nodes;
    }
    if (shown != null) {
        const nodes = [];
        if (state.statsPending) {
            nodes.push(statsRefreshingPanel(I18n, "dashboard-stats-refreshing"));
        }
        nodes.push(...statsCards(I18n, shown, narrow));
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
    const narrow = state.narrow === true;
    children.push(...statsSection(I18n, state, callbacks, narrow));
    children.push(budgetsCard(I18n, snapshot.budgets));
    children.push(plansCard(I18n, state, callbacks));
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
