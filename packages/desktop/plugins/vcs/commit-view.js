// The /commit dialog: loading preview, clear error state, confirm preview with
// staged/unstaged/untracked files, warnings, orchestration guidance, editable
// message, amend/signoff/push toggles, and cancel/commit actions.

const ui = require("@opencode/ui");

const commitView = {};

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

const FILES = Object.freeze({
    w: "full",
    gap: 6,
    pad: 10,
    radius: 6,
    fill: "surface-1",
    border: "border-base",
    borderWidth: 0.5,
});

function marker(file) {
    if (file.conflict) return "!";
    if (file.untracked) return "?";
    if (file.status === "added") return "A";
    if (file.status === "deleted") return "D";
    return "M";
}

function markerColor(file) {
    if (file.conflict) return "status-danger";
    if (file.status === "added") return "status-success";
    if (file.status === "deleted") return "status-danger";
    return "status-warning";
}

function text(content, style, key) {
    return ui.text(content, style, { key });
}

function inputActions(I18n, children) {
    return ui.row({ key: "vcs-commit-actions", w: "full", gap: 8, align: "center", wrap: true }, children);
}

function statePanel(key, children) {
    return ui.frame({ ...FILES, key, pad: 16 }, children);
}

function loadingState(I18n, callbacks) {
    return statePanel("vcs-commit-loading", [
        ui.row({ key: "vcs-commit-loading-row", w: "full", gap: 8, align: "center", justify: "center", wrap: true }, [
            ui.loader({ key: "vcs-commit-loading-spinner", size: 18 }),
            text(I18n.T("commit.loading"), MUTED, "vcs-commit-loading-label"),
        ]),
        inputActions(I18n, [
            ui.button({
                key: "vcs-commit-loading-cancel",
                text: I18n.T("cancel"),
                variant: "neutral",
                onPress: callbacks.onCancel,
            }),
        ]),
    ]);
}

function errorState(I18n, data, callbacks) {
    return statePanel("vcs-commit-error", [
        ui.col({ key: "vcs-commit-error-copy", w: "full", gap: 4 }, [
            text(I18n.T("commit.error.title"), TITLE, "vcs-commit-error-title"),
            text(data.message || I18n.T("commit.error.description"), BODY, "vcs-commit-error-message"),
        ]),
        inputActions(I18n, [
            ui.button({
                key: "vcs-commit-retry",
                text: I18n.T("retry"),
                variant: "neutral",
                onPress: callbacks.onRetry,
            }),
            ui.button({
                key: "vcs-commit-error-cancel",
                text: I18n.T("cancel"),
                variant: "ghost",
                onPress: callbacks.onCancel,
            }),
        ]),
    ]);
}

function fileSection(I18n, key, titleKey, files) {
    if (!files || files.length === 0) return [];
    const children = [
        ui.text(`${I18n.T(titleKey)} · ${files.length}`, SMALL, { key: `${key}-title` }),
    ];
    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        children.push(
            ui.row({ key: `${key}-${index}`, w: "full", gap: 8, align: "center", wrap: true }, [
                ui.text(marker(file), {
                    key: `${key}-${index}-marker`,
                    size: 12,
                    weight: "semibold",
                    lineHeight: 16,
                    color: markerColor(file),
                    mono: true,
                    wrap: false,
                    label: I18n.T(`status.${file.status}`),
                }),
                ui.text(file.file, MONO, { key: `${key}-${index}-file`, grow: 1, minW: 0 }),
            ])
        );
    }
    return children;
}

function warningsNode(I18n, data) {
    const children = [];
    const preview = data.preview;
    const warnings = [];
    if (preview.detached) warnings.push({ text: I18n.T("commit.warning.detached") });
    if (preview.merge) warnings.push({ text: I18n.T("commit.warning.merge") });
    if (preview.rebase) warnings.push({ text: I18n.T("commit.warning.rebase") });
    if (preview.cherryPick) warnings.push({ text: I18n.T("commit.warning.cherryPick") });
    if (preview.conflict) warnings.push({ text: I18n.T("commit.warning.conflict"), danger: true });
    if (data.mode === "all") warnings.push({ text: I18n.T("commit.warning.all") });
    if (data.orchestrationSummary) {
        for (const warning of data.orchestrationSummary.warnings) warnings.push({ text: warning });
    }
    for (let index = 0; index < warnings.length; index++) {
        const warning = warnings[index];
        children.push(
            ui.text(warning.text, {
                key: `vcs-commit-warning-${index}`,
                size: 12,
                weight: "regular",
                lineHeight: 18,
                color: warning.danger ? "status-danger" : "status-warning",
                wrap: true,
                role: "alert",
            })
        );
    }
    return children;
}

