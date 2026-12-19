// Parsing and graph derivation for the read-only Task graph plugin. Reads come from
// GET /api/session/:sessionID/message (paginated) plus the optional goal, task run,
// scheduler and tasklinks RPC gets. Declaration parsing and status derivation mirror
// packages/schema/src/task-graph.ts and packages/tui/src/util/task-graph.ts.

const data = {};

data.MAX_MESSAGE_PAGES = 50;
data.REQUEST_TIMEOUT_S = 15;
data.REFRESH_DEBOUNCE_S = 0.25;

const INVALID = {};

const TASK_STATUSES = new Set(["pending", "active", "done", "blocked", "cancelled"]);
const TIERS = new Set(["small", "medium", "strong"]);
const PRIORITIES = new Set(["low", "normal", "high"]);
const ISOLATIONS = new Set(["share", "worktree", "jj", "auto"]);
const MERGES = new Set(["manual", "auto"]);
const VERIFY_MODES = new Set(["off", "typecheck", "task", "integration"]);
const GOAL_STATUSES = new Set(["active", "paused", "complete"]);
const TASKRUN_STATUSES = new Set(["active", "paused", "complete"]);
const TASKRUN_SOURCES = new Set(["ulw", "divide"]);
const VERIFICATION_STATUSES = new Set(["pending", "passed", "failed", "skipped"]);
const SELECTION_SOURCES = new Set(["primary", "ordered", "explicit", "fallback", "tier"]);
const FAILURE_KINDS = new Set(["transient", "verification", "timeout", "execution", "spawn", "unknown"]);
const WORKSPACE_KINDS = new Set(["git-worktree", "jj-workspace"]);
const WORKSPACE_STATES = new Set([
    "creating",
    "ready",
    "active",
    "verified",
    "integrated",
    "conflict",
    "failed",
    "removed",
]);
const TODO_STATUSES = new Set(["pending", "in_progress", "completed", "cancelled"]);
const MAX_PATHS = 64;
const MAX_ACCEPTANCE = 500;
const MAX_MODEL_REASON = 500;

const LABEL_PATTERN = /^[^\s\x00-\x1f\x7f]+$/u;
const PATH_HINT_PATTERN = /^(?![\/\\])(?![A-Za-z]:)(?!.*(?:^|[\/\\])\.\.(?:[\/\\]|$))[^\x00-\x1f\x7f]+$/u;

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}

function parseLabel(value) {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parsePattern(value) {
    const label = parseLabel(value);
    if (label === undefined) return undefined;
    return LABEL_PATTERN.test(label) ? label : undefined;
}

function parseMaxLabel(limit) {
    return (value) => {
        const label = parseLabel(value);
        return label !== undefined && label.length <= limit ? label : undefined;
    };
}

function parseLiteral(set) {
    return (value) => (typeof value === "string" && set.has(value) ? value : undefined);
}

function parseOptional(record, key, parse) {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    const parsed = parse(value);
    return parsed === undefined ? INVALID : parsed;
}

function parseDependsOn(value) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    for (const item of value) {
        const dep = parseLabel(item);
        if (dep === undefined) return undefined;
        out.push(dep);
    }
    return out;
}

function parsePaths(value) {
    if (!Array.isArray(value) || value.length > MAX_PATHS) return undefined;
    const out = [];
    for (const item of value) {
        const path = parseLabel(item);
        if (path === undefined || !PATH_HINT_PATTERN.test(path)) return undefined;
        out.push(path);
    }
    return out;
}

function parseTask(raw) {
    if (!isObject(raw)) return null;
    const id = parseLabel(raw.id);
    const title = parseLabel(raw.title);
    const status = parseLiteral(TASK_STATUSES)(raw.status);
    const dependsOn = parseDependsOn(raw.dependsOn);
    if (id === undefined || title === undefined || status === undefined || dependsOn === undefined) {
        return null;
    }
    const task = { id, title, status, dependsOn };
    const fields = [
        ["bookmark", parsePattern],
        ["change", parseLabel],
        ["reason", parseLabel],
        ["agent", parseLabel],
        ["profile", parseLabel],
        ["tier", parseLiteral(TIERS)],
        ["model", parsePattern],
        ["modelReason", parseMaxLabel(MAX_MODEL_REASON)],
        ["paths", parsePaths],
        ["acceptance", parseMaxLabel(MAX_ACCEPTANCE)],
        ["verify", parseLiteral(VERIFY_MODES)],
        ["priority", parseLiteral(PRIORITIES)],
        ["isolation", parseLiteral(ISOLATIONS)],
        ["merge", parseLiteral(MERGES)],
    ];
    for (const [name, parse] of fields) {
        const value = parseOptional(raw, name, parse);
        if (value === INVALID) return null;
        if (value !== undefined) task[name] = value;
    }
    return task;
}

