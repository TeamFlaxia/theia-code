// What Settings > Theia Code flags draws: loading, offline/error (with Retry), and the grouped
// flag cards. Each row shows the resolved source badge (env/config/default/unavailable) beside
// its switch; env-set and unavailable flags stay disabled with a note.

const ui = require("@opencode/ui");
const catalog = require("./flags");

const view = {};

// As the brand's settings rows and notes draw them (`packages/desktop/plugins/browser/settings.js`).
const MUTED = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 18,
    color: "text-muted",
    wrap: true,
});
const NOTE = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-faint",
    wrap: true,
});
const ALERT = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "status-danger",
    role: "alert",
    wrap: true,
});

function channelName(i18n, channel) {
    const key = `channel.${channel}`;
    return i18n.Has(key) ? i18n.T(key) : channel;
}

function loading(i18n) {
    return ui.row({ key: "theia-flags-loading", w: "full", gap: 8, align: "center", role: "status" }, [
        ui.loader({ size: 16 }),
        ui.text(i18n.T("state.loading"), MUTED),
    ]);
}

function failed(i18n, state, opts) {
    return ui.col({ key: "theia-flags-failed", w: "full", gap: 12 }, [
        ui.text(state.message, ALERT),
        ui.row({ key: "theia-flags-failed-actions", w: "full", gap: 8, align: "center" }, [
            ui.button({
                key: "theia-flags-retry",
                text: i18n.T("action.retry"),
                variant: "neutral",
                size: "small",
                onPress: () => {
                    opts.refresh();
                },
            }),
        ]),
    ]);
}

function flagRow(i18n, state, flag, opts, saving) {
    const current = state.flags[flag.id];
    const unavailable = current == null;
    const source = unavailable ? "unavailable" : current.source;
    const locked = unavailable || source === "env" || saving || !opts.writable;
    const title = i18n.T(flag.title);
    const base = i18n.T(flag.description);
    let description = base;
    if (unavailable) {
        description = `${base} · ${i18n.T("source.unavailableNote")}`;
    } else if (source === "env") {
        description = `${base} · ${i18n.T("source.envNote")}`;
    }
    const control = ui.row({ key: `flag-control-${flag.id}`, gap: 8, align: "center" }, [
        ui.badge({
            key: `flag-source-${flag.id}`,
            text: i18n.T(unavailable ? "source.unavailable" : `source.${source}`),
        }),
        ui.switch({
            key: `flag-switch-${flag.id}`,
            label: title,
            checked: unavailable ? false : current.enabled,
            disabled: locked,
            onChange: (event) => {
                opts.toggle(flag.id, event.checked === true);
            },
        }),
    ]);
    return ui.settingsRow(
        {
            id: `settings-flag-${flag.id}`,
            title,
            description,
        },
        control
    );
}

function ready(i18n, state, opts) {
    const saving = state.status === "saving";
    const meta = [
        ui.badge({
            key: "theia-flags-channel",
            text: i18n.T("channel.badge", { channel: channelName(i18n, state.channel) }),
        }),
    ];
    if (saving) {
        meta.push(ui.text(i18n.T("state.saving"), MUTED));
    }
    meta.push(ui.spacer());
    meta.push(
        ui.button({
            key: "theia-flags-refresh",
            text: i18n.T("action.refresh"),
            variant: "ghost",
            size: "small",
            disabled: saving,
            onPress: () => {
                opts.refresh();
            },
        })
    );
    const overview = [
        ui.row({ key: "theia-flags-meta", w: "full", gap: 8, align: "center", wrap: true }, meta),
        ui.text(i18n.T("note.help"), NOTE),
    ];
    if (!opts.writable) {
        overview.push(ui.text(i18n.T("note.readOnly"), NOTE));
    }
    if (state.error) {
        overview.push(ui.text(state.error, ALERT));
    }
    const sections = [
        ui.col({ key: "theia-flags-overview", w: "full", gap: 8 }, overview),
    ];
    for (const group of catalog.groups) {
        const rows = group.flags.map((flag) => flagRow(i18n, state, flag, opts, saving));
        sections.push(
            ui.settingsList(
                { key: `theia-flags-group-${group.id}`, title: i18n.T(group.title) },
                rows
            )
        );
    }
    return ui.col({ key: "theia-flags-section", w: "full", gap: 32 }, sections);
}

view.render = function (i18n, state, opts) {
    if (state.status === "idle" || state.status === "loading") {
        return loading(i18n);
    }
    if (state.status === "failed") {
        return failed(i18n, state, opts);
    }
    if (state.status === "ready" || state.status === "saving") {
        return ready(i18n, state, opts);
    }
    return null;
};

module.exports = view;
