// Desktop's built-in VCS plugin: the `/vcs` view, Settings › Version control,
// `/commit`, and local Git/jj mutations through the host Process capability.
// Reads come from the location-scoped GET routes (`/api/vcs`,
// `/api/vcs/status`, `/api/vcs/branch`, `/api/vcs/base`, `/api/vcs/diff`,
// `/api/location`). Mutations only run when the active server shares this
// machine, matching the TUI's git/jj commands, guidance, warnings, and commit
// flow. Mercurial commits show guidance instead of running hg commit.

const plugin = require("@opencode/plugin");
const state = require("./state");
const commands = require("./commands");
const repoModule = require("./repo");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

let _commitView = null;
function getCommitView() {
    return _commitView || (_commitView = require("./commit-view.js"));
}

const ACTION_KEYS = Object.freeze({
    describe: "actions.describe",
    new: "actions.new",
    squash: "actions.squash",
    abandon: "actions.abandon",
    bookmark: "actions.bookmark",
    fetch: "actions.fetch",
    push: "actions.push",
    push_tag: "actions.pushTag",
    pull: "actions.pull",
    stage: "actions.stage",
    unstage: "actions.unstage",
    split: "actions.split",
    split_parallel: "actions.splitParallel",
    track: "actions.track",
    untrack: "actions.untrack",
    edit: "actions.edit",
    moveBookmark: "actions.moveBookmark",
    switch: "actions.switch",
    renameBranch: "actions.renameBranch",
    renameBookmark: "actions.renameBookmark",
    deleteBranch: "actions.deleteBranch",
    deleteBookmark: "actions.deleteBookmark",
});

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Process = ctx.GetService("Process");
    const Workspace = ctx.GetService("Workspace");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Sessions = ctx.GetService("Sessions");

    const changed = ctx.CreateSignal();
    const searchEditor = ctx.CreateEditor("");
    const messageEditor = ctx.CreateEditor("");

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
    let mutation = { phase: "idle" };
    let mutationGeneration = 0;

    // Explicit /commit dialog state: closed -> loading -> confirm | error.
    let commit = { phase: "closed" };
    let commitAttempt = 0;
    let pendingCommitResolve = null;

    const repo = repoModule.create({
        Process,
        exists: async (path) => {
            try {
                const result = await Workspace.StatAsync(path);
                return !!(result && result.exists);
            } catch (error) {
                return false;
            }
        },
        readFile: async (path) => {
            try {
                const result = await Workspace.ReadFileAsync(path);
                return result && typeof result.text === "string" ? result.text : "";
            } catch (error) {
                return "";
            }
        },
        generate: async (sessionID, prompt) => {
            const current = currentSession();
            const options = {};
            if (current && current.id === sessionID && typeof current.serverId === "string" && current.serverId !== "") {
                options.server = current.serverId;
            }
            const res = await Server.RequestAsync(
                "POST",
                `/api/session/${Server.EncodeUri(sessionID)}/generate`,
                { prompt },
                options
            );
            if (!res || !res.ok) {
                throw new Error((res && (res.error || res.text)) || I18n.T("commit.generateUnavailable"));
            }
            const json = res.json || {};
            const text =
                isObject(json.data) && typeof json.data.text === "string" ? json.data.text : json.text;
            if (typeof text !== "string" || !text.trim()) {
                throw new Error("Commit message generation returned an empty message.");
            }
            return text;
        },
    });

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
        mutationGeneration += 1;
        cancelReloadTimer();
        if (commit.phase !== "closed") finishCommitDialog(undefined);
    });

    searchEditor.Changed.Connect(() => {
        changed.Fire();
    });

    messageEditor.Changed.Connect(() => {
        if (commit.phase === "confirm" && (commit.submitError || commit.generationError)) {
            commit = { ...commit, submitError: null, generationError: null };
            changed.Fire();
        }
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

    function currentSession() {
        const routed = Sessions.Routed();
        if (routed && typeof routed.id === "string" && routed.id !== "") return routed;
        for (const session of Sessions.Open()) {
            if (session && typeof session.id === "string" && session.id !== "") return session;
        }
        for (const session of Sessions.List()) {
            if (session && typeof session.id === "string" && session.id !== "") return session;
        }
        return null;
    }

    function locationQuery(directory) {
        return `location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function paths(directory, mode) {
        const query = locationQuery(directory);
        return {
            info: `/api/vcs?${query}`,
            location: `/api/location?${query}`,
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

    function canMutate() {
        return sameMachine() && snapshot !== null && snapshot.kind !== "none";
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

    function rpcValue(res) {
        if (!res || !res.ok || !isObject(res.json)) return undefined;
        const json = res.json;
        if (Object.prototype.hasOwnProperty.call(json, "output")) return json.output;
        if (isObject(json.data) && Object.prototype.hasOwnProperty.call(json.data, "output")) {
            return json.data.output;
        }
        return undefined;
    }

    async function fetchOrchestration(session, directory) {
        if (!session || typeof session.id !== "string" || session.id === "") return {};
        const options = { timeout: 15 };
        if (typeof session.serverId === "string" && session.serverId !== "") options.server = session.serverId;
        if (typeof directory === "string" && directory !== "") options.directory = directory;
        const call = async (rpcId) => {
            try {
                return await Server.RequestAsync(
                    "POST",
                    `/api/rpc/${rpcId}/get`,
                    { input: { sessionID: session.id } },
                    options
                );
            } catch (error) {
                return null;
            }
        };
        const [goalRes, schedulerRes, runRes] = await Promise.all([
            call("opencode.goal"),
            call("opencode.scheduler"),
            call("opencode.taskrun"),
        ]);
        const goal = rpcValue(goalRes);
        const scheduler = rpcValue(schedulerRes);
        const run = rpcValue(runRes);
        const orchestration = {};
        if (isObject(goal)) orchestration.goal = goal;
        if (isObject(run)) orchestration.run = run;
        if (isObject(scheduler)) orchestration.scheduler = scheduler;
        return orchestration;
    }

    function loadState() {
        if (!Server.IsLive()) {
            loadGeneration += 1;
            loading = false;
            error = "offline";
            snapshot = null;
            loadedDirectory = null;
            changed.Fire();
            return Promise.resolve();
        }
        const directory = currentDirectory();
        if (directory === "") {
            loadGeneration += 1;
            loading = false;
            error = "nodirectory";
            snapshot = null;
            loadedDirectory = null;
            changed.Fire();
            return Promise.resolve();
        }
        const generation = ++loadGeneration;
        const mode = diffMode;
        loading = true;
        error = null;
        changed.Fire();
        return new Promise((resolve) => {
            task.spawn(async () => {
                try {
                    const route = paths(directory, mode);
                    const canLocal = sameMachine();
                    const session = currentSession();
                    const infoResPromise = safeGet(route.info);
                    const locationResPromise = safeGet(route.location);
                    const statusResPromise = safeGet(route.status);
                    const branchesResPromise = safeGet(route.branches);
                    const baseResPromise = safeGet(route.base);
                    const diffResPromise = safeGet(route.diff);
                    const orchestrationPromise = fetchOrchestration(session, directory);
                    const [infoRes, locationRes, statusRes, branchesRes, baseRes, diffRes, orchestration] =
                        await Promise.all([
                            infoResPromise,
                            locationResPromise,
                            statusResPromise,
                            branchesResPromise,
                            baseResPromise,
                            diffResPromise,
                            orchestrationPromise,
                        ]);
                    if (generation !== loadGeneration) return;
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
                        if (
                            (info === null && (infoRes === null || infoRes === undefined)) ||
                            (status === null && (statusRes === null || statusRes === undefined)) ||
                            (branches === null && (branchesRes === null || branchesRes === undefined))
                        ) {
                            failWith(offline ? "offline" : "request", directory);
                            return;
                        }
                        failWith("invalid", directory);
                        return;
                    }
                    const root = state.parseLocationRoot(locationRes) || directory;
                    const kind = await repo.kindOf(info, root, canLocal);
                    if (generation !== loadGeneration) return;
                    let statusRows = status;
                    if (kind === "git" && canLocal) {
                        const localFiles = await repo.gitStatusFiles(root);
                        if (generation !== loadGeneration) return;
                        if (localFiles && localFiles.length > 0) {
                            const byFile = new Map(localFiles.map((file) => [file.file, file]));
                            statusRows = status.map((row) => {
                                const local = byFile.get(row.file);
                                if (!local) {
                                    return { ...row, staged: false, unstaged: true, untracked: false, conflict: false };
                                }
                                return {
                                    ...row,
                                    status: local.status || row.status,
                                    staged: local.staged,
                                    unstaged: local.unstaged,
                                    untracked: local.untracked,
                                    conflict: local.conflict,
                                };
                            });
                        } else {
                            statusRows = status.map((row) => ({
                                ...row,
                                staged: false,
                                unstaged: true,
                                untracked: row.status === "added",
                                conflict: false,
                            }));
                        }
                    } else {
                        statusRows = status.map((row) => ({
                            ...row,
                            staged: false,
                            unstaged: true,
                            untracked: row.status === "added",
                            conflict: false,
                        }));
                    }
                    const base = state.parseBase(baseRes);
                    const diff = state.parseDiff(diffRes);
                    const orchestrationSummary = commands.summarizeCommitOrchestration({
                        ...orchestration,
                        hasChanges: statusRows.length > 0,
                    });
                    snapshot = state.buildSnapshot({
                        kind,
                        root,
                        info,
                        status: statusRows,
                        branches,
                        base: base.available ? base.value : null,
                        diff,
                        diffMode: mode,
                        orchestrationSummary,
                    });
                    loadedDirectory = directory;
                    error = null;
                    changed.Fire();
                } catch (cause) {
                    if (generation === loadGeneration) {
                        loading = false;
                        failWith("request", directory);
                    }
                } finally {
                    resolve();
                }
            });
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
        if (commit.phase !== "closed") finishCommitDialog(undefined);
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
            sameMachine: sameMachine(),
            remote: Server.IsLive() && !sameMachine(),
            mutation,
        };
    }

    function spawn(fn) {
        task.spawn(async () => {
            try {
                await fn();
            } catch (error) {
                Toast.Error(I18n.T("actions.failed"), commands.commandFailureOutput(error));
            }
        });
    }

    function actionLabel(action) {
        const key = ACTION_KEYS[action];
        if (key) return I18n.T(key);
        return commands.MUTATION_LABELS[action] || action;
    }

    async function showNotice(title, message, options) {
        const extra = options || {};
        const body = [
            message,
            ...(extra.commands || []),
            ...(extra.details ? [extra.details] : []),
        ]
            .filter((part) => typeof part === "string" && part !== "")
            .join("\n\n");
        await Dialog.AlertAsync({ title, body, okLabel: I18n.T("common.close") });
    }

    async function showRemoteNotice() {
        await showNotice(I18n.T("remote.title"), I18n.T("remote.description"));
    }

    async function showGuidance(kind) {
        const guidance = commands.commitGuidance(kind, (key) => I18n.T(key));
        if (!guidance) return false;
        await showNotice(guidance.title, guidance.message, { commands: guidance.commands });
        return true;
    }

    async function showCommitFailure(result) {
        if (!result) {
            await showNotice(I18n.T("commit.failed.title"), I18n.T("commit.failed.unsupported"));
            return;
        }
        if (result.kind === "guidance") {
            const guidance = result.guidance;
            await showNotice(
                guidance ? guidance.title : I18n.T("commit.guidance.title"),
                result.message,
                guidance ? { commands: guidance.commands } : undefined
            );
            return;
        }
        if (result.kind === "hook" || result.hook) {
            const details = result.hook && !result.message.includes(result.hook) ? result.hook : undefined;
            await showNotice(I18n.T("commit.hook.title"), result.message, details ? { details } : undefined);
            return;
        }
        await showNotice(I18n.T("commit.failed.title"), result.message);
    }

    async function showCommitError(cause) {
        const message = commands.commandFailureOutput(cause);
        const hook = commands.detectHookFailure(message);
        if (hook) await showNotice(I18n.T("commit.hook.title"), message, { details: hook });
        else await showNotice(I18n.T("commit.failed.title"), message);
    }

    // ── VCS mutations ─────────────────────────────────────────────────────────

    async function runOperation(action, label, operation, successText) {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const generation = ++mutationGeneration;
        mutation = { phase: "running", action, label };
        changed.Fire();
        try {
            await operation();
            if (generation !== mutationGeneration) return false;
            mutation = { phase: "succeeded", action, label };
            changed.Fire();
            Toast.Success(
                I18n.T("title"),
                successText || I18n.T("actions.successMessage", { action: label })
            );
            await loadState();
            return true;
        } catch (cause) {
            if (generation !== mutationGeneration) return false;
            const message = commands.commandFailureOutput(cause);
            mutation = { phase: "failed", action, label, message };
            changed.Fire();
            Toast.Error(I18n.T("actions.failed"), message);
            return false;
        }
    }

    function runList(action, list, root, label, successText) {
        return runOperation(action, label, () => repo.runAll(list, root, 120), successText);
    }

    async function runMutation(action, input, paths, remote) {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const current = snapshot;
        if (!current) return false;
        const root = current.root || loadedDirectory || currentDirectory();
        const list = commands.mutationCommands(current.kind, action, input, paths, remote);
        if (list.length === 0) {
            if (!(await showGuidance(current.kind))) {
                await showNotice(I18n.T("actions.failed"), I18n.T("actions.emptyAction"));
            }
            return false;
        }
        return runList(action, list, root, actionLabel(action));
    }

    async function promptValue(title, body, placeholder, initial) {
        const value = await Dialog.PromptAsync({
            title,
            ...(body ? { body } : {}),
            placeholder: placeholder || "",
            initial: initial || "",
            confirmLabel: I18n.T("continue"),
            cancelLabel: I18n.T("cancel"),
        });
        if (typeof value !== "string") return null;
        return value.trim();
    }

    async function confirmAction(title, body, confirmLabel, destructive) {
        return Dialog.ConfirmAsync({
            title,
            body,
            confirmLabel: confirmLabel || I18n.T("continue"),
            cancelLabel: I18n.T("cancel"),
            destructive: destructive === true,
        });
    }

    function snapshotRoot() {
        return (snapshot && snapshot.root) || loadedDirectory || currentDirectory();
    }

    async function chooseRemote(title) {
        if (!snapshot) return undefined;
        const remotes = await repo.listRemotes(snapshot.kind, snapshotRoot());
        if (remotes.length === 0) return undefined;
        if (remotes.length === 1) return remotes[0];
        const selected = await Dialog.SelectAsync({
            title,
            options: remotes.map((remote) => ({ value: remote, label: remote })),
            placeholder: I18n.T("prompt.filterRemotes"),
        });
        return typeof selected === "string" && selected !== "" ? selected : null;
    }

    async function actionFetch() {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const kind = snapshot.kind;
        if (kind === "hg") {
            await showGuidance("hg");
            return false;
        }
        const remote = await chooseRemote(actionLabel("fetch"));
        if (remote === null) return false;
        let input;
        if (kind === "jj") {
            const scope = await Dialog.SelectAsync({
                title: I18n.T("fetch.title"),
                options: [
                    { value: "all", label: I18n.T("fetch.all") },
                    { value: "tracked", label: I18n.T("fetch.tracked") },
                    { value: "bookmarks", label: I18n.T("fetch.bookmarks") },
                    { value: "tags", label: I18n.T("fetch.tags") },
                ],
                value: "all",
            });
            if (scope === null) return false;
            input = scope === "all" ? "" : scope;
        }
        return runMutation("fetch", input, [], remote);
    }

    async function actionPull() {
        if (!snapshot || snapshot.kind !== "git") {
            if (snapshot && snapshot.kind === "hg") await showGuidance("hg");
            return false;
        }
        return runMutation("pull");
    }

    async function actionPush() {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const kind = snapshot.kind;
        if (kind === "hg") {
            await showGuidance("hg");
            return false;
        }
        let bookmark;
        if (kind === "jj") {
            const local = snapshot.localBranches;
            if (local.length > 1) {
                const selected = await Dialog.SelectAsync({
                    title: I18n.T("prompt.pushBookmark"),
                    options: local.map((name) => ({ value: name, label: name })),
                    placeholder: I18n.T("prompt.filterBookmarks"),
                });
                if (selected === null) return false;
                bookmark = selected;
            } else if (local.length === 1) {
                bookmark = local[0];
            }
        } else if (!snapshot.info.current) {
            await showNotice(I18n.T("actions.failed"), I18n.T("commit.pushDetached"));
            return false;
        }
        const remote = await chooseRemote(actionLabel("push"));
        if (remote === null) return false;
        return runMutation("push", kind === "git" ? snapshot.info.current : bookmark, [], remote);
    }

    async function actionPushTag() {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const kind = snapshot.kind;
        if (kind === "hg") {
            await showGuidance("hg");
            return false;
        }
        const tags = await repo.listTags(kind, snapshotRoot());
        let tag;
        if (tags.length > 0) {
            const selected = await Dialog.SelectAsync({
                title: actionLabel("push_tag"),
                options: [
                    { value: "*", label: I18n.T("tags.all") },
                    ...tags.map((name) => ({ value: name, label: name })),
                ],
                value: "*",
                placeholder: I18n.T("prompt.filterTags"),
            });
            if (selected === null) return false;
            tag = selected;
        } else {
            tag = await promptValue(actionLabel("push_tag"), null, I18n.T("prompt.tag"));
            if (tag === null || tag === "") return false;
        }
        const remote = await chooseRemote(actionLabel("push_tag"));
        if (remote === null) return false;
        return runMutation("push_tag", tag, [], remote);
    }

    async function actionDescribe() {
        const value = await promptValue(actionLabel("describe"), null, I18n.T("prompt.describe"));
        if (value === null || value === "") return false;
        return runMutation("describe", value);
    }

    async function actionBookmark() {
        const value = await promptValue(actionLabel("bookmark"), null, I18n.T("prompt.bookmarkName"));
        if (value === null || value === "") return false;
        return runMutation("bookmark", value);
    }

    async function actionEdit() {
        const value = await promptValue(actionLabel("edit"), null, I18n.T("prompt.editRev"));
        if (value === null || value === "") return false;
        return runMutation("edit", value);
    }

    async function actionMoveBookmark() {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const name = await promptValue(actionLabel("moveBookmark"), null, I18n.T("prompt.moveBookmarkName"));
        if (name === null || name === "") return false;
        const target = await promptValue(actionLabel("moveBookmark"), null, I18n.T("prompt.moveBookmarkTarget"));
        if (target === null || target === "") return false;
        const list = commands.moveBookmarkCommands(snapshot.kind, name, target);
        if (list.length === 0) return false;
        return runList("moveBookmark", list, snapshotRoot(), actionLabel("moveBookmark"));
    }

    async function actionSplit(file, parallel) {
        const action = parallel ? "split_parallel" : "split";
        const message = await promptValue(actionLabel(action), file, I18n.T("prompt.splitMessage"));
        if (message === null || message === "") return false;
        return runMutation(action, message, [file]);
    }

    async function actionTrack(action) {
        const value = await promptValue(actionLabel(action), null, I18n.T("prompt.bookmarkName"));
        if (value === null || value === "") return false;
        return runMutation(action, value);
    }

    async function actionNewBranch() {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const title = snapshot.kind === "jj" ? I18n.T("actions.newBookmark") : I18n.T("actions.newBranch");
        const name = await promptValue(title, null, I18n.T("prompt.branchName"));
        if (name === null || name === "") return false;
        const list = commands.branchCommands(snapshot.kind, "create", { name });
        if (list.length === 0) return false;
        return runList("branch", list, snapshotRoot(), title);
    }

    async function actionSwitch(ref) {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        return runOperation(
            "switch",
            actionLabel("switch"),
            () => repo.switchTo(snapshot.kind, snapshotRoot(), ref),
            I18n.T("actions.switched", { ref })
        );
    }

    async function actionRenameBranch(branch) {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const isJj = snapshot.kind === "jj";
        const title = isJj ? I18n.T("actions.renameBookmark") : actionLabel("renameBranch");
        const name = await promptValue(title, branch, isJj ? I18n.T("prompt.renameBookmark") : I18n.T("prompt.renameBranch"));
        if (name === null || name === "" || name === branch) return false;
        const list = commands.branchCommands(snapshot.kind, "rename", { previous: branch, name });
        if (list.length === 0) return false;
        return runList("branch", list, snapshotRoot(), title);
    }

    async function actionDeleteBranch(branch) {
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const isJj = snapshot.kind === "jj";
        const proceed = await confirmAction(
            I18n.T(isJj ? "confirm.deleteBookmark.title" : "confirm.deleteBranch.title"),
            I18n.T(isJj ? "confirm.deleteBookmark.body" : "confirm.deleteBranch.body", { name: branch }),
            I18n.T(isJj ? "actions.deleteBookmark" : "actions.deleteBranch"),
            true
        );
        if (!proceed) return false;
        const list = commands.branchCommands(snapshot.kind, "delete", { previous: branch });
        if (list.length === 0) return false;
        return runList("branch", list, snapshotRoot(), I18n.T(isJj ? "actions.deleteBookmark" : "actions.deleteBranch"));
    }

    async function actionMutation(action) {
        if (action === "fetch") return actionFetch();
        if (action === "pull") return actionPull();
        if (action === "push") return actionPush();
        if (action === "push_tag") return actionPushTag();
        if (action === "describe") return actionDescribe();
        if (action === "new") return runMutation("new");
        if (action === "squash") {
            const proceed = await confirmAction(
                I18n.T("confirm.squash.title"),
                I18n.T("confirm.squash.body"),
                actionLabel("squash")
            );
            if (!proceed) return false;
            return runMutation("squash");
        }
        if (action === "abandon") {
            const proceed = await confirmAction(
                I18n.T("confirm.abandon.title"),
                I18n.T("confirm.abandon.body"),
                actionLabel("abandon"),
                true
            );
            if (!proceed) return false;
            return runMutation("abandon");
        }
        if (action === "bookmark") return actionBookmark();
        if (action === "edit") return actionEdit();
        if (action === "moveBookmark") return actionMoveBookmark();
        if (action === "track" || action === "untrack") return actionTrack(action);
        return false;
    }

    // ── /commit flow ──────────────────────────────────────────────────────────

    function finishCommitDialog(selection) {
        const resolve = pendingCommitResolve;
        pendingCommitResolve = null;
        commitAttempt += 1;
        const wasOpen = Dialog.IsOpen("commit");
        commit = { phase: "closed" };
        if (wasOpen) Dialog.Close();
        changed.Fire();
        if (resolve) resolve(selection);
    }

    function commitData() {
        if (commit.phase === "loading") {
            return { phase: "loading", mode: commit.mode };
        }
        if (commit.phase === "error") {
            return { phase: "error", mode: commit.mode, message: commit.message };
        }
        if (commit.phase === "confirm") {
            return {
                phase: "confirm",
                mode: commit.mode,
                preview: commit.preview,
                orchestrationSummary: commit.summary,
                toggles: commit.toggles,
                generating: commit.generating,
                generationError: commit.generationError,
                submitError: commit.submitError,
                messageEditor,
                canGenerate: commit.canGenerate,
            };
        }
        return { phase: "loading", mode: "staged" };
    }

    async function loadCommitPreview(options, mode, attempt) {
        try {
            const current = snapshot;
            const root = snapshotRoot();
            const session = currentSession();
            const [preview, orchestration] = await Promise.all([
                repo.gitCommitPreview(root),
                fetchOrchestration(session, root),
            ]);
            if (attempt !== commitAttempt || commit.phase !== "loading") return;
            const changedCount = preview.staged.length + preview.unstaged.length + preview.untracked.length;
            const summary = commands.summarizeCommitOrchestration({
                ...orchestration,
                hasChanges: (current && current.status.length > 0) || changedCount > 0,
            });
            commit = {
                phase: "confirm",
                options,
                mode,
                attempt,
                preview,
                orchestration,
                summary,
                toggles: {
                    amend: options.amend === true,
                    signoff: options.signoff === true,
                    push: options.push === true,
                },
                generating: false,
                generationError: null,
                submitError: null,
                canGenerate: options.message === undefined,
            };
            changed.Fire();
            if (options.message === undefined && session) {
                task.spawn(async () => {
                    await generateCommitMessage(attempt);
                });
            }
        } catch (cause) {
            if (attempt !== commitAttempt || commit.phase !== "loading") return;
            commit = {
                phase: "error",
                options,
                mode,
                attempt,
                message: commands.commandFailureOutput(cause),
            };
            changed.Fire();
        }
    }

    async function generateCommitMessage(attempt) {
        if (commit.phase !== "confirm" || commit.attempt !== attempt || commit.generating) return;
        const session = currentSession();
        const mode = commit.mode;
        commit = { ...commit, generating: true, generationError: null };
        changed.Fire();
        try {
            const message = await repo.generateCommitMessage(snapshotRoot(), session ? session.id : "", mode);
            if (commit.phase !== "confirm" || commit.attempt !== attempt) return;
            messageEditor.SetText(message);
            commit = { ...commit, generating: false, generationError: null };
            changed.Fire();
        } catch (cause) {
            if (commit.phase !== "confirm" || commit.attempt !== attempt) return;
            commit = { ...commit, generating: false, generationError: commands.commandFailureOutput(cause) };
            changed.Fire();
        }
    }

    function submitCommit() {
        if (commit.phase !== "confirm" || commit.generating) return;
        const message = messageEditor.Text().trim();
        if (!message) {
            commit = { ...commit, submitError: I18n.T("commit.requiredMessage") };
            changed.Fire();
            return;
        }
        if (commit.preview.conflict) {
            commit = { ...commit, submitError: I18n.T("commit.conflict") };
            changed.Fire();
            return;
        }
        if (commit.mode === "staged" && !commit.toggles.amend && commit.preview.staged.length === 0) {
            commit = { ...commit, submitError: I18n.T("commit.noStaged") };
            changed.Fire();
            return;
        }
        const changedCount =
            commit.preview.staged.length + commit.preview.unstaged.length + commit.preview.untracked.length;
        if (commit.mode === "all" && !commit.toggles.amend && changedCount === 0) {
            commit = { ...commit, submitError: I18n.T("commit.noChanges") };
            changed.Fire();
            return;
        }
        finishCommitDialog({
            message,
            mode: commit.mode,
            amend: commit.toggles.amend,
            signoff: commit.toggles.signoff,
            push: commit.toggles.push,
            preview: commit.preview,
            summary: commit.summary,
            options: commit.options,
        });
    }

    function retryCommit() {
        if (commit.phase !== "error") return;
        const options = commit.options;
        const mode = commit.mode;
        const attempt = ++commitAttempt;
        commit = { phase: "loading", options, mode, attempt };
        changed.Fire();
        spawn(() => loadCommitPreview(options, mode, attempt));
    }

    function commitCallbacks() {
        return {
            onRetry: () => retryCommit(),
            onCancel: () => finishCommitDialog(undefined),
            onGenerate: () => {
                if (commit.phase === "confirm" && !commit.generating) {
                    const attempt = commit.attempt;
                    spawn(() => generateCommitMessage(attempt));
                }
            },
            onToggle: (name, value) => {
                if (commit.phase !== "confirm") return;
                if (name !== "amend" && name !== "signoff" && name !== "push") return;
                commit = { ...commit, toggles: { ...commit.toggles, [name]: value }, submitError: null };
                changed.Fire();
            },
            onSubmit: () => submitCommit(),
        };
    }

    function openCommitDialog(options, mode) {
        return new Promise((resolve) => {
            if (commit.phase !== "closed") finishCommitDialog(undefined);
            pendingCommitResolve = resolve;
            messageEditor.SetText(typeof options.message === "string" ? options.message : "");
            const attempt = ++commitAttempt;
            commit = { phase: "loading", options, mode, attempt };
            Dialog.Open("commit");
            changed.Fire();
            spawn(() => loadCommitPreview(options, mode, attempt));
        });
    }

    async function executeCommit(selection, options) {
        if (!sameMachine()) {
            await showRemoteNotice();
            return false;
        }
        const branch = selection.preview.detached ? "detached" : selection.preview.branch;
        const commitOptions = {
            ...(options || {}),
            message: selection.message,
            mode: selection.mode,
            amend: selection.amend,
            signoff: selection.signoff,
            push: selection.push,
        };
        try {
            const result = await repo.commit(
                snapshotRoot(),
                commitOptions,
                selection.message,
                branch,
                selection.preview.detached
            );
            if (!result || result.ok === false) {
                await showCommitFailure(result);
                return false;
            }
            await loadState();
            if (result.pushError) {
                Toast.Success(I18n.T("title"), I18n.T("commit.committed"));
                Toast.Error(I18n.T("commit.pushFailed.title"), result.pushError);
            } else {
                Toast.Success(
                    I18n.T("title"),
                    selection.push ? I18n.T("commit.committedPushed") : I18n.T("commit.committed")
                );
            }
            return true;
        } catch (cause) {
            await showCommitError(cause);
            return false;
        }
    }

    async function openCommit(options) {
        const supplied = options || {};
        const current = snapshot;
        if (!current) {
            await showNotice(I18n.T("commit.failed.title"), I18n.T("commit.failed.noRepository"));
            return false;
        }
        if (!sameMachine()) {
            await showRemoteNotice();
            return false;
        }
        if (current.kind !== "git") {
            if (!(await showGuidance(current.kind))) {
                await showNotice(I18n.T("commit.failed.title"), I18n.T("commit.failed.unsupported"));
            }
            return false;
        }
        if (!canMutate()) {
            await showRemoteNotice();
            return false;
        }
        const mode = supplied.mode === "all" ? "all" : "staged";
        if (mode === "all") {
            const proceed = await confirmAction(
                I18n.T("commit.all.confirmTitle"),
                I18n.T("commit.all.confirmBody"),
                I18n.T("continue")
            );
            if (!proceed) return false;
        }
        const selection = await openCommitDialog(supplied, mode);
        if (!selection) return false;
        if (selection.push) {
            const branchLabel = selection.preview.detached ? "HEAD" : selection.preview.branch;
            const proceed = await confirmAction(
                I18n.T("commit.push.confirmTitle"),
                I18n.T("commit.push.confirmBody", { branch: branchLabel }),
                I18n.T("commit.push.confirmLabel")
            );
            if (!proceed) return false;
        }
        if (selection.summary && selection.summary.needsConfirmation) {
            const proceed = await confirmAction(
                I18n.T("commit.warnings.confirmTitle"),
                I18n.T("commit.warnings.confirmBody", { warnings: selection.summary.warnings.join(" ") }),
                I18n.T("commit.warnings.confirmLabel")
            );
            if (!proceed) return false;
        }
        return executeCommit(selection, selection.options);
    }

    async function openCommitCommand(input) {
        const parsed = commands.parseCommitCommand(typeof input === "string" ? input : "");
        if (!parsed.ok) {
            Toast.Error(I18n.T("commit.invalid.title"), parsed.message);
            return false;
        }
        if (!snapshot || loadedDirectory !== currentDirectory()) {
            await loadState();
        }
        const options = parsed.options;
        return openCommit({
            mode: options.all ? "all" : "staged",
            amend: options.amend,
            signoff: options.signoff,
            push: options.push,
            ...(options.message === undefined ? {} : { message: options.message }),
        });
    }

    function callbacks() {
        return {
            onRefresh: () => loadState(),
            onRetry: () => loadState(),
            onDiffMode: (mode) => setDiffMode(mode),
            onCommit: () => spawn(() => openCommit({ mode: "staged" })),
            onCommitAll: () => spawn(() => openCommit({ mode: "all" })),
            onSuggestion: () => spawn(() => openCommit({ mode: "all" })),
            onStageFile: (file) => spawn(() => runMutation("stage", undefined, [file])),
            onUnstageFile: (file) => spawn(() => runMutation("unstage", undefined, [file])),
            onSplitFile: (file) => spawn(() => actionSplit(file, false)),
            onSplitParallelFile: (file) => spawn(() => actionSplit(file, true)),
            onAction: (action) => spawn(() => actionMutation(action)),
            onSwitch: (ref) => spawn(() => actionSwitch(ref)),
            onRenameBranch: (branch) => spawn(() => actionRenameBranch(branch)),
            onDeleteBranch: (branch) => spawn(() => actionDeleteBranch(branch)),
            onTrackBranch: (branch) => spawn(() => runMutation("track", branch)),
            onUntrackBranch: (branch) => spawn(() => runMutation("untrack", branch)),
            onNewBranch: () => spawn(() => actionNewBranch()),
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}|${diffMode}|${currentDirectory()}|${sameMachine() ? "local" : "remote"}`;
    }

    function commitVersion() {
        return `${changed.Version()}|${commitAttempt}|${messageEditor.Version()}|${I18n.Locale().id}`;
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

    ctx.AddDialog({
        id: "commit",
        title: I18n.T("command.commit.title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) =>
            v.Memo("vcs-commit-dialog", commitVersion(), () => getCommitView().dialog(I18n, commitData(), commitCallbacks())),
        onDismiss: () => {
            if (commit.phase === "closed") return;
            finishCommitDialog(undefined);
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

    ctx.AddCommand({
        id: "commit",
        title: I18n.T("command.commit.title"),
        description: I18n.T("command.commit.description"),
        keywords: I18n.T("command.commit.keywords"),
        group: I18n.T("command.category.versionControl"),
        section: "session",
        slash: { name: "commit", arguments: true },
        run: (input) => {
            spawn(() => openCommitCommand(input));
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
        "rpc.opencode.goal.changed",
        "rpc.opencode.taskrun.changed",
        "rpc.opencode.scheduler.changed",
    ]) {
        Server.OnEvent(eventName, { server: "*" }).Connect(() => {
            if (disposed || !activated) return;
            scheduleReload(0.25);
        });
    }
});