data.parseDeclaredTasks = function (input) {
    let value = input;
    if (!Array.isArray(value)) {
        if (isObject(value) && Object.prototype.hasOwnProperty.call(value, "tasks")) {
            value = value.tasks;
        } else {
            return [];
        }
    }
    if (!Array.isArray(value)) return [];
    const tasks = [];
    for (const item of value) {
        const task = parseTask(item);
        if (task === null) return [];
        tasks.push(task);
    }
    return tasks;
};

function parseTodoInput(input) {
    if (!isObject(input) || !Array.isArray(input.todos)) return [];
    const todos = [];
    for (const item of input.todos) {
        if (!isObject(item) || typeof item.content !== "string" || item.content.length === 0) continue;
        const status = typeof item.status === "string" && TODO_STATUSES.has(item.status) ? item.status : "pending";
        todos.push({ content: item.content, status });
    }
    return todos;
}

function todosAsTasks(todos) {
    return todos.map((todo, index) => ({
        id: `todo-${index + 1}`,
        title: todo.content,
        status:
            todo.status === "in_progress"
                ? "active"
                : todo.status === "completed"
                  ? "done"
                  : todo.status === "cancelled"
                    ? "cancelled"
                    : "pending",
        dependsOn: [],
    }));
}

data.newScan = function () {
    return {
        taskwriteFound: false,
        tasks: null,
        declaredAt: null,
        todoTasks: null,
    };
};

// Scans one newest-first page of messages for the latest completed taskwrite and the latest
// completed todowrite fallback. Returns true when pagination can stop.
data.scanPage = function (messages, scan) {
    if (!Array.isArray(messages)) return false;
    for (const message of messages) {
        if (!isObject(message) || message.type !== "assistant" || !Array.isArray(message.content)) continue;
        for (let index = message.content.length - 1; index >= 0; index--) {
            const part = message.content[index];
            if (!isObject(part) || part.type !== "tool") continue;
            if (part.name !== "taskwrite" && part.name !== "todowrite") continue;
            if (!isObject(part.state) || part.state.status !== "completed") continue;
            if (part.name === "taskwrite") {
                if (scan.taskwriteFound) continue;
                scan.taskwriteFound = true;
                scan.tasks = data.parseDeclaredTasks(part.state.input);
                scan.declaredAt =
                    isObject(message.time) && isFiniteNumber(message.time.created) ? message.time.created : null;
                if (scan.tasks.length > 0) return true;
                if (scan.todoTasks !== null) return true;
                continue;
            }
            if (scan.todoTasks !== null) continue;
            scan.todoTasks = todosAsTasks(parseTodoInput(part.state.input));
            if (scan.taskwriteFound) return true;
        }
    }
    return false;
};

data.parseGoalState = function (value) {
    if (value === null) return null;
    if (!isObject(value)) return undefined;
    if (typeof value.id !== "string" || typeof value.objective !== "string") return undefined;
    if (typeof value.status !== "string" || !GOAL_STATUSES.has(value.status)) return undefined;
    if (!isFiniteNumber(value.rounds) || !isFiniteNumber(value.maxRounds)) return undefined;
    if (typeof value.boot !== "string" || !isFiniteNumber(value.updatedAt)) return undefined;
    const reason =
        value.reason === undefined || value.reason === null
            ? null
            : typeof value.reason === "string"
              ? value.reason
              : INVALID;
    const stalls =
        value.stalls === undefined || value.stalls === null
            ? null
            : isFiniteNumber(value.stalls)
              ? value.stalls
              : INVALID;
    const orchestration =
        value.orchestration === undefined || value.orchestration === null
            ? null
            : typeof value.orchestration === "boolean"
              ? value.orchestration
              : INVALID;
    if (reason === INVALID || stalls === INVALID || orchestration === INVALID) return undefined;
    return {
        id: value.id,
        objective: value.objective,
        status: value.status,
        reason,
        rounds: value.rounds,
        maxRounds: value.maxRounds,
        stalls,
        boot: value.boot,
        orchestration,
        updatedAt: value.updatedAt,
    };
};

