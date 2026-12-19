// Parsing and normalization for `GET /api/experimental/orchestration`
// (`OrchestrationState` in packages/protocol/src/groups/orchestration.ts`). Every field is
// optional when reading: missing or malformed values become empty/null defaults so the view
// never draws from an unchecked shape.

const state = {};

state.TIERS = ["small", "medium", "strong"];
state.SELECTIONS = ["ordered", "primary"];
state.VERIFICATIONS = ["off", "typecheck", "task", "integration"];
state.MAX_CANDIDATE_MODELS = 16;
state.MAX_MODEL_REF_LENGTH = 256;

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringOrNull(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function stringList(value) {
    const out = [];
    if (!Array.isArray(value)) {
        return out;
    }
    for (const item of value) {
        if (typeof item === "string" && item.length > 0) {
            out.push(item);
        }
    }
    return out;
}

function numberOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
    return typeof value === "boolean" ? value : null;
}

function refString(ref) {
    if (!isObject(ref)) {
        return null;
    }
    if (typeof ref.providerID !== "string" || typeof ref.id !== "string") {
        return null;
    }
    if (ref.providerID.length === 0 || ref.id.length === 0) {
        return null;
    }
    const variant = typeof ref.variant === "string" && ref.variant.length > 0 ? `#${ref.variant}` : "";
    return `${ref.providerID}/${ref.id}${variant}`;
}

function refOrString(value) {
    if (typeof value === "string" && value.length > 0) {
        return value;
    }
    return refString(value);
}

state.refOf = refString;

state.isValidSelection = function (value) {
    return /^[^/#\s]+\/[^#\s]+(?:#[^#\s]+)?$/.test(value);
};

state.parseRefList = function (value) {
    if (typeof value !== "string") {
        return [];
    }
    const out = [];
    for (const part of value.split(/[\n,]/)) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
            out.push(trimmed);
        }
    }
    return out;
};

state.isValidTier = function (value) {
    return typeof value === "string" && state.TIERS.includes(value);
};

state.isValidSelectionMode = function (value) {
    return typeof value === "string" && state.SELECTIONS.includes(value);
};

state.isValidVerification = function (value) {
    return typeof value === "string" && state.VERIFICATIONS.includes(value);
};

function normalizeTier(raw) {
    const entry = isObject(raw) ? raw : {};
    return {
        configured: stringOrNull(entry.configured),
        resolved: refOrString(entry.resolved),
        source: stringOrNull(entry.source) || "unresolved",
    };
}

function normalizeAgent(raw, index) {
    const entry = isObject(raw) ? raw : {};
    const id = stringOrNull(entry.id) || `agent-${index + 1}`;
    const models = [];
    if (Array.isArray(entry.models)) {
        for (const model of entry.models) {
            const ref = refOrString(model);
            if (ref !== null) {
                models.push(ref);
            }
        }
    }
    return {
        id,
        name: stringOrNull(entry.name) || id,
        mode: stringOrNull(entry.mode),
        hardModel: refOrString(entry.hardModel),
        tier: stringOrNull(entry.tier),
        models,
        selection: stringOrNull(entry.selection),
        resolved: refOrString(entry.resolved),
        source: stringOrNull(entry.source) || "unresolved",
        preset: stringOrNull(entry.preset),
        explanation: stringOrNull(entry.explanation) || "",
    };
}

function normalizePreset(raw, index) {
    const entry = isObject(raw) ? raw : {};
    const choices = [];
    if (Array.isArray(entry.choices)) {
        for (const choice of entry.choices) {
            if (!isObject(choice)) continue;
            const agent = stringOrNull(choice.agent);
            if (agent === null) continue;
            choices.push({
                agent,
                model: stringOrNull(choice.model),
                tier: stringOrNull(choice.tier),
            });
        }
    }
    return {
        name: stringOrNull(entry.name) || `preset-${index + 1}`,
        choices,
    };
}

function normalizeTask(raw, index) {
    const entry = isObject(raw) ? raw : {};
    return {
        name: stringOrNull(entry.name) || `task-${index + 1}`,
        agent: stringOrNull(entry.agent),
        tier: stringOrNull(entry.tier),
        rank: numberOrNull(entry.rank),
        model: stringOrNull(entry.model),
        verify: stringOrNull(entry.verify),
        source: stringOrNull(entry.source) || "builtin",
    };
}

