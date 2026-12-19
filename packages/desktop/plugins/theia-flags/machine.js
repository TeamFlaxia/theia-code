// Explicit state machine for Settings > Theia Code flags: loading the resolved flag list for
// the current workspace directory, then saving one flag through PATCH /api/experimental/config.
// Stale load and save answers are ignored by attempt number, so a directory change or a second
// attempt never overwrites newer state.

const machine = {};

machine.create = function () {
    return { status: "idle" };
};

machine.step = function (state, event) {
    const type = event.type;
    if (type === "load.requested") {
        if (state.status === "saving") {
            return [state, []];
        }
        const next = { status: "loading", attempt: event.attempt, directory: event.directory };
        return [
            next,
            [{ type: "fetch-flags", attempt: event.attempt, directory: event.directory }],
        ];
    }
    if (type === "load.succeeded") {
        if (
            state.status !== "loading" ||
            state.attempt !== event.attempt ||
            state.directory !== event.directory
        ) {
            return [state, []];
        }
        const next = {
            status: "ready",
            directory: state.directory,
            channel: event.channel,
            flags: event.flags,
        };
        return [next, []];
    }
    if (type === "load.failed") {
        if (state.status !== "loading" || state.attempt !== event.attempt) {
            return [state, []];
        }
        const next = {
            status: "failed",
            attempt: state.attempt,
            directory: state.directory,
            message: event.message,
        };
        return [next, []];
    }
    if (type === "toggle.requested") {
        if (state.status !== "ready") {
            return [state, []];
        }
        const current = state.flags[event.flag];
        if (current == null || current.source === "env") {
            return [state, []];
        }
        const next = {
            status: "saving",
            attempt: event.attempt,
            directory: state.directory,
            channel: state.channel,
            flags: state.flags,
            flag: event.flag,
            enabled: event.enabled === true,
        };
        return [
            next,
            [
                {
                    type: "save-flag",
                    attempt: event.attempt,
                    directory: state.directory,
                    flag: event.flag,
                    enabled: event.enabled === true,
                },
            ],
        ];
    }
    if (type === "save.succeeded") {
        if (
            state.status !== "saving" ||
            state.attempt !== event.attempt ||
            state.flag !== event.flag
        ) {
            return [state, []];
        }
        const flags = { ...state.flags };
        flags[event.flag] = { enabled: event.enabled === true, source: "config" };
        const next = {
            status: "ready",
            directory: state.directory,
            channel: state.channel,
            flags,
        };
        return [next, []];
    }
    if (type === "save.failed") {
        if (
            state.status !== "saving" ||
            state.attempt !== event.attempt ||
            state.flag !== event.flag
        ) {
            return [state, []];
        }
        const next = {
            status: "ready",
            directory: state.directory,
            channel: state.channel,
            flags: state.flags,
            error: event.message,
        };
        return [next, []];
    }
    return [state, []];
};

module.exports = machine;
