// Defensive parsing for the Project dashboard's read-only server reads:
//   GET /api/project                                      -> Project.Info[]
//   GET /api/session?limit=100&order=desc[&project=...]   -> { data: Session.Info[] }
//   GET /api/experimental/session/stats?from&to&timezone&tools=summary[&project=...]
//                                                         -> { data: SessionStats.Info }
//   GET /api/config?location[directory]=...               -> Config.Entry[]
// Responses may arrive bare or wrapped (`{ data }`, or a location wrapper around
// `data`); every field is optional here, and anything unusable becomes an empty
// default or null so the view never draws from an unchecked shape. Field names
// follow `packages/tui/src/feature-plugins/system/dashboard-data.ts`.

const data = {};

const DAY_MS = 86400000;

data.RANGES = ["7d", "30d", "90d", "all"];
data.DEFAULT_RANGE = "30d";
data.MAX_ROWS = 8;
data.SESSION_LIMIT = 100;

data.rangeWindow = function (range, now) {
    const to = typeof now === "number" && Number.isFinite(now) && now > 0 ? now : 0;
    if (range === "7d") return { from: to - 7 * DAY_MS, to };
    if (range === "90d") return { from: to - 90 * DAY_MS, to };
    if (range === "all") return { from: 0, to };
    return { from: to - 30 * DAY_MS, to };
};

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrap(body) {
    if (Array.isArray(body)) return body;
    if (isObject(body)) {
        if (Array.isArray(body.data)) return body.data;
        if (isObject(body.data)) return body.data;
        // A location wrapper without a `data` key still carries the payload fields.
        return body;
    }
    return null;
}

