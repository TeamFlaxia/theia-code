// Defensive parsing for the Project dashboard's read-only server reads:
//   GET /api/project                                      -> Project.Info[]
//   GET /api/session?limit=100&order=desc[&project=...]   -> { data: Session.Info[] }
//   GET /api/experimental/session/stats?from&to&timezone&tools=summary[&project=...]
//                                                         -> { data: SessionStats.Info }
//   GET /api/config?location[directory]=...               -> Config.Entry[]
//   GET /api/experimental/usage/limits?location[directory]=... -> UsageLimits.Info | null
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
    const rawRange = isObject(info.range) ? info.range : {};
    const rawFrom = numberOr(rawRange.from, null);
    const rawTo = numberOr(rawRange.to, null);
    const range = rawFrom != null && rawTo != null && rawTo > rawFrom ? { from: rawFrom, to: rawTo } : null;
    const activity = [];
    if (Array.isArray(info.activity)) {
        for (const entry of info.activity) {
            if (!isObject(entry)) continue;
            const date = stringOrNull(entry.date);
            if (date === null) continue;
            activity.push({ date, steps: Math.max(0, numberOr(entry.steps, 0)) });
        }
    }
    const models = [];
    if (Array.isArray(info.models)) {
        for (const usage of info.models) {
            if (!isObject(usage) || !isObject(usage.model)) continue;
            const providerID = stringOrNull(usage.model.providerID);
            const modelID = stringOrNull(usage.model.id);
            if (providerID === null || modelID === null) continue;
            const variant = stringOrNull(usage.model.variant);
            models.push({
                providerID,
                modelID,
                variant,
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
        range,
        activity,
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

// --- Usage limits (`GET /api/experimental/usage/limits` -> UsageLimits.Info) ---

function clampPercent(value) {
    const amount = numberOr(value, 0);
    return Math.min(100, Math.max(0, amount));
}

function parseMeter(raw) {
    if (!isObject(raw)) return null;
    const percent = numberOr(raw.percent, null);
    const resetsAt = numberOr(raw.resetsAt, null);
    if (percent === null || resetsAt === null || typeof raw.limited !== "boolean") return null;
    return { percent: clampPercent(percent), limited: raw.limited, resetsAt: Math.floor(resetsAt) };
}

function parseCommandCodeWindow(raw) {
    if (!isObject(raw)) return null;
    const used = numberOr(raw.used, null);
    const cap = numberOr(raw.cap, null);
    const percent = numberOr(raw.percent, null);
    if (used === null || cap === null || percent === null) return null;
    const resetsAt = numberOr(raw.resetsAt, null);
    const exceeded = typeof raw.exceeded === "boolean" ? raw.exceeded : null;
    return {
        used,
        cap,
        percent: clampPercent(percent),
        resetsAt: resetsAt === null ? null : Math.floor(resetsAt),
        exceeded,
    };
}

function parseCommandCode(raw) {
    if (!isObject(raw)) return null;
    let plan = null;
    if (isObject(raw.plan) && typeof raw.plan.id === "string" && raw.plan.id.length > 0) {
        const renewsAt = numberOr(raw.plan.renewsAt, null);
        plan = {
            id: raw.plan.id,
            status: stringOrNull(raw.plan.status),
            renewsAt: renewsAt === null ? null : Math.floor(renewsAt),
            cancelAtPeriodEnd: raw.plan.cancelAtPeriodEnd === true,
        };
    }
    let credits = null;
    if (isObject(raw.credits)) {
        const monthly = numberOr(raw.credits.monthly, null);
        const remaining = numberOr(raw.credits.remaining, null);
        if (monthly !== null && remaining !== null) {
            credits = {
                monthly,
                purchased: numberOr(raw.credits.purchased, 0),
                free: numberOr(raw.credits.free, 0),
                remaining,
            };
        }
    }
    const fiveHour = parseCommandCodeWindow(raw.fiveHour);
    const weekly = parseCommandCodeWindow(raw.weekly);
    const monthly = parseCommandCodeWindow(raw.monthly);
    const limited = typeof raw.limited === "boolean" ? raw.limited : null;
    if (plan === null && credits === null && fiveHour === null && weekly === null && monthly === null && limited === null) {
        return null;
    }
    return { plan, credits, fiveHour, weekly, monthly, limited };
}

function parseUsageInfo(raw) {
    if (!isObject(raw)) return null;
    const recognized =
        isObject(raw.workspace) ||
        isObject(raw.go) ||
        Array.isArray(raw.budgets) ||
        isObject(raw.commandcode) ||
        typeof raw.commandcodeError === "string";
    if (!recognized) return null;
    const workspace = isObject(raw.workspace)
        ? {
              id: stringOrNull(raw.workspace.id) || "",
              name: stringOrNull(raw.workspace.name),
              usageUrl: stringOrNull(raw.workspace.usageURL) || "",
          }
        : null;
    let go = null;
    if (isObject(raw.go)) {
        const rolling = parseMeter(raw.go.rolling);
        const weekly = parseMeter(raw.go.weekly);
        const monthly = parseMeter(raw.go.monthly);
        if (rolling && weekly && monthly) go = { rolling, weekly, monthly };
    }
    const budgets = [];
    if (Array.isArray(raw.budgets)) {
        for (const item of raw.budgets) {
            if (!isObject(item)) continue;
            const id = stringOrNull(item.id);
            const limit = numberOr(item.limit, null);
            const spent = numberOr(item.spent, null);
            const resetsAt = numberOr(item.resetsAt, null);
            if (id === null || limit === null || spent === null || resetsAt === null) continue;
            const models = [];
            if (Array.isArray(item.models)) {
                for (const model of item.models) {
                    if (!isObject(model)) continue;
                    const providerID = stringOrNull(model.providerID);
                    const modelID = stringOrNull(model.modelID);
                    const name = stringOrNull(model.name);
                    if (providerID === null || modelID === null || name === null) continue;
                    models.push({ providerID, modelID, name, spent: numberOr(model.spent, null) });
                }
            }
            budgets.push({
                id,
                limit,
                spent,
                scope: item.scope === "each" ? "each" : "combined",
                per: item.per === "model" ? "model" : "set",
                coverage: item.coverage === "all" ? "all" : "models",
                models,
                vendors: Array.isArray(item.vendors)
                    ? item.vendors.filter((vendor) => typeof vendor === "string" && vendor.length > 0)
                    : [],
                inputPriceAtLeast: numberOr(item.inputPriceAtLeast, null),
                picked: item.picked === true,
                shared: item.shared === true,
                resetsAt: Math.floor(resetsAt),
            });
        }
    }
    return {
        signedOut: false,
        workspace,
        go,
        budgets,
        commandcode: parseCommandCode(raw.commandcode),
        commandcodeError: stringOrNull(raw.commandcodeError),
    };
}

function signedOutUsage() {
    return {
        signedOut: true,
        workspace: null,
        go: null,
        budgets: [],
        commandcode: null,
        commandcodeError: null,
    };
}

// Parses a `Server.RequestAsync` response for /api/experimental/usage/limits. Returns the
// signed-out shape for a successful null payload and null for a failed or malformed response.
data.readUsageLimits = function (res) {
    if (res == null || res.ok !== true) return null;
    const body = res.json;
    if (body === null) return signedOutUsage();
    if (!isObject(body)) return null;
    if (Object.prototype.hasOwnProperty.call(body, "data")) {
        if (body.data === null) return signedOutUsage();
        if (!isObject(body.data)) return null;
        return parseUsageInfo(body.data);
    }
    return parseUsageInfo(body);
};

// --- Activity calendar (`SessionStats.Activity`) --------------------------------

function ordinalOfDateKey(date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof date === "string" ? date : "");
    if (!match) return null;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS;
}

function dateKeyOfOrdinal(day) {
    return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function localOrdinal(time) {
    const date = new Date(time);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

data.activityCalendar = function (stats, maxWeeks) {
    const activity = Array.isArray(stats && stats.activity) ? stats.activity : [];
    const values = new Map(activity.map((day) => [day.date, day.steps]));
    let fromDay = null;
    let toDay = null;
    if (stats && isObject(stats.range) && stats.range.to > stats.range.from) {
        fromDay = localOrdinal(stats.range.from);
        toDay = localOrdinal(stats.range.to - 1);
    } else {
        for (const day of activity) {
            const ordinal = ordinalOfDateKey(day.date);
            if (ordinal === null) continue;
            if (fromDay === null || ordinal < fromDay) fromDay = ordinal;
            if (toDay === null || ordinal > toDay) toDay = ordinal;
        }
    }
    if (fromDay === null || toDay === null || toDay < fromDay) {
        return { weeks: [], clipped: false, count: 0, totalWeeks: 0, peak: 0, avg: 0 };
    }
    const monday = fromDay - ((new Date(fromDay * DAY_MS).getUTCDay() + 6) % 7);
    const totalWeeks = Math.floor((toDay - monday) / 7) + 1;
    const requested = numberOr(maxWeeks, 53);
    const count = Math.min(totalWeeks, 53, Math.max(1, Math.floor(requested)));
    const start = monday + Math.max(0, totalWeeks - count) * 7;
    const levels = [...new Set([...values.values()].filter((steps) => steps > 0))].sort((a, b) => a - b);
    let peak = 0;
    let totalSteps = 0;
    const weeks = Array.from({ length: count }, (_, week) =>
        Array.from({ length: 7 }, (_, day) => {
            const ordinal = start + week * 7 + day;
            const key = dateKeyOfOrdinal(ordinal);
            const steps = values.get(key) ?? 0;
            const inRange = ordinal >= fromDay && ordinal <= toDay;
            if (inRange) {
                peak = Math.max(peak, steps);
                totalSteps += steps;
            }
            return {
                date: key,
                steps,
                level: !inRange
                    ? -1
                    : steps === 0
                      ? 0
                      : Math.max(1, Math.ceil(((levels.indexOf(steps) + 1) / levels.length) * 4)),
            };
        }),
    );
    const visibleDays = weeks.flat().filter((day) => day.level >= 0).length;
    return {
        weeks,
        clipped: count < totalWeeks,
        count,
        totalWeeks,
        peak,
        avg: Math.round(totalSteps / Math.max(1, visibleDays)),
        totalSteps,
    };
};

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
