// The orchestration view: sectioned state overview and editors for the `/orchestration` dialog
// and the Settings page. All state comes from the normalized snapshot and form validators; every
// missing field is skipped or shown as none/unresolved.

const ui = require("@opencode/ui");
const state = require("./state");

const view = {};

const NEW_PRESET = "__new__";
const NEW_TASK = "__new__";
const SECTIONS = ["overview", "setup", "tiers", "agents", "presets", "council", "tasks", "flags"];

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

const ERROR = Object.freeze({
    size: 12,
    weight: "medium",
    lineHeight: 16,
    color: "status-danger",
    wrap: true,
    role: "alert",
});

const WARNING = Object.freeze({
    size: 12,
    weight: "medium",
    lineHeight: 16,
    color: "status-warning",
    wrap: true,
    role: "status",
});

const CARD = Object.freeze({
    w: "full",
    gap: 10,
    pad: 12,
    radius: 8,
    fill: "surface-1",
    border: "border-base",
    borderWidth: 0.5,
    shrink: true,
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

function inlineError(I18n, key, errorKey) {
    if (!errorKey) {
        return null;
    }
    return ui.text(I18n.T(errorKey), ERROR, { key, role: "alert" });
}

function card(key, title, description, children) {
    const header = [ui.text(title, TITLE, { key: `${key}-title`, shrink: true, minW: 0 })];
    if (description) {
        header.push(ui.text(description, SMALL, { key: `${key}-description`, shrink: true, minW: 0 }));
    }
    return ui.frame({ ...CARD, key }, [
        ui.col({ key: `${key}-header`, w: "full", gap: 2, shrink: true, minW: 0 }, header),
        ...children,
    ]);
}

function formGroup(I18n, key, label, control, errorKey, action) {
    const header = [ui.text(label, SMALL, { key: `${key}-label`, shrink: true, minW: 0 })];
    if (action) {
        header.push(action);
    }
    const children = [
        ui.row(
            {
                key: `${key}-head`,
                w: "full",
                gap: 8,
                align: "center",
                justify: "between",
                wrap: true,
                shrink: true,
                minW: 0,
            },
            header
        ),
        control,
    ];
    if (errorKey) {
        children.push(inlineError(I18n, `${key}-error`, errorKey));
    }
    return ui.col({ key: `${key}-group`, w: "full", gap: 4, shrink: true, minW: 0 }, children);
}

function actionRow(key, children) {
    return ui.row(
        { key, w: "full", gap: 8, align: "center", wrap: true, shrink: true, minW: 0 },
        children.filter(Boolean)
    );
}

function pickerButton(I18n, key, disabled, onPress) {
    return ui.button({
        key,
        text: I18n.T("picker.open"),
        variant: "ghost",
        size: "small",
        icon: "magnifying-glass",
        disabled,
        onPress,
    });
}

function revertButton(I18n, key, dirty, disabled, onPress) {
    return ui.button({
        key,
        text: I18n.T("form.revert"),
        variant: "ghost",
        size: "small",
        disabled: disabled || !dirty,
        onPress,
    });
}

function dirtyNote(I18n, key, dirty) {
    if (!dirty) {
        return null;
    }
    return ui.text(I18n.T("form.unsaved"), WARNING, { key, role: "status" });
}

function messagePanel(I18n, key, title, description, actionLabel, onAction) {
    const children = [
        ui.col({ key: `${key}-copy`, w: "full", gap: 4, shrink: true, minW: 0 }, [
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

function noticePanel(I18n, key, title, description, actionLabel, onAction) {
    const children = [
        ui.col({ key: `${key}-copy`, w: "full", gap: 3, shrink: true, minW: 0 }, [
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
                color: "text-base",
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
                    size: "small",
                    onPress: onAction,
                }),
            ])
        );
    }
    return ui.frame(
        {
            key,
            w: "full",
            shrink: true,
            gap: 8,
            pad: 12,
            radius: 8,
            fill: "status-warning-bg",
            border: "status-warning",
            borderWidth: 0.5,
        },
        children
    );
}

function loadingPanel(I18n, key) {
    return ui.frame({ ...CARD, key, pad: 16 }, [
        ui.row({ key: `${key}-row`, w: "full", gap: 8, align: "center", justify: "center", wrap: true }, [
            ui.loader({ key: `${key}-spinner`, size: 18 }),
            ui.text(I18n.T("loading"), MUTED, { key: `${key}-label` }),
        ]),
    ]);
}

function selectionOptions(I18n) {
    return [
        { value: "", label: I18n.T("selection.default") },
        { value: "ordered", label: I18n.T("selection.ordered") },
        { value: "primary", label: I18n.T("selection.primary") },
    ];
}

function tierOptions(I18n) {
    const options = [{ value: "", label: I18n.T("none") }];
    for (const tier of state.TIERS) {
        options.push({ value: tier, label: I18n.T(`tier.${tier}`) });
    }
    return options;
}

function verifyOptions(I18n) {
    const options = [{ value: "", label: I18n.T("none") }];
    for (const verify of state.VERIFICATIONS) {
        options.push({ value: verify, label: I18n.T(`verify.${verify}`) });
    }
    return options;
}

function schedulerVerifyOptions(I18n) {
    return [
        { value: "", label: I18n.T("scheduler.defaultPlaceholder") },
        ...state.VERIFICATIONS.map((verify) => ({
            value: verify,
            label: I18n.T(`verify.${verify}`),
        })),
    ];
}

function isolationOptions(I18n) {
    return [
        { value: "", label: I18n.T("scheduler.defaultPlaceholder") },
        ...state.ISOLATIONS.map((isolation) => ({
            value: isolation,
            label: I18n.T(`scheduler.isolation.${isolation}`),
        })),
    ];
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

function applyStatusNode(I18n, data, target, key) {
    const status = data.status;
    if (!status || status.target !== target) {
        return null;
    }
    const success = status.state === "success";
    return ui.text(I18n.T(status.key), {
        key,
        size: 12,
        weight: "medium",
        lineHeight: 18,
        color: success ? "status-success" : "status-danger",
        role: success ? "status" : "alert",
        wrap: true,
    });
}

function sectionNav(I18n, data, callbacks) {
    const buttons = SECTIONS.map((id) =>
        ui.button({
            key: `orchestration-nav-${id}`,
            text: I18n.T(`section.${id}`),
            variant: "ghost",
            size: "small",
            pressed: data.section === id,
            onPress: () => {
                callbacks.onSelectSection(id);
            },
        })
    );
    return ui.col({ key: "orchestration-nav-wrap", w: "full", gap: 6, shrink: true, minW: 0 }, [
        ui.text(I18n.T("section.navigation"), SMALL, { key: "orchestration-nav-label" }),
        ui.row({ key: "orchestration-nav", w: "full", gap: 6, align: "center", wrap: true, shrink: true, minW: 0 }, buttons),
    ]);
}

function tiersCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const validation = data.validation.tiers;
    const locked = data.applying || !data.canWrite || data.stale;
    const children = [];
    for (const tier of state.TIERS) {
        children.push(ui.text(tierSummary(I18n, snapshot, tier), BODY, { key: `tier-summary-${tier}` }));
    }
    children.push(ui.divider({ key: "tiers-divider" }));
    children.push(ui.text(I18n.T("tier.hint"), MUTED, { key: "tier-hint" }));
    for (const tier of state.TIERS) {
        const errorKey = validation.errors[tier] || null;
        children.push(
            formGroup(
                I18n,
                `tier-field-${tier}`,
                I18n.T(`tier.${tier}`),
                ui.field({
                    key: `tier-input-${tier}`,
                    editor: data.editors[tier],
                    label: I18n.T(`tier.${tier}`),
                    placeholder: I18n.T("tier.placeholder"),
                    w: "full",
                    dir: "ltr",
                    mono: true,
                    invalid: Boolean(errorKey),
                    disabled: locked,
                }),
                errorKey,
                pickerButton(I18n, `tier-picker-${tier}`, locked, () => {
                    callbacks.onOpenPicker(`tier:${tier}`);
                })
            )
        );
    }
    children.push(
        actionRow("tier-actions", [
            ui.button({
                key: "tier-apply",
                text: I18n.T("apply"),
                variant: "primary",
                loading: data.applyingTarget === "tiers",
                disabled: locked || data.loading || !validation.valid || !data.dirty.tiers,
                onPress: callbacks.onApply,
            }),
            revertButton(I18n, "tier-revert", data.dirty.tiers, locked || data.loading, callbacks.onRevertTiers),
            dirtyNote(I18n, "tier-dirty", data.dirty.tiers),
            applyStatusNode(I18n, data, "tiers", "orchestration-apply-status"),
        ])
    );
    return card("orchestration-tiers", I18n.T("tiers.title"), I18n.T("tiers.description"), children);
}

function agentsCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const agents = snapshot.agents.slice().sort((left, right) => left.id.localeCompare(right.id));
    const validation = data.validation.agent;
    const dirty = data.dirty.agent;
    const locked = data.applying || !data.canWrite || data.stale;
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
        const header = [ui.text(agent.name, STRONG, { key: `agent-${agent.id}-name`, grow: 1, minW: 0 })];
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
        children.push(ui.col({ key: `agent-${agent.id}`, w: "full", gap: 4, shrink: true, minW: 0 }, item));
    }

    children.push(ui.divider({ key: "agents-editor-divider" }));
    children.push(ui.text(I18n.T("agents.edit.title"), STRONG, { key: "agents-edit-title" }));
    if (agents.length === 0) {
        children.push(mutedText(I18n.T("agents.empty"), "agents-edit-empty"));
        return card("orchestration-agents", I18n.T("agents.title"), I18n.T("agents.description"), children);
    }

    const agentOptions = agents.map((agent) => ({
        value: agent.id,
        label: agent.name && agent.name !== agent.id ? `${agent.id} (${agent.name})` : agent.id,
    }));
    children.push(
        formGroup(
            I18n,
            "agents-select",
            I18n.T("agents.select"),
            ui.select({
                key: "agents-agent-select",
                label: I18n.T("agents.select"),
                w: "full",
                value: data.selectedAgent,
                options: agentOptions,
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectAgent(event.value);
                    }
                },
            })
        )
    );
    children.push(ui.text(I18n.T("agents.edit.hint"), MUTED, { key: "agents-edit-hint" }));
    children.push(
        formGroup(
            I18n,
            "agents-models",
            I18n.T("agents.models"),
            ui.field({
                key: "agents-models-field",
                editor: data.editors.agentModels,
                label: I18n.T("agents.models"),
                placeholder: I18n.T("refs.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                multiline: true,
                invalid: Boolean(validation.errors.models),
                disabled: locked,
            }),
            validation.errors.models,
            pickerButton(I18n, "agents-models-picker", locked, () => {
                callbacks.onOpenPicker("agentModels");
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "agents-selection",
            I18n.T("selection"),
            ui.select({
                key: "agents-selection-select",
                label: I18n.T("selection"),
                w: "full",
                value: data.agentSelection,
                options: selectionOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectAgentSelection(event.value);
                    }
                },
            }),
            validation.errors.selection
        )
    );
    children.push(
        actionRow("agents-actions", [
            ui.button({
                key: "agents-apply",
                text: I18n.T("agents.apply"),
                variant: "primary",
                loading: data.applyingTarget === "agents",
                disabled: locked || data.loading || !validation.valid || !dirty,
                onPress: callbacks.onApplyAgent,
            }),
            revertButton(I18n, "agents-revert", dirty, locked || data.loading, callbacks.onRevertAgent),
            dirtyNote(I18n, "agents-dirty", dirty),
            applyStatusNode(I18n, data, "agents", "orchestration-agents-status"),
        ])
    );
    return card("orchestration-agents", I18n.T("agents.title"), I18n.T("agents.description"), children);
}

function presetsCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const locked = data.applying || !data.canWrite || data.stale;
    const validation = data.validation.presets;
    const dirty = data.dirty.choice;
    const children = [
        bodyText(
            `${I18n.T("activePreset")}: ${snapshot.activePreset || I18n.T("none")}`,
            "presets-active"
        ),
        applyStatusNode(I18n, data, "presets", "orchestration-presets-status"),
    ];
    if (snapshot.presets.length === 0) {
        children.push(mutedText(I18n.T("presets.empty"), "presets-empty"));
    }
    for (let index = 0; index < snapshot.presets.length; index++) {
        const preset = snapshot.presets[index];
        if (index > 0) {
            children.push(ui.divider({ key: `preset-divider-${preset.name}-${index}` }));
        }
        const header = [ui.text(preset.name, STRONG, { key: `preset-${preset.name}-name`, grow: 1, minW: 0 })];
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
        children.push(
            ui.row({ key: `preset-${preset.name}-actions`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.button({
                    key: `preset-${preset.name}-activate`,
                    text: I18n.T("presets.activate"),
                    variant: "neutral",
                    size: "small",
                    disabled: locked || data.loading || snapshot.activePreset === preset.name,
                    onPress: () => {
                        callbacks.onActivatePreset(preset.name);
                    },
                }),
                ui.button({
                    key: `preset-${preset.name}-remove`,
                    text: I18n.T("presets.remove"),
                    variant: "danger",
                    size: "small",
                    disabled: locked || data.loading,
                    onPress: () => {
                        callbacks.onRemovePreset(preset.name);
                    },
                }),
            ])
        );
        if (preset.choices.length > 0) {
            for (const choice of preset.choices) {
                const target = choice.model || (choice.tier ? `@${choice.tier}` : I18n.T("inherit"));
                children.push(
                    ui.row(
                        { key: `preset-${preset.name}-choice-${choice.agent}`, w: "full", gap: 8, align: "center", wrap: true },
                        [
                            ui.text(`${choice.agent}: ${target}`, MUTED, {
                                key: `preset-${preset.name}-choice-${choice.agent}-text`,
                                grow: 1,
                                minW: 0,
                            }),
                            ui.button({
                                key: `preset-${preset.name}-choice-${choice.agent}-edit`,
                                text: I18n.T("presets.editChoice"),
                                variant: "ghost",
                                size: "small",
                                disabled: locked,
                                onPress: () => {
                                    callbacks.onEditChoice(preset.name, choice.agent);
                                },
                            }),
                            ui.button({
                                key: `preset-${preset.name}-choice-${choice.agent}-remove`,
                                text: I18n.T("presets.removeChoice"),
                                variant: "danger",
                                size: "small",
                                disabled: locked || data.loading,
                                onPress: () => {
                                    callbacks.onRemoveChoice(preset.name, choice.agent);
                                },
                            }),
                        ]
                    )
                );
            }
        }
    }
    children.push(
        actionRow("presets-active-actions", [
            ui.button({
                key: "presets-clear-active",
                text: I18n.T("presets.clearActive"),
                variant: "ghost",
                size: "small",
                disabled: locked || data.loading || !snapshot.activePreset,
                onPress: callbacks.onClearActivePreset,
            }),
        ])
    );
    children.push(ui.divider({ key: "presets-editor-divider" }));
    children.push(ui.text(I18n.T("presets.edit.title"), STRONG, { key: "presets-edit-title" }));
    children.push(ui.text(I18n.T("presets.edit.hint"), MUTED, { key: "presets-edit-hint" }));

    const targetOptions = snapshot.presets.map((preset) => ({ value: preset.name, label: preset.name }));
    targetOptions.push({ value: NEW_PRESET, label: I18n.T("presets.newOption") });
    children.push(
        formGroup(
            I18n,
            "presets-target",
            I18n.T("preset"),
            ui.select({
                key: "presets-target-select",
                label: I18n.T("preset"),
                w: "full",
                value: data.presetTarget,
                options: targetOptions,
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectPresetTarget(event.value);
                    }
                },
            })
        )
    );
    if (data.presetTarget === NEW_PRESET) {
        children.push(
            formGroup(
                I18n,
                "presets-name",
                I18n.T("presets.name"),
                ui.field({
                    key: "presets-name-field",
                    editor: data.editors.presetName,
                    label: I18n.T("presets.name"),
                    placeholder: I18n.T("presets.name"),
                    w: "full",
                    invalid: Boolean(validation.errors.name),
                    disabled: locked,
                }),
                validation.errors.name
            )
        );
    }
    children.push(
        formGroup(
            I18n,
            "presets-choice-agent",
            I18n.T("presets.choice.agent"),
            ui.field({
                key: "presets-choice-agent-field",
                editor: data.editors.choiceAgent,
                label: I18n.T("presets.choice.agent"),
                w: "full",
                invalid: Boolean(validation.errors.agent),
                disabled: locked,
            }),
            validation.errors.agent
        )
    );
    children.push(
        formGroup(
            I18n,
            "presets-choice-model",
            I18n.T("presets.choice.model"),
            ui.field({
                key: "presets-choice-model-field",
                editor: data.editors.choiceModel,
                label: I18n.T("presets.choice.model"),
                placeholder: I18n.T("tier.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(validation.errors.model),
                disabled: locked,
            }),
            validation.errors.model,
            pickerButton(I18n, "presets-choice-model-picker", locked, () => {
                callbacks.onOpenPicker("choiceModel");
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "presets-choice-tier",
            I18n.T("presets.choice.tier"),
            ui.select({
                key: "presets-choice-tier-select",
                label: I18n.T("presets.choice.tier"),
                w: "full",
                value: data.choiceTier,
                options: tierOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectChoiceTier(event.value);
                    }
                },
            }),
            validation.errors.tier
        )
    );
    if (validation.errors.choice) {
        children.push(inlineError(I18n, "presets-choice-error", validation.errors.choice));
    }
    const applyLabel = data.presetTarget === NEW_PRESET ? I18n.T("presets.addPreset") : I18n.T("presets.applyChoice");
    children.push(
        actionRow("presets-actions", [
            ui.button({
                key: "presets-apply",
                text: applyLabel,
                variant: "primary",
                loading: data.applyingTarget === "presets",
                disabled: locked || data.loading || !validation.valid || !dirty,
                onPress: callbacks.onApplyChoice,
            }),
            revertButton(I18n, "presets-revert", dirty, locked || data.loading, callbacks.onRevertChoice),
            dirtyNote(I18n, "presets-dirty", dirty),
        ])
    );
    return card("orchestration-presets", I18n.T("presets.title"), I18n.T("presets.description"), children);
}

function councilCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const locked = data.applying || !data.canWrite || data.stale;
    const councilValidation = data.validation.council;
    const fallbackValidation = data.validation.fallback;
    const children = [];
    if (snapshot.council) {
        const models =
            snapshot.council.models.length > 0 ? snapshot.council.models.join(", ") : I18n.T("none");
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
    children.push(
        bodyText(
            `${I18n.T("fallback.title")}: ${
                snapshot.fallback.length > 0 ? snapshot.fallback.join(" → ") : I18n.T("fallback.none")
            }`,
            "fallback-chain"
        )
    );
    children.push(ui.divider({ key: "council-divider" }));
    children.push(ui.text(I18n.T("council.edit.title"), STRONG, { key: "council-edit-title" }));
    children.push(ui.text(I18n.T("council.edit.hint"), MUTED, { key: "council-edit-hint" }));
    children.push(
        formGroup(
            I18n,
            "council-models-input",
            I18n.T("council.models"),
            ui.field({
                key: "council-models-field",
                editor: data.editors.councilModels,
                label: I18n.T("council.models"),
                placeholder: I18n.T("refs.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                multiline: true,
                invalid: Boolean(councilValidation.errors.models),
                disabled: locked,
            }),
            councilValidation.errors.models,
            pickerButton(I18n, "council-models-picker", locked, () => {
                callbacks.onOpenPicker("councilModels");
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "council-synthesizer-input",
            I18n.T("council.synthesizer"),
            ui.field({
                key: "council-synthesizer-field",
                editor: data.editors.councilSynthesizer,
                label: I18n.T("council.synthesizer"),
                placeholder: I18n.T("tier.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(councilValidation.errors.synthesizer),
                disabled: locked,
            }),
            councilValidation.errors.synthesizer,
            pickerButton(I18n, "council-synthesizer-picker", locked, () => {
                callbacks.onOpenPicker("councilSynthesizer");
            })
        )
    );
    children.push(
        actionRow("council-actions", [
            ui.button({
                key: "council-apply",
                text: I18n.T("council.apply"),
                variant: "primary",
                loading: data.applyingTarget === "council",
                disabled: locked || data.loading || !councilValidation.valid || !data.dirty.council,
                onPress: callbacks.onApplyCouncil,
            }),
            revertButton(I18n, "council-revert", data.dirty.council, locked || data.loading, callbacks.onRevertCouncil),
            dirtyNote(I18n, "council-dirty", data.dirty.council),
            ui.button({
                key: "council-clear",
                text: I18n.T("council.clear"),
                variant: "danger",
                size: "normal",
                disabled: locked || data.loading || snapshot.council === null,
                onPress: callbacks.onClearCouncil,
            }),
            applyStatusNode(I18n, data, "council", "orchestration-council-status"),
        ])
    );
    children.push(ui.divider({ key: "fallback-divider" }));
    children.push(ui.text(I18n.T("fallback.title"), STRONG, { key: "fallback-edit-title" }));
    children.push(ui.text(I18n.T("fallback.editHint"), MUTED, { key: "fallback-edit-hint" }));
    children.push(
        formGroup(
            I18n,
            "fallback-input",
            I18n.T("fallback.refs"),
            ui.field({
                key: "fallback-refs-field",
                editor: data.editors.fallbackRefs,
                label: I18n.T("fallback.refs"),
                placeholder: I18n.T("refs.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                multiline: true,
                invalid: Boolean(fallbackValidation.errors.refs),
                disabled: locked,
            }),
            fallbackValidation.errors.refs,
            pickerButton(I18n, "fallback-picker", locked, () => {
                callbacks.onOpenPicker("fallbackRefs");
            })
        )
    );
    children.push(
        actionRow("fallback-actions", [
            ui.button({
                key: "fallback-apply",
                text: I18n.T("fallback.apply"),
                variant: "primary",
                loading: data.applyingTarget === "fallback",
                disabled: locked || data.loading || !fallbackValidation.valid || !data.dirty.fallback,
                onPress: callbacks.onApplyFallback,
            }),
            revertButton(I18n, "fallback-revert", data.dirty.fallback, locked || data.loading, callbacks.onRevertFallback),
            dirtyNote(I18n, "fallback-dirty", data.dirty.fallback),
            applyStatusNode(I18n, data, "fallback", "orchestration-fallback-status"),
        ])
    );
    return card("orchestration-council", I18n.T("council.title"), null, children);
}

function tasksCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const locked = data.applying || !data.canWrite || data.stale;
    const validation = data.validation.task;
    const dirty = data.dirty.task;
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
            ui.col({ key: `task-${task.name}`, w: "full", gap: 2, shrink: true, minW: 0 }, [
                ui.text(task.name, STRONG, { key: `task-${task.name}-name` }),
                mutedText(parts.join(" · "), `task-${task.name}-meta`),
            ])
        );
    }

    children.push(ui.divider({ key: "tasks-editor-divider" }));
    children.push(ui.text(I18n.T("tasks.edit.title"), STRONG, { key: "tasks-edit-title" }));
    children.push(ui.text(I18n.T("tasks.edit.hint"), MUTED, { key: "tasks-edit-hint" }));
    const taskOptions = snapshot.tasks.map((task) => ({ value: task.name, label: task.name }));
    taskOptions.push({ value: NEW_TASK, label: I18n.T("tasks.newOption") });
    children.push(
        formGroup(
            I18n,
            "tasks-target",
            I18n.T("tasks.select"),
            ui.select({
                key: "tasks-target-select",
                label: I18n.T("tasks.select"),
                w: "full",
                value: data.taskTarget,
                options: taskOptions,
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectTaskTarget(event.value);
                    }
                },
            })
        )
    );
    if (data.taskTarget === NEW_TASK) {
        children.push(
            formGroup(
                I18n,
                "tasks-name",
                I18n.T("tasks.name"),
                ui.field({
                    key: "tasks-name-field",
                    editor: data.editors.taskName,
                    label: I18n.T("tasks.name"),
                    placeholder: I18n.T("tasks.name"),
                    w: "full",
                    invalid: Boolean(validation.errors.name),
                    disabled: locked,
                }),
                validation.errors.name
            )
        );
    }
    children.push(
        formGroup(
            I18n,
            "tasks-agent",
            I18n.T("task.agent"),
            ui.field({
                key: "tasks-agent-field",
                editor: data.editors.taskAgent,
                label: I18n.T("task.agent"),
                w: "full",
                disabled: locked,
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "tasks-tier",
            I18n.T("task.tier"),
            ui.select({
                key: "tasks-tier-select",
                label: I18n.T("task.tier"),
                w: "full",
                value: data.taskTier,
                options: tierOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectTaskTier(event.value);
                    }
                },
            }),
            validation.errors.tier
        )
    );
    children.push(
        formGroup(
            I18n,
            "tasks-rank",
            I18n.T("task.rank"),
            ui.field({
                key: "tasks-rank-field",
                editor: data.editors.taskRank,
                label: I18n.T("task.rank"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(validation.errors.rank),
                disabled: locked,
            }),
            validation.errors.rank
        )
    );
    children.push(
        formGroup(
            I18n,
            "tasks-model",
            I18n.T("task.model"),
            ui.field({
                key: "tasks-model-field",
                editor: data.editors.taskModel,
                label: I18n.T("task.model"),
                placeholder: I18n.T("tier.placeholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(validation.errors.model),
                disabled: locked,
            }),
            validation.errors.model,
            pickerButton(I18n, "tasks-model-picker", locked, () => {
                callbacks.onOpenPicker("taskModel");
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "tasks-verify",
            I18n.T("task.verify"),
            ui.select({
                key: "tasks-verify-select",
                label: I18n.T("task.verify"),
                w: "full",
                value: data.taskVerify,
                options: verifyOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectTaskVerify(event.value);
                    }
                },
            }),
            validation.errors.verify
        )
    );
    if (validation.errors.empty) {
        children.push(inlineError(I18n, "tasks-empty-error", validation.errors.empty));
    }
    const selectedTask = snapshot.tasks.find((task) => task.name === data.taskTarget) || null;
    const canRemove = data.taskTarget !== NEW_TASK && selectedTask !== null && selectedTask.source !== "builtin";
    children.push(
        actionRow("tasks-actions", [
            ui.button({
                key: "tasks-apply",
                text: I18n.T("tasks.apply"),
                variant: "primary",
                loading: data.applyingTarget === "tasks",
                disabled: locked || data.loading || !validation.valid || !dirty,
                onPress: callbacks.onApplyTask,
            }),
            revertButton(I18n, "tasks-revert", dirty, locked || data.loading, callbacks.onRevertTask),
            dirtyNote(I18n, "tasks-dirty", dirty),
            ui.button({
                key: "tasks-remove",
                text: I18n.T("tasks.remove"),
                variant: "danger",
                size: "normal",
                disabled: locked || data.loading || !canRemove,
                onPress: callbacks.onRemoveTask,
            }),
            applyStatusNode(I18n, data, "tasks", "orchestration-tasks-status"),
        ])
    );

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

    children.push(ui.divider({ key: "scheduler-editor-divider" }));
    children.push(ui.text(I18n.T("scheduler.edit.title"), STRONG, { key: "scheduler-edit-title" }));
    children.push(ui.text(I18n.T("scheduler.edit.hint"), MUTED, { key: "scheduler-edit-hint" }));
    const schedulerValidation = data.validation.scheduler;
    const schedulerDirty = data.dirty.scheduler;

    children.push(
        formGroup(
            I18n,
            "scheduler-max-concurrent",
            I18n.T("scheduler.maxConcurrent"),
            ui.field({
                key: "scheduler-max-concurrent-field",
                editor: data.editors.schedMaxConcurrent,
                label: I18n.T("scheduler.maxConcurrent"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxConcurrent),
                disabled: locked,
            }),
            schedulerValidation.errors.maxConcurrent
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-max-per-provider",
            I18n.T("scheduler.maxPerProvider"),
            ui.field({
                key: "scheduler-max-per-provider-field",
                editor: data.editors.schedMaxPerProvider,
                label: I18n.T("scheduler.maxPerProvider"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxPerProvider),
                disabled: locked,
            }),
            schedulerValidation.errors.maxPerProvider
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-timeout",
            I18n.T("scheduler.timeout"),
            ui.field({
                key: "scheduler-timeout-field",
                editor: data.editors.schedTimeout,
                label: I18n.T("scheduler.timeout"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.timeout),
                disabled: locked,
            }),
            schedulerValidation.errors.timeout
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-max-attempts",
            I18n.T("scheduler.maxAttempts"),
            ui.field({
                key: "scheduler-max-attempts-field",
                editor: data.editors.schedMaxAttempts,
                label: I18n.T("scheduler.maxAttempts"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxAttempts),
                disabled: locked,
            }),
            schedulerValidation.errors.maxAttempts
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-verification",
            I18n.T("scheduler.verification"),
            ui.select({
                key: "scheduler-verification-select",
                label: I18n.T("scheduler.verification"),
                w: "full",
                value: data.schedulerVerification,
                options: schedulerVerifyOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectSchedulerVerification(event.value);
                    }
                },
            }),
            schedulerValidation.errors.verification
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-max-parallel-verifications",
            I18n.T("scheduler.maxParallelVerifications"),
            ui.field({
                key: "scheduler-max-parallel-verifications-field",
                editor: data.editors.schedMaxParallelVerifications,
                label: I18n.T("scheduler.maxParallelVerifications"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxParallelVerifications),
                disabled: locked,
            }),
            schedulerValidation.errors.maxParallelVerifications
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-allow-parallel-without-paths",
            I18n.T("scheduler.allowParallelWithoutPaths"),
            ui.switch({
                key: "scheduler-allow-parallel-without-paths-switch",
                label: I18n.T("scheduler.allowParallelWithoutPaths"),
                checked: data.schedulerAllowParallelWithoutPaths === true,
                disabled: locked,
                onChange: (event) => {
                    callbacks.onToggleSchedulerAllowParallelWithoutPaths(event && event.checked === true);
                },
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-isolation",
            I18n.T("scheduler.isolation"),
            ui.select({
                key: "scheduler-isolation-select",
                label: I18n.T("scheduler.isolation"),
                w: "full",
                value: data.schedulerIsolation,
                options: isolationOptions(I18n),
                disabled: locked,
                onChange: (event) => {
                    if (event && typeof event.value === "string") {
                        callbacks.onSelectSchedulerIsolation(event.value);
                    }
                },
            }),
            schedulerValidation.errors.isolation
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-workspace-root",
            I18n.T("scheduler.workspaceRoot"),
            ui.field({
                key: "scheduler-workspace-root-field",
                editor: data.editors.schedWorkspaceRoot,
                label: I18n.T("scheduler.workspaceRoot"),
                placeholder: I18n.T("scheduler.workspaceRootPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                disabled: locked,
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-workspace-ttl",
            I18n.T("scheduler.workspaceTtl"),
            ui.field({
                key: "scheduler-workspace-ttl-field",
                editor: data.editors.schedWorkspaceTtl,
                label: I18n.T("scheduler.workspaceTtl"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.workspaceTtl),
                disabled: locked,
            }),
            schedulerValidation.errors.workspaceTtl
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-workspace-setup",
            I18n.T("scheduler.workspaceSetup"),
            ui.field({
                key: "scheduler-workspace-setup-field",
                editor: data.editors.schedWorkspaceSetup,
                label: I18n.T("scheduler.workspaceSetup"),
                placeholder: I18n.T("scheduler.workspaceSetupPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                multiline: true,
                invalid: Boolean(schedulerValidation.errors.workspaceSetup),
                disabled: locked,
            }),
            schedulerValidation.errors.workspaceSetup
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-keep-failed-workspaces",
            I18n.T("scheduler.keepFailed"),
            ui.switch({
                key: "scheduler-keep-failed-workspaces-switch",
                label: I18n.T("scheduler.keepFailed"),
                checked: data.schedulerKeepFailedWorkspaces === true,
                disabled: locked,
                onChange: (event) => {
                    callbacks.onToggleSchedulerKeepFailedWorkspaces(event && event.checked === true);
                },
            })
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-max-cost",
            I18n.T("scheduler.maxCost"),
            ui.field({
                key: "scheduler-max-cost-field",
                editor: data.editors.schedMaxCost,
                label: I18n.T("scheduler.maxCost"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxCost),
                disabled: locked,
            }),
            schedulerValidation.errors.maxCost
        )
    );
    children.push(
        formGroup(
            I18n,
            "scheduler-max-tokens",
            I18n.T("scheduler.maxTokens"),
            ui.field({
                key: "scheduler-max-tokens-field",
                editor: data.editors.schedMaxTokens,
                label: I18n.T("scheduler.maxTokens"),
                placeholder: I18n.T("scheduler.defaultPlaceholder"),
                w: "full",
                dir: "ltr",
                mono: true,
                invalid: Boolean(schedulerValidation.errors.maxTokens),
                disabled: locked,
            }),
            schedulerValidation.errors.maxTokens
        )
    );
    children.push(
        actionRow("scheduler-actions", [
            ui.button({
                key: "scheduler-apply",
                text: I18n.T("scheduler.apply"),
                variant: "primary",
                loading: data.applyingTarget === "scheduler",
                disabled: locked || data.loading || !schedulerValidation.valid || !schedulerDirty,
                onPress: callbacks.onApplyScheduler,
            }),
            revertButton(I18n, "scheduler-revert", schedulerDirty, locked || data.loading, callbacks.onRevertScheduler),
            dirtyNote(I18n, "scheduler-dirty", schedulerDirty),
            applyStatusNode(I18n, data, "scheduler", "orchestration-scheduler-status"),
        ])
    );
    return card("orchestration-tasks", I18n.T("tasks.title"), I18n.T("tasks.description"), children);
}

function setupErrorCopy(I18n, code) {
    if (code === "offline") {
        return [I18n.T("offline.title"), I18n.T("setup.error.offline")];
    }
    if (code === "stale") {
        return [I18n.T("stale.title"), I18n.T("stale.description")];
    }
    if (code === "invalid") {
        return [I18n.T("setup.error.title"), I18n.T("setup.error.invalid")];
    }
    return [I18n.T("setup.error.title"), I18n.T("setup.error.request")];
}

function planTierLine(I18n, entry) {
    const model = entry.resolved || entry.selection || I18n.T("unresolved");
    return `${I18n.T(`tier.${entry.tier}`)}: ${model} · ${I18n.T("source")}: ${entry.source}`;
}

function setupCard(I18n, data, callbacks) {
    const setup = data.setup;
    const validation = data.validation.setup;
    const locked = data.applying || !data.canWrite || data.stale;
    const busy = setup.phase === "loading";
    const fieldsDisabled = locked || busy;
    const previewDisabled = data.applying || data.stale || data.loading || busy || !validation.valid;
    const children = [];
    children.push(ui.text(I18n.T("setup.hint"), MUTED, { key: "setup-hint" }));

    for (const tier of state.TIERS) {
        const errorKey = validation.errors[tier] || null;
        children.push(
            formGroup(
                I18n,
                `setup-tier-${tier}`,
                I18n.T(`tier.${tier}`),
                ui.field({
                    key: `setup-tier-input-${tier}`,
                    editor: data.editors[
                        tier === "small" ? "setupSmall" : tier === "medium" ? "setupMedium" : "setupStrong"
                    ],
                    label: I18n.T(`tier.${tier}`),
                    placeholder: I18n.T("tier.placeholder"),
                    w: "full",
                    dir: "ltr",
                    mono: true,
                    invalid: Boolean(errorKey),
                    disabled: fieldsDisabled,
                }),
                errorKey,
                pickerButton(I18n, `setup-tier-picker-${tier}`, fieldsDisabled, () => {
                    callbacks.onOpenPicker(`setup:${tier}`);
                })
            )
        );
    }

    children.push(
        actionRow("setup-actions", [
            ui.button({
                key: "setup-preview",
                text: I18n.T("setup.preview"),
                variant: "neutral",
                loading: busy && setup.purpose === "preview",
                disabled: previewDisabled,
                onPress: callbacks.onSetupPreview,
            }),
            revertButton(I18n, "setup-revert", data.dirty.setup, fieldsDisabled, callbacks.onRevertSetup),
            dirtyNote(I18n, "setup-dirty", data.dirty.setup),
            applyStatusNode(I18n, data, "setup", "orchestration-setup-status"),
        ])
    );

    if (setup.phase === "error") {
        const copy = setupErrorCopy(I18n, setup.error);
        children.push(
            noticePanel(I18n, "setup-error", copy[0], copy[1], I18n.T("retry"), callbacks.onSetupRetry)
        );
    }

    if (busy) {
        children.push(
            ui.row({ key: "setup-loading", w: "full", gap: 8, align: "center", wrap: true }, [
                ui.loader({ key: "setup-loading-spinner", size: 16 }),
                ui.text(
                    I18n.T(setup.purpose === "preview" ? "setup.previewing" : "setup.loading"),
                    MUTED,
                    { key: "setup-loading-label" }
                ),
            ])
        );
    }

    if (setup.phase === "ready" && setup.plan) {
        const plan = setup.plan;
        children.push(ui.divider({ key: "setup-preview-divider" }));
        children.push(ui.text(I18n.T("setup.preview.title"), STRONG, { key: "setup-preview-title" }));
        if (plan.summary) {
            children.push(bodyText(`${I18n.T("setup.preview.summary")}: ${plan.summary}`, "setup-preview-summary"));
        }
        children.push(ui.text(I18n.T("setup.preview.tiers"), STRONG, { key: "setup-preview-tiers-title" }));
        if (plan.tiers.length === 0) {
            children.push(mutedText(I18n.T("unresolved"), "setup-preview-tiers-empty"));
        } else {
            for (const entry of plan.tiers) {
                children.push(bodyText(planTierLine(I18n, entry), `setup-preview-tier-${entry.tier}`));
            }
        }
        children.push(ui.text(I18n.T("setup.preview.diagnostics"), STRONG, { key: "setup-preview-diagnostics-title" }));
        if (plan.diagnostics.length === 0) {
            children.push(mutedText(I18n.T("setup.preview.noDiagnostics"), "setup-preview-diagnostics-empty"));
        } else {
            for (let index = 0; index < plan.diagnostics.length; index++) {
                const diagnostic = plan.diagnostics[index];
                const prefix = diagnostic.tier ? `${I18n.T(`tier.${diagnostic.tier}`)}: ` : "";
                children.push(
                    ui.text(`${prefix}${diagnostic.message}`, ERROR, {
                        key: `setup-preview-diagnostic-${index}`,
                        role: "alert",
                    })
                );
            }
        }
        children.push(ui.text(I18n.T("setup.preview.patch"), STRONG, { key: "setup-preview-patch-title" }));
        children.push(
            ui.code({
                key: "setup-preview-patch-code",
                content: JSON.stringify(plan.patch, null, 2),
                language: "json",
                wrap: true,
                maxLines: 14,
                w: "full",
            })
        );
        children.push(mutedText(I18n.T("setup.preview.restart"), "setup-preview-restart"));
        if (setup.blocked) {
            children.push(ui.text(I18n.T("setup.preview.blocked"), ERROR, { key: "setup-preview-blocked", role: "alert" }));
        }
        if (setup.previewStale) {
            children.push(
                ui.text(I18n.T("setup.preview.stale"), WARNING, { key: "setup-preview-stale", role: "status" })
            );
        }
        children.push(
            actionRow("setup-apply-actions", [
                ui.button({
                    key: "setup-apply",
                    text: I18n.T("setup.apply"),
                    variant: "primary",
                    loading: data.applyingTarget === "setup",
                    disabled:
                        locked ||
                        data.loading ||
                        busy ||
                        !validation.valid ||
                        setup.blocked ||
                        setup.previewStale,
                    onPress: callbacks.onSetupApply,
                }),
            ])
        );
    }

    return card("orchestration-setup", I18n.T("setup.title"), I18n.T("setup.description"), children);
}

function pickerTargetLabel(I18n, target) {
    if (target.startsWith("tier:")) {
        const tier = target.slice("tier:".length);
        return I18n.T("picker.target.tier", { tier: I18n.T(`tier.${tier}`) });
    }
    if (target.startsWith("setup:")) {
        const tier = target.slice("setup:".length);
        return I18n.T("picker.target.setupTier", { tier: I18n.T(`tier.${tier}`) });
    }
    if (target === "agentModels") return I18n.T("picker.target.agentModels");
    if (target === "choiceModel") return I18n.T("picker.target.choiceModel");
    if (target === "councilModels") return I18n.T("picker.target.councilModels");
    if (target === "councilSynthesizer") return I18n.T("picker.target.councilSynthesizer");
    if (target === "fallbackRefs") return I18n.T("picker.target.fallbackRefs");
    if (target === "taskModel") return I18n.T("picker.target.taskModel");
    return target;
}

function pickerTargetEditor(data) {
    const target = data.picker.target;
    if (target === "agentModels") return data.editors.agentModels;
    if (target === "choiceModel") return data.editors.choiceModel;
    if (target === "councilModels") return data.editors.councilModels;
    if (target === "councilSynthesizer") return data.editors.councilSynthesizer;
    if (target === "fallbackRefs") return data.editors.fallbackRefs;
    if (target === "taskModel") return data.editors.taskModel;
    if (target.startsWith("tier:")) return data.editors[target.slice("tier:".length)] || null;
    if (target.startsWith("setup:")) {
        const tier = target.slice("setup:".length);
        const key = tier === "small" ? "setupSmall" : tier === "medium" ? "setupMedium" : "setupStrong";
        return data.editors[key] || null;
    }
    return null;
}

function modelPickerCard(I18n, data, callbacks) {
    const picker = data.picker;
    const locked = data.applying || !data.canWrite || data.stale || data.loading;
    const editor = pickerTargetEditor(data);
    const query = data.editors.modelSearch.Text();
    const filtered = state.filterModelOptions(data.models, query);
    const children = [];
    children.push(
        ui.field({
            key: "orchestration-picker-search",
            editor: data.editors.modelSearch,
            label: I18n.T("picker.search"),
            placeholder: I18n.T("picker.search"),
            icon: "magnifying-glass",
            clearable: query.length > 0,
            w: "full",
            disabled: locked,
        })
    );
    children.push(
        mutedText(
            I18n.T("picker.results", { shown: filtered.length, total: data.models.length }),
            "orchestration-picker-results"
        )
    );
    if (data.models.length === 0) {
        children.push(mutedText(I18n.T("picker.empty"), "orchestration-picker-empty"));
    } else if (filtered.length === 0) {
        children.push(mutedText(I18n.T("picker.noMatch"), "orchestration-picker-no-match"));
    } else {
        const selectedRefs =
            picker.multi && editor ? state.parseRefList(editor.Text()) : [];
        const selectedSingle = !picker.multi && editor ? editor.Text().trim() : "";
        const options = filtered.map((model) => {
            const selected = picker.multi ? selectedRefs.includes(model.ref) : selectedSingle === model.ref;
            const optionChildren = [
                ui.col({ key: `picker-option-copy-${model.ref}`, w: "full", grow: 1, gap: 1, shrink: true, minW: 0 }, [
                    ui.text(model.name, {
                        key: `picker-option-name-${model.ref}`,
                        size: 13,
                        weight: "medium",
                        lineHeight: 18,
                        color: "text-strong",
                        wrap: true,
                    }),
                    ui.text(`${model.provider} · ${model.ref}`, {
                        key: `picker-option-ref-${model.ref}`,
                        size: 12,
                        weight: "regular",
                        lineHeight: 16,
                        color: "text-weak",
                        mono: true,
                        wrap: true,
                        selectable: true,
                        dir: "ltr",
                    }),
                ]),
            ];
            if (selected) {
                optionChildren.push(
                    ui.badge({
                        key: `picker-option-selected-${model.ref}`,
                        text: I18n.T("picker.selected"),
                    })
                );
            }
            return ui.option(
                {
                    key: `picker-option-${model.ref}`,
                    direction: "row",
                    label: `${model.name} ${model.provider} ${model.ref}`,
                    selected,
                    disabled: locked,
                    w: "full",
                    px: 8,
                    py: 6,
                    gap: 8,
                    radius: 6,
                    align: "center",
                    hover: "surface-hover",
                    hoverTransition: "instant",
                    onPress: () => {
                        callbacks.onPickModel(model.ref);
                    },
                },
                optionChildren
            );
        });
        children.push(
            ui.listbox(
                {
                    key: "orchestration-picker-list",
                    label: I18n.T("picker.title"),
                    w: "full",
                    maxH: 280,
                    scrollY: true,
                    gap: 2,
                    shrink: true,
                    minH: 0,
                    focusGroup: true,
                    disabled: locked,
                },
                options
            )
        );
    }
    const actions = [];
    if (picker.multi) {
        actions.push(
            ui.button({
                key: "orchestration-picker-done",
                text: I18n.T("picker.done"),
                variant: "primary",
                disabled: locked,
                onPress: callbacks.onClosePicker,
            })
        );
    } else {
        actions.push(
            ui.button({
                key: "orchestration-picker-clear",
                text: I18n.T("picker.clear"),
                variant: "ghost",
                disabled: locked || editor === null || editor.Text().trim() === "",
                onPress: callbacks.onClearModel,
            })
        );
        actions.push(
            ui.button({
                key: "orchestration-picker-close",
                text: I18n.T("picker.close"),
                variant: "neutral",
                disabled: locked,
                onPress: callbacks.onClosePicker,
            })
        );
    }
    children.push(actionRow("orchestration-picker-actions", actions));
    const title = pickerTargetLabel(I18n, picker.target);
    const hint = picker.multi ? I18n.T("picker.multiHint") : I18n.T("picker.singleHint");
    return card("orchestration-picker", title, hint, children);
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

function sectionContent(I18n, data, callbacks) {
    if (data.section === "setup") {
        return [setupCard(I18n, data, callbacks)];
    }
    if (data.section === "tiers") {
        return [tiersCard(I18n, data, callbacks)];
    }
    if (data.section === "agents") {
        return [agentsCard(I18n, data, callbacks)];
    }
    if (data.section === "presets") {
        return [presetsCard(I18n, data, callbacks)];
    }
    if (data.section === "council") {
        return [councilCard(I18n, data, callbacks)];
    }
    if (data.section === "tasks") {
        return [tasksCard(I18n, data, callbacks)];
    }
    if (data.section === "flags") {
        return [flagsCard(I18n, data.snapshot), configCard(I18n, data.snapshot)];
    }
    return [overviewCard(I18n, data.snapshot)];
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
        } else if (data.error === "invalid") {
            node = messagePanel(
                I18n,
                "orchestration-invalid",
                I18n.T("error.invalid.title"),
                I18n.T("error.invalid.description"),
                I18n.T("retry"),
                callbacks.onRetry
            );
        } else if (data.error === "request") {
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
    if (data.stale) {
        children.push(
            noticePanel(
                I18n,
                "orchestration-stale",
                I18n.T("stale.title"),
                I18n.T("stale.description"),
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
            disabled: data.applying,
            onPress: callbacks.onRefresh,
        }),
    ];
    if (data.loading) {
        toolbar.push(ui.text(I18n.T("refreshing"), MUTED, { key: "orchestration-refreshing" }));
    }
    if (!data.canWrite) {
        toolbar.push(ui.text(I18n.T("readOnly.note"), SMALL, { key: "orchestration-readonly" }));
    }
    children.push(
        ui.row({ key: "orchestration-toolbar", w: "full", gap: 8, align: "center", wrap: true }, toolbar)
    );
    children.push(sectionNav(I18n, data, callbacks));
    if (data.picker) {
        children.push(modelPickerCard(I18n, data, callbacks));
    } else {
        for (const node of sectionContent(I18n, data, callbacks)) {
            children.push(node);
        }
    }
    return ui.col({ key: "orchestration-content", w: "full", gap: 14, shrink: true, minW: 0 }, children);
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
        ui.col({ key: "orchestration-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16, shrink: true }, [
            view.body(I18n, data, callbacks),
        ]),
    ]);
};

view.page = function (I18n, data, callbacks) {
    return ui.col({ key: "orchestration-page", w: "full", gap: 14, shrink: true, minW: 0 }, [
        view.body(I18n, data, callbacks),
    ]);
};

module.exports = view;
