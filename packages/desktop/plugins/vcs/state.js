// Parsing and normalization for the VCS routes (`GET /api/vcs`,
// `/api/vcs/status`, `/api/vcs/branch`, `/api/vcs/base`, `/api/vcs/diff`,
// and `/api/location` in packages/protocol/src/groups). Every response is
// location-wrapped (`{ location, data }`, `Location.response` in
// packages/schema/src/location.ts); a bare body is also accepted. Missing or
// malformed values become empty/null defaults, and a malformed core response
// parses to null so the view can show an error instead of drawing from an
// unchecked shape. The base and diff routes are optional: their failures parse
// to "unavailable" and degrade. Git status parsing matches the TUI commit
// preview so staged, unstaged, untracked, and conflicted files are exact.

const state = {};

state.MODES = ["working", "branch", "committed"];

// Bounds for the patch excerpts and lists drawn in one view.
state.MAX_PATCH_LINES = 32;
state.MAX_PATCH_CHARS = 2048;
state.MAX_FILES = 100;
state.MAX_BRANCHES_PER_SECTION = 50;
state.MAX_PATCH_FILES = 10;

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringOrNull(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function countOrZero(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function statusOrNull(value) {
    return value === "added" || value === "deleted" || value === "modified" ? value : null;
}

// The location-wrapped payload of a response, or undefined when the response
// is missing, not ok, or carries no json. A valid `data: null` (the review
// base) stays null, so callers must not treat null alone as missing.
function dataOf(res) {
    if (!res || !res.ok || !isObject(res.json)) {
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(res.json, "data")) {
        return res.json.data;
    }
    return res.json;
}

state.marker = function (status) {
    if (status === "added") return "A";
    if (status === "deleted") return "D";
    if (status === "modified") return "M";
    return "?";
};

state.totals = function (rows) {
    let additions = 0;
    let deletions = 0;
    for (const row of rows || []) {
        additions += row.additions || 0;
        deletions += row.deletions || 0;
    }
    return { additions, deletions };
};

function truncatePatch(patch) {
    if (typeof patch !== "string") {
        return { excerpt: "", truncated: false };
    }
    const lines = patch.split("\n");
    let truncated = lines.length > state.MAX_PATCH_LINES;
    let excerpt = lines.slice(0, state.MAX_PATCH_LINES).join("\n");
    if (excerpt.length > state.MAX_PATCH_CHARS) {
        excerpt = excerpt.slice(0, state.MAX_PATCH_CHARS);
        truncated = true;
    }
    return { excerpt, truncated };
}

// `GET /api/vcs` -> Vcs.Info `{ provider?, branch: { current?, default? } }`.
// A folder with no repository answers `{ branch: {} }` with no provider.
state.parseInfo = function (res) {
    const data = dataOf(res);
    if (!isObject(data)) {
        return null;
    }
    const branch = isObject(data.branch) ? data.branch : {};
    const known =
        Object.prototype.hasOwnProperty.call(data, "provider") ||
        Object.prototype.hasOwnProperty.call(data, "branch");
    if (!known) {
        return null;
    }
    return {
        provider: stringOrNull(data.provider),
        current: stringOrNull(branch.current),
        defaultBranch: stringOrNull(branch.default),
    };
};

state.hasRepository = function (info) {
    return !!(info && (info.provider !== null || info.current !== null || info.defaultBranch !== null));
};

// `GET /api/location` -> Location.PublicInfo `{ directory, project: { canonical } }`.
// Returns the project's canonical/root directory, or null when unavailable.
state.parseLocationRoot = function (res) {
    let body = res && res.ok && isObject(res.json) ? res.json : null;
    if (!body) return null;
    if (isObject(body.data)) body = body.data;
    const project = isObject(body.project) ? body.project : null;
    if (!project) return null;
    return stringOrNull(project.canonical) || stringOrNull(project.directory);
};

// Parses Git status including the untracked flag needed by the commit preview
// and the staged/unstaged flags needed by file actions (TUI parseGitCommitStatus).
state.parseGitCommitStatus = function (output) {
    const entries = String(output || "").split("\0");
    const files = [];
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry) continue;
        const x = entry[0] || " ";
        const y = entry[1] || " ";
        const file = entry.slice(3);
        if (!file) continue;
        if (x === "R" || x === "C") index++;
        const code = x === " " || x === "?" ? y : x;
        files.push({
            file,
            status: code === "A" || code === "?" ? "added" : code === "D" ? "deleted" : "modified",
            staged: x !== " " && x !== "?",
            unstaged: y !== " " || x === "?",
            untracked: x === "?" && y === "?",
            conflict: x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"),
        });
    }
    return files;
};