function normalizeScheduler(raw) {
    const entry = isObject(raw) ? raw : {};
    return {
        max_concurrent: numberOrNull(entry.max_concurrent),
        max_per_provider: numberOrNull(entry.max_per_provider),
        task_timeout_minutes: numberOrNull(entry.task_timeout_minutes),
        max_attempts: numberOrNull(entry.max_attempts),
        verification: stringOrNull(entry.verification),
        max_parallel_verifications: numberOrNull(entry.max_parallel_verifications),
        allow_parallel_without_paths: booleanOrNull(entry.allow_parallel_without_paths),
        isolation: stringOrNull(entry.isolation),
        workspace_root: stringOrNull(entry.workspace_root),
        workspace_ttl_minutes: numberOrNull(entry.workspace_ttl_minutes),
        workspace_setup: stringList(entry.workspace_setup),
        keep_failed_workspaces: booleanOrNull(entry.keep_failed_workspaces),
        max_cost_per_task: numberOrNull(entry.max_cost_per_task),
        max_tokens_per_task: numberOrNull(entry.max_tokens_per_task),
    };
}

state.normalize = function (raw) {
    if (!isObject(raw)) {
        return null;
    }
    const tiersRaw = isObject(raw.tiers) ? raw.tiers : {};
    const sessionRaw = isObject(raw.sessionModel) ? raw.sessionModel : {};
    const orchestrationRaw = isObject(raw.orchestration) ? raw.orchestration : {};
    const tiersConfig = isObject(orchestrationRaw.tiers) ? orchestrationRaw.tiers : {};

    const flags = {};
    if (isObject(raw.flags)) {
        for (const key of Object.keys(raw.flags)) {
            if (typeof raw.flags[key] === "boolean") {
                flags[key] = raw.flags[key];
            }
        }
    }

    let council = null;
    if (isObject(raw.council)) {
        council = {
            models: stringList(raw.council.models),
            synthesizer: stringOrNull(raw.council.synthesizer),
        };
    }

    const agents = [];
    if (Array.isArray(raw.agents)) {
        for (let index = 0; index < raw.agents.length; index++) {
            agents.push(normalizeAgent(raw.agents[index], index));
        }
    }

    const presets = [];
    if (Array.isArray(raw.presets)) {
        for (let index = 0; index < raw.presets.length; index++) {
            presets.push(normalizePreset(raw.presets[index], index));
        }
    }

    const tasks = [];
    if (Array.isArray(raw.tasks)) {
        for (let index = 0; index < raw.tasks.length; index++) {
            tasks.push(normalizeTask(raw.tasks[index], index));
        }
    }

    return {
        sessionModel: {
            model: refOrString(sessionRaw.model),
            source: stringOrNull(sessionRaw.source) || "unresolved",
        },
        tiers: {
            small: normalizeTier(tiersRaw.small),
            medium: normalizeTier(tiersRaw.medium),
            strong: normalizeTier(tiersRaw.strong),
        },
        agents,
        presets,
        activePreset: stringOrNull(raw.activePreset),
        tasks,
        scheduler: normalizeScheduler(raw.scheduler),
        fallback: stringList(raw.fallback),
        council,
        orchestrationTiers: {
            small: stringOrNull(tiersConfig.small),
            medium: stringOrNull(tiersConfig.medium),
            strong: stringOrNull(tiersConfig.strong),
        },
        flags,
        configPaths: stringList(raw.configPaths),
    };
};

// Reads the wrapper `{ location, data: OrchestrationState }` and also accepts a bare state body.
state.parseResponse = function (res) {
    if (!res || !res.ok || !isObject(res.json)) {
        return null;
    }
    const payload = isObject(res.json.data) ? res.json.data : res.json;
    if (!isObject(payload)) {
        return null;
    }
    const known = [
        "sessionModel",
        "tiers",
        "agents",
        "presets",
        "tasks",
        "scheduler",
        "fallback",
        "council",
        "orchestration",
        "flags",
        "configPaths",
    ];
    let recognized = false;
    for (const key of known) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) {
            recognized = true;
            break;
        }
    }
    if (!recognized) {
        return null;
    }
    return state.normalize(payload);
};

// The field value shown for a tier: the configured selection, else the resolved model.
state.initialTierValue = function (snapshot, tier) {
    if (!snapshot || !snapshot.tiers) {
        return "";
    }
    const entry = snapshot.tiers[tier] || {};
    const configured =
        typeof entry.configured === "string" && entry.configured.length > 0
            ? entry.configured
            : snapshot.orchestrationTiers
              ? snapshot.orchestrationTiers[tier]
              : null;
    if (typeof configured === "string" && configured.length > 0) {
        return configured;
    }
    if (typeof entry.resolved === "string" && entry.resolved.length > 0) {
        return entry.resolved;
    }
    return "";
};

module.exports = state;
