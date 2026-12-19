// The VCS view: repository summary, changed files, branches, and a bounded
// diff preview for the `/vcs` dialog and the Settings page. All state comes
// from the normalized snapshot in state.js; the base and diff sections
// degrade to an unavailable note instead of failing the whole view.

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

const MARKER_STYLE = {
    added: { size: 12, weight: "semibold", lineHeight: 16, color: "status-success", mono: true, wrap: false },
    deleted: { size: 12, weight: "semibold", lineHeight: 16, color: "status-danger", mono: true, wrap: false },
    modified: { size: 12, weight: "semibold", lineHeight: 16, color: "status-warning", mono: true, wrap: false },
};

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

function statsText(I18n, totals) {
    return I18n.T("diff.stats", { additions: totals.additions, deletions: totals.deletions });
}

function fileRow(I18n, key, row) {
    const style = MARKER_STYLE[row.status] || MARKER_STYLE.modified;
    return ui.row({ key, w: "full", gap: 8, align: "center", wrap: true }, [
        ui.text(state.marker(row.status), { ...style, key: `${key}-marker`, label: I18n.T(`status.${row.status}`) }),
        monoText(row.file, `${key}-file`),
        ui.text(statsText(I18n, row), { ...MUTED, key: `${key}-stats` }),
    ]);
}

function overviewCard(I18n, data) {
    const snapshot = data.snapshot;
    const info = snapshot.info;
    const children = [];
    if (!state.hasRepository(info)) {
        children.push(mutedText(I18n.T("overview.noRepository"), "vcs-overview-norepo"));
        if (data.directory) {
            children.push(monoText(data.directory, "vcs-overview-directory"));
        }
        return card("vcs-overview", I18n.T("overview.title"), null, children);
    }
    const dirty = snapshot.status.length > 0;
    children.push(
        ui.row({ key: "vcs-overview-state", w: "full", gap: 8, align: "center", wrap: true }, [
            ui.icon("vcs", { key: "vcs-overview-icon", size: 16, color: "icon-weak" }),
            ui.text(dirty ? I18n.T("status.dirty", { count: snapshot.status.length }) : I18n.T("status.clean"), {
                key: "vcs-overview-dirty",
                size: 13,
                weight: "semibold",
                lineHeight: 18,
                color: dirty ? "status-warning" : "status-success",
                wrap: true,
                role: "status",
            }),
            ui.text(statsText(I18n, snapshot.statusTotals), { ...MUTED, key: "vcs-overview-stats" }),
        ])
    );
    const current = info.current || I18n.T("overview.detached");
    children.push(bodyText(`${I18n.T("overview.branch")}: ${current}`, "vcs-overview-branch"));
    children.push(
        bodyText(`${I18n.T("overview.defaultBranch")}: ${info.defaultBranch || I18n.T("overview.none")}`, "vcs-overview-default")
    );
    if (info.provider) {
        children.push(bodyText(`${I18n.T("overview.provider")}: ${info.provider}`, "vcs-overview-provider"));
    }
    if (snapshot.base) {
        const source = snapshot.base.source ? ` · ${snapshot.base.source}` : "";
        children.push(
            bodyText(`${I18n.T("overview.base")}: ${snapshot.base.name} (${snapshot.base.ref})${source}`, "vcs-overview-base")
        );
    } else {
        children.push(bodyText(`${I18n.T("overview.base")}: ${I18n.T("overview.none")}`, "vcs-overview-base"));
    }
    if (data.directory) {
        children.push(mutedText(`${I18n.T("overview.directory")}: ${data.directory}`, "vcs-overview-directory"));
    }
    return card("vcs-overview", I18n.T("overview.title"), null, children);
}

function statusCard(I18n, snapshot) {
    const children = [];
    const rows = snapshot.status;
    if (rows.length === 0) {
        children.push(mutedText(I18n.T("status.empty"), "vcs-status-empty"));
        return card("vcs-changes", I18n.T("status.title"), null, children);
    }
    const shown = rows.slice(0, state.MAX_FILES);
    for (let index = 0; index < shown.length; index++) {
        if (index > 0) {
            children.push(ui.divider({ key: `vcs-status-divider-${index}` }));
        }
        children.push(fileRow(I18n, `vcs-status-${index}`, shown[index]));
    }
    if (rows.length > shown.length) {
        children.push(
            mutedText(I18n.T("status.more", { shown: shown.length, total: rows.length }), "vcs-status-more")
        );
    }
    return card("vcs-changes", I18n.T("status.title"), I18n.T("status.description"), children);
}