function stringOrNull(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function numberOr(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function tokenTotal(tokens) {
    if (!isObject(tokens)) return 0;
    const cache = isObject(tokens.cache) ? tokens.cache : {};
    return (
        numberOr(tokens.input, 0) +
        numberOr(tokens.output, 0) +
        numberOr(tokens.reasoning, 0) +
        numberOr(cache.read, 0) +
        numberOr(cache.write, 0)
    );
}

function baseName(path) {
    if (typeof path !== "string" || path.length === 0) return null;
    const trimmed = path.replace(/\/+$/, "");
    const slash = trimmed.lastIndexOf("/");
    return slash >= 0 && slash + 1 < trimmed.length ? trimmed.slice(slash + 1) : trimmed;
}

// --- Projects (`Project.Info`: id, canonical, name?) -------------------------

function parseProjects(body) {
    const list = unwrap(body);
    if (!Array.isArray(list)) return null;
    const projects = [];
    for (const item of list) {
        if (!isObject(item)) continue;
        const id = stringOrNull(item.id);
        if (id === null) continue;
        const canonical = stringOrNull(item.canonical) || stringOrNull(item.directory) || "";
        projects.push({
            id,
            canonical,
            label: stringOrNull(item.name) || baseName(canonical) || id,
        });
    }
    return projects;
}

// --- Sessions (`Session.Info`) ------------------------------------------------

function sessionStatus(session) {
    const time = session.time;
    if (time.archived != null) return "closed";
    if (time.busy != null && (time.idle == null || time.busy > time.idle)) return "active";
    if (time.idle != null || time.updated != null) return "idle";
    return "closed";
}

function parseSessions(body) {
    const list = unwrap(body);
    if (!Array.isArray(list)) return null;
    const sessions = [];
    for (const item of list) {
        if (!isObject(item)) continue;
        const id = stringOrNull(item.id);
        if (id === null) continue;
        const rawTime = isObject(item.time) ? item.time : {};
        const time = {
            created: numberOr(rawTime.created, null),
            updated: numberOr(rawTime.updated, null),
            busy: numberOr(rawTime.busy, null),
            idle: numberOr(rawTime.idle, null),
            archived: numberOr(rawTime.archived, null),
        };
        const location = isObject(item.location) ? item.location : {};
        const session = {
            id,
            title: stringOrNull(item.title),
            projectID: stringOrNull(item.projectID),
            parentID: stringOrNull(item.parentID),
            directory:
                stringOrNull(location.directory) || stringOrNull(item.directory) || "",
            cost: numberOr(item.cost, 0),
            tokens: tokenTotal(item.tokens),
            time,
        };
        session.status = sessionStatus(session);
        sessions.push(session);
    }
    return sessions;
}

function groupSessions(sessions) {
    const groups = { active: [], idle: [], closed: [] };
    for (const session of sessions || []) {
        groups[session.status].push(session);
    }
    return groups;
}

// --- Stats (`SessionStats.Info`) ----------------------------------------------

function parseStats(body) {
    const info = unwrap(body);
    if (!isObject(info)) return null;
    if (!isObject(info.tokens) && !Array.isArray(info.models) && !Array.isArray(info.agents)) {
        return null;
    }
    const tools = isObject(info.tools) ? info.tools : {};
    const totals = isObject(tools.totals) ? tools.totals : {};
    const models = [];
    if (Array.isArray(info.models)) {
        for (const usage of info.models) {
            if (!isObject(usage) || !isObject(usage.model)) continue;
            const providerID = stringOrNull(usage.model.providerID);
            const modelID = stringOrNull(usage.model.id);
            if (providerID === null || modelID === null) continue;
            const variant = stringOrNull(usage.model.variant);
            models.push({
                label: variant ? `${providerID}/${modelID} (${variant})` : `${providerID}/${modelID}`,
                steps: numberOr(usage.steps, 0),
                tokens: tokenTotal(usage.tokens),
                cost: numberOr(usage.cost, 0),
            });
        }
    }
    models.sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
    const agents = [];
    if (Array.isArray(info.agents)) {
        for (const usage of info.agents) {
            if (!isObject(usage)) continue;
            const agent = stringOrNull(usage.agent);
            if (agent === null) continue;
            agents.push({
                label: agent,
                steps: numberOr(usage.steps, 0),
                tokens: tokenTotal(usage.tokens),
                cost: numberOr(usage.cost, 0),
            });
        }
    }
    agents.sort((a, b) => b.cost - a.cost || b.steps - a.steps);
    return {
        tokens: tokenTotal(info.tokens),
        cost: numberOr(info.cost, 0),
        sessions: numberOr(info.sessions, 0),
        subagents: numberOr(info.subagents, 0),
        prompts: numberOr(info.prompts, 0),
        steps: numberOr(info.steps, 0),
        activeDays: numberOr(info.activeDays, 0),
        streak: numberOr(info.streak, 0),
        toolCalls: tools.mode === "none" ? 0 : numberOr(totals.calls, 0),
        models,
        agents,
    };
}

// --- Budgets (`Config.Entry` documents, `info.experimental.budget`) -----------

// Whether a config document belongs to the project rather than the global config
// (mirrors `isProjectConfig` in the TUI dashboard data).
function isProjectConfig(file, root) {
    if (typeof file !== "string" || typeof root !== "string" || root.length === 0) return false;
    if (file.includes("/.config/opencode/") || file.includes("/.config/theiacode/")) return false;
    return (
        file === root ||
        file.startsWith(`${root}/`) ||
        file.includes("/.opencode/") ||
        file.includes("/.theiacode/")
    );
}

function normalizeBudget(raw) {
    if (!isObject(raw)) return null;
    const session = isObject(raw.session) ? raw.session : null;
    const fanout = isObject(raw.fanout) ? raw.fanout : null;
    return {
        sessionTokens: session ? numberOr(session.tokens, null) : null,
        // Microcents of a US dollar (`cost_microcents` on the wire; camelCase tolerated).
        sessionCost:
            session != null
                ? numberOr(
                      session.cost_microcents != null ? session.cost_microcents : session.costMicrocents,
                      null
                  )
                : null,
        onExceed: session
            ? stringOrNull(session.on_exceed) || stringOrNull(session.onExceed)
            : null,
        fanoutChildren: fanout
            ? numberOr(fanout.max_children != null ? fanout.max_children : fanout.children, null)
            : null,
        fanoutTokens: fanout
            ? numberOr(fanout.max_tree_tokens != null ? fanout.max_tree_tokens : fanout.tokens, null)
            : null,
    };
}

function parseBudgets(body, rootDirectory) {
    const entries = unwrap(body);
    if (!Array.isArray(entries)) return null;
    const root = typeof rootDirectory === "string" ? rootDirectory.replace(/\/+$/, "") : "";
    let project = null;
    let global = null;
    for (const entry of entries) {
        if (!isObject(entry) || entry.type !== "document" || !isObject(entry.info)) continue;
        const experimental = isObject(entry.info.experimental) ? entry.info.experimental : null;
        const budget = normalizeBudget(
            (experimental && experimental.budget) || entry.info.budget || null
        );
        if (budget === null) continue;
        const path = stringOrNull(entry.path) || "";
        if (isProjectConfig(path, root)) {
            project = { scope: "project", ...budget };
        } else {
            global = { scope: "global", ...budget };
        }
    }
    const budgets = [];
    if (project) budgets.push(project);
    if (global) budgets.push(global);
    return budgets;
}

// --- Response helpers -----------------------------------------------------------

// Returns the usable payload of a `Server.RequestAsync` response, or null when the
// request failed or carried no JSON object/array.
function responseBody(res) {
    if (res == null || res.ok !== true || res.json == null) return null;
    if (typeof res.json !== "object") return null;
    return res.json;
}

data.parseProjects = parseProjects;
data.parseSessions = parseSessions;
data.parseStats = parseStats;
data.parseBudgets = parseBudgets;
data.groupSessions = groupSessions;
data.responseBody = responseBody;
data.tokenTotal = tokenTotal;

module.exports = data;
