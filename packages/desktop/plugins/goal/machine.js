// What the window knows of each session's orchestration (`machine.ts`): only the routed session
// is fetched; another keeps what it last showed (`stale`), hidden, so switching back shows it
// while the refetch runs. `step` takes an event and returns the effects to run. A session's
// snapshot carries both its Goal and its TaskRun, and either side may be absent.

const machine = {};

// How long `get` may take before the snapshot counts as failed.
machine.SNAPSHOT_TIMEOUT = 15;
// How long a pause, resume or clear may take before its button frees up again.
machine.COMMAND_TIMEOUT = 15;
// Leading-edge cooldown and trailing debounce (seconds) when cycling sessions rapidly.
machine.ATTACH_DEBOUNCE_S = 0.15;
// Bounded cache of confirmed no-orchestration `(server, session)` pairs kept across detaches
// until invalidated by a goal/taskrun changed event or `Server.Connected`.
const MAX_EMPTY_ENTRIES = 64;
// Waits before the 1st, 2nd and 3rd refetch of a snapshot that failed; then the session shows no
// orchestration.
const RETRY_DELAYS = [1, 2, 4];

machine.sessionKey = function (server, session) {
    return `${typeof server === "string" ? server : ""}\0${session}`;
};

machine.new = function () {
    return {
        issued: 0,
        target: null,
        pace: { kind: "idle", until: 0 },
        sessions: {},
        emptyOrder: [],
        commands: {},
    };
};

// `Goal.State` as the server sends it; null for `null` or anything unreadable.
machine.parse = function (v) {
    if (v === null || typeof v !== "object") {
        return null;
    }
    const status = v.status;
    if (status !== "active" && status !== "paused" && status !== "complete") {
        return null;
    }
    return {
        objective: typeof v.objective === "string" ? v.objective : "",
        status,
        reason: typeof v.reason === "string" && v.reason !== "" ? v.reason : null,
    };
};

// `TaskRun.State` as the server sends it; null for `null` or anything unreadable.
machine.parseRun = function (v) {
    if (v === null || typeof v !== "object") {
        return null;
    }
    const status = v.status;
    if (status !== "active" && status !== "paused" && status !== "complete") {
        return null;
    }
    return {
        objective: typeof v.objective === "string" ? v.objective : "",
        status,
        reason: typeof v.reason === "string" && v.reason !== "" ? v.reason : null,
        source: v.source === "divide" ? "divide" : "ulw",
    };
};

function shownEntry(state, key) {
    const e = state.sessions[key];
    if (e == null) {
        return null;
    }
    if (e.kind === "live" || e.kind === "stale" || e.kind === "loading" || e.kind === "debouncing") {
        return e;
    }
    return null;
}

// The goal the pill shows: a live answer, or the cached one while it revalidates.
machine.goal = function (state, key) {
    const e = shownEntry(state, key);
    return e != null && e.goal != null ? e.goal : null;
};

// The task run the pill shows, when the session has no goal or its task run differs.
machine.taskRun = function (state, key) {
    const e = shownEntry(state, key);
    return e != null && e.run != null ? e.run : null;
};

machine.has = function (state, key) {
    const e = shownEntry(state, key);
    return e != null && (e.goal != null || e.run != null);
};

machine.busy = function (state, key) {
    return state.commands[key] != null;
};

// Whether the routed session is loading or revalidating its snapshot.
machine.pending = function (state, key) {
    const e = state.sessions[key];
    return (
        e != null &&
        (e.kind === "loading" || e.kind === "debouncing" || e.kind === "retrying")
    );
};

function next(state) {
    state.issued += 1;
    return state.issued;
}

