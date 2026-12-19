// Settings > Theia Code flags: the window half reads the server's resolved flag list
// (`GET /api/experimental/flag/list?location[directory]=...`) for the current workspace and
// toggles flags by patching the global config (`PATCH /api/experimental/config` with
// `{ experimental: { <flag>: <bool> } }`). Reads happen when the page opens or refreshes;
// config is only written after a user toggles a switch.

const plugin = require("@opencode/plugin");
const catalog = require("./flags");
const machine = require("./machine");
const view = require("./view");

const NO_LOCAL_SERVER = "This app has no local server";
const NO_WINDOW_SERVER = "This window has no server";
const REQUEST_TIMEOUT_S = 15;

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Composer = ctx.GetService("Composer");
    const rev = ctx.CreateSignal();

    let state = machine.create();
    let nextLoad = 0;
    let nextSave = 0;

    function locationQuery(directory) {
        return `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function online(res) {
        return (
            res != null &&
            res.ok === true &&
            res.json != null &&
            typeof res.json === "object" &&
            !Array.isArray(res.json)
        );
    }

    function offline(res) {
        return (
            res == null ||
            res.status === 0 ||
            res.error === NO_LOCAL_SERVER ||
            res.error === NO_WINDOW_SERVER
        );
    }

    function failureMessage(res, fallbackKey) {
        if (offline(res)) {
            return I18n.T("state.offline");
        }
        const raw = res && (res.error || (typeof res.text === "string" ? res.text.trim() : ""));
        const fallback = I18n.T(fallbackKey);
        if (!raw) {
            return fallback;
        }
        const detail = String(raw).trim().slice(0, 200);
        return detail ? `${fallback} ${detail}` : fallback;
    }

    function parseFlagList(res) {
        if (!online(res)) {
            return null;
        }
        const body = res.json;
        const data =
            body.data != null && typeof body.data === "object" && !Array.isArray(body.data)
                ? body.data
                : body;
        if (data.flags == null || typeof data.flags !== "object" || Array.isArray(data.flags)) {
            return null;
        }
        const channel =
            typeof data.channel === "string" && data.channel.trim() !== ""
                ? data.channel.trim()
                : "unknown";
        const flags = {};
        for (const group of catalog.groups) {
            for (const flag of group.flags) {
                const entry = data.flags[flag.id];
                if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
                    continue;
                }
                if (typeof entry.enabled !== "boolean") {
                    continue;
                }
                const source =
                    entry.source === "env" ||
                    entry.source === "config" ||
                    entry.source === "default"
                        ? entry.source
                        : "default";
                flags[flag.id] = { enabled: entry.enabled, source };
            }
        }
        return { channel, flags };
    }

    function run(effect) {
        if (effect.type === "fetch-flags") {
            const attempt = effect.attempt;
            const directory = effect.directory;
            task.spawn(async () => {
                const res = await Server.RequestAsync(
                    "GET",
                    "/api/experimental/flag/list" + locationQuery(directory),
                    null,
                    { timeout: REQUEST_TIMEOUT_S }
                );
                if (res == null || !res.ok) {
                    dispatch({
                        type: "load.failed",
                        attempt,
                        message: failureMessage(res, "state.failed"),
                    });
                    return;
                }
                const parsed = parseFlagList(res);
                if (parsed == null) {
                    dispatch({
                        type: "load.failed",
                        attempt,
                        message: I18n.T("error.malformed"),
                    });
                    return;
                }
                dispatch({
                    type: "load.succeeded",
                    attempt,
                    directory,
                    channel: parsed.channel,
                    flags: parsed.flags,
                });
            });
            return;
        }
        if (effect.type === "save-flag") {
            const attempt = effect.attempt;
            const directory = effect.directory;
            const flag = effect.flag;
            const enabled = effect.enabled;
            task.spawn(async () => {
                const res = await Server.RequestAsync(
                    "PATCH",
                    "/api/experimental/config" + locationQuery(directory),
                    { experimental: { [flag]: enabled } },
                    { timeout: REQUEST_TIMEOUT_S }
                );
                if (res == null || !res.ok) {
                    dispatch({
                        type: "save.failed",
                        attempt,
                        flag,
                        message: failureMessage(res, "error.saveFailed"),
                    });
                    return;
                }
                dispatch({ type: "save.succeeded", attempt, flag, enabled });
            });
        }
    }

    function dispatch(event) {
        const [next, effects] = machine.step(state, event);
        state = next;
        for (const effect of effects) {
            run(effect);
        }
        rev.Fire();
    }

    function load(directory) {
        nextLoad += 1;
        dispatch({
            type: "load.requested",
            attempt: nextLoad,
            directory: directory || "",
        });
    }

    function refresh() {
        load(Composer.Directory());
    }

    function toggle(flag, enabled) {
        if (!Server.CanWrite()) {
            return;
        }
        nextSave += 1;
        dispatch({
            type: "toggle.requested",
            attempt: nextSave,
            flag,
            enabled: enabled === true,
        });
    }

    function ensure(directory) {
        if (state.status === "saving") {
            return;
        }
        if (state.status === "idle" || state.directory !== directory) {
            load(directory);
        }
    }

    function page(v) {
        const directory = Composer.Directory();
        if (
            state.status === "idle" ||
            (state.status !== "saving" && state.directory !== directory)
        ) {
            task.delay(0, () => {
                ensure(Composer.Directory());
            });
        }
        return view.render(I18n, state, {
            writable: Server.CanWrite(),
            refresh,
            toggle,
        });
    }

    function version() {
        return `${rev.Version()}|${state.status}|${I18n.Locale().id}|${Composer.Directory()}|${Server.CanWrite() ? 1 : 0}`;
    }

    function searchEntries() {
        const entries = [];
        for (const group of catalog.groups) {
            const groupTitle = I18n.T(group.title);
            for (const flag of group.flags) {
                entries.push({
                    id: `settings-flag-${flag.id}`,
                    title: I18n.T(flag.title),
                    description: I18n.T(flag.description),
                    keywords: `${flag.id} ${groupTitle} theia code fork experimental feature flag`,
                });
            }
        }
        return entries;
    }

    Server.Connected.Connect((up) => {
        if (up && state.status !== "idle" && state.status !== "saving") {
            refresh();
        }
    });

    ctx.AddSettingsPage({
        id: "theia-flags",
        icon: "flask",
        title: I18n.T("page.title"),
        description: I18n.T("page.description"),
        entries: searchEntries(),
        render: (v) => v.Memo("page", version(), () => page(v)),
    });
});