data.parseTaskRunState = function (value) {
    if (value === null) return null;
    if (!isObject(value)) return undefined;
    if (typeof value.id !== "string" || typeof value.objective !== "string") return undefined;
    if (typeof value.status !== "string" || !TASKRUN_STATUSES.has(value.status)) return undefined;
    if (typeof value.source !== "string" || !TASKRUN_SOURCES.has(value.source)) return undefined;
    if (typeof value.boot !== "string" || !isFiniteNumber(value.updatedAt)) return undefined;
    const reason =
        value.reason === undefined || value.reason === null
            ? null
            : typeof value.reason === "string"
              ? value.reason
              : INVALID;
    const contractInjected =
        value.contractInjected === undefined || value.contractInjected === null
            ? null
            : typeof value.contractInjected === "boolean"
              ? value.contractInjected
              : INVALID;
    if (reason === INVALID || contractInjected === INVALID) return undefined;
    return {
        id: value.id,
        objective: value.objective,
        status: value.status,
        source: value.source,
        reason,
        boot: value.boot,
        contractInjected,
        updatedAt: value.updatedAt,
    };
};

function parseVerification(raw) {
    if (!isObject(raw)) return undefined;
    if (typeof raw.status !== "string" || !VERIFICATION_STATUSES.has(raw.status)) return undefined;
    const result = { status: raw.status };
    if (raw.at !== undefined && raw.at !== null) {
        if (!isFiniteNumber(raw.at)) return undefined;
        result.at = raw.at;
    }
    if (raw.detail !== undefined && raw.detail !== null) {
        if (typeof raw.detail !== "string") return undefined;
        result.detail = raw.detail;
    }
    return result;
}

function parseExecution(raw) {
    if (!isObject(raw)) return undefined;
    if (typeof raw.agent !== "string") return undefined;
    const result = { agent: raw.agent };
    for (const field of ["model", "provider", "profile", "modelReason", "fallbackFrom"]) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string") return undefined;
        result[field] = value;
    }
    if (raw.selection !== undefined && raw.selection !== null) {
        if (typeof raw.selection !== "string" || !SELECTION_SOURCES.has(raw.selection)) return undefined;
        result.selection = raw.selection;
    }
    return result;
}

function parseFailure(raw) {
    if (!isObject(raw)) return undefined;
    if (typeof raw.kind !== "string" || !FAILURE_KINDS.has(raw.kind)) return undefined;
    if (typeof raw.reason !== "string") return undefined;
    return { kind: raw.kind, reason: raw.reason };
}

function parseWorkspace(raw) {
    if (!isObject(raw)) return undefined;
    if (typeof raw.kind !== "string" || !WORKSPACE_KINDS.has(raw.kind)) return undefined;
    if (typeof raw.state !== "string" || !WORKSPACE_STATES.has(raw.state)) return undefined;
    const path = parseLabel(raw.path);
    if (path === undefined) return undefined;
    if (!isFiniteNumber(raw.createdAt) || !isFiniteNumber(raw.updatedAt)) return undefined;
    const result = {
        kind: raw.kind,
        state: raw.state,
        path,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
    };
    for (const field of [
        "name",
        "root",
        "repository",
        "taskID",
        "branch",
        "bookmark",
        "change",
        "baseRevision",
        "resultRevision",
        "reason",
    ]) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string") return undefined;
        result[field] = value;
    }
    for (const field of ["integratedAt", "removedAt", "manualNotifiedAt"]) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (!isFiniteNumber(value)) return undefined;
        result[field] = value;
    }
    if (raw.conflictFiles !== undefined && raw.conflictFiles !== null) {
        if (!Array.isArray(raw.conflictFiles)) return undefined;
        const files = [];
        for (const file of raw.conflictFiles) {
            if (typeof file !== "string") return undefined;
            files.push(file);
        }
        result.conflictFiles = files;
    }
    return result;
}

