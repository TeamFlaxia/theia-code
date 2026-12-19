// The Project dashboard (`/dashboard` palette and slash command, plus the
// Settings › Project Dashboard page): read-only usage totals, top models and
// agents, budget guard limits, and recent sessions, for all projects or one
// selected project over a 7d/30d/90d/all window. Reads are plain GETs through
// the server client; nothing here mutates state. Every load carries a
// generation number so a slower earlier answer never overwrites a newer one.

const plugin = require("@opencode/plugin");
const data = require("./data");
const view = require("./view");

const REQUEST_TIMEOUT_S = 15;

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const System = ctx.GetService("System");

    const changed = ctx.CreateSignal();

    let snapshot = null; // { projects, sessions, stats, budgets, partial }
    let projectsCache = [];
    let loading = false;
    let error = null; // "offline" | "request" | "invalid" | null
    let range = data.DEFAULT_RANGE;
    let project = "";
    let generation = 0;
    let loadScheduled = false;

    ctx.Disposing.Connect(() => {
        generation += 1;
    });

    function nowMs() {
        try {
            const now = System.Now();
            if (typeof now === "number" && now > 0) return now;
        } catch {
            // fall through to the runtime clock
        }
        return typeof Date !== "undefined" ? Date.now() : 0;
    }

    function timezone() {
        try {
            if (typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function") {
                const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (typeof zone === "string" && zone.length > 0) return zone;
            }
        } catch {
            // No Intl in this runtime: the server defaults to UTC.
        }
        return null;
    }

    function currentDirectory() {
        try {
            const directory = Composer.Directory();
            return typeof directory === "string" ? directory : "";
        } catch {
            return "";
        }
    }

    function selectedProjectDirectory() {
        for (const item of projectsCache) {
            if (item.id === project) return item.canonical;
        }
        return null;
    }

    async function fetchJson(path) {
        try {
            return await Server.RequestAsync("GET", path, null, { timeout: REQUEST_TIMEOUT_S });
        } catch {
            return null;
        }
    }

    function load() {
        if (!Server.IsLive()) {
            generation += 1;
            loading = false;
            error = "offline";
            if (snapshot == null) snapshot = null;
            changed.Fire();
            return;
        }
        const gen = ++generation;
        const win = data.rangeWindow(range, nowMs());
        const zone = timezone();
        const directory = selectedProjectDirectory() || currentDirectory();

        let statsPath =
            `/api/experimental/session/stats?from=${win.from}&to=${win.to}&tools=summary`;
        if (zone) statsPath += `&timezone=${Server.EncodeUri(zone)}`;
        if (project) statsPath += `&project=${Server.EncodeUri(project)}`;

        let sessionsPath = `/api/session?limit=${data.SESSION_LIMIT}&order=desc`;
        if (project) sessionsPath += `&project=${Server.EncodeUri(project)}`;

        const configPath = `/api/config?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;

        loading = true;
        error = null;
        changed.Fire();

        task.spawn(async () => {
            const [projectsRes, sessionsRes, statsRes, configRes] = await Promise.all([
                fetchJson("/api/project"),
                fetchJson(sessionsPath),
                fetchJson(statsPath),
                fetchJson(configPath),
            ]);
            if (gen !== generation) return;
            loading = false;

            const parsedProjects = data.parseProjects(data.responseBody(projectsRes));
            const parsedSessions = data.parseSessions(data.responseBody(sessionsRes));
            const parsedStats = data.parseStats(data.responseBody(statsRes));
            const parsedBudgets = data.parseBudgets(data.responseBody(configRes), directory);

            const usable =
                (parsedStats != null ? 1 : 0) +
                (parsedSessions != null ? 1 : 0) +
                (parsedProjects != null ? 1 : 0);

            if (usable === 0) {
                const answered = [projectsRes, sessionsRes, statsRes, configRes].some(
                    (res) => res != null && res.ok === true
                );
                const unreachable = [projectsRes, sessionsRes, statsRes, configRes].some(
                    (res) => res == null || res.status === 0
                );
                error = !answered && unreachable ? "offline" : answered ? "invalid" : "request";
                changed.Fire();
                return;
            }

            const partial = parsedStats == null || parsedSessions == null || parsedProjects == null;
            snapshot = {
                projects: parsedProjects != null ? parsedProjects : projectsCache,
                sessions: parsedSessions != null ? parsedSessions : [],
                stats: parsedStats,
                budgets: parsedBudgets != null ? parsedBudgets : [],
                partial,
            };
            projectsCache = snapshot.projects;
            error = null;
            changed.Fire();
        });
    }

    function ensureLoaded() {
        if (loading || loadScheduled || snapshot != null || error != null) return;
        loadScheduled = true;
        task.delay(0, () => {
            loadScheduled = false;
            if (snapshot == null && error == null && !loading) load();
        });
    }

    function openDialog() {
        Dialog.Open("main");
        load();
    }

    function stateForView() {
        return {
            snapshot,
            loading,
            error,
            range,
            project,
            projects: snapshot != null ? snapshot.projects : projectsCache,
        };
    }

    function callbacks() {
        return {
            onRefresh: () => load(),
            onRetry: () => load(),
            onRange: (next) => {
                if (next !== range && data.RANGES.includes(next)) {
                    range = next;
                    load();
                }
            },
            onProject: (next) => {
                if (next !== project) {
                    project = next;
                    load();
                }
            },
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${range}|${project}|${Server.IsLive()}`;
    }

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) =>
            v.Memo("dashboard-dialog", version(), () =>
                view.dialog(I18n, stateForView(), callbacks())
            ),
        onDismiss: () => {
            generation += 1;
            loading = false;
        },
    });

    ctx.AddSettingsPage({
        id: "dashboard",
        icon: "dashboard",
        title: I18n.T("page.title"),
        description: I18n.T("page.description"),
        entries: [
            {
                id: "dashboard",
                title: I18n.T("page.title"),
                description: I18n.T("page.description"),
                keywords: I18n.T("command.keywords"),
            },
        ],
        render: (v) => {
            ensureLoaded();
            return v.Memo("dashboard-page", version(), () =>
                view.page(I18n, stateForView(), callbacks())
            );
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        slash: { name: "dashboard" },
        run: () => {
            openDialog();
        },
    });

    // Hidden slash alias, in the spirit of the TUI's usage naming.
    ctx.AddCommand({
        id: "insights",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        hidden: true,
        slash: { name: "insights" },
        run: () => {
            openDialog();
        },
    });

    Server.Connected.Connect((connected) => {
        if (connected) {
            if (snapshot != null || error != null) load();
            return;
        }
        generation += 1;
        loading = false;
        error = "offline";
        changed.Fire();
    });
});
