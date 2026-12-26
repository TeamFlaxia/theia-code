// Desktop's built-in Goal plugin (`packages/gui-plugins/src/goal`): the session's `/goal` and
// `/ulw` orchestration as a pill above its composer with its own glyph, Following goal or Task
// run active/paused/complete, and a popover with the objective, the last reason and the actions
// that apply. The server's goal plugin owns the orchestration and serves it over its RPCs
// (`opencode.goal`, `opencode.taskrun`): `get` reads each, `changed` keeps them current, and the
// actions run `/goal pause|resume|clear` or `/ulw pause|resume|clear` as the session's command.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const machine = require("./machine");

// The pill and the popover's status line of each goal status (`renderer.tsx`). The glyphs are the
// plugin's own `icons/*.svg`, tinted by `tone`.
const VIEWS = {
    active: { label: "active", status: "statusActive", icon: "active", tone: "accent", color: "text-interactive" },
    paused: { label: "paused", status: "statusPaused", icon: "paused", tone: "warning", color: "status-warning" },
    complete: { label: "reached", status: "statusFinished", icon: "complete", tone: "success", color: "status-success" },
};

// The same views for a `/ulw` task run without a goal.
const TASK_VIEWS = {
    active: { label: "taskrunActive", status: "statusActive", icon: "active", tone: "accent", color: "text-interactive" },
    paused: { label: "taskrunPaused", status: "statusPaused", icon: "paused", tone: "warning", color: "status-warning" },
    complete: { label: "taskrunComplete", status: "statusFinished", icon: "complete", tone: "success", color: "status-success" },
};

// `goal.css`: the objective and reason in 13 pt body text, the status line in 12 pt.
const BODY = Object.freeze({ size: 13, lineHeight: 20, tracking: -0.04, color: "text-chrome", dir: "auto", wrap: true });
const STATUS = Object.freeze({ size: 12, lineHeight: 18, tracking: 0.05 });
// The host popover is 320 wide inside a 0.5 hairline, with a 4 pt inset; the panel pads 8 more.
const POPOVER_INNER = 319;
const INSET = 12;
const CONTROLS = new Set(["pause", "resume", "clear"]);

function rpcOutput(res) {
    if (res == null || !res.ok || res.json === null || typeof res.json !== "object") {
        return { ok: false };
    }
    const json = res.json;
    let hasOutput = false;
    let output;
    if (Object.prototype.hasOwnProperty.call(json, "output")) {
        hasOutput = true;
        output = json.output;
    } else if (
        json.data !== null &&
        typeof json.data === "object" &&
        Object.prototype.hasOwnProperty.call(json.data, "output")
    ) {
        hasOutput = true;
        output = json.data.output;
    }
    if (!hasOutput) {
        return { ok: false };
    }
    return { ok: true, value: output };
}

function parseControlInput(input) {
    const text = typeof input === "string" ? input.trim().toLowerCase() : "";
    return CONTROLS.has(text) ? text : null;
}

function primaryView(goal, run) {
    if (goal == null) {
        return { kind: "run", value: run, view: TASK_VIEWS[run.status] };
    }
    if (run != null && goal.status === "active" && run.status !== "active") {
        return { kind: "run", value: run, view: TASK_VIEWS[run.status] };
    }
    return { kind: "goal", value: goal, view: VIEWS[goal.status] };
}

function commandNameFor(goal) {
    return goal != null ? "goal" : "ulw";
}

