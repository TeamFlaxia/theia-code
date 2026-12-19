// Desktop's read-only Task graph plugin: the `/task-graph` command (with hidden `/tasks` alias
// matching the TUI) opens a dialog, and Settings › Task graph renders the same view. Declared
// tasks come from the latest completed taskwrite in the session messages (falling back to
// todowrite), merged with the optional goal, task run, scheduler and tasklinks RPC state. Reads are plain
// GETs and RPC get calls; nothing here mutates state. Every load carries a generation so stale
// answers never overwrite a newer selection or refresh.

const plugin = require("@opencode/plugin");
const data = require("./data");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");

    const changed = ctx.CreateSignal();

    let disposed = false;
    let activated = false;
    let selectionKey = null;
    let state = { kind: "idle" };
    let generation = 0;
    let reloadTimer = null;
    let lastListStamp = null;
    let lastSelectedKey = null;
    let lastSelectedStamp = null;

    ctx.Disposing.Connect(() => {
        disposed = true;
        generation += 1;
        cancelReloadTimer();
    });

    function cancelReloadTimer() {
        if (reloadTimer != null) {
            task.cancel(reloadTimer);
            reloadTimer = null;
        }
    }

    function transition(next) {
        state = next;
        changed.Fire();
    }

    function sessionKeyFor(session) {
        const serverId = typeof session.serverId === "string" ? session.serverId : "";
        return `${serverId}|${session.id}`;
    }

    function sessionStamp(session) {
        if (!session) return null;
        const status = typeof session.status === "string" ? session.status : session.busy === true ? "busy" : "idle";
        return [
            sessionKeyFor(session),
            session.title || "",
            session.directory || "",
            status,
            session.busy === true ? "1" : "0",
            session.version ?? "",
            session.messagesVersion ?? "",
        ].join("\u0001");
    }

    function listStampFor(sessions) {
        return sessions.map((session) => `${sessionKeyFor(session)}\u0001${session.title || ""}`).join("\u0002");
    }

    function collectSessions() {
        const seen = new Map();
        function add(session) {
            if (!isObject(session) || typeof session.id !== "string" || session.id === "") return;
            const key = sessionKeyFor(session);
            if (!seen.has(key)) seen.set(key, session);
        }
        try {
            add(Sessions.Routed());
        } catch (err) {
            // A window without a route still lists open and known sessions.
        }
        try {
            for (const session of Sessions.Open() || []) add(session);
        } catch (err) {
            // Ignore an unavailable session source.
        }
        try {
            for (const session of Sessions.List({ server: "*" }) || []) add(session);
        } catch (err) {
            try {
                for (const session of Sessions.List() || []) add(session);
            } catch (inner) {
                // No known sessions are available.
            }
        }
        return [...seen.values()];
    }

    function resolveSelected(sessions) {
        if (selectionKey !== null) {
            const selected = sessions.find((session) => sessionKeyFor(session) === selectionKey);
            if (selected) return selected;
        }
        return sessions.length > 0 ? sessions[0] : null;
    }

    function currentSelected() {
        return resolveSelected(collectSessions());
    }

    function composerDirectory() {
        try {
            const directory = Composer.Directory();
            return typeof directory === "string" ? directory : "";
        } catch (err) {
            return "";
        }
    }

    function snapshotOf(entry) {
        return {
            id: entry.id,
            serverId: typeof entry.serverId === "string" ? entry.serverId : "",
            directory:
                typeof entry.directory === "string" && entry.directory !== "" ? entry.directory : composerDirectory(),
            title: typeof entry.title === "string" ? entry.title : "",
            parentId: typeof entry.parentId === "string" ? entry.parentId : null,
            busy: entry.busy === true,
            status: typeof entry.status === "string" ? entry.status : "idle",
        };
    }

    function stateKey() {
        return typeof state.key === "string" ? state.key : null;
    }

    function existingSnapshot(key) {
        if (!key) return null;
        if (
            (state.kind === "ready" ||
                state.kind === "refreshing" ||
                state.kind === "failed" ||
                state.kind === "offline") &&
            state.snapshot &&
            state.snapshot.key === key
        ) {
            return state.snapshot;
        }
        return null;
    }

    function currentOptions(entry, includeDirectory) {
        const options = { timeout: data.REQUEST_TIMEOUT_S };
        if (entry.serverId !== "") options.server = entry.serverId;
        if (includeDirectory && entry.directory !== "") options.directory = entry.directory;
        return options;
    }

    async function fetchDeclarations(entry, gen) {
        const scan = data.newScan();
        let path = `/api/session/${Server.EncodeUri(entry.id)}/message?limit=200&order=desc`;
        for (let page = 0; page < data.MAX_MESSAGE_PAGES; page++) {
            let res = null;
            try {
                res = await Server.RequestAsync("GET", path, null, currentOptions(entry, false));
            } catch (err) {
                res = null;
            }
            if (disposed || gen !== generation) return { ok: false, aborted: true };
            if (!res || !res.ok) {
                return { ok: false, reason: !res || res.status === 0 ? "offline" : "request" };
            }
            const json = res.json;
            if (!isObject(json) || !Array.isArray(json.data)) {
                return { ok: false, reason: "invalid" };
            }
            if (data.scanPage(json.data, scan)) break;
            const next =
                isObject(json.cursor) &&
                typeof json.cursor.next === "string" &&
                json.cursor.next !== ""
                    ? json.cursor.next
                    : null;
            if (next === null) break;
            path = `/api/session/${Server.EncodeUri(entry.id)}/message?limit=200&cursor=${Server.EncodeUri(next)}`;
        }
        const tasks =
            scan.taskwriteFound && scan.tasks && scan.tasks.length > 0
                ? scan.tasks
                : scan.todoTasks !== null
                  ? scan.todoTasks
                  : [];
        return {
            ok: true,
            tasks,
            declaredAt: scan.taskwriteFound ? scan.declaredAt : null,
        };
    }

    async function fetchRpcOutput(rpcId, method, entry) {
        let res = null;
        try {
            res = await Server.RequestAsync(
                "POST",
                `/api/rpc/${rpcId}/${method}`,
                { input: { sessionID: entry.id } },
                currentOptions(entry, true)
            );
        } catch (err) {
            res = null;
        }
        if (!res || !res.ok || !isObject(res.json)) return { available: false, output: null };
        const json = res.json;
        if (Object.prototype.hasOwnProperty.call(json, "output")) {
            return { available: true, output: json.output };
        }
        if (isObject(json.data) && Object.prototype.hasOwnProperty.call(json.data, "output")) {
            return { available: true, output: json.data.output };
        }
        return { available: false, output: null };
    }

    function decodeGoal(result) {
        if (!result.available) return { value: null, unavailable: true };
        if (result.output === null) return { value: null, unavailable: false };
        const parsed = data.parseGoalState(result.output);
        if (parsed === undefined) return { value: null, unavailable: true };
        return { value: parsed, unavailable: false };
    }

    function decodeTaskRun(result) {
        if (!result.available) return { value: null, unavailable: true };
        if (result.output === null) return { value: null, unavailable: false };
        const parsed = data.parseTaskRunState(result.output);
        if (parsed === undefined) return { value: null, unavailable: true };
        return { value: parsed, unavailable: false };
    }

    function decodeScheduler(result) {
        if (!result.available) return { value: null, unavailable: true };
        if (result.output === null) return { value: null, unavailable: false };
        const parsed = data.parseSchedulerState(result.output);
        if (parsed === undefined) return { value: null, unavailable: true };
        return { value: parsed, unavailable: false };
    }

    function decodeLinks(result) {
        if (!result.available) return { value: new Map(), unavailable: true };
        if (result.output === null) return { value: new Map(), unavailable: false };
        const parsed = data.parseTaskLinkState(result.output);
        if (parsed === undefined) return { value: new Map(), unavailable: true };
        return { value: parsed.links, unavailable: false };
    }

    function loadSelection(keepSnapshot) {
        if (disposed) return;
        cancelReloadTimer();
        const sessions = collectSessions();
        const selected = resolveSelected(sessions);
        const key = selected ? sessionKeyFor(selected) : null;
        lastListStamp = listStampFor(sessions);
        lastSelectedKey = key;
        lastSelectedStamp = selected ? sessionStamp(selected) : null;
        if (!selected) {
            generation += 1;
            transition({ kind: "empty" });
            return;
        }
        const previous = keepSnapshot ? existingSnapshot(key) : null;
        if (!Server.IsLive()) {
            generation += 1;
            transition({ kind: "offline", key, snapshot: previous });
            return;
        }
        const gen = ++generation;
        transition(previous ? { kind: "refreshing", key, snapshot: previous } : { kind: "loading", key });
        const saved = snapshotOf(selected);
        task.spawn(async () => {
            const results = await Promise.all([
                fetchDeclarations(saved, gen),
                fetchRpcOutput("opencode.goal", "get", saved),
                fetchRpcOutput("opencode.scheduler", "get", saved),
                fetchRpcOutput("opencode.tasklinks", "get", saved),
                fetchRpcOutput("opencode.taskrun", "get", saved),
            ]);
            if (disposed || gen !== generation) return;
            const messages = results[0];
            if (!messages || !messages.ok) {
                const reason = messages && messages.reason ? messages.reason : "offline";
                if (reason === "offline") {
                    transition({ kind: "offline", key, snapshot: previous });
                } else {
                    transition({ kind: "failed", key, reason, snapshot: previous });
                }
                return;
            }
            const goal = decodeGoal(results[1]);
            const scheduler = decodeScheduler(results[2]);
            const links = decodeLinks(results[3]);
            const taskRun = decodeTaskRun(results[4]);
            const waiting = saved.status === "waiting-permission" || saved.status === "waiting-question";
            const running = saved.busy || saved.status === "busy" || waiting;
            const graph = data.buildGraph({
                tasks: messages.tasks,
                declaredAt: messages.declaredAt === null ? undefined : messages.declaredAt,
                goal: goal.value,
                taskRun: taskRun.value,
                scheduler: scheduler.value,
                links: links.value,
                running,
                waiting,
            });
            const snapshot = {
                key,
                session: saved,
                graph,
                declaredAt: messages.declaredAt,
                unavailable: {
                    goal: goal.unavailable,
                    taskRun: taskRun.unavailable,
                    scheduler: scheduler.unavailable,
                    links: links.unavailable,
                },
            };
            transition({ kind: "ready", key, snapshot });
        });
    }

    function scheduleReload(seconds) {
        if (disposed) return;
        cancelReloadTimer();
        reloadTimer = task.delay(seconds, () => {
            reloadTimer = null;
            if (!disposed && activated) loadSelection(true);
        });
    }

    function ensureLoaded() {
        if (disposed) return;
        activated = true;
        const sessions = collectSessions();
        const selected = resolveSelected(sessions);
        const key = selected ? sessionKeyFor(selected) : null;
        const idle = state.kind === "idle";
        const busy = state.kind === "loading" || state.kind === "refreshing";
        const mismatch = !busy && stateKey() !== key;
        if (idle || mismatch || (state.kind === "empty" && key !== null)) {
            scheduleReload(0);
        }
    }

    function openDialog() {
        activated = true;
        Dialog.Open("main");
        loadSelection(true);
    }

    function dataForView() {
        const sessions = collectSessions();
        const selected = resolveSelected(sessions);
        const selectedKey = selected ? sessionKeyFor(selected) : null;
        const selectedView =
            selected && (!selected.directory || selected.directory === "")
                ? { ...selected, directory: composerDirectory() }
                : selected;
        let snapshot = null;
        let error = null;
        const loading = state.kind === "loading" || state.kind === "refreshing";
        if (state.kind === "ready" || state.kind === "refreshing") {
            snapshot = state.snapshot;
        } else if (state.kind === "failed") {
            snapshot = state.snapshot || null;
            error = state.reason;
        } else if (state.kind === "offline") {
            snapshot = state.snapshot || null;
            error = "offline";
        }
        if (snapshot && snapshot.key !== selectedKey) snapshot = null;
        return {
            sessions: sessions.map((session) => ({ key: sessionKeyFor(session), session })),
            selected: selectedView,
            selectedKey,
            phase: state.kind,
            snapshot,
            loading,
            error,
        };
    }

    function callbacks() {
        return {
            onSelect(key) {
                if (disposed) return;
                selectionKey = typeof key === "string" && key.length > 0 ? key : null;
                activated = true;
                loadSelection(true);
            },
            onRefresh() {
                if (disposed) return;
                activated = true;
                loadSelection(true);
            },
            onRetry() {
                if (disposed) return;
                activated = true;
                loadSelection(true);
            },
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}`;
    }

    Sessions.RoutedChanged.Connect(() => {
        if (disposed) return;
        const previousKey = lastSelectedKey;
        const previousStamp = lastSelectedStamp;
        const previousList = lastListStamp;
        selectionKey = null;
        const sessions = collectSessions();
        const selected = resolveSelected(sessions);
        const key = selected ? sessionKeyFor(selected) : null;
        const stamp = selected ? sessionStamp(selected) : null;
        const listStamp = listStampFor(sessions);
        lastListStamp = listStamp;
        lastSelectedKey = key;
        lastSelectedStamp = stamp;
        const changedKey = key !== previousKey;
        const changedStamp = stamp !== previousStamp;
        if (activated && (changedKey || changedStamp || stateKey() !== key)) {
            loadSelection(true);
            return;
        }
        if (changedKey || changedStamp || listStamp !== previousList) changed.Fire();
    });

    Sessions.Changed.Connect(() => {
        if (disposed) return;
        const sessions = collectSessions();
        const selected = resolveSelected(sessions);
        const key = selected ? sessionKeyFor(selected) : null;
        const stamp = selected ? sessionStamp(selected) : null;
        const listStamp = listStampFor(sessions);
        const changedList = listStamp !== lastListStamp;
        const changedKey = key !== lastSelectedKey;
        const changedStamp = stamp !== lastSelectedStamp;
        lastListStamp = listStamp;
        lastSelectedKey = key;
        lastSelectedStamp = stamp;
        if (changedKey || changedStamp) {
            if (activated) scheduleReload(data.REFRESH_DEBOUNCE_S);
            changed.Fire();
            return;
        }
        if (changedList) changed.Fire();
    });

    if (Server.Connected != null) {
        Server.Connected.Connect((connected) => {
            if (disposed) return;
            if (!connected) {
                generation += 1;
                cancelReloadTimer();
                if (activated) {
                    const selected = currentSelected();
                    const key = selected ? sessionKeyFor(selected) : null;
                    transition({ kind: "offline", key, snapshot: existingSnapshot(key) });
                }
                return;
            }
            if (activated) {
                changed.Fire();
                scheduleReload(0);
            }
        });
    }

    for (const eventName of [
        "rpc.opencode.goal.changed",
        "rpc.opencode.taskrun.changed",
        "rpc.opencode.scheduler.changed",
        "rpc.opencode.tasklinks.changed",
    ]) {
        Server.OnEvent(eventName, { server: "*" }).Connect((event) => {
            if (disposed || !activated) return;
            const selected = currentSelected();
            if (!selected) return;
            const payload = event && event.data;
            const body = isObject(payload) && payload.sessionID == null && isObject(payload.data) ? payload.data : payload;
            if (!isObject(body) || body.sessionID !== selected.id) return;
            scheduleReload(data.REFRESH_DEBOUNCE_S);
        });
    }

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) =>
            v.Memo("task-graph-dialog", version(), () => getView().dialog(I18n, dataForView(), callbacks())),
    });

    ctx.AddSettingsPage({
        id: "task-graph",
        icon: "task-graph",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "task-graph",
                title: I18n.T("title"),
                description: I18n.T("description"),
                keywords: I18n.T("command.keywords"),
            },
        ],
        render: (v) => {
            ensureLoaded();
            return v.Memo("task-graph-page", version(), () => getView().page(I18n, dataForView(), callbacks()));
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        group: I18n.T("command.group"),
        section: "session",
        slash: { name: "task-graph" },
        run: () => {
            openDialog();
        },
    });

    ctx.AddCommand({
        id: "tasks",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        group: I18n.T("command.group"),
        section: "session",
        hidden: true,
        slash: { name: "tasks" },
        run: () => {
            openDialog();
        },
    });
});