function parseIntegration(raw) {
    if (!isObject(raw)) return undefined;
    if (typeof raw.status !== "string" || !VERIFICATION_STATUSES.has(raw.status)) return undefined;
    const result = { status: raw.status };
    if (raw.at !== undefined && raw.at !== null) {
        if (!isFiniteNumber(raw.at)) return undefined;
        result.at = raw.at;
    }
    if (raw.detail !== undefined && raw.detail !== null) {
        if (typeof raw.detail !== "string") return undefined;
        result.detail = raw.detail;
    }
    if (raw.attempts !== undefined && raw.attempts !== null) {
        if (!Number.isInteger(raw.attempts) || raw.attempts < 0) return undefined;
        result.attempts = raw.attempts;
    }
    return result;
}

function parseSchedulerTask(raw) {
    const base = parseTask(raw);
    if (base === null) return null;
    let attempts = 0;
    if (raw.attempts !== undefined && raw.attempts !== null) {
        if (!Number.isInteger(raw.attempts) || raw.attempts < 0) return null;
        attempts = raw.attempts;
    }
    const task = { ...base, attempts };
    const childSessionID = parseOptional(raw, "childSessionID", parseLabel);
    if (childSessionID !== INVALID && childSessionID !== undefined) task.childSessionID = childSessionID;
    for (const field of ["startedAt", "deadlineAt", "resultAt"]) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (isFiniteNumber(value)) task[field] = value;
    }
    const verification = parseOptional(raw, "verification", parseVerification);
    if (verification !== INVALID && verification !== undefined) task.verification = verification;
    const execution = parseOptional(raw, "execution", parseExecution);
    if (execution !== INVALID && execution !== undefined) task.execution = execution;
    if (typeof raw.result === "string" && raw.result.trim().length > 0) task.result = raw.result;
    const lastFailure = parseOptional(raw, "lastFailure", parseFailure);
    if (lastFailure !== INVALID && lastFailure !== undefined) task.lastFailure = lastFailure;
    const workspace = parseOptional(raw, "workspace", parseWorkspace);
    if (workspace !== INVALID && workspace !== undefined) task.workspace = workspace;
    return task;
}

data.parseSchedulerState = function (value) {
    if (value === null) return null;
    if (!isObject(value) || !Array.isArray(value.tasks) || !isFiniteNumber(value.updatedAt)) return undefined;
    let integration;
    if (value.integration !== undefined && value.integration !== null) {
        integration = parseIntegration(value.integration);
        if (integration === undefined) return undefined;
    }
    const tasks = [];
    for (const raw of value.tasks) {
        const task = parseSchedulerTask(raw);
        if (task !== null) tasks.push(task);
    }
    return {
        tasks,
        ...(integration === undefined ? {} : { integration }),
        updatedAt: value.updatedAt,
    };
};

function parseTaskLink(raw) {
    if (!isObject(raw) || !isFiniteNumber(raw.updatedAt)) return undefined;
    const link = { updatedAt: raw.updatedAt };
    for (const field of ["change", "bookmark", "workspace", "sessionID"]) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string") return undefined;
        if (value.length > 0) link[field] = value;
    }
    return link;
}

data.parseTaskLinkState = function (value) {
    if (value === null) return null;
    if (!isObject(value) || !isObject(value.links)) return undefined;
    const links = new Map();
    for (const id of Object.keys(value.links)) {
        if (id.length === 0) continue;
        const link = parseTaskLink(value.links[id]);
        if (link !== undefined) links.set(id, link);
    }
    return { links };
};

const STATUS_MARKERS = {
    done: "[✓]",
    running: "[>]",
    ready: "[·]",
    waiting: "[~]",
    blocked: "[!]",
    stalled: "[!]",
    failed: "[×]",
    cancelled: "[-]",
    skipped: "[-]",
};

const STATUS_RANKS = {
    running: 0,
    waiting: 1,
    blocked: 1,
    stalled: 1,
    ready: 2,
    pending: 3,
    done: 4,
    skipped: 5,
    cancelled: 6,
    failed: 7,
};

