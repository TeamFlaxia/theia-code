// Desktop's Task graph plugin: the `/task-graph` command (with hidden `/tasks` alias matching the
// TUI) opens a dialog, and Settings › Task graph renders the same view. Declared tasks come from
// the latest completed taskwrite in the session messages (falling back to todowrite), merged with
// the optional goal, task run, scheduler and tasklinks RPC state. Reads are plain GETs and RPC get
// calls; task link edits use `opencode.tasklinks` set/remove, jj task actions run through the host
// Process capability like the VCS plugin, and completed Goal / TaskRun runs suggest `/commit` when
// the working copy is dirty. Every load carries a generation so stale answers never overwrite a
// newer selection or refresh.

const plugin = require("@opencode/plugin");
const data = require("./data");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function commandFailureOutput(error) {
    if (error && typeof error === "object") {
        const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
        const stdout = typeof error.stdout === "string" ? error.stdout.trim() : "";
        const output = [stdout, stderr].filter(Boolean).join("\n");
        if (output) return output;
        if (typeof error.message === "string" && error.message.trim()) return error.message.trim();
    }
    return String(error);
}

function countJjChangedFiles(output) {
    return String(output || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[MADRC]\s/.test(line)).length;
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Process = ctx.GetService("Process");
    const Commands = ctx.GetService("Commands");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");

    const changed = ctx.CreateSignal();
    const linkEditors = {
        bookmark: ctx.CreateEditor(""),
        change: ctx.CreateEditor(""),
        workspace: ctx.CreateEditor(""),
        session: ctx.CreateEditor(""),
    };

    let disposed = false;
    let activated = false;
    let selectionKey = null;
    let state = { kind: "idle" };
    let generation = 0;
    let reloadTimer = null;
    let lastListStamp = null;
    let lastSelectedKey = null;
    let lastSelectedStamp = null;
    let linkEdit = { phase: "closed" };
    let linkMutationGeneration = 0;
    let taskAction = { phase: "idle" };
    let taskActionGeneration = 0;
    let ancestry = { phase: "idle" };

    ctx.Disposing.Connect(() => {
        disposed = true;
        generation += 1;
        linkMutationGeneration += 1;
        taskActionGeneration += 1;
        taskAction = { phase: "idle" };
        ancestry = { phase: "idle" };
        cancelReloadTimer();
    });

    for (const field of ["bookmark", "change", "workspace", "session"]) {
        linkEditors[field].Changed.Connect(() => {
            if (disposed) return;
            if (linkEdit.phase === "editing" && linkEdit.error !== null) {
                linkEdit = { ...linkEdit, error: null };
            }
            changed.Fire();
        });
        linkEditors[field].Submitted.Connect(() => {
            if (disposed || linkEdit.phase !== "editing") return;
            saveLinkEdit(linkEdit.taskID);
        });
    }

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

    function sameMachine() {
        try {
            if (!Server.IsLive()) return false;
            if (typeof Server.IsLocal === "function" && !Server.IsLocal()) return false;
            const endpoint = Servers && typeof Servers.Endpoint === "function" ? Servers.Endpoint() : null;
            if (endpoint && endpoint.sameMachine === false) return false;
            return true;
        } catch (error) {
            return false;
        }
    }

    async function runProcess(program, args, cwd, input, timeout) {
        const spec = {
            program,
            args: Array.isArray(args) ? args.slice() : [],
            cwd: cwd || "",
            env: {
                NO_COLOR: "1",
                JJ_PAGER: "cat",
                GIT_TERMINAL_PROMPT: "0",
            },
            timeout: timeout || 60,
        };
        if (input !== undefined) spec.stdin = input;
        let result;
        try {
            result = await Process.RunAsync(spec);
        } catch (error) {
            throw new Error(commandFailureOutput(error));
        }
        if (!result || !result.ok) {
            const message =
                commandFailureOutput({
                    stdout: result && result.stdout,
                    stderr: result && result.stderr,
                    message: result && result.error,
                }) ||
                (result && result.timedOut
                    ? I18n.T("actions.error.timeout")
                    : I18n.T("actions.error.request"));
            const error = new Error(message);
            error.stdout = (result && result.stdout) || "";
            error.stderr = (result && result.stderr) || "";
            throw error;
        }
        return { stdout: (result && result.stdout) || "", stderr: (result && result.stderr) || "" };
    }

    function runJj(args, cwd, timeout) {
        return runProcess("jj", ["--no-pager", "--color=never", ...args], cwd, undefined, timeout || 60);
    }

    async function runProcessOptional(program, args, cwd, timeout) {
        try {
            return (await runProcess(program, args, cwd, undefined, timeout)).stdout.trim();
        } catch (error) {
            return "";
        }
    }

    async function runProcessRawOptional(program, args, cwd, timeout) {
        try {
            return (await runProcess(program, args, cwd, undefined, timeout)).stdout;
        } catch (error) {
            return "";
        }
    }

    async function probeLocalVcs(directory) {
        const jjRoot = await runProcessOptional("jj", ["root"], directory, 5);
        if (jjRoot !== "") {
            const summary = await runProcessOptional(
                "jj",
                ["--no-pager", "--color=never", "diff", "--summary"],
                jjRoot,
                15
            );
            const changedFiles = countJjChangedFiles(summary);
            return { kind: "jj", root: jjRoot, dirty: changedFiles > 0, changedFiles };
        }
        const gitRoot = await runProcessOptional("git", ["rev-parse", "--show-toplevel"], directory, 5);
        if (gitRoot !== "") {
            const status = await runProcessRawOptional("git", ["status", "--porcelain=v1", "-z"], gitRoot, 15);
            const changedFiles = status.split("\0").filter(Boolean).length;
            return { kind: "git", root: gitRoot, dirty: changedFiles > 0, changedFiles };
        }
        return { kind: "none", root: directory, dirty: false, changedFiles: 0 };
    }

    async function probeVcs(entry, directory) {
        const dir = typeof directory === "string" ? directory : "";
        if (dir === "") return { kind: "none", root: "", dirty: false, changedFiles: 0 };
        if (sameMachine()) {
            const local = await probeLocalVcs(dir);
            if (local.kind !== "none") return local;
        }
        const query = `location%5Bdirectory%5D=${Server.EncodeUri(dir)}`;
        let res = null;
        try {
            res = await Server.RequestAsync("GET", `/api/vcs/status?${query}`, null, currentOptions(entry, true));
        } catch (error) {
            res = null;
        }
        if (res && res.ok && isObject(res.json)) {
            const body = Object.prototype.hasOwnProperty.call(res.json, "data") ? res.json.data : res.json;
            if (Array.isArray(body)) {
                return {
                    kind: body.length > 0 ? "vcs" : "none",
                    root: dir,
                    dirty: body.length > 0,
                    changedFiles: body.length,
                };
            }
        }
        return { kind: "none", root: dir, dirty: false, changedFiles: 0 };
    }

    function commitSuggestionFor(graph, vcs) {
        if (!vcs || !vcs.dirty) return null;
        if (graph.goal && graph.goal.status === "complete") return "goal";
        if (graph.taskRun && graph.taskRun.status === "complete") return "taskRun";
        return null;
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

    async function requestRpc(rpcId, method, input, entry) {
        try {
            return await Server.RequestAsync(
                "POST",
                `/api/rpc/${rpcId}/${method}`,
                { input },
                currentOptions(entry, true)
            );
        } catch (err) {
            return null;
        }
    }

    function rpcResponseOutput(res) {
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

    async function fetchRpcOutput(rpcId, method, entry) {
        const res = await requestRpc(rpcId, method, { sessionID: entry.id }, entry);
        return rpcResponseOutput(res);
    }

    function decodeLinkMutation(res) {
        if (!res || !res.ok) {
            if (!res || res.status === 0) {
                return { ok: false, error: { kind: "key", key: "links.edit.error.offline" } };
            }
            const message =
                typeof res.error === "string" && res.error.trim() !== ""
                    ? res.error
                    : I18n.T("links.edit.error.request");
            return { ok: false, error: { kind: "text", text: message } };
        }
        const result = rpcResponseOutput(res);
        if (!result.available || result.output === null) {
            return { ok: false, error: { kind: "key", key: "links.edit.error.invalid" } };
        }
        const parsed = data.parseTaskLinkState(result.output);
        if (parsed === undefined) {
            return { ok: false, error: { kind: "key", key: "links.edit.error.invalid" } };
        }
        return { ok: true, links: parsed.links };
    }

    async function setTaskLink(entry, taskID, link) {
        const res = await requestRpc(
            "opencode.tasklinks",
            "set",
            { sessionID: entry.id, taskID, link },
            entry
        );
        return decodeLinkMutation(res);
    }

    async function removeTaskLink(entry, taskID) {
        const res = await requestRpc(
            "opencode.tasklinks",
            "remove",
            { sessionID: entry.id, taskID },
            entry
        );
        return decodeLinkMutation(res);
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
                probeVcs(saved, saved.directory),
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
            const vcs = results[5];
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
                vcs,
                commitSuggestion: commitSuggestionFor(graph, vcs),
                unavailable: {
                    goal: goal.unavailable,
                    taskRun: taskRun.unavailable,
                    scheduler: scheduler.unavailable,
                    links: links.unavailable,
                },
            };
            if (
                linkEdit.phase === "editing" &&
                linkEdit.sessionKey === key &&
                !graph.tasks.some((task) => task.id === linkEdit.taskID)
            ) {
                linkEdit = { phase: "closed" };
            }
            transition({ kind: "ready", key, snapshot });
        });
    }

    function clearLinkEditors() {
        for (const field of ["bookmark", "change", "workspace", "session"]) {
            linkEditors[field].SetText("");
        }
    }

    function closeLinkEdit() {
        if (linkEdit.phase === "closed") return;
        linkMutationGeneration += 1;
        linkEdit = { phase: "closed" };
        clearLinkEditors();
    }

    function seedLinkEditors(task) {
        const link = task && task.link ? task.link : null;
        linkEditors.bookmark.SetText(link && link.bookmark ? link.bookmark : "");
        linkEditors.change.SetText(link && link.change ? link.change : "");
        linkEditors.workspace.SetText(link && link.workspace ? link.workspace : "");
        linkEditors.session.SetText(link && link.sessionID ? link.sessionID : "");
    }

    function readLinkDraft() {
        const bookmark = linkEditors.bookmark.Text().trim();
        const change = linkEditors.change.Text().trim();
        const workspace = linkEditors.workspace.Text().trim();
        const sessionID = linkEditors.session.Text().trim();
        const link = { updatedAt: Date.now() };
        if (bookmark !== "") link.bookmark = bookmark;
        if (change !== "") link.change = change;
        if (workspace !== "") link.workspace = workspace;
        if (sessionID !== "") link.sessionID = sessionID;
        return {
            link,
            empty: bookmark === "" && change === "" && workspace === "" && sessionID === "",
        };
    }

    function linkErrorText(error) {
        if (!error) return I18n.T("links.edit.error.request");
        if (error.kind === "key") return I18n.T(error.key);
        return typeof error.text === "string" && error.text !== ""
            ? error.text
            : I18n.T("links.edit.error.request");
    }

    function startLinkEdit(taskID) {
        if (disposed || typeof taskID !== "string" || taskID === "") return;
        if (linkEdit.phase === "saving" || linkEdit.phase === "removing") return;
        const selected = currentSelected();
        if (!selected) return;
        const sessionKey = sessionKeyFor(selected);
        const snapshot = existingSnapshot(sessionKey);
        if (!snapshot) return;
        const task = snapshot.graph.tasks.find((item) => item.id === taskID);
        if (!task) return;
        seedLinkEditors(task);
        linkEdit = { phase: "editing", taskID, sessionKey, error: null };
        changed.Fire();
    }

    function cancelLinkEdit() {
        if (disposed || linkEdit.phase !== "editing") return;
        linkEdit = { phase: "closed" };
        clearLinkEditors();
        changed.Fire();
    }

    function runLinkMutation(phase, taskID, sessionKey, entry, request, successKey) {
        const generation = ++linkMutationGeneration;
        linkEdit = { phase, taskID, sessionKey };
        changed.Fire();
        task.spawn(async () => {
            const result = await request();
            if (disposed || generation !== linkMutationGeneration) return;
            if (!result.ok) {
                linkEdit = { phase: "editing", taskID, sessionKey, error: result.error };
                changed.Fire();
                Toast.Error(I18n.T("links.edit.error.title"), linkErrorText(result.error));
                return;
            }
            linkEdit = { phase: "closed" };
            clearLinkEditors();
            if (activated) loadSelection(true);
            else changed.Fire();
            Toast.Success(I18n.T("title"), I18n.T(successKey));
        });
    }

    function saveLinkEdit(taskID) {
        if (disposed) return;
        if (linkEdit.phase !== "editing" || linkEdit.taskID !== taskID) return;
        const selected = currentSelected();
        if (!selected) return;
        const sessionKey = sessionKeyFor(selected);
        if (linkEdit.sessionKey !== sessionKey) return;
        const draft = readLinkDraft();
        if (draft.empty) {
            linkEdit = {
                ...linkEdit,
                error: { kind: "key", key: "links.edit.error.required" },
            };
            changed.Fire();
            return;
        }
        const entry = snapshotOf(selected);
        runLinkMutation(
            "saving",
            taskID,
            sessionKey,
            entry,
            () => setTaskLink(entry, taskID, draft.link),
            "links.edit.saved"
        );
    }

    function confirmRemoveLinkEdit(taskID) {
        if (disposed) return;
        if (linkEdit.phase !== "editing" || linkEdit.taskID !== taskID) return;
        const selected = currentSelected();
        if (!selected) return;
        const sessionKey = sessionKeyFor(selected);
        if (linkEdit.sessionKey !== sessionKey) return;
        const snapshot = existingSnapshot(sessionKey);
        const task = snapshot && snapshot.graph.tasks.find((item) => item.id === taskID);
        if (!task || !task.link || task.link.updatedAt === null) return;
        const entry = snapshotOf(selected);
        task.spawn(async () => {
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("links.edit.confirmTitle"),
                body: I18n.T("links.edit.confirmBody", { task: taskID }),
                confirmLabel: I18n.T("links.edit.confirmRemove"),
                cancelLabel: I18n.T("links.edit.cancel"),
                destructive: true,
            });
            if (!confirmed || disposed) return;
            if (linkEdit.phase !== "editing" || linkEdit.taskID !== taskID || linkEdit.sessionKey !== sessionKey) {
                return;
            }
            runLinkMutation(
                "removing",
                taskID,
                sessionKey,
                entry,
                () => removeTaskLink(entry, taskID),
                "links.edit.removed"
            );
        });
    }

    function mergeTaskLink(task, patch) {
        const source = patch && typeof patch === "object" ? patch : {};
        const existing = task && task.link ? task.link : null;
        const next = { updatedAt: Date.now() };
        for (const field of ["bookmark", "change", "workspace", "sessionID"]) {
            const has = Object.prototype.hasOwnProperty.call(source, field);
            const value = has ? source[field] : existing ? existing[field] : undefined;
            if (typeof value === "string" && value !== "") next[field] = value;
        }
        return next;
    }

    function taskRef(task) {
        if (!task) return "";
        const link = task.link || {};
        return link.change || link.bookmark || task.change || task.bookmark || "";
    }

    function targetChange(task) {
        if (!task) return "";
        const link = task.link || {};
        return link.change || task.change || "";
    }

    function defaultBookmark(task) {
        const link = task && task.link ? task.link : {};
        return link.bookmark || (task && task.bookmark) || `task/${task ? task.id : ""}`;
    }

    function contextCurrent(context) {
        if (disposed) return false;
        const selected = currentSelected();
        return !!selected && sessionKeyFor(selected) === context.key;
    }

    function requireJjTask(taskID) {
        if (disposed || typeof taskID !== "string" || taskID === "") return null;
        if (taskAction.phase === "running") return null;
        const selected = currentSelected();
        if (!selected) return null;
        const key = sessionKeyFor(selected);
        const snapshot = existingSnapshot(key);
        if (!snapshot) return null;
        const task = snapshot.graph.tasks.find((item) => item.id === taskID);
        if (!task) return null;
        if (!snapshot.vcs || snapshot.vcs.kind !== "jj") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.failed"),
                description: I18n.T("actions.error.notJj"),
            });
            return null;
        }
        if (!sameMachine()) {
            Toast.Error(I18n.T("actions.failed"), I18n.T("actions.error.remote"));
            return null;
        }
        const entry = snapshotOf(selected);
        const root =
            typeof snapshot.vcs.root === "string" && snapshot.vcs.root !== ""
                ? snapshot.vcs.root
                : entry.directory;
        if (root === "") return null;
        return { selected, key, entry, snapshot, task, root };
    }

    function runTaskAction(context, action, operation, successKey) {
        const generation = ++taskActionGeneration;
        if (action !== "ancestry") ancestry = { phase: "idle" };
        taskAction = {
            phase: "running",
            action,
            taskID: context.task.id,
            sessionKey: context.key,
        };
        changed.Fire();
        task.spawn(async () => {
            let failure = null;
            try {
                await operation();
            } catch (error) {
                failure = commandFailureOutput(error);
            }
            if (disposed || generation !== taskActionGeneration) return;
            if (failure !== null) {
                taskAction = {
                    phase: "failed",
                    action,
                    taskID: context.task.id,
                    sessionKey: context.key,
                    message: failure,
                };
                Toast.Error(I18n.T("actions.failed"), failure);
                changed.Fire();
                return;
            }
            taskAction = { phase: "idle" };
            if (activated) loadSelection(true);
            else changed.Fire();
            Toast.Success(I18n.T("title"), I18n.T(successKey));
        });
    }

    async function startNewChange(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const bookmark = defaultBookmark(context.task);
        const value = await Dialog.PromptAsync({
            title: I18n.T("actions.newChange.promptTitle"),
            body: I18n.T("actions.newChange.promptBody", { task: context.task.id }),
            initial: `task(${context.task.id}): ${context.task.title}`,
            placeholder: I18n.T("actions.newChange.placeholder"),
            confirmLabel: I18n.T("actions.confirm"),
            cancelLabel: I18n.T("actions.cancel"),
        });
        if (!contextCurrent(context)) return;
        if (typeof value !== "string") return;
        const message = value.trim();
        if (message === "") return;
        runTaskAction(
            context,
            "new",
            async () => {
                await runJj(["new", "-m", message], context.root);
                const log = await runJj(
                    ["log", "--no-graph", "-r", "@", "-T", "change_id.short()"],
                    context.root
                );
                const change = log.stdout.trim();
                if (change === "") throw new Error(I18n.T("actions.error.unreadableChange"));
                await runJj(["bookmark", "set", bookmark, "-r", change], context.root);
                const result = await setTaskLink(
                    context.entry,
                    context.task.id,
                    mergeTaskLink(context.task, { change, bookmark })
                );
                if (!result.ok) throw new Error(linkErrorText(result.error));
            },
            "actions.newChange.success"
        );
    }

    async function startDescribeTask(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const ref = taskRef(context.task);
        if (ref === "") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.failed"),
                description: I18n.T("actions.error.noReference"),
            });
            return;
        }
        const value = await Dialog.PromptAsync({
            title: I18n.T("actions.describe.promptTitle"),
            body: I18n.T("actions.describe.promptBody", { ref }),
            initial: `task(${context.task.id}): ${context.task.title}`,
            placeholder: I18n.T("actions.describe.placeholder"),
            confirmLabel: I18n.T("actions.confirm"),
            cancelLabel: I18n.T("actions.cancel"),
        });
        if (!contextCurrent(context)) return;
        if (typeof value !== "string") return;
        const message = value.trim();
        if (message === "") return;
        runTaskAction(
            context,
            "describe",
            async () => {
                await runJj(["describe", "-r", ref, "-m", message], context.root);
            },
            "actions.describe.success"
        );
    }

    async function startBookmarkTask(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const ref = taskRef(context.task);
        if (ref === "") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.failed"),
                description: I18n.T("actions.error.noReference"),
            });
            return;
        }
        const value = await Dialog.PromptAsync({
            title: I18n.T("actions.bookmark.promptTitle"),
            body: I18n.T("actions.bookmark.promptBody", { ref }),
            initial: defaultBookmark(context.task),
            placeholder: I18n.T("actions.bookmark.placeholder"),
            confirmLabel: I18n.T("actions.confirm"),
            cancelLabel: I18n.T("actions.cancel"),
        });
        if (!contextCurrent(context)) return;
        if (typeof value !== "string") return;
        const bookmark = value.trim();
        if (bookmark === "") return;
        runTaskAction(
            context,
            "bookmark",
            async () => {
                await runJj(["bookmark", "set", bookmark, "-r", ref], context.root);
                const result = await setTaskLink(
                    context.entry,
                    context.task.id,
                    mergeTaskLink(context.task, { bookmark })
                );
                if (!result.ok) throw new Error(linkErrorText(result.error));
            },
            "actions.bookmark.success"
        );
    }

    async function startSquashTask(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const ref = taskRef(context.task);
        if (ref === "") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.failed"),
                description: I18n.T("actions.error.noReference"),
            });
            return;
        }
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("actions.squash.confirmTitle"),
            body: I18n.T("actions.squash.confirmBody", { ref }),
            confirmLabel: I18n.T("actions.squash.confirmLabel"),
            cancelLabel: I18n.T("actions.cancel"),
        });
        if (!contextCurrent(context)) return;
        if (!confirmed) return;
        runTaskAction(
            context,
            "squash",
            async () => {
                await runJj(["squash", "--from", ref], context.root);
                const result = await setTaskLink(
                    context.entry,
                    context.task.id,
                    mergeTaskLink(context.task, { change: undefined })
                );
                if (!result.ok) throw new Error(linkErrorText(result.error));
            },
            "actions.squash.success"
        );
    }

    async function startAbandonTask(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const ref = taskRef(context.task);
        if (ref === "") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.failed"),
                description: I18n.T("actions.error.noReference"),
            });
            return;
        }
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("actions.abandon.confirmTitle"),
            body: I18n.T("actions.abandon.confirmBody", { ref }),
            confirmLabel: I18n.T("actions.abandon.confirmLabel"),
            cancelLabel: I18n.T("actions.cancel"),
            destructive: true,
        });
        if (!contextCurrent(context)) return;
        if (!confirmed) return;
        runTaskAction(
            context,
            "abandon",
            async () => {
                await runJj(["abandon", ref], context.root);
                const result = await removeTaskLink(context.entry, context.task.id);
                if (!result.ok) throw new Error(linkErrorText(result.error));
            },
            "actions.abandon.success"
        );
    }

    function startAncestryCheck(taskID) {
        const context = requireJjTask(taskID);
        if (!context) return;
        const target = targetChange(context.task);
        if (target === "") {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.ancestry.title"),
                description: I18n.T("actions.ancestry.noChange"),
            });
            return;
        }
        const dependencies = context.task.dependsOn.flatMap((id) => {
            const dependency = context.snapshot.graph.tasks.find((item) => item.id === id);
            const change = dependency ? targetChange(dependency) : "";
            return change === "" ? [] : [{ id, change }];
        });
        if (dependencies.length === 0) {
            Toast.Show({
                variant: "default",
                title: I18n.T("actions.ancestry.title"),
                description: I18n.T("actions.ancestry.noDependencies"),
            });
            return;
        }
        const generation = ++taskActionGeneration;
        taskAction = {
            phase: "running",
            action: "ancestry",
            taskID: context.task.id,
            sessionKey: context.key,
        };
        changed.Fire();
        task.spawn(async () => {
            const results = {};
            let failure = null;
            for (const dependency of dependencies) {
                if (disposed || generation !== taskActionGeneration) return;
                try {
                    const result = await runJj(
                        [
                            "log",
                            "--no-graph",
                            "-r",
                            `${dependency.change} & ::${target}`,
                            "-T",
                            "change_id.short()",
                        ],
                        context.root,
                        30
                    );
                    results[dependency.id] = result.stdout.trim().length > 0;
                } catch (error) {
                    failure = commandFailureOutput(error);
                    break;
                }
            }
            if (disposed || generation !== taskActionGeneration) return;
            if (failure !== null) {
                taskAction = {
                    phase: "failed",
                    action: "ancestry",
                    taskID: context.task.id,
                    sessionKey: context.key,
                    message: failure,
                };
                Toast.Error(I18n.T("actions.failed"), failure);
                changed.Fire();
                return;
            }
            taskAction = { phase: "idle" };
            ancestry = {
                phase: "ready",
                taskID: context.task.id,
                sessionKey: context.key,
                results,
            };
            changed.Fire();
            const missing = Object.keys(results).filter((id) => !results[id]);
            if (missing.length > 0) {
                Toast.Show({
                    variant: "default",
                    title: I18n.T("actions.ancestry.title"),
                    description: I18n.T("actions.ancestry.missing", { list: missing.join(", ") }),
                });
                return;
            }
            Toast.Success(I18n.T("actions.ancestry.title"), I18n.T("actions.ancestry.success"));
        });
    }

    function openCommitSuggestion() {
        if (disposed) return;
        let ran = false;
        try {
            ran = Commands.Run("vcs.commit", "--all");
        } catch (error) {
            ran = false;
        }
        if (!ran) {
            Toast.Error(I18n.T("commitSuggestion.failedTitle"), I18n.T("commitSuggestion.unavailable"));
        }
    }

    function resetTaskActions() {
        taskActionGeneration += 1;
        taskAction = { phase: "idle" };
        ancestry = { phase: "idle" };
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
        const edit =
            linkEdit.phase !== "closed" && linkEdit.sessionKey !== selectedKey
                ? { phase: "closed" }
                : linkEdit;
        const action =
            taskAction.phase !== "idle" && taskAction.sessionKey !== selectedKey
                ? { phase: "idle" }
                : taskAction;
        const ancestryView =
            ancestry.phase !== "idle" && ancestry.sessionKey !== selectedKey
                ? { phase: "idle" }
                : ancestry;
        return {
            sessions: sessions.map((session) => ({ key: sessionKeyFor(session), session })),
            selected: selectedView,
            selectedKey,
            phase: state.kind,
            snapshot,
            loading,
            error,
            linkEdit: edit,
            linkEditors,
            taskAction: action,
            ancestry: ancestryView,
        };
    }

    function callbacks() {
        return {
            onSelect(key) {
                if (disposed) return;
                closeLinkEdit();
                resetTaskActions();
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
            onEditLink(taskID) {
                startLinkEdit(taskID);
            },
            onCancelLinkEdit() {
                cancelLinkEdit();
            },
            onSaveLink(taskID) {
                saveLinkEdit(taskID);
            },
            onRemoveLink(taskID) {
                confirmRemoveLinkEdit(taskID);
            },
            onNewChange(taskID) {
                startNewChange(taskID);
            },
            onDescribeTask(taskID) {
                startDescribeTask(taskID);
            },
            onBookmarkTask(taskID) {
                startBookmarkTask(taskID);
            },
            onSquashTask(taskID) {
                startSquashTask(taskID);
            },
            onAbandonTask(taskID) {
                startAbandonTask(taskID);
            },
            onCheckAncestry(taskID) {
                startAncestryCheck(taskID);
            },
            onCommitSuggestion() {
                openCommitSuggestion();
            },
        };
    }

    function linkEditVersion() {
        if (linkEdit.phase === "closed") return "closed";
        const error = linkEdit.error
            ? linkEdit.error.kind === "key"
                ? linkEdit.error.key
                : linkEdit.error.text
            : "";
        return `${linkEdit.phase}:${linkEdit.taskID}:${linkEdit.sessionKey}:${error}`;
    }

    function taskActionVersion() {
        const action =
            taskAction.phase === "idle"
                ? "idle"
                : `${taskAction.phase}:${taskAction.action}:${taskAction.taskID}:${taskAction.sessionKey}:${taskAction.message || ""}`;
        const checked =
            ancestry.phase === "idle"
                ? "idle"
                : `${ancestry.taskID}:${ancestry.sessionKey}:${JSON.stringify(ancestry.results)}`;
        return `${action}|${checked}`;
    }

    function version() {
        return `${changed.Version()}|${linkEditVersion()}|${taskActionVersion()}|${I18n.Locale().id}|${Server.IsLive()}`;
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
        if (changedKey) {
            closeLinkEdit();
            resetTaskActions();
        }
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
        if (changedKey) {
            closeLinkEdit();
            resetTaskActions();
        }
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

    Server.OnEvent("filesystem.changed", { server: "*" }).Connect(() => {
        if (disposed || !activated) return;
        scheduleReload(data.REFRESH_DEBOUNCE_S);
    });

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