function validNow(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function forgetEmpty(state, key) {
    const idx = state.emptyOrder.indexOf(key);
    if (idx !== -1) {
        state.emptyOrder.splice(idx, 1);
    }
}

function rememberEmpty(state, key) {
    forgetEmpty(state, key);
    state.emptyOrder.push(key);
    state.sessions[key] = { kind: "empty" };
    while (state.emptyOrder.length > MAX_EMPTY_ENTRIES) {
        const evicted = state.emptyOrder.shift();
        if (state.sessions[evicted] && state.sessions[evicted].kind === "empty") {
            delete state.sessions[evicted];
        }
    }
}

function clearEmptyForServer(state, server) {
    const prefix = typeof server === "string" && server !== "" ? `${server}\0` : null;
    const kept = [];
    for (let i = 0; i < state.emptyOrder.length; i++) {
        const key = state.emptyOrder[i];
        if (prefix === null || key.startsWith(prefix)) {
            if (state.sessions[key] && state.sessions[key].kind === "empty") {
                delete state.sessions[key];
            }
        } else {
            kept.push(key);
        }
    }
    state.emptyOrder = kept;
}

// Leaving the routed session keeps a goal/task run it showed as `stale`, and an explicit
// confirmed empty pair as bounded `empty` so revisiting the tab skips a redundant RPC and timer wake.
function detach(state) {
    const target = state.target;
    if (target == null) {
        return;
    }
    state.target = null;
    const prev = state.sessions[target.key];
    const goal = machine.goal(state, target.key);
    const run = machine.taskRun(state, target.key);
    if (goal || run) {
        forgetEmpty(state, target.key);
        state.sessions[target.key] = { kind: "stale", goal, run };
    } else if (prev && prev.kind === "live" && prev.goal === null && prev.run === null) {
        rememberEmpty(state, target.key);
    } else {
        forgetEmpty(state, target.key);
        delete state.sessions[target.key];
    }
}

// The routed session's entry while its snapshot `attempt` is in flight.
function loading(state, attempt) {
    const target = state.target;
    if (target == null) {
        return null;
    }
    const e = state.sessions[target.key];
    if (e && e.kind === "loading" && e.attempt === attempt) {
        return { key: target.key, retries: e.retries };
    }
    return null;
}

function snapshotAttempt(state) {
    const entry = state.target && state.sessions[state.target.key];
    return entry && (entry.kind === "loading" || entry.kind === "retrying") ? entry.attempt : null;
}

function refetchTarget(state, target, now) {
    const goal = machine.goal(state, target.key);
    const run = machine.taskRun(state, target.key);
    const attempt = next(state);
    const wasDebouncing = state.pace.kind === "debouncing";
    state.pace = { kind: "idle", until: now + machine.ATTACH_DEBOUNCE_S };
    forgetEmpty(state, target.key);
    state.sessions[target.key] = { kind: "loading", attempt, retries: 0, goal, run };
    const effects = [{ type: "fetch", attempt, session: target.session, directory: target.directory }];
    if (wasDebouncing) {
        effects.unshift({ type: "cancel-attach" });
    }
    return effects;
}

machine.step = function (state, event) {
    const previous = snapshotAttempt(state);
    const effects = transition(state, event);
    if (previous != null && previous !== snapshotAttempt(state)) {
        effects.unshift({ type: "cancel-timer", attempt: previous });
    }
    return effects;
};

function transition(state, event) {
    if (event.type === "attach") {
        const server = typeof event.server === "string" ? event.server : "";
        const session = event.session;
        const key = machine.sessionKey(server, session);
        const t = state.target;
        if (t && t.key === key && t.directory === event.directory) {
            return [];
        }
        detach(state);
        const old = state.sessions[key];
        if (old && old.kind === "empty") {
            forgetEmpty(state, key);
            state.target = { key, server, session, directory: event.directory };
            state.sessions[key] = { kind: "live", goal: null, run: null };
            if (state.pace.kind === "debouncing") {
                state.pace = { kind: "idle", until: 0 };
                return [{ type: "cancel-attach" }];
            }
            return [];
        }
        const now = validNow(event.now);
        const goal = old && old.kind === "stale" ? old.goal : null;
        const run = old && old.kind === "stale" ? old.run : null;
        state.target = { key, server, session, directory: event.directory };
        const inCooldown =
            state.pace.kind === "idle" &&
            now < state.pace.until &&
            now >= state.pace.until - machine.ATTACH_DEBOUNCE_S;
        if (state.pace.kind === "idle" && !inCooldown) {
            const attempt = next(state);
            state.sessions[key] = { kind: "loading", attempt, retries: 0, goal, run };
            state.pace = { kind: "idle", until: now + machine.ATTACH_DEBOUNCE_S };
            return [{ type: "fetch", attempt, session, directory: event.directory }];
        }
        const token = next(state);
        state.sessions[key] = { kind: "debouncing", token, goal, run };
        state.pace = { kind: "debouncing", token, key, session, directory: event.directory };
        return [{ type: "schedule-attach", token, delay: machine.ATTACH_DEBOUNCE_S }];
    } else if (event.type === "attach.due") {
        if (state.pace.kind === "debouncing" && state.pace.token === event.token) {
            const { key, session, directory } = state.pace;
            const now = validNow(event.now);
            state.pace = { kind: "idle", until: 0 };
            const target = state.target;
            const cur = state.sessions[key];
            if (target == null || target.key !== key || target.directory !== directory) {
                return [];
            }
            if (cur == null || cur.kind !== "debouncing" || cur.token !== event.token) {
                return [];
            }
            const attempt = next(state);
            state.sessions[key] = { kind: "loading", attempt, retries: 0, goal: cur.goal, run: cur.run };
            state.pace = { kind: "idle", until: now + machine.ATTACH_DEBOUNCE_S };
            return [{ type: "fetch", attempt, session, directory }];
        }
        return [];
    } else if (event.type === "detach") {
        detach(state);
        if (state.pace.kind === "debouncing") {
            state.pace = { kind: "idle", until: 0 };
            return [{ type: "cancel-attach" }];
        }
        state.pace = { kind: "idle", until: 0 };
        return [];
    } else if (event.type === "server.connected") {
        const server = typeof event.server === "string" ? event.server : "";
        const effects = [];
        // Detach the previous server's target before clearing so switching `A:X -> B:Y`
        // records `A:X` under server `A` (never polluting server `B`).
        if (state.target != null && state.target.server !== server) {
            detach(state);
            if (state.pace.kind === "debouncing") {
                state.pace = { kind: "idle", until: 0 };
                effects.push({ type: "cancel-attach" });
            }
        }
        clearEmptyForServer(state, server);
        if (!event.up) {
            return effects;
        }
        const target = state.target;
        if (
            target != null &&
            target.server === server &&
            event.routedSession === target.session &&
            event.routedDirectory === target.directory
        ) {
            const refetch = refetchTarget(state, target, validNow(event.now));
            for (let i = 0; i < refetch.length; i++) {
                effects.push(refetch[i]);
            }
        }
        return effects;
    } else if (event.type === "invalidate") {
        const server = typeof event.server === "string" ? event.server : "";
        const target = state.target;
        if (event.key != null) {
            forgetEmpty(state, event.key);
            if (target != null && target.key === event.key) {
                return refetchTarget(state, target, validNow(event.now));
            }
            if (state.sessions[event.key] && state.sessions[event.key].kind === "empty") {
                delete state.sessions[event.key];
            }
            return [];
        }
        clearEmptyForServer(state, server);
        if (target != null && (server === "" || target.server === server)) {
            return refetchTarget(state, target, validNow(event.now));
        }
        return [];
    } else if (event.type === "changed") {
        // A change is newer than any snapshot in flight. Another session's change updates an
        // orchestration this window showed or invalidates its confirmed-empty cache entry.
        const field = event.field === "run" ? "run" : "goal";
        const target = state.target;
        if (target != null && event.key === target.key) {
            forgetEmpty(state, event.key);
            const goal = field === "goal" ? event.value : machine.goal(state, event.key);
            const run = field === "run" ? event.value : machine.taskRun(state, event.key);
            state.sessions[event.key] = { kind: "live", goal, run };
            if (state.pace.kind === "debouncing" && state.pace.key === event.key) {
                state.pace = { kind: "idle", until: 0 };
                return [{ type: "cancel-attach" }];
            }
        } else if (state.sessions[event.key] != null) {
            const goal = field === "goal" ? event.value : machine.goal(state, event.key);
            const run = field === "run" ? event.value : machine.taskRun(state, event.key);
            if (goal || run) {
                forgetEmpty(state, event.key);
                state.sessions[event.key] = { kind: "stale", goal, run };
            } else {
                rememberEmpty(state, event.key);
            }
        }
        return [];
    } else if (event.type === "snapshot.loaded") {
        const cur = loading(state, event.attempt);
        if (cur) {
            forgetEmpty(state, cur.key);
            state.sessions[cur.key] = {
                kind: "live",
                goal: event.goal == null ? null : event.goal,
                run: event.run == null ? null : event.run,
            };
        }
        return [];
    } else if (event.type === "snapshot.failed") {
        // A failed refetch drops the cached orchestration at once: it can no longer be trusted as current.
        const cur = loading(state, event.attempt);
        if (cur == null) {
            return [];
        }
        const delay = RETRY_DELAYS[cur.retries];
        if (delay === undefined) {
            state.sessions[cur.key] = { kind: "failed" };
            return [];
        }
        const attempt = next(state);
        state.sessions[cur.key] = { kind: "retrying", attempt, retries: cur.retries + 1 };
        return [{ type: "schedule-retry", attempt, delay }];
    } else if (event.type === "retry.due") {
        const target = state.target;
        const e = target ? state.sessions[target.key] : null;
        if (target == null || e == null || e.kind !== "retrying" || e.attempt !== event.attempt) {
            return [];
        }
        state.sessions[target.key] = {
            kind: "loading",
            attempt: e.attempt,
            retries: e.retries,
            goal: null,
            run: null,
        };
        return [{ type: "fetch", attempt: e.attempt, session: target.session, directory: target.directory }];
    } else if (event.type === "command") {
        // A second click while the first is in flight would fail on the server.
        if (state.commands[event.key] != null) {
            return [];
        }
        const attempt = next(state);
        const command = event.command === "ulw" ? "ulw" : "goal";
        state.commands[event.key] = { attempt, action: event.action, command };
        return [
            {
                type: "command",
                attempt,
                key: event.key,
                session: event.session,
                action: event.action,
                command,
            },
        ];
    }
    // A command settled, with the server's message when it failed, or timed out.
    const c = state.commands[event.key];
    if (c == null || c.attempt !== event.attempt) {
        return [];
    }
    delete state.commands[event.key];
    if (event.type === "command.timed-out") {
        return [{ type: "toast-error", message: null }];
    }
    if (event.error != null) {
        const effects = [{ type: "toast-error", message: event.error }];
        // Resync the routed session's orchestration if a command failed (for example after a missed
        // event left a stale pill on screen while the server already cleared or changed it).
        if (state.target != null && state.target.key === event.key) {
            const goal = machine.goal(state, event.key);
            const run = machine.taskRun(state, event.key);
            const attempt = next(state);
            state.sessions[event.key] = { kind: "loading", attempt, retries: 0, goal, run };
            effects.push({
                type: "fetch",
                attempt,
                session: state.target.session,
                directory: state.target.directory,
            });
        }
        return effects;
    }
    if (c.action === "clear") {
        // The server confirmed clear deleted the session's goal and task run; clear local state
        // right away so the pill never stays stuck if a changed event is missed or delayed.
        if (state.target != null && state.target.key === event.key) {
            forgetEmpty(state, event.key);
            state.sessions[event.key] = { kind: "live", goal: null, run: null };
        } else {
            rememberEmpty(state, event.key);
        }
    }
    return [];
}

module.exports = machine;
