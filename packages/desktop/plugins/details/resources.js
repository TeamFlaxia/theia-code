// Session details' MCP resource catalog (`GET /api/mcp/resource`): the location's resources and
// resource templates grouped per server, shown under the MCP server list with loading, empty,
// failure and offline states. The MCP events in init.js invalidate the read again.

const ui = require("@opencode/ui");

const resources = {};

const PATH = "/api/mcp/resource";
const FONT = { size: 13, weight: "regular", lineHeight: 16 };

const HEADER = Object.freeze({
    size: 12,
    weight: "semibold",
    lineHeight: 16,
    color: "text-muted",
    truncate: true,
    shrink: true,
    minW: 0,
});

const GROUP = Object.freeze({
    size: 12,
    weight: "medium",
    lineHeight: 16,
    color: "text-weak",
    truncate: true,
    shrink: true,
    minW: 0,
    dir: "auto",
});

const NAME = Object.freeze({
    size: 12,
    weight: "medium",
    lineHeight: 16,
    color: "text-chrome",
    truncate: true,
    grow: 1,
    shrink: true,
    minW: 0,
    dir: "auto",
});

// A resource template's marker beside its name.
const TEMPLATE = Object.freeze({
    size: 10,
    weight: "medium",
    lineHeight: 16,
    color: "text-faint",
    noWrap: true,
    shrink: true,
    dir: "auto",
});

// A URI reads left to right and truncates with its full value on hover.
const URI = Object.freeze({
    size: 11,
    weight: "regular",
    lineHeight: 16,
    color: "text-muted",
    mono: true,
    truncate: true,
    shrink: true,
    minW: 0,
    w: "full",
    dir: "ltr",
});

const DESCRIPTION = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 16,
    color: "text-faint",
    truncate: true,
    shrink: true,
    minW: 0,
    w: "full",
    dir: "auto",
});

const MESSAGE = Object.freeze({
    size: FONT.size,
    weight: FONT.weight,
    lineHeight: FONT.lineHeight,
    color: "text-faint",
    wrap: true,
});

const ROW_MESSAGE = Object.freeze({
    size: FONT.size,
    weight: FONT.weight,
    lineHeight: FONT.lineHeight,
    color: "text-faint",
    truncate: true,
    grow: 1,
    shrink: true,
    minW: 0,
});

const RETRY_LABEL = Object.freeze({
    size: FONT.size,
    weight: FONT.weight,
    lineHeight: FONT.lineHeight,
    color: "text-chrome",
    truncate: true,
});

const RULE = Object.freeze({ w: "full", mx: -2, my: 2 });
const RULE_LINE = Object.freeze({ w: "full", h: 1, fill: "border-weak" });

// One parsed catalog at a time, keyed by the read it came from.
let cache = { generation: -1, json: null, path: "", groups: [] };

function str(v) {
    return typeof v === "string" && v !== "" ? v : null;
}

function currentServer(env) {
    return env.Servers && typeof env.Servers.Current === "function" ? env.Servers.Current() || "" : "";
}

function byName(a, b) {
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    return al < bl ? -1 : al > bl ? 1 : 0;
}

function parseEntry(server, entry, template) {
    const uri = str(template ? entry.uriTemplate : entry.uri);
    if (uri == null) {
        return null;
    }
    return {
        server,
        name: str(entry.name) || uri,
        uri,
        description: str(entry.description),
        template,
    };
}

// `/api/mcp/resource`'s `{ resources, templates }` grouped by `server`, each group sorted by name.
function parseCatalog(json) {
    const data = json && typeof json === "object" ? json.data : null;
    if (data == null || typeof data !== "object" || Array.isArray(data)) {
        return null;
    }
    const byServer = new Map();
    function add(entry, template) {
        if (entry == null || typeof entry !== "object") {
            return;
        }
        const server = str(entry.server);
        if (server == null) {
            return;
        }
        const item = parseEntry(server, entry, template);
        if (item == null) {
            return;
        }
        let group = byServer.get(server);
        if (group == null) {
            group = { server, entries: [] };
            byServer.set(server, group);
        }
        group.entries.push(item);
    }
    const list = Array.isArray(data.resources) ? data.resources : [];
    const templates = Array.isArray(data.templates) ? data.templates : [];
    for (const entry of list) {
        add(entry, false);
    }
    for (const entry of templates) {
        add(entry, true);
    }
    const groups = [...byServer.values()];
    for (const group of groups) {
        group.entries.sort((a, b) => {
            const order = byName(a.name, b.name);
            if (order !== 0) {
                return order;
            }
            if (a.template !== b.template) {
                return a.template ? 1 : -1;
            }
            return byName(a.uri, b.uri);
        });
    }
    groups.sort((a, b) => byName(a.server, b.server));
    return groups;
}

// A failed live read is offline when nothing answered.
function isOffline(res) {
    const error = typeof res.error === "string" ? res.error.toLowerCase() : "";
    return error.includes("connection failed") || error.includes("timeout") || error.includes("not connected");
}