function branchSection(I18n, key, titleKey, names, current, defaultBranch) {
    const children = [ui.text(I18n.T(titleKey, { count: names.length }), SMALL, { key: `${key}-heading` })];
    const shown = names.slice(0, state.MAX_BRANCHES_PER_SECTION);
    if (shown.length === 0) {
        children.push(mutedText(I18n.T("branches.empty"), `${key}-empty`));
        return children;
    }
    for (let index = 0; index < shown.length; index++) {
        const name = shown[index];
        const tags = [];
        if (name === current) {
            tags.push(I18n.T("branches.current"));
        }
        if (name === defaultBranch) {
            tags.push(I18n.T("branches.default"));
        }
        const row = [monoText(name, `${key}-${index}-name`)];
        if (tags.length > 0) {
            row.push(
                ui.text(tags.join(" · "), {
                    key: `${key}-${index}-tags`,
                    size: 11,
                    weight: "medium",
                    lineHeight: 16,
                    color: "status-success",
                    wrap: true,
                })
            );
        }
        children.push(
            ui.row({ key: `${key}-${index}`, w: "full", gap: 8, align: "center", wrap: true }, row)
        );
    }
    if (names.length > shown.length) {
        children.push(mutedText(I18n.T("branches.more", { shown: shown.length, total: names.length }), `${key}-more`));
    }
    return children;
}

function branchesCard(I18n, data) {
    const snapshot = data.snapshot;
    const query = data.searchEditor.Text();
    const local = state.filterByQuery(snapshot.localBranches, query);
    const remote = state.filterByQuery(snapshot.remoteBranches, query);
    const unmatched = query.trim() !== "" && local.length === 0 && remote.length === 0;
    const children = [
        ui.field({
            key: "vcs-branch-search",
            editor: data.searchEditor,
            variant: "filter",
            placeholder: I18n.T("branches.searchPlaceholder"),
            w: "full",
            clearable: query !== "",
        }),
    ];
    if (unmatched) {
        children.push(mutedText(I18n.T("branches.noMatch"), "vcs-branches-nomatch"));
    }
    children.push(...branchSection(I18n, "vcs-branches-local", "branches.local", local, snapshot.info.current, snapshot.info.defaultBranch));
    children.push(ui.divider({ key: "vcs-branches-divider" }));
    children.push(...branchSection(I18n, "vcs-branches-remote", "branches.remote", remote, snapshot.info.current, snapshot.info.defaultBranch));
    children.push(mutedText(I18n.T("branches.note"), "vcs-branches-note"));
    const description = I18n.T("branches.description", { count: snapshot.branchCount });
    return card("vcs-branches", I18n.T("branches.title"), description, children);
}

function modeButtons(I18n, data, callbacks) {
    return ui.row(
        { key: "vcs-diff-modes", w: "full", gap: 8, align: "center", wrap: true },
        state.MODES.map((mode) =>
            ui.button({
                key: `vcs-diff-mode-${mode}`,
                text: I18n.T(`diff.mode.${mode}`),
                variant: data.diffMode === mode ? "primary" : "neutral",
                size: "small",
                disabled: data.loading,
                onPress: () => callbacks.onDiffMode(mode),
            })
        )
    );
}