function confirmState(I18n, data, callbacks) {
    const preview = data.preview;
    const summary = data.orchestrationSummary;
    const children = [];
    children.push(
        text(
            `${I18n.T("commit.branch")}: ${preview.branch} · ${I18n.T("commit.head")}: ${preview.head || I18n.T("overview.none")}`,
            MUTED,
            "vcs-commit-branch"
        )
    );
    if (summary) {
        for (let index = 0; index < summary.lines.length; index++) {
            children.push(text(summary.lines[index], MUTED, `vcs-commit-orchestration-${index}`));
        }
        if (summary.suggestion) {
            children.push(
                ui.text(summary.suggestion, {
                    key: "vcs-commit-suggestion",
                    size: 12,
                    weight: "semibold",
                    lineHeight: 18,
                    color: "status-success",
                    wrap: true,
                })
            );
        }
    }
    children.push(...warningsNode(I18n, data));

    const staged = fileSection(I18n, "vcs-commit-staged", "commit.staged", preview.staged);
    const unstaged = fileSection(I18n, "vcs-commit-unstaged", "commit.unstaged", preview.unstaged);
    const untracked = fileSection(I18n, "vcs-commit-untracked", "commit.untracked", preview.untracked);
    const fileChildren = [...staged, ...unstaged, ...untracked];
    if (fileChildren.length === 0) {
        fileChildren.push(text(I18n.T("commit.empty"), MUTED, "vcs-commit-empty"));
    }
    children.push(
        ui.col({ ...FILES, key: "vcs-commit-files" }, [
            text(I18n.T("commit.files"), SMALL, "vcs-commit-files-title"),
            ...fileChildren,
        ])
    );

    const stats = [];
    if (preview.stagedStat) stats.push(`${I18n.T("commit.staged")}: ${preview.stagedStat}`);
    if (preview.unstagedStat) stats.push(`${I18n.T("commit.unstaged")}: ${preview.unstagedStat}`);
    for (let index = 0; index < stats.length; index++) {
        children.push(text(stats[index], MUTED, `vcs-commit-stat-${index}`));
    }

    children.push(
        ui.field({
            key: "vcs-commit-message",
            editor: data.messageEditor,
            w: "full",
            multiline: true,
            disabled: data.generating,
            label: I18n.T("commit.message"),
            placeholder: I18n.T("commit.messagePlaceholder"),
        })
    );

    if (data.canGenerate || data.generating) {
        const generateRow = [];
        if (data.canGenerate) {
            generateRow.push(
                ui.button({
                    key: "vcs-commit-generate",
                    text: I18n.T("commit.generate"),
                    variant: "neutral",
                    size: "small",
                    loading: data.generating,
                    disabled: data.generating,
                    onPress: callbacks.onGenerate,
                })
            );
        }
        if (data.generating) {
            generateRow.push(text(I18n.T("commit.generating"), MUTED, "vcs-commit-generating"));
        }
        children.push(
            ui.row({ key: "vcs-commit-generate-row", w: "full", gap: 8, align: "center", wrap: true }, generateRow)
        );
    }

    children.push(
        ui.row({ key: "vcs-commit-toggles", w: "full", gap: 12, align: "center", wrap: true }, [
            ui.checkbox({
                key: "vcs-commit-amend",
                text: I18n.T("commit.amend"),
                checked: data.toggles.amend,
                disabled: data.generating,
                onChange: (event) => callbacks.onToggle("amend", event && event.checked === true),
            }),
            ui.checkbox({
                key: "vcs-commit-signoff",
                text: I18n.T("commit.signoff"),
                checked: data.toggles.signoff,
                disabled: data.generating,
                onChange: (event) => callbacks.onToggle("signoff", event && event.checked === true),
            }),
            ui.checkbox({
                key: "vcs-commit-push",
                text: I18n.T("commit.push"),
                checked: data.toggles.push,
                disabled: data.generating,
                onChange: (event) => callbacks.onToggle("push", event && event.checked === true),
            }),
        ])
    );

    if (data.generationError) {
        children.push(
            ui.text(I18n.T("commit.generateFailed", { message: data.generationError }), {
                key: "vcs-commit-generation-error",
                size: 12,
                weight: "regular",
                lineHeight: 18,
                color: "status-danger",
                wrap: true,
                role: "alert",
            })
        );
    }
    if (data.submitError) {
        children.push(
            ui.text(data.submitError, {
                key: "vcs-commit-submit-error",
                size: 12,
                weight: "regular",
                lineHeight: 18,
                color: "status-danger",
                wrap: true,
                role: "alert",
            })
        );
    }

    children.push(
        inputActions(I18n, [
            ui.button({
                key: "vcs-commit-cancel",
                text: I18n.T("cancel"),
                variant: "neutral",
                onPress: callbacks.onCancel,
            }),
            ui.button({
                key: "vcs-commit-submit",
                text: I18n.T("commit.submit"),
                variant: "contrast",
                disabled: data.generating,
                loading: data.generating,
                onPress: callbacks.onSubmit,
            }),
        ])
    );

    return ui.col({ key: "vcs-commit-confirm", w: "full", gap: 12 }, children);
}

commitView.dialog = function (I18n, data, callbacks) {
    const title =
        data.mode === "all" ? I18n.T("commit.allTitle") : I18n.T("commit.stagedTitle");
    let body;
    if (data.phase === "loading") body = loadingState(I18n, callbacks);
    else if (data.phase === "error") body = errorState(I18n, data, callbacks);
    else if (data.phase === "confirm") body = confirmState(I18n, data, callbacks);
    else body = loadingState(I18n, callbacks);
    return ui.col({ key: "vcs-commit-dialog", w: "full", h: "full", gap: 0 }, [
        ui.dialogHeader({
            key: "vcs-commit-dialog-header",
            title,
            description: I18n.T("commit.dialogDescription"),
            closeLabel: I18n.T("common.close"),
            wrapTitle: false,
        }),
        ui.col({ key: "vcs-commit-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16 }, [
            body,
        ]),
    ]);
};

module.exports = commitView;
