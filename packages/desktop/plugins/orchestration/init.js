// Desktop orchestration UI for the fork's orchestration hub: the `/orchestration` palette and
// slash command (with hidden slash aliases matching the TUI hub) and the Settings › Orchestration
// page. State comes from `GET /api/experimental/orchestration`; tier edits apply a merge-safe
// `Config.Patch` through `PATCH /api/experimental/config`.

const plugin = require("@opencode/plugin");
const state = require("./state");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");

    const changed = ctx.CreateSignal();
    const editors = {
        small: ctx.CreateEditor(""),
        medium: ctx.CreateEditor(""),
        strong: ctx.CreateEditor(""),
    };

    let snapshot = null;
    let loading = false;
    let error = null; // "offline" | "request" | "invalid" | null
    let loadedDirectory = null;
    let loadGeneration = 0;
    let loadScheduled = false;

    let seededOnce = false;
    let seededDirectory = null;
    const seeded = { small: null, medium: null, strong: null };

    let applying = false;
    let applyState = null; // "success" | "failed" | "invalid" | "offline" | null

    ctx.Disposing.Connect(() => {
        loadGeneration += 1;
    });

    function currentDirectory() {
        const directory = Composer.Directory();
        return typeof directory === "string" ? directory : "";
    }

    function orchestrationPath(directory) {
        return `/api/experimental/orchestration?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function configPath(directory) {
        return `/api/experimental/config?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function seedEditors(nextSnapshot, directory, force) {
        for (const tier of state.TIERS) {
            const next = state.initialTierValue(nextSnapshot, tier);
            const editor = editors[tier];
            const previous = seeded[tier];
            const untouched =
                !seededOnce || seededDirectory !== directory || previous === null || editor.Text() === previous;
            if (force || untouched) {
                editor.SetText(next);
                seeded[tier] = next;
            }
        }
        seededDirectory = directory;
        seededOnce = true;
    }

    function loadState(forceSeed) {
        if (!Server.IsLive()) {
            loadGeneration += 1;
            loading = false;
            error = "offline";
            snapshot = null;
            loadedDirectory = null;
            changed.Fire();
            return;
        }
        const directory = currentDirectory();
        const generation = ++loadGeneration;
        loading = true;
        error = null;
        changed.Fire();
        task.spawn(async () => {
            let res = null;
            try {
                res = await Server.RequestAsync("GET", orchestrationPath(directory), null, { timeout: 15 });
            } catch (err) {
                res = null;
            }
            if (generation !== loadGeneration) {
                return;
            }
            loading = false;
            if (!res || !res.ok) {
                error = res && res.status === 0 ? "offline" : "request";
                changed.Fire();
                return;
            }
            const next = state.parseResponse(res);
            if (next === null) {
                error = "invalid";
                changed.Fire();
                return;
            }
            snapshot = next;
            loadedDirectory = directory;
            error = null;
            seedEditors(next, directory, forceSeed === true);
            changed.Fire();
        });
    }

    function ensureLoaded() {
        if (loading || loadScheduled) {
            return;
        }
        const directory = currentDirectory();
        const needsInitial = snapshot === null && error === null;
        const needsDirectory = snapshot !== null && loadedDirectory !== directory;
        if (!needsInitial && !needsDirectory) {
            return;
        }
        loadScheduled = true;
        task.delay(0, () => {
            loadScheduled = false;
            if (snapshot === null && error === null && !loading) {
                loadState(false);
            } else if (snapshot !== null && loadedDirectory !== currentDirectory() && !loading) {
                loadState(false);
            }
        });
    }

    function applyTiers() {
        if (applying) {
            return;
        }
        applyState = null;
        if (!Server.IsLive() || !Server.CanWrite()) {
            applyState = "offline";
            changed.Fire();
            return;
        }
        const directory = currentDirectory();
        const tiers = {};
        for (const tier of state.TIERS) {
            const value = editors[tier].Text().trim();
            if (value === "") {
                tiers[tier] = null;
                continue;
            }
            if (!state.isValidSelection(value)) {
                applyState = "invalid";
                changed.Fire();
                return;
            }
            tiers[tier] = value;
        }
        applying = true;
        changed.Fire();
        task.spawn(async () => {
            let res = null;
            try {
                res = await Server.RequestAsync(
                    "PATCH",
                    configPath(directory),
                    { orchestration: { tiers } },
                    { timeout: 15 }
                );
            } catch (err) {
                res = null;
            }
            applying = false;
            if (res && res.ok) {
                applyState = "success";
                Toast.Success(I18n.T("title"), I18n.T("apply.success"));
                changed.Fire();
                loadState(true);
                return;
            }
            applyState = "failed";
            changed.Fire();
        });
    }

    function openDialog() {
        Dialog.Open("main");
        loadState(false);
    }

    function dataForView() {
        return {
            snapshot,
            loading,
            error,
            applying,
            applyState,
            editors,
            canWrite: Server.IsLive() && Server.CanWrite(),
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}|${Server.CanWrite()}`;
    }

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) =>
            v.Memo("orchestration-dialog", version(), () =>
                getView().dialog(I18n, dataForView(), {
                    onRefresh: () => loadState(false),
                    onRetry: () => loadState(false),
                    onApply: applyTiers,
                })
            ),
    });

    ctx.AddSettingsPage({
        id: "orchestration",
        icon: "orchestration",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "orchestration",
                title: I18n.T("title"),
                description: I18n.T("description"),
                keywords: I18n.T("command.keywords"),
            },
        ],
        render: (v) => {
            ensureLoaded();
            return v.Memo("orchestration-page", version(), () =>
                getView().page(I18n, dataForView(), {
                    onRefresh: () => loadState(false),
                    onRetry: () => loadState(false),
                    onApply: applyTiers,
                })
            );
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        group: I18n.T("command.category.model"),
        section: "model",
        slash: { name: "orchestration" },
        run: () => {
            openDialog();
        },
    });

    // The desktop slash contract has one name per command; hidden commands provide the TUI hub
    // aliases without adding more rows to the palette.
    for (const alias of ["roster", "router", "model-router"]) {
        ctx.AddCommand({
            id: alias,
            title: I18n.T("command.title"),
            description: I18n.T("command.description"),
            hidden: true,
            slash: { name: alias },
            run: () => {
                openDialog();
            },
        });
    }

    Server.Connected.Connect((connected) => {
        if (snapshot === null && error === null) {
            return;
        }
        if (connected) {
            loadState(false);
            return;
        }
        loadGeneration += 1;
        loading = false;
        error = "offline";
        changed.Fire();
    });
});