module.exports = plugin.defineWindow((ctx) => {
    const Dialog = ctx.GetService("Dialog");
    const I18n = ctx.GetService("I18n");
    const Popover = ctx.GetService("Popover");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Toast = ctx.GetService("Toast");
    const state = machine.new();
    // Fired on every real change: it redraws the window and keys the menu's memo.
    const changed = ctx.CreateSignal();
    // A clear click in the pill popover arms a second click on the same session.
    let clearConfirmKey = null;
    let attachTimer = null;
    let disposed = false;
    // Attempt numbers are unique across snapshots, retries, and independent user commands.
    const timers = new Map();

    function currentServer() {
        return Servers && typeof Servers.Current === "function" ? Servers.Current() || "" : "";
    }

    function keyFor(sessionId) {
        return machine.sessionKey(currentServer(), sessionId);
    }

    function orchestration(sessionId) {
        const key = keyFor(sessionId);
        const goal = machine.goal(state, key);
        const run = machine.taskRun(state, key);
        return { key, goal, run };
    }

    function cancelTimer(attempt) {
        const handle = timers.get(attempt);
        if (handle != null) {
            timers.delete(attempt);
            task.cancel(handle);
        }
    }

    function armTimer(attempt, delay, event) {
        timers.set(
            attempt,
            task.delay(delay, () => {
                if (timers.delete(attempt)) {
                    dispatch(event);
                }
            })
        );
    }

    function nowSeconds() {
        return Date.now() / 1000;
    }

    function cancelAttachTimer() {
        if (attachTimer != null) {
            task.cancel(attachTimer);
            attachTimer = null;
        }
    }

    ctx.Disposing.Connect(() => {
        disposed = true;
        clearConfirmKey = null;
        cancelAttachTimer();
        for (const handle of timers.values()) {
            task.cancel(handle);
        }
        timers.clear();
    });

    // Runs one request under `attempt` and settles it once: its answer, or its timeout.
    function guard(attempt, timeout, request, done, timedOut) {
        armTimer(attempt, timeout, timedOut);
        task.spawn(async () => {
            if (!timers.has(attempt)) {
                return;
            }
            // A window without a server (a fixture run) answers nothing.
            let res;
            try {
                res = (await request()) || { ok: false, status: 0, text: "", error: "" };
            } catch (err) {
                res = { ok: false, status: 0, text: "", error: String(err) };
            }
            if (timers.has(attempt)) {
                cancelTimer(attempt);
                dispatch(done(res));
            }
        });
    }

    function run(effects) {
        for (const effect of effects) {
            if (effect.type === "fetch") {
                const attempt = effect.attempt;
                const location = Server.EncodeUri(effect.directory);
                const goalPath = `/api/rpc/opencode.goal/get?location%5Bdirectory%5D=${location}`;
                const runPath = `/api/rpc/opencode.taskrun/get?location%5Bdirectory%5D=${location}`;
                const body = { input: { sessionID: effect.session } };
                guard(
                    attempt,
                    machine.SNAPSHOT_TIMEOUT,
                    () =>
                        Promise.all([
                            Server.RequestAsync("POST", goalPath, body),
                            Server.RequestAsync("POST", runPath, body),
                        ]),
                    (results) => {
                        const goalOutput = rpcOutput(results && results[0]);
                        const runOutput = rpcOutput(results && results[1]);
                        if (!goalOutput.ok || !runOutput.ok) {
                            return { type: "snapshot.failed", attempt };
                        }
                        const goal = goalOutput.value === null ? null : machine.parse(goalOutput.value);
                        const run = runOutput.value === null ? null : machine.parseRun(runOutput.value);
                        if ((goalOutput.value !== null && goal === null) || (runOutput.value !== null && run === null)) {
                            return { type: "snapshot.failed", attempt };
                        }
                        return { type: "snapshot.loaded", attempt, goal, run };
                    },
                    { type: "snapshot.failed", attempt }
                );
            } else if (effect.type === "schedule-attach") {
                cancelAttachTimer();
                const token = effect.token;
                attachTimer = task.delay(effect.delay, () => {
                    attachTimer = null;
                    dispatch({ type: "attach.due", token, now: nowSeconds() });
                });
            } else if (effect.type === "cancel-attach") {
                cancelAttachTimer();
            } else if (effect.type === "schedule-retry") {
                const attempt = effect.attempt;
                armTimer(attempt, effect.delay, { type: "retry.due", attempt });
            } else if (effect.type === "cancel-timer") {
                cancelTimer(effect.attempt);
            } else if (effect.type === "command") {
                const attempt = effect.attempt;
                const key = effect.key;
                const session = effect.session;
                const body = { name: effect.command === "ulw" ? "ulw" : "goal", text: effect.action };
                guard(
                    attempt,
                    machine.COMMAND_TIMEOUT,
                    () => Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(session)}/command`, body),
                    (res) => ({
                        type: "command.settled",
                        key,
                        attempt,
                        error: res.ok ? null : res.error || "",
                    }),
                    { type: "command.timed-out", key, attempt }
                );
            } else if (effect.type === "toast-error") {
                Toast.Error(I18n.T("requestFailed"), effect.message || "");
            }
        }
    }

    // Only the routed session can have a visible pill. Starting a fetch or a retry is not
    // a visual change. A new objective, status, reason, source or set of enabled menu actions is.
    function shown() {
        const target = state.target;
        if (target == null) {
            return [null, null, null, false];
        }
        const goal = machine.goal(state, target.key);
        const run = machine.taskRun(state, target.key);
        if (goal == null && run == null) {
            return [null, null, null, false];
        }
        return [target.key, goal, run, machine.busy(state, target.key)];
    }

    function dispatch(event) {
        if (disposed) {
            return;
        }
        const [previous, oldGoal, oldRun, oldBusy] = shown();
        const effects = machine.step(state, event);
        const [key, goal, run, busy] = shown();
        const goalMoved =
            goal != null &&
            oldGoal != null &&
            (goal.status !== oldGoal.status || goal.objective !== oldGoal.objective || goal.reason !== oldGoal.reason);
        const runMoved =
            run != null &&
            oldRun != null &&
            (run.status !== oldRun.status ||
                run.objective !== oldRun.objective ||
                run.reason !== oldRun.reason ||
                run.source !== oldRun.source);
        const kindMoved = (goal != null) !== (oldGoal != null) || (run != null) !== (oldRun != null);
        if (
            event.type === "attach" ||
            event.type === "detach" ||
            event.type === "command" ||
            key !== previous ||
            goalMoved ||
            runMoved ||
            kindMoved
        ) {
            clearConfirmKey = null;
        }
        if (key !== previous || oldBusy !== busy || goalMoved || runMoved || kindMoved) {
            changed.Fire();
        }
        run(effects);
    }

    // The orchestration attaches to the routed session and its folder, again when either changes
    // (including `session.moved` directory updates, which `Sessions.RoutedChanged` tracks). Other
    // session fields (title, cost, messages) leave it as it is without triggering a session sweep.
    function attach(session) {
        if (session && session.id !== "") {
            const server = currentServer();
            const key = machine.sessionKey(server, session.id);
            // The machine keeps an attach to its own target as it is (`machine.step`).
            const t = state.target;
            if (t && t.key === key && t.directory === session.directory) {
                return;
            }
            dispatch({
                type: "attach",
                server,
                session: session.id,
                directory: session.directory,
                now: nowSeconds(),
            });
        } else if (state.target != null || state.pace.kind !== "idle") {
            dispatch({ type: "detach" });
        }
    }

    Sessions.RoutedChanged.Connect(attach);
    if (Server.Connected != null) {
        Server.Connected.Connect((up) => {
            const server = currentServer();
            const routed = Sessions.Routed();
            dispatch({
                type: "server.connected",
                up: Boolean(up),
                server,
                now: nowSeconds(),
                routedSession: routed && routed.id !== "" ? routed.id : null,
                routedDirectory: routed && routed.id !== "" ? routed.directory : null,
            });
            if (up) {
                attach(routed);
            }
        });
    }
    attach(Sessions.Routed());

    function listenChanged(field, rpcId) {
        Server.OnEvent(`rpc.${rpcId}.changed`).Connect((event) => {
            const srv = typeof event.serverId === "string" ? event.serverId : currentServer();
            const payload = event.data;
            const data =
                payload !== null && typeof payload === "object" && payload.sessionID == null
                    ? payload.data
                    : payload;
            if (
                data === null ||
                typeof data !== "object" ||
                typeof data.sessionID !== "string" ||
                data.sessionID === ""
            ) {
                dispatch({ type: "invalidate", server: srv, key: null, now: nowSeconds() });
                return;
            }
            const key = machine.sessionKey(srv, data.sessionID);
            if (data[field] === null) {
                dispatch({ type: "changed", key, field, value: null });
                return;
            }
            const parsed = field === "goal" ? machine.parse(data[field]) : machine.parseRun(data[field]);
            if (parsed !== null) {
                dispatch({ type: "changed", key, field, value: parsed });
                return;
            }
            dispatch({ type: "invalidate", server: srv, key, now: nowSeconds() });
        });
    }

    listenChanged("goal", "opencode.goal");
    listenChanged("run", "opencode.taskrun");

    function confirmClear(commandName, sessionId) {
        task.spawn(async () => {
            if (disposed) {
                return;
            }
            const snapshot = orchestration(sessionId);
            const complete =
                (snapshot.goal != null || snapshot.run != null) &&
                (snapshot.goal == null || snapshot.goal.status === "complete") &&
                (snapshot.run == null || snapshot.run.status === "complete");
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("confirmClearTitle"),
                body: I18n.T("confirmClearBody"),
                confirmLabel: I18n.T(complete ? "dismiss" : "clear"),
                cancelLabel: I18n.T("cancel"),
                destructive: true,
            });
            if (!confirmed || disposed) {
                return;
            }
            const current = Sessions.Routed();
            if (current == null || current.id !== sessionId) {
                return;
            }
            const key = keyFor(sessionId);
            if (machine.busy(state, key)) {
                return;
            }
            dispatch({ type: "command", key, session: sessionId, action: "clear", command: commandName });
        });
    }

    function runControl(commandName, input) {
        const session = Sessions.Routed();
        if (session == null) {
            return false;
        }
        const action = parseControlInput(input);
        if (action == null) {
            Toast.Error(I18n.T("requestFailed"), I18n.T("controlUsage", { command: commandName }));
            return null;
        }
        const key = keyFor(session.id);
        if (machine.busy(state, key)) {
            Toast.Error(I18n.T("requestFailed"), I18n.T("commandBusy"));
            return null;
        }
        if (action === "clear") {
            Popover.Close();
            confirmClear(commandName, session.id);
            return null;
        }
        clearConfirmKey = null;
        Popover.Close();
        dispatch({ type: "command", key, session: session.id, action, command: commandName });
        return null;
    }

    ctx.AddComposerPill({
        id: "goal",
        show(props) {
            const snapshot = orchestration(props.sessionId);
            if (snapshot.goal == null && snapshot.run == null) {
                return null;
            }
            const primary = primaryView(snapshot.goal, snapshot.run);
            return {
                label: I18n.T(primary.view.label),
                icon: primary.view.icon,
                tone: primary.view.tone,
            };
        },
        // The popover is all the plugin's (`renderer.tsx`, `goal.css`): the objective, then,
        // once the orchestration has a reason, a hairline and the colored status over the reason,
        // then Pause or Resume beside a red Clear, or only Dismiss once it is reached, each
        // waiting while one runs. Clear asks for a second click before it runs.
        renderMenu(view, props) {
            const sid = props.sessionId;
            const server = currentServer();
            const skey = machine.sessionKey(server, sid);
            return view.Memo(`goal-menu-${sid}`, `${changed.Version()}:${I18n.Locale().id}:${server}`, () => {
                const goal = machine.goal(state, skey);
                const run = machine.taskRun(state, skey);
                if (goal == null && run == null) {
                    return null;
                }
                const busy = machine.busy(state, skey);
                const pending = machine.pending(state, skey);
                const confirming = clearConfirmKey === skey;
                const active =
                    (goal != null && goal.status === "active") || (run != null && run.status === "active");
                const paused =
                    (goal != null && goal.status === "paused") || (run != null && run.status === "paused");
                const complete =
                    (goal == null || goal.status === "complete") && (run == null || run.status === "complete");
                const commandName = commandNameFor(goal != null ? goal : null);

                function button(action, labelKey, variant) {
                    const btnProps = {
                        key: `goal-${action}`,
                        text: I18n.T(labelKey),
                        size: "small",
                        disabled: busy,
                        onPress: () => {
                            if (action === "clear") {
                                if (!confirming) {
                                    clearConfirmKey = skey;
                                    changed.Fire();
                                    return;
                                }
                                clearConfirmKey = null;
                                Popover.Close();
                                dispatch({ type: "command", key: skey, session: sid, action: "clear", command: commandName });
                                return;
                            }
                            clearConfirmKey = null;
                            Popover.Close();
                            dispatch({ type: "command", key: skey, session: sid, action, command: commandName });
                        },
                    };
                    if (variant != null) {
                        btnProps.variant = variant;
                    }
                    return ui.button(btnProps);
                }

                const actions = [];
                if (active) {
                    actions.push(button("pause", "pause"));
                }
                if (paused) {
                    actions.push(button("resume", "resume"));
                }
                // A reached orchestration has nothing left to stop, so clearing it only dismisses the pill.
                if (complete) {
                    actions.push(button("clear", confirming ? "confirmDismiss" : "dismiss", confirming ? "danger" : null));
                } else {
                    actions.push(button("clear", confirming ? "confirmClear" : "clear", "danger"));
                }

                const both = goal != null && run != null;
                const primary = primaryView(goal, run);
                const children = [
                    ui.col({ key: "goal-objective", w: "full", maxH: 160, scrollY: true }, [
                        ui.text(primary.value.objective, BODY, { selectable: true }),
                    ]),
                ];
                if (busy || pending) {
                    children.push(
                        ui.text(I18n.T(busy ? "updating" : "loading"), STATUS, {
                            key: "goal-loading",
                            color: "text-muted",
                        })
                    );
                }

                function statusLine(kind, view) {
                    const status = I18n.T(view.status);
                    if (!both) {
                        return status;
                    }
                    return `${I18n.T(kind === "goal" ? "goalTitle" : "taskrunTitle")} · ${status}`;
                }

                function section(kind, entity, view) {
                    if (entity == null) {
                        return;
                    }
                    // Until an orchestration has a reason, its status is the pill's alone. When both
                    // a goal and a task run are present, each status stays visible to tell them apart.
                    if (!entity.reason && !both) {
                        return;
                    }
                    children.push(
                        ui.col({ key: `goal-divider-${kind}`, w: POPOVER_INNER, h: 0.5, ml: -INSET, fill: "border-base" })
                    );
                    const why = [
                        ui.text(statusLine(kind, view), STATUS, {
                            key: `goal-status-${kind}`,
                            color: view.color,
                        }),
                    ];
                    if (entity.reason) {
                        // Bound the reason vertically like the objective so long reviewer verdicts
                        // never push the Dismiss / Clear action row out of the popover.
                        why.push(
                            ui.col({ key: `goal-reason-scroll-${kind}`, w: "full", maxH: 160, scrollY: true }, [
                                ui.text(entity.reason, BODY, { key: `goal-reason-${kind}`, selectable: true }),
                            ])
                        );
                    }
                    children.push(ui.col({ key: `goal-why-${kind}`, w: "full" }, why));
                }

                section("goal", goal, goal == null ? null : VIEWS[goal.status]);
                section("run", run, run == null ? null : TASK_VIEWS[run.status]);
                children.push(ui.row({ key: "goal-actions", w: "full", gap: 8, wrap: true, pt: 4 }, actions));
                return ui.col({ key: "goal-panel", w: "full", gap: 8, pt: 4, px: INSET - 4, pb: 8 }, children);
            });
        },
    });

    ctx.AddCommand({
        id: "clear",
        title: I18n.T("clearCommand"),
        description: I18n.T("clearDescription"),
        keywords: "goal task run taskrun ulw clear dismiss reached remove",
        section: "session",
        requiresSession: true,
        hidden: () => {
            const session = Sessions.Routed();
            return session == null || !machine.has(state, keyFor(session.id));
        },
        enabled: () => {
            const session = Sessions.Routed();
            if (session == null) {
                return false;
            }
            const key = keyFor(session.id);
            return machine.has(state, key) && !machine.busy(state, key);
        },
        run: () => {
            const session = Sessions.Routed();
            if (session == null) {
                return false;
            }
            const snapshot = orchestration(session.id);
            if (snapshot.goal == null && snapshot.run == null) {
                return false;
            }
            Popover.Close();
            confirmClear(commandNameFor(snapshot.goal), session.id);
            return null;
        },
    });

    // Slash controls for both orchestration commands: `/ulw pause|resume|clear` and
    // `/goal pause|resume|clear`. They stay out of the palette but are offered in the `/` list.
    for (const commandName of ["goal", "ulw"]) {
        ctx.AddCommand({
            id: commandName,
            title: I18n.T(commandName === "ulw" ? "ulwCommand" : "goalCommand"),
            description: I18n.T(commandName === "ulw" ? "ulwCommandDescription" : "goalCommandDescription"),
            keywords:
                commandName === "ulw"
                    ? "ulw orchestration goal task run taskrun pause resume clear"
                    : "goal orchestration pause resume clear",
            section: "session",
            requiresSession: true,
            hidden: true,
            slash: { name: commandName, arguments: true },
            run: (input) => runControl(commandName, input),
        });
    }
});
