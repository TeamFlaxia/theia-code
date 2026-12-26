// The Project dashboard (`/dashboard` palette and slash command, plus the
// Settings › Project Dashboard page): read-only overview, plans and usage
// (`usage.limits`), activity calendar, metrics, token usage bars, top models
// and agents, budget guard limits, and recent sessions, for all projects or one
// selected project over a 7d/30d/90d/all window. Reads are plain GETs through
// the server client; nothing here mutates state.
//
// Fast data (projects, sessions, config/budgets) renders independently of the
// slow stats read: stats show a localized loading/error state in their own
// section while the rest of the dashboard is usable. Cached data stays in
// window memory so reopening (or switching between the dialog and Settings)
// shows the last snapshot immediately and revalidates in the background. Every
// request is coalesced per cache key and carries an epoch/request guard so
// slower or disconnected answers never overwrite newer visible state.

const plugin = require("@opencode/plugin");
const data = require("./data");
const view = require("./view");

const REQUEST_TIMEOUT_S = 15;
const ENSURE_REFRESH_COOLDOWN_MS = 150;

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const System = ctx.GetService("System");
    const Layout = ctx.GetService("Layout");

    const changed = ctx.CreateSignal();

    let snapshot = null; // { projects, sessions, budgets, budgetsDirectory, stats, statsKey, partial }
    let projectsCache = null;
    let error = null; // "offline" | "request" | "invalid" | null
    let loading = false; // full-screen initial load only (no snapshot yet)
    let range = data.DEFAULT_RANGE;
    let project = "";
    let loadScheduled = false;
    let lastEnsureRefreshAt = 0;

    let liveEpoch = 0;
    let requestSeq = 0;
    let disposed = false;

    let initialPending = false;
    let initialLoadSeq = 0;

    let projectsFailed = false;
    let sessionsFailed = false;

    let projectsInflight = null;
    let sessionsInflight = Object.create(null);
    let configInflight = Object.create(null);
    let statsInflight = Object.create(null);
    let usageInflight = Object.create(null);

    const configCache = Object.create(null); // directory -> parsed budgets
    const statsCache = Object.create(null); // key(range|project|zone) -> parsed stats
    const statsErrors = Object.create(null); // key -> failure kind
    const usageCache = Object.create(null); // directory -> parsed usage limits (including signed-out)
    const usageErrors = Object.create(null); // directory -> failure kind

    ctx.Disposing.Connect(() => {
        disposed = true;
        liveEpoch += 1;
        initialLoadSeq += 1;
        initialPending = false;
        loading = false;
        projectsInflight = null;
        sessionsInflight = Object.create(null);
        configInflight = Object.create(null);
        statsInflight = Object.create(null);
        usageInflight = Object.create(null);
    });

    function hasOwn(map, key) {
        return Object.prototype.hasOwnProperty.call(map, key);
    }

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
        for (const item of projectsCache || []) {
            if (item.id === project) return item.canonical;
        }
        return null;
    }

    function selectedDirectory() {
        return selectedProjectDirectory() || currentDirectory();
    }

    function statsKey(rangeValue, projectValue, zoneValue) {
        return `${rangeValue}\n${projectValue}\n${zoneValue || ""}`;
    }

    function buildStatsTarget(rangeValue, projectValue, zoneValue) {
        const zone = zoneValue === undefined ? timezone() : zoneValue;
        return {
            range: rangeValue,
            project: projectValue,
            zone,
            key: statsKey(rangeValue, projectValue, zone),
        };
    }

    function currentStatsTarget() {
        const zone = timezone();
        return buildStatsTarget(range, project, zone);
    }

    function statsPath(target) {
        const win = data.rangeWindow(target.range, nowMs());
        let path = `/api/experimental/session/stats?from=${win.from}&to=${win.to}&tools=summary`;
        if (target.zone) path += `&timezone=${Server.EncodeUri(target.zone)}`;
        if (target.project) path += `&project=${Server.EncodeUri(target.project)}`;
        return path;
    }

    function sessionsPath(projectValue) {
        let path = `/api/session?limit=${data.SESSION_LIMIT}&order=desc`;
        if (projectValue) path += `&project=${Server.EncodeUri(projectValue)}`;
        return path;
    }

    function configPath(directory) {
        return `/api/config?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function usagePath(directory) {
        return `/api/experimental/usage/limits?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function fireChanged() {
        // Any state update redraws; don't let that redraw look like the page was
        // reopened and start another background refresh.
        lastEnsureRefreshAt = nowMs();
        changed.Fire();
    }

    async function fetchJson(path) {
        try {
            return await Server.RequestAsync("GET", path, null, { timeout: REQUEST_TIMEOUT_S });
        } catch {
            return null;
        }
    }

    function classifyFailure(responses) {
        const answered = responses.some((res) => res != null && res.ok === true);
        const unreachable = responses.some((res) => res == null || res.status === 0);
        return !answered && unreachable ? "offline" : answered ? "invalid" : "request";
    }

    function markOffline() {
        liveEpoch += 1;
        initialLoadSeq += 1;
        initialPending = false;
        loading = false;
        projectsInflight = null;
        sessionsInflight = Object.create(null);
        configInflight = Object.create(null);
        statsInflight = Object.create(null);
        usageInflight = Object.create(null);
        error = "offline";
        fireChanged();
    }

    function applyCachedStats() {
        if (snapshot == null) return;
        const target = currentStatsTarget();
        if (hasOwn(statsCache, target.key)) {
            snapshot.stats = statsCache[target.key];
            snapshot.statsKey = target.key;
        }
    }

    function applyCachedConfig(directory) {
        if (snapshot == null) return;
        if (hasOwn(configCache, directory)) {
            snapshot.budgets = configCache[directory];
            snapshot.budgetsDirectory = directory;
        }
    }

    function startProjectsFetch(force) {
        if (!force && projectsCache != null) {
            return Promise.resolve({ res: null, parsed: projectsCache, cached: true });
        }
        if (projectsInflight != null) return projectsInflight.promise;
        const epoch = liveEpoch;
        const entry = { epoch, id: ++requestSeq, promise: null, resolve: null };
        entry.promise = new Promise((resolve) => {
            entry.resolve = resolve;
        });
        projectsInflight = entry;
        task.spawn(async () => {
            const res = await fetchJson("/api/project");
            const parsed = data.parseProjects(data.responseBody(res));
            if (projectsInflight === entry) projectsInflight = null;
            if (epoch === liveEpoch && !disposed) {
                if (parsed != null) {
                    projectsCache = parsed;
                    projectsFailed = false;
                    if (snapshot != null) {
                        snapshot.projects = parsed;
                        snapshot.partial = projectsFailed || sessionsFailed;
                    }
                } else {
                    projectsFailed = true;
                    if (snapshot != null) snapshot.partial = projectsFailed || sessionsFailed;
                }
                fireChanged();
            }
            entry.resolve({ res, parsed, cached: false });
        });
        return entry.promise;
    }

    function startSessionsFetch(requestedProject) {
        const key = requestedProject || "";
        if (hasOwn(sessionsInflight, key)) return sessionsInflight[key].promise;
        const epoch = liveEpoch;
        const entry = { epoch, id: ++requestSeq, promise: null, resolve: null };
        entry.promise = new Promise((resolve) => {
            entry.resolve = resolve;
        });
        sessionsInflight[key] = entry;
        const path = sessionsPath(requestedProject);
        task.spawn(async () => {
            const res = await fetchJson(path);
            const parsed = data.parseSessions(data.responseBody(res));
            if (sessionsInflight[key] === entry) delete sessionsInflight[key];
            if (epoch === liveEpoch && !disposed) {
                if (project === requestedProject) {
                    if (parsed != null) {
                        sessionsFailed = false;
                        if (snapshot != null) snapshot.sessions = parsed;
                    } else {
                        sessionsFailed = true;
                    }
                    if (snapshot != null) snapshot.partial = projectsFailed || sessionsFailed;
                }
                fireChanged();
            }
            entry.resolve({ res, parsed, cached: false, project: requestedProject });
        });
        return entry.promise;
    }

    function startConfigFetch(directory, force) {
        if (!force && hasOwn(configCache, directory)) {
            return Promise.resolve({ res: null, parsed: configCache[directory], cached: true });
        }
        if (hasOwn(configInflight, directory)) return configInflight[directory].promise;
        const epoch = liveEpoch;
        const entry = { epoch, id: ++requestSeq, promise: null, resolve: null };
        entry.promise = new Promise((resolve) => {
            entry.resolve = resolve;
        });
        configInflight[directory] = entry;
        const path = configPath(directory);
        task.spawn(async () => {
            const res = await fetchJson(path);
            const parsed = data.parseBudgets(data.responseBody(res), directory);
            if (configInflight[directory] === entry) delete configInflight[directory];
            if (epoch === liveEpoch && !disposed) {
                if (parsed != null) {
                    configCache[directory] = parsed;
                    if (snapshot != null && selectedDirectory() === directory) {
                        snapshot.budgets = parsed;
                        snapshot.budgetsDirectory = directory;
                    }
                }
                fireChanged();
            }
            entry.resolve({ res, parsed, cached: false });
        });
        return entry.promise;
    }

    function startUsageFetch(directory, force) {
        if (!force && hasOwn(usageCache, directory)) {
            return Promise.resolve({ res: null, parsed: usageCache[directory], cached: true });
        }
        if (hasOwn(usageInflight, directory)) return usageInflight[directory].promise;
        const epoch = liveEpoch;
        const entry = { epoch, id: ++requestSeq, promise: null, resolve: null };
        entry.promise = new Promise((resolve) => {
            entry.resolve = resolve;
        });
        usageInflight[directory] = entry;
        const path = usagePath(directory);
        task.spawn(async () => {
            const res = await fetchJson(path);
            const parsed = data.readUsageLimits(res);
            if (usageInflight[directory] === entry) delete usageInflight[directory];
            if (epoch === liveEpoch && !disposed) {
                if (parsed != null) {
                    usageCache[directory] = parsed;
                    delete usageErrors[directory];
                } else {
                    usageErrors[directory] = classifyFailure([res]);
                }
                fireChanged();
            }
            entry.resolve({ res, parsed, directory });
        });
        return entry.promise;
    }

    function startStatsFetch(target) {
        if (hasOwn(statsInflight, target.key)) return statsInflight[target.key].promise;
        const epoch = liveEpoch;
        const entry = { epoch, id: ++requestSeq, key: target.key, promise: null, resolve: null };
        entry.promise = new Promise((resolve) => {
            entry.resolve = resolve;
        });
        statsInflight[target.key] = entry;
        delete statsErrors[target.key];
        const path = statsPath(target);
        task.spawn(async () => {
            const res = await fetchJson(path);
            const parsed = data.parseStats(data.responseBody(res));
            if (statsInflight[target.key] === entry) delete statsInflight[target.key];
            if (epoch === liveEpoch && !disposed) {
                if (parsed != null) {
                    statsCache[target.key] = parsed;
                    delete statsErrors[target.key];
                    if (snapshot != null && currentStatsTarget().key === target.key) {
                        snapshot.stats = parsed;
                        snapshot.statsKey = target.key;
                    }
                } else {
                    statsErrors[target.key] = classifyFailure([res]);
                }
                fireChanged();
            }
            entry.resolve({ res, parsed, key: target.key });
        });
        return entry.promise;
    }

    function finishInitialFast(loadId, epoch, directory, results) {
        if (disposed || epoch !== liveEpoch || loadId !== initialLoadSeq) return;
        initialPending = false;
        loading = false;
        const [projectsResult, sessionsResult, configResult] = results;
        const parsedProjects = projectsResult ? projectsResult.parsed : null;
        const parsedSessions = sessionsResult ? sessionsResult.parsed : null;
        const parsedBudgets = configResult ? configResult.parsed : null;
        const usableFast =
            (parsedProjects != null ? 1 : 0) +
            (parsedSessions != null ? 1 : 0) +
            (parsedBudgets != null ? 1 : 0);
        if (usableFast === 0) {
            error = classifyFailure([
                projectsResult ? projectsResult.res : null,
                sessionsResult ? sessionsResult.res : null,
                configResult ? configResult.res : null,
            ]);
            fireChanged();
            return;
        }
        if (parsedProjects != null) projectsCache = parsedProjects;
        projectsFailed = parsedProjects == null;
        sessionsFailed = parsedSessions == null;
        const budgets =
            parsedBudgets != null
                ? parsedBudgets
                : hasOwn(configCache, directory)
                  ? configCache[directory]
                  : [];
        const target = currentStatsTarget();
        const cachedStats = hasOwn(statsCache, target.key) ? statsCache[target.key] : null;
        snapshot = {
            projects: parsedProjects != null ? parsedProjects : projectsCache || [],
            sessions: parsedSessions != null ? parsedSessions : [],
            budgets,
            budgetsDirectory: directory,
            stats: cachedStats,
            statsKey: cachedStats != null ? target.key : null,
            partial: projectsFailed || sessionsFailed,
        };
        error = null;
        fireChanged();
    }

    function refreshAll(options) {
        if (disposed) return;
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        const opts = options || {};
        const forceConfig = opts.forceConfig === true;
        const forceUsage = opts.forceUsage === true;
        const includeConfig = opts.includeConfig !== false;
        const target = currentStatsTarget();
        const directory = selectedDirectory();
        const epoch = liveEpoch;

        if (snapshot == null) {
            if (initialPending) return;
            initialPending = true;
            const loadId = ++initialLoadSeq;
            loading = true;
            error = null;
            fireChanged();
            const projectsPromise = startProjectsFetch(true);
            const sessionsPromise = startSessionsFetch(project);
            const configPromise = includeConfig
                ? startConfigFetch(directory, forceConfig)
                : Promise.resolve({
                      res: null,
                      parsed: hasOwn(configCache, directory) ? configCache[directory] : null,
                      cached: true,
                  });
            startStatsFetch(target);
            startUsageFetch(directory, forceUsage);
            task.spawn(async () => {
                const results = await Promise.all([projectsPromise, sessionsPromise, configPromise]);
                finishInitialFast(loadId, epoch, directory, results);
            });
            return;
        }

        loading = false;
        error = null;
        applyCachedConfig(directory);
        applyCachedStats();
        startProjectsFetch(true);
        startSessionsFetch(project);
        if (includeConfig) startConfigFetch(directory, forceConfig);
        startStatsFetch(target);
        startUsageFetch(directory, forceUsage);
        fireChanged();
    }

    function changeRange(next) {
        range = next;
        applyCachedStats();
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        startStatsFetch(currentStatsTarget());
        fireChanged();
    }

    function changeProject(next) {
        project = next;
        sessionsFailed = false;
        if (snapshot != null) snapshot.partial = projectsFailed || sessionsFailed;
        applyCachedStats();
        const directory = selectedDirectory();
        applyCachedConfig(directory);
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        startSessionsFetch(project);
        startConfigFetch(directory, false);
        startStatsFetch(currentStatsTarget());
        startUsageFetch(directory, false);
        fireChanged();
    }

    function retryStats() {
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        startStatsFetch(currentStatsTarget());
        fireChanged();
    }

    function retryUsage() {
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        startUsageFetch(selectedDirectory(), true);
        fireChanged();
    }

    function isRefreshing() {
        const target = currentStatsTarget();
        const directory = selectedDirectory();
        return (
            projectsInflight != null ||
            hasOwn(sessionsInflight, project) ||
            hasOwn(configInflight, directory) ||
            hasOwn(statsInflight, target.key) ||
            hasOwn(usageInflight, directory)
        );
    }

    function ensureLoaded() {
        if (disposed) return;
        if (loading || initialPending || loadScheduled) return;
        const needsInitial = snapshot === null && error === null;
        const needsBackground = snapshot !== null;
        if (!needsInitial && !needsBackground) return;
        if (needsBackground) {
            if (nowMs() - lastEnsureRefreshAt < ENSURE_REFRESH_COOLDOWN_MS) return;
            if (isRefreshing()) return;
        }
        loadScheduled = true;
        task.delay(0, () => {
            loadScheduled = false;
            if (disposed) return;
            if (loading || initialPending) return;
            if (!Server.IsLive()) {
                markOffline();
                return;
            }
            if (snapshot === null && error === null) {
                refreshAll({ includeConfig: true, forceConfig: false, forceUsage: true });
                return;
            }
            if (snapshot !== null) {
                if (isRefreshing()) return;
                refreshAll({ includeConfig: true, forceConfig: false, forceUsage: true });
            }
        });
    }

    function enterDashboard() {
        if (disposed) return;
        if (!Server.IsLive()) {
            markOffline();
            return;
        }
        refreshAll({ includeConfig: true, forceConfig: false, forceUsage: true });
    }

    function openDialog() {
        Dialog.Open("main");
        lastEnsureRefreshAt = 0;
        enterDashboard();
    }

    function stateForView() {
        const target = currentStatsTarget();
        const directory = selectedDirectory();
        const statsPending = hasOwn(statsInflight, target.key);
        const statsError = hasOwn(statsErrors, target.key) ? statsErrors[target.key] : null;
        const usagePending = hasOwn(usageInflight, directory);
        const usageError = hasOwn(usageErrors, directory) ? usageErrors[directory] : null;
        const fastRefreshing =
            projectsInflight != null ||
            hasOwn(sessionsInflight, project) ||
            hasOwn(configInflight, directory);
        return {
            snapshot,
            loading,
            error,
            range,
            project,
            projects: snapshot != null ? snapshot.projects : projectsCache || [],
            refreshing: fastRefreshing || statsPending || usagePending,
            statsPending,
            statsError,
            statsTargetKey: target.key,
            usage: hasOwn(usageCache, directory) ? usageCache[directory] : undefined,
            usagePending,
            usageError,
            narrow: Layout.Narrow(),
        };
    }

    function callbacks() {
        return {
            onRefresh: () => refreshAll({ includeConfig: true, forceConfig: true, forceUsage: true }),
            onRetry: () => refreshAll({ includeConfig: true, forceConfig: true, forceUsage: true }),
            onRetryStats: () => retryStats(),
            onRetryUsage: () => retryUsage(),
            onRange: (next) => {
                if (next !== range && data.RANGES.includes(next)) changeRange(next);
            },
            onProject: (next) => {
                if (next !== project) changeProject(next);
            },
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${range}|${project}|${Server.IsLive()}|${Layout.Narrow()}`;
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
            lastEnsureRefreshAt = 0;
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
            if (snapshot != null || error != null) {
                refreshAll({ includeConfig: true, forceConfig: true, forceUsage: true });
            }
            return;
        }
        markOffline();
    });
});