data.statusMarker = function (status) {
    return STATUS_MARKERS[status] || "[ ]";
};

data.statusLabelKey = function (status) {
    if (status === "done") return "status.done";
    if (status === "running") return "status.running";
    if (status === "ready") return "status.ready";
    if (status === "waiting") return "status.waiting";
    if (status === "blocked") return "status.blocked";
    if (status === "stalled") return "status.stalled";
    if (status === "failed") return "status.failed";
    if (status === "cancelled") return "status.cancelled";
    if (status === "skipped") return "status.skipped";
    return "status.pending";
};

function taskStatus(rawStatus, input) {
    if (rawStatus === "cancelled") return "cancelled";
    if (rawStatus === "done") return "done";
    if (input.goal && input.goal.status === "complete") return "skipped";
    if (rawStatus === "blocked") return "blocked";
    if (rawStatus === "active") {
        if (input.waiting) return "waiting";
        if (input.running) return "running";
        return "stalled";
    }
    return input.dependsOn.every((dependency) => input.done.has(dependency)) ? "ready" : "pending";
}

function taskReason(reason, status, dependsOn, goal) {
    if (reason) return { kind: "text", text: reason };
    if (status === "waiting") return { kind: "key", key: "reason.waiting" };
    if (status === "stalled") {
        if (goal && goal.status === "paused") {
            return goal.reason
                ? { kind: "text", text: goal.reason }
                : { kind: "key", key: "reason.goalPausedDefault" };
        }
        return { kind: "key", key: "reason.stalled" };
    }
    if (status === "skipped") return { kind: "key", key: "reason.skipped" };
    if (status === "pending" && dependsOn.length > 0) {
        return { kind: "key", key: "reason.waitingOn", params: { deps: dependsOn.join(", ") } };
    }
    return null;
}

function resolveTaskLink(task, stored, declaredAt) {
    const message = task.bookmark || task.change ? { bookmark: task.bookmark, change: task.change } : null;
    let bookmark;
    let change;
    let explicit = false;
    let source = null;
    if (
        stored &&
        (declaredAt === undefined || stored.updatedAt >= declaredAt) &&
        (stored.bookmark || stored.change)
    ) {
        bookmark = stored.bookmark ?? message?.bookmark;
        change = stored.change ?? message?.change;
        explicit = true;
        source = "link";
    } else if (message) {
        bookmark = message.bookmark;
        change = message.change;
        explicit = true;
        source = "task";
    } else if (stored && (stored.bookmark || stored.change)) {
        bookmark = stored.bookmark;
        change = stored.change;
        explicit = true;
        source = "link";
    }
    return {
        explicit,
        bookmark: bookmark ?? null,
        change: change ?? null,
        workspace: stored && typeof stored.workspace === "string" && stored.workspace.length > 0 ? stored.workspace : null,
        sessionID: stored && typeof stored.sessionID === "string" && stored.sessionID.length > 0 ? stored.sessionID : null,
        updatedAt: stored ? stored.updatedAt : null,
        source,
    };
}

function taskLayers(entries) {
    const byID = new Map(entries.map((entry) => [entry.seen.id, entry.dependsOn]));
    const cache = new Map();
    const visiting = new Set();
    const layer = (id) => {
        const cached = cache.get(id);
        if (cached !== undefined) return cached;
        if (visiting.has(id)) return 0;
        visiting.add(id);
        const dependsOn = byID.get(id);
        const next = dependsOn && dependsOn.length > 0 ? 1 + Math.max(...dependsOn.map(layer)) : 0;
        visiting.delete(id);
        cache.set(id, next);
        return next;
    };
    return new Map(entries.map((entry) => [entry.seen.id, layer(entry.seen.id)]));
}

function dependentsOf(entries) {
    const result = new Map();
    for (const entry of entries) {
        for (const dependency of entry.dependsOn) {
            if (!result.has(dependency)) result.set(dependency, []);
            result.get(dependency).push(entry.seen.id);
        }
    }
    return result;
}

function byLayerThenStatus(left, right) {
    return (
        left.layer - right.layer ||
        (STATUS_RANKS[left.status] ?? 7) - (STATUS_RANKS[right.status] ?? 7) ||
        left.title.localeCompare(right.title)
    );
}

