// Desktop's built-in read-only VCS view: the `/vcs` palette and slash command
// opening a dialog, and the Settings › Version control page. Everything comes
// from the location-scoped GET routes (`/api/vcs`, `/api/vcs/status`,
// `/api/vcs/branch`, `/api/vcs/base`, `/api/vcs/diff`); the plugin declares no
// capabilities and never mutates anything.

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
    const Sessions = ctx.GetService("Sessions");

    const changed = ctx.CreateSignal();
    const searchEditor = ctx.CreateEditor("");

    let snapshot = null;
    let loading = false;
    let error = null; // "offline" | "request" | "invalid" | "nodirectory" | null
    let loadedDirectory = null;
    let loadGeneration = 0;
    let loadScheduled = false;
    let diffMode = "working";
    let disposed = false;
    let activated = false;
    let reloadTimer = null;

    function cancelReloadTimer() {
        if (reloadTimer != null) {
            task.cancel(reloadTimer);
            reloadTimer = null;
        }
    }

    function scheduleReload(seconds) {
        if (disposed || !activated) return;
        cancelReloadTimer();
        reloadTimer = task.delay(seconds, () => {
            reloadTimer = null;
            if (disposed || !activated) return;
            loadState();
        });
    }

    ctx.Disposing.Connect(() => {
        disposed = true;
        loadGeneration += 1;
        cancelReloadTimer();
    });

    searchEditor.Changed.Connect(() => {
        changed.Fire();
    });

    // The routed session's folder first, then the composer's (a new-session
    // draft has no routed session), then any open or known session.
    function currentDirectory() {
        const routed = Sessions.Routed();
        if (routed && typeof routed.directory === "string" && routed.directory !== "") {
            return routed.directory;
        }
        const composer = Composer.Directory();
        if (typeof composer === "string" && composer !== "") {
            return composer;
        }
        for (const session of Sessions.Open()) {
            if (session && typeof session.directory === "string" && session.directory !== "") {
                return session.directory;
            }
        }
        for (const session of Sessions.List()) {
            if (session && typeof session.directory === "string" && session.directory !== "") {
                return session.directory;
            }
        }
        return "";
    }

    function locationQuery(directory) {
        return `location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function paths(directory, mode) {
        const query = locationQuery(directory);
        return {
            info: `/api/vcs?${query}`,
            status: `/api/vcs/status?${query}`,
            branches: `/api/vcs/branch?${query}&limit=100`,
            base: `/api/vcs/base?${query}`,
            diff: `/api/vcs/diff?${query}&mode=${mode}&context=2&untracked=files`,
        };
    }

    async function safeGet(path) {
        try {
            return await Server.RequestAsync("GET", path, null, { timeout: 15 });
        } catch (err) {
            return null;
        }
    }

    function failWith(kind, directory) {
        // Keep the previous repository's snapshot only while the folder is
        // still the one it was loaded for; a failed load for a new folder
        // must not keep showing the old repository.
        if (!snapshot || loadedDirectory !== directory) {
            snapshot = null;
            loadedDirectory = null;
        }
        error = kind;
        changed.Fire();
    }

    function loadState() {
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
        if (directory === "") {
            loadGeneration += 1;
            loading = false;
            error = "nodirectory";
            snapshot = null;
            loadedDirectory = null;
            changed.Fire();
            return;
        }
        const generation = ++loadGeneration;
        const mode = diffMode;
        loading = true;
        error = null;
        changed.Fire();
        task.spawn(async () => {
            const route = paths(directory, mode);
            const infoResPromise = safeGet(route.info);
            const statusResPromise = safeGet(route.status);
            const branchesResPromise = safeGet(route.branches);
            const baseResPromise = safeGet(route.base);
            const diffResPromise = safeGet(route.diff);
            const infoRes = await infoResPromise;
            const statusRes = await statusResPromise;
            const branchesRes = await branchesResPromise;
            const baseRes = await baseResPromise;
            const diffRes = await diffResPromise;
            if (generation !== loadGeneration) {
                return;
            }
            loading = false;
            const offline = [infoRes, statusRes, branchesRes].some((res) => res && res.status === 0);
            const info = state.parseInfo(infoRes);
            const status = state.parseStatus(statusRes);
            const branches = state.parseBranches(branchesRes);
            if (info === null && status === null && branches === null && offline) {
                failWith("offline", directory);
                return;
            }
            if (info === null || status === null || branches === null) {
                const failed = info === null || status === null || branches === null;
                if (failed && (infoRes === null || statusRes === null || branchesRes === null)) {
                    failWith(offline ? "offline" : "request", directory);
                    return;
                }
                failWith("invalid", directory);
                return;
            }
            const base = state.parseBase(baseRes);
            const diff = state.parseDiff(diffRes);
            snapshot = state.buildSnapshot({
                info,
                status,
                branches,
                base: base.available ? base.value : null,
                diff,
                diffMode: mode,
            });
            loadedDirectory = directory;
            error = null;
            changed.Fire();
        });
    }

    function ensureLoaded() {
        activated = true;
        if (loading || loadScheduled) {
            return;
        }
        const directory = currentDirectory();
        const needsInitial = snapshot === null && error === null && directory !== "";
        const needsDirectory = snapshot !== null && loadedDirectory !== directory;
        if (!needsInitial && !needsDirectory) {
            return;
        }
        loadScheduled = true;
        task.delay(0, () => {
            loadScheduled = false;
            if (loading) {
                return;
            }
            if (snapshot === null && error === null && currentDirectory() !== "") {
                loadState();
            } else if (snapshot !== null && loadedDirectory !== currentDirectory()) {
                loadState();
            }
        });
    }

    function setDiffMode(mode) {
        if (mode === diffMode || state.MODES.indexOf(mode) === -1) {
            return;
        }
        diffMode = mode;
        loadState();
    }

    function openDialog() {
        activated = true;
        Dialog.Open("main");
        loadState();
    }

    function dataForView() {
        return {
            snapshot,
            loading,
            error,
            diffMode,
            searchEditor,
            directory: loadedDirectory || currentDirectory(),
        };
    }

    function callbacks() {
        return {
            onRefresh: () => loadState(),
            onRetry: () => loadState(),
            onDiffMode: (mode) => setDiffMode(mode),
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}|${diffMode}|${currentDirectory()}`;
    }

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "x-large",
        layer: "standard",
        radius: 12,
        render: (v) => {
            ensureLoaded();
            return v.Memo("vcs-dialog", version(), () => getView().dialog(I18n, dataForView(), callbacks()));
        },
    });

    ctx.AddSettingsPage({
        id: "vcs",
        icon: "vcs",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "vcs",
                title: I18n.T("title"),
                description: I18n.T("description"),
                keywords: I18n.T("command.keywords"),
            },
        ],
        render: (v) => {
            ensureLoaded();
            return v.Memo("vcs-page", version(), () => getView().page(I18n, dataForView(), callbacks()));
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        group: I18n.T("command.category.view"),
        section: "session",
        slash: { name: "vcs" },
        run: () => {
            openDialog();
        },
    });

    Server.Connected.Connect((connected) => {
        if (snapshot === null && error === null) {
            return;
        }
        if (connected) {
            loadState();
            return;
        }
        loadGeneration += 1;
        loading = false;
        error = "offline";
        changed.Fire();
    });

    Sessions.RoutedChanged.Connect(() => {
        changed.Fire();
        ensureLoaded();
    });

    for (const eventName of [
        "session.tool.success",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.revert.committed",
        "session.revert.cleared",
        "vcs.branch.updated",
        "filesystem.changed",
    ]) {
        Server.OnEvent(eventName, { server: "*" }).Connect(() => {
            if (disposed || !activated) return;
            scheduleReload(0.25);
        });
    }
});