// `GET /api/vcs/status` -> Vcs.FileStatus[] `{ file, additions, deletions, status }`.
state.parseStatus = function (res) {
    const data = dataOf(res);
    if (!Array.isArray(data)) {
        return null;
    }
    const rows = [];
    for (const raw of data) {
        if (!isObject(raw)) continue;
        const file = stringOrNull(raw.file);
        if (file === null) continue;
        rows.push({
            file,
            additions: countOrZero(raw.additions),
            deletions: countOrZero(raw.deletions),
            status: statusOrNull(raw.status) || "modified",
        });
    }
    return rows;
};

// `GET /api/vcs/branch` -> Vcs.BranchList (string[]). The list mixes local
// branches with remote-tracking refs (`origin/main`) and does not flag which
// is which, so the split below is a heuristic: a ref is remote when its first
// segment is a prefix whose remainder is itself a listed branch (or the
// current/default branch), or a conventional remote name (`origin`,
// `upstream`). A local `feature/login` stays local because `login` alone is
// not a listed branch.
state.parseBranches = function (res) {
    const data = dataOf(res);
    if (!Array.isArray(data)) {
        return null;
    }
    const names = [];
    const seen = new Set();
    for (const raw of data) {
        const name = stringOrNull(raw);
        if (name === null || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    return names;
};

state.classifyBranches = function (names, current, defaultBranch) {
    const listed = new Set(names);
    const prefixes = new Set(["origin", "upstream"]);
    for (const name of names) {
        const slash = name.indexOf("/");
        if (slash <= 0) continue;
        const rest = name.slice(slash + 1);
        if (listed.has(rest) || rest === current || rest === defaultBranch) {
            prefixes.add(name.slice(0, slash));
        }
    }
    const local = [];
    const remote = [];
    for (const name of names) {
        const slash = name.indexOf("/");
        const prefix = slash > 0 ? name.slice(0, slash) : null;
        if (prefix !== null && prefixes.has(prefix)) {
            remote.push(name);
        } else {
            local.push(name);
        }
    }
    return { local, remote };
};

state.filterByQuery = function (names, query) {
    const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (needle === "") {
        return names.slice();
    }
    return names.filter((name) => name.toLowerCase().includes(needle));
};

// `GET /api/vcs/base` -> Vcs.Base | null `{ name, ref, source }`. Optional:
// any failure or malformed body is simply unavailable, never an error state.
state.parseBase = function (res) {
    const data = dataOf(res);
    if (data === null) {
        return { available: true, value: null };
    }
    if (isObject(data)) {
        const name = stringOrNull(data.name);
        const ref = stringOrNull(data.ref);
        if (name !== null && ref !== null) {
            return { available: true, value: { name, ref, source: stringOrNull(data.source) } };
        }
    }
    return { available: false, value: null };
};

// `GET /api/vcs/diff` -> FileDiff.Info[] `{ file, patch, additions, deletions,
// status, more? }`. Patches are cut to a bounded excerpt here so a huge diff
// never reaches the view. Optional like the base: failures parse to null and
// the diff card shows as unavailable while the rest of the view renders.
state.parseDiff = function (res) {
    const data = dataOf(res);
    if (!Array.isArray(data)) {
        return null;
    }
    const rows = [];
    for (const raw of data) {
        if (!isObject(raw)) continue;
        const file = stringOrNull(raw.file);
        if (file === null) continue;
        const patch = truncatePatch(raw.patch);
        rows.push({
            file,
            excerpt: patch.excerpt,
            truncated: patch.truncated,
            additions: countOrZero(raw.additions),
            deletions: countOrZero(raw.deletions),
            status: statusOrNull(raw.status) || "modified",
            more: raw.more === true,
        });
    }
    return rows;
};

state.buildSnapshot = function (parts) {
    const classified = state.classifyBranches(parts.branches, parts.info.current, parts.info.defaultBranch);
    const snapshot = {
        kind: parts.kind || "none",
        root: parts.root || null,
        info: parts.info,
        status: parts.status,
        statusTotals: state.totals(parts.status),
        localBranches: classified.local,
        remoteBranches: classified.remote,
        branchCount: parts.branches.length,
        base: parts.base,
        diff: parts.diff,
        diffMode: parts.diffMode,
        diffTotals: parts.diff ? state.totals(parts.diff) : null,
    };
    if (parts.orchestrationSummary) snapshot.orchestrationSummary = parts.orchestrationSummary;
    return snapshot;
};

module.exports = state;