data.buildGraph = function (input) {
    const declared = Array.isArray(input.tasks) ? input.tasks : [];
    const scheduler = input.scheduler && Array.isArray(input.scheduler.tasks) ? input.scheduler : null;
    const scheduledByID = new Map();
    if (scheduler) {
        for (const task of scheduler.tasks) {
            if (isObject(task) && typeof task.id === "string") scheduledByID.set(task.id, task);
        }
    }
    const goal = input.goal && isObject(input.goal) ? input.goal : null;
    const taskRun = input.taskRun && isObject(input.taskRun) ? input.taskRun : null;
    const links = input.links instanceof Map ? input.links : new Map();
    const declaredAt = isFiniteNumber(input.declaredAt) ? input.declaredAt : undefined;
    const running = input.running === true;
    const waiting = input.waiting === true;

    const entries = declared.map((seen) => {
        const scheduled = scheduledByID.get(seen.id) || null;
        const status = scheduled && typeof scheduled.status === "string" ? scheduled.status : seen.status;
        const reason = seen.reason || (scheduled && typeof scheduled.reason === "string" ? scheduled.reason : null);
        const dependsOn = Array.isArray(seen.dependsOn) ? [...seen.dependsOn] : [];
        return { seen, scheduled, status, reason, dependsOn };
    });
    const done = new Set(entries.filter((entry) => entry.status === "done").map((entry) => entry.seen.id));
    const layers = taskLayers(entries);
    const dependents = dependentsOf(entries);

    const tasks = entries.map((entry) => {
        const task = entry.seen;
        const scheduled = entry.scheduled;
        const status = taskStatus(entry.status, { goal, running, waiting, done, dependsOn: entry.dependsOn });
        const link = resolveTaskLink(task, links.get(task.id), declaredAt);
        const workspace = scheduled && scheduled.workspace ? scheduled.workspace : null;
        const execution = scheduled && scheduled.execution ? scheduled.execution : null;
        const integrationPending = workspace !== null && workspace.state === "verified" && workspace.integratedAt === undefined;
        return {
            id: task.id,
            title: task.title,
            status,
            rawStatus: entry.status,
            dependsOn: entry.dependsOn,
            layer: layers.get(task.id) ?? 0,
            reason: entry.reason,
            reasonSpec: taskReason(entry.reason, status, entry.dependsOn, goal),
            agent: task.agent ?? null,
            model: task.model ?? null,
            modelReason: task.modelReason ?? null,
            profile: task.profile ?? null,
            tier: task.tier ?? null,
            verify: task.verify ?? null,
            priority: task.priority ?? null,
            isolation: task.isolation ?? null,
            merge: task.merge ?? null,
            bookmark: task.bookmark ?? null,
            change: task.change ?? null,
            acceptance: task.acceptance ?? null,
            paths: task.paths ? [...task.paths] : [],
            link,
            taskWorkspace: workspace,
            taskExecution: execution,
            schedulerPresent: scheduled !== null,
            attempts: scheduled ? scheduled.attempts : null,
            childSessionID: scheduled?.childSessionID ?? null,
            startedAt: scheduled?.startedAt ?? null,
            deadlineAt: scheduled?.deadlineAt ?? null,
            verification: scheduled?.verification ?? null,
            result: scheduled?.result ?? null,
            resultAt: scheduled?.resultAt ?? null,
            lastFailure: scheduled?.lastFailure ?? null,
            integrationPending,
        };
    });
    tasks.sort(byLayerThenStatus);

    const count = (status) => tasks.filter((task) => task.status === status).length;
    const counts = {
        total: tasks.length,
        done: count("done"),
        running: count("running"),
        waiting: count("waiting"),
        blocked: count("blocked"),
        stalled: count("stalled"),
        pending: count("pending") + count("ready"),
        cancelled: count("cancelled"),
        skipped: count("skipped"),
    };
    const current =
        tasks.find((task) => task.status === "running") ||
        tasks.find((task) => task.status === "waiting" || task.status === "blocked" || task.status === "stalled") ||
        null;

    return {
        goal,
        taskRun,
        integration: scheduler && scheduler.integration ? scheduler.integration : null,
        tasks,
        dependents,
        counts,
        current,
    };
};

module.exports = data;