function diffCard(I18n, data, callbacks) {
    const snapshot = data.snapshot;
    const children = [modeButtons(I18n, data, callbacks)];
    if (snapshot.diff === null) {
        children.push(mutedText(I18n.T("diff.unavailable"), "vcs-diff-unavailable"));
        return card("vcs-diff", I18n.T("diff.title"), I18n.T("diff.description"), children);
    }
    const rows = snapshot.diff;
    if (rows.length === 0) {
        children.push(mutedText(I18n.T("diff.empty"), "vcs-diff-empty"));
        return card("vcs-diff", I18n.T("diff.title"), I18n.T("diff.description"), children);
    }
    children.push(
        ui.text(
            `${I18n.T("diff.modeLabel")}: ${I18n.T(`diff.mode.${snapshot.diffMode}`)} · ${statsText(I18n, snapshot.diffTotals)}`,
            MUTED,
            { key: "vcs-diff-summary" }
        )
    );
    const shown = rows.slice(0, state.MAX_FILES);
    const withPatch = Math.min(shown.length, state.MAX_PATCH_FILES);
    for (let index = 0; index < shown.length; index++) {
        const row = shown[index];
        if (index > 0) {
            children.push(ui.divider({ key: `vcs-diff-divider-${index}` }));
        }
        children.push(fileRow(I18n, `vcs-diff-${index}`, row));
        if (index < withPatch && row.excerpt !== "") {
            children.push(monoText(row.excerpt, `vcs-diff-${index}-patch`));
            if (row.truncated) {
                children.push(mutedText(I18n.T("diff.truncated"), `vcs-diff-${index}-truncated`));
            }
        }
    }
    if (rows.length > shown.length) {
        children.push(mutedText(I18n.T("diff.moreFiles", { shown: shown.length, total: rows.length }), "vcs-diff-more"));
    } else if (rows.length > withPatch) {
        children.push(
            mutedText(I18n.T("diff.moreFiles", { shown: withPatch, total: rows.length }), "vcs-diff-more")
        );
    }
    return card("vcs-diff", I18n.T("diff.title"), I18n.T("diff.description"), children);
}

view.body = function (I18n, data, callbacks) {
    const snapshot = data.snapshot;
    if (snapshot === null) {
        let node;
        if (data.error === "nodirectory") {
            node = messagePanel(I18n, "vcs-nodirectory", I18n.T("nodirectory.title"), I18n.T("nodirectory.description"), null, null);
        } else if (data.loading) {
            node = loadingPanel(I18n, "vcs-loading");
        } else if (data.error === "offline") {
            node = messagePanel(I18n, "vcs-offline", I18n.T("offline.title"), I18n.T("offline.description"), I18n.T("retry"), callbacks.onRetry);
        } else if (data.error === "request" || data.error === "invalid") {
            node = messagePanel(I18n, "vcs-error", I18n.T("error.title"), I18n.T("error.description"), I18n.T("retry"), callbacks.onRetry);
        } else {
            node = loadingPanel(I18n, "vcs-idle");
        }
        return ui.col({ key: "vcs-state-body", w: "full", gap: 14 }, [node]);
    }

    const children = [];
    if (data.error !== null) {
        const offline = data.error === "offline";
        children.push(
            messagePanel(
                I18n,
                "vcs-stale-error",
                I18n.T(offline ? "offline.title" : "error.title"),
                I18n.T(offline ? "offline.description" : "error.description"),
                I18n.T("retry"),
                callbacks.onRetry
            )
        );
    }
    const toolbar = [
        ui.button({
            key: "vcs-refresh",
            text: I18n.T("refresh"),
            variant: "ghost",
            size: "small",
            loading: data.loading,
            onPress: callbacks.onRefresh,
        }),
    ];
    if (data.loading) {
        toolbar.push(ui.text(I18n.T("refreshing"), MUTED, { key: "vcs-refreshing" }));
    }
    children.push(ui.row({ key: "vcs-toolbar", w: "full", gap: 8, align: "center", wrap: true }, toolbar));
    children.push(overviewCard(I18n, data));
    children.push(statusCard(I18n, snapshot));
    children.push(branchesCard(I18n, data));
    children.push(diffCard(I18n, data, callbacks));
    return ui.col({ key: "vcs-content", w: "full", gap: 14 }, children);
};

view.dialog = function (I18n, data, callbacks) {
    return ui.col({ key: "vcs-dialog", w: "full", h: "full", gap: 0 }, [
        ui.dialogHeader({
            key: "vcs-dialog-header",
            title: I18n.T("title"),
            description: I18n.T("description"),
            closeLabel: I18n.T("common.close"),
            wrapTitle: false,
        }),
        ui.col({ key: "vcs-dialog-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16 }, [
            view.body(I18n, data, callbacks),
        ]),
    ]);
};

view.page = function (I18n, data, callbacks) {
    return ui.col({ key: "vcs-page", w: "full", gap: 14, scrollY: true }, [view.body(I18n, data, callbacks)]);
};

module.exports = view;