// The catalog for location query `loc` as `{ kind: "loading" | "ready" | "failed" | "offline", groups }`.
resources.read = function (env, loc) {
    if (!env.Server.IsLive()) {
        return { kind: "offline" };
    }
    const server = currentServer(env);
    const path = PATH + loc;
    const res = env.Server.Resource(path, env.state.opens);
    if (res.status === "error") {
        return { kind: isOffline(res) ? "offline" : "failed" };
    }
    if (res.status === "loading" && res.json == null) {
        return { kind: "loading" };
    }
    if (res.json == null) {
        return { kind: "failed" };
    }
    const key = `${server}\n${path}`;
    if (cache.generation === res.generation && cache.json === res.json && cache.path === key) {
        return { kind: "ready", groups: cache.groups };
    }
    const groups = parseCatalog(res.json);
    if (groups == null) {
        return { kind: "failed" };
    }
    cache = { generation: res.generation, json: res.json, path: key, groups };
    return { kind: "ready", groups };
};

function entryRow(env, item, index) {
    const key = `details-mcp-resource-${item.server}:${item.template ? "template" : "resource"}:${index}`;
    const title = [ui.text(item.name, { ...NAME, help: item.name })];
    if (item.template) {
        title.push(ui.text(env.I18n.T("mcp.resources.template"), TEMPLATE));
    }
    const children = [
        ui.row({ key: `${key}-title`, w: "full", gap: 6, align: "center", shrink: true, minW: 0 }, title),
        ui.text(item.uri, { ...URI, key: `${key}-uri`, help: item.uri }),
    ];
    if (item.description) {
        children.push(
            ui.text(item.description, { ...DESCRIPTION, key: `${key}-description`, help: item.description })
        );
    }
    return ui.col({ key, w: "full", gap: 1, pl: 12, pr: 12, py: 4 }, children);
}

function retryRow(env, loc, placement) {
    return ui.row(
        {
            key: "details-mcp-resources-retry",
            role: "button",
            label: env.I18n.T("retry"),
            w: "full",
            minH: 28,
            pl: 12,
            pr: placement.kind === "drawer" ? 36 : 12,
            py: 4,
            align: "center",
            radius: 4,
            hover: "surface-hover",
            hoverTransition: "instant",
            onPress: () => {
                env.Server.Invalidate(PATH + loc);
                env.redraw();
            },
        },
        [ui.text(env.I18n.T("retry"), RETRY_LABEL)]
    );
}

// The resource section under the MCP servers: heading, then the catalog's state or server groups.
resources.body = function (env, loc, placement) {
    const I18n = env.I18n;
    const out = [
        ui.col(RULE, { key: "details-mcp-resources-rule" }, [ui.box(RULE_LINE)]),
        ui.row(
            { key: "details-mcp-resources-heading", w: "full", pl: 12, pr: 12, pt: 4, pb: 2, align: "center", minW: 0 },
            [ui.text(I18n.T("mcp.resources"), { ...HEADER, role: "heading" })]
        ),
    ];
    const state = resources.read(env, loc);
    if (state.kind === "loading") {
        out.push(
            ui.row(
                { key: "details-mcp-resources-loading", w: "full", pl: 12, pr: 12, py: 6, gap: 8, align: "center", minW: 0 },
                [
                    ui.loader({ key: "details-mcp-resources-loader", size: 14 }),
                    ui.text(I18n.T("mcp.resources.loading"), ROW_MESSAGE),
                ]
            )
        );
        return out;
    }
    if (state.kind === "offline" || state.kind === "failed") {
        out.push(
            ui.col({ key: `details-mcp-resources-${state.kind}`, role: "alert", w: "full", px: 12, py: 6, gap: 2 }, [
                ui.text(I18n.T(state.kind === "offline" ? "mcp.resources.offline" : "mcp.resources.failed"), MESSAGE),
                retryRow(env, loc, placement),
            ])
        );
        return out;
    }
    if (state.groups.length === 0) {
        out.push(
            ui.col({ key: "details-mcp-resources-empty", w: "full" }, [
                ui.text(I18n.T("mcp.resources.empty"), {
                    ...MESSAGE,
                    px: 12,
                    py: 8,
                    w: "full",
                }),
            ])
        );
        return out;
    }
    for (const group of state.groups) {
        const rows = [
            ui.row(
                {
                    key: `details-mcp-resource-server-${group.server}`,
                    w: "full",
                    pl: 12,
                    pr: 12,
                    pt: 4,
                    pb: 1,
                    align: "center",
                    shrink: true,
                    minW: 0,
                },
                [ui.text(group.server, { ...GROUP, help: group.server })]
            ),
        ];
        for (let i = 0; i < group.entries.length; i++) {
            rows.push(entryRow(env, group.entries[i], i));
        }
        out.push(ui.col({ key: `details-mcp-resource-group-${group.server}`, w: "full", gap: 2 }, rows));
    }
    return out;
};

module.exports = resources;
