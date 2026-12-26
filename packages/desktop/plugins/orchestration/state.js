// Parsing and normalization for `GET /api/experimental/orchestration`
// (`OrchestrationState` in packages/protocol/src/groups/orchestration.ts`). Every field is
// optional when reading: missing or malformed values become empty/null defaults so the view
// never draws from an unchecked shape.

const state = {};

state.TIERS = ["small", "medium", "strong"];
state.SELECTIONS = ["ordered", "primary"];
state.VERIFICATIONS = ["off", "typecheck", "task", "integration"];
state.ISOLATIONS = ["none", "auto", "worktree", "jj"];
state.MAX_CANDIDATE_MODELS = 16;
state.MAX_MODEL_REF_LENGTH = 256;
state.MAX_WORKSPACE_SETUP = 8;
state.MAX_WORKSPACE_SETUP_COMMAND = 500;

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

state.parseWorkspaceSetup = function (value) {
    if (typeof value !== "string") {
        return [];
    }
    const out = [];
    for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim();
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

state.isValidIsolation = function (value) {
    return typeof value === "string" && state.ISOLATIONS.includes(value);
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

// Setup plan response (`OrchestrationPlan` in `packages/protocol/src/groups/orchestration.ts`).
// Keep only fields the wizard renders, with normalized shapes so the view never guesses.
state.parsePlan = function (raw) {
    if (!isObject(raw)) {
        return null;
    }
    if (
        !isObject(raw.patch) ||
        typeof raw.summary !== "string" ||
        !Array.isArray(raw.tiers) ||
        !Array.isArray(raw.diagnostics)
    ) {
        return null;
    }
    const tiers = [];
    for (const entry of raw.tiers) {
        if (!isObject(entry) || !state.isValidTier(entry.tier)) {
            continue;
        }
        const selection = stringOrNull(entry.selection) || refOrString(entry.selection);
        tiers.push({
            tier: entry.tier,
            selection,
            resolved: refOrString(entry.resolved),
            source: stringOrNull(entry.source) || "unresolved",
        });
    }
    const diagnostics = [];
    for (const entry of raw.diagnostics) {
        if (!isObject(entry) || typeof entry.message !== "string") {
            continue;
        }
        diagnostics.push({
            tier: state.isValidTier(entry.tier) ? entry.tier : null,
            code: stringOrNull(entry.code) || "invalid-selection",
            message: entry.message,
        });
    }
    return {
        patch: raw.patch,
        summary: raw.summary,
        tiers,
        diagnostics,
    };
};

state.parsePlanResponse = function (res) {
    if (!res || !res.ok || !isObject(res.json)) {
        return null;
    }
    const payload = isObject(res.json.data) ? res.json.data : res.json;
    return state.parsePlan(payload);
};

// Pure form validators shared by the inline messages and the apply guards.
state.validateTiers = function (values) {
    const errors = {};
    for (const tier of state.TIERS) {
        const raw = values && typeof values[tier] === "string" ? values[tier].trim() : "";
        if (raw !== "" && !state.isValidSelection(raw)) {
            errors[tier] = "apply.invalid";
        }
    }
    return { valid: Object.keys(errors).length === 0, errors };
};

state.validateAgent = function (modelsText, selection) {
    const errors = {};
    const refs = state.parseRefList(modelsText);
    if (refs.length > state.MAX_CANDIDATE_MODELS) {
        errors.models = "agents.error.tooMany";
    } else {
        for (const ref of refs) {
            if (ref.length > state.MAX_MODEL_REF_LENGTH) {
                errors.models = "agents.error.tooLong";
                break;
            }
            if (!state.isValidSelection(ref)) {
                errors.models = "apply.invalid";
                break;
            }
        }
    }
    const mode = typeof selection === "string" ? selection : "";
    if (mode !== "" && !state.isValidSelectionMode(mode)) {
        errors.selection = "agents.error.invalidSelection";
    }
    return { valid: Object.keys(errors).length === 0, errors, refs, selection: mode };
};

state.validateChoice = function (input, existingNames) {
    const names = Array.isArray(existingNames) ? existingNames : [];
    const errors = {};
    const isNew = input.isNew === true;
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const target = isNew ? name : typeof input.target === "string" ? input.target : "";
    if (target === "") {
        errors.name = "presets.error.invalidName";
    } else if (isNew && names.includes(name)) {
        errors.name = "presets.error.duplicate";
    } else if (!isNew && !names.includes(target)) {
        errors.name = "presets.error.invalidName";
    }
    const agent = typeof input.agent === "string" ? input.agent.trim() : "";
    if (agent === "") {
        errors.agent = "presets.error.invalidAgent";
    }
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (model !== "" && !state.isValidSelection(model)) {
        errors.model = "apply.invalid";
    }
    const tier = typeof input.tier === "string" ? input.tier : "";
    if (tier !== "" && !state.isValidTier(tier)) {
        errors.tier = "presets.error.invalidTier";
    }
    if (model === "" && tier === "") {
        errors.choice = "presets.error.emptyChoice";
    }
    return {
        valid: Object.keys(errors).length === 0,
        errors,
        isNew,
        target,
        agent,
        model,
        tier,
    };
};

state.validateCouncil = function (modelsText, synthesizerText) {
    const errors = {};
    const refs = state.parseRefList(modelsText);
    for (const ref of refs) {
        if (!state.isValidSelection(ref)) {
            errors.models = "apply.invalid";
            break;
        }
    }
    const synthesizer = typeof synthesizerText === "string" ? synthesizerText.trim() : "";
    if (synthesizer !== "" && !state.isValidSelection(synthesizer)) {
        errors.synthesizer = "apply.invalid";
    }
    return {
        valid: Object.keys(errors).length === 0,
        errors,
        refs,
        synthesizer: synthesizer === "" ? null : synthesizer,
    };
};

state.validateFallback = function (refsText) {
    const errors = {};
    const refs = state.parseRefList(refsText);
    for (const ref of refs) {
        if (!state.isValidSelection(ref)) {
            errors.refs = "apply.invalid";
            break;
        }
    }
    return { valid: Object.keys(errors).length === 0, errors, refs };
};

function positiveIntText(value) {
    if (typeof value !== "string") {
        return { ok: true, value: null };
    }
    const text = value.trim();
    if (text === "") {
        return { ok: true, value: null };
    }
    if (!/^\d+$/.test(text)) {
        return { ok: false, value: null };
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { ok: false, value: null };
    }
    return { ok: true, value: parsed };
}

function nonNegativeNumberText(value) {
    if (typeof value !== "string") {
        return { ok: true, value: null };
    }
    const text = value.trim();
    if (text === "") {
        return { ok: true, value: null };
    }
    if (!/^\d+(?:\.\d+)?$/.test(text)) {
        return { ok: false, value: null };
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false, value: null };
    }
    return { ok: true, value: parsed };
}

state.validateScheduler = function (input) {
    const source = isObject(input) ? input : {};
    const errors = {};
    const values = {};
    const positiveFields = [
        ["maxConcurrent", "max_concurrent"],
        ["maxPerProvider", "max_per_provider"],
        ["timeout", "task_timeout_minutes"],
        ["maxAttempts", "max_attempts"],
        ["maxParallelVerifications", "max_parallel_verifications"],
        ["workspaceTtl", "workspace_ttl_minutes"],
        ["maxTokens", "max_tokens_per_task"],
    ];
    for (const [inputKey, configKey] of positiveFields) {
        const result = positiveIntText(source[inputKey]);
        if (!result.ok) {
            errors[inputKey] = "scheduler.error.positive";
        }
        values[configKey] = result.value;
    }
    const cost = nonNegativeNumberText(source.maxCost);
    if (!cost.ok) {
        errors.maxCost = "scheduler.error.cost";
    }
    values.max_cost_per_task = cost.value;
    const verification = typeof source.verification === "string" ? source.verification : "";
    if (verification !== "" && !state.isValidVerification(verification)) {
        errors.verification = "scheduler.error.verification";
    }
    values.verification = verification === "" ? null : verification;
    const isolation = typeof source.isolation === "string" ? source.isolation : "";
    if (isolation !== "" && !state.isValidIsolation(isolation)) {
        errors.isolation = "scheduler.error.isolation";
    }
    values.isolation = isolation === "" ? null : isolation;
    const workspaceRoot = typeof source.workspaceRoot === "string" ? source.workspaceRoot.trim() : "";
    values.workspace_root = workspaceRoot === "" ? null : workspaceRoot;
    const workspaceSetup = state.parseWorkspaceSetup(source.workspaceSetup);
    if (
        workspaceSetup.length > state.MAX_WORKSPACE_SETUP ||
        workspaceSetup.some((command) => command.length > state.MAX_WORKSPACE_SETUP_COMMAND)
    ) {
        errors.workspaceSetup = "scheduler.error.setup";
    }
    values.workspace_setup = workspaceSetup.length > 0 ? workspaceSetup : null;
    values.allow_parallel_without_paths =
        typeof source.allowParallelWithoutPaths === "boolean" ? source.allowParallelWithoutPaths : null;
    values.keep_failed_workspaces =
        typeof source.keepFailedWorkspaces === "boolean" ? source.keepFailedWorkspaces : null;
    return { valid: Object.keys(errors).length === 0, errors, values };
};

state.validateTask = function (input, existingNames) {
    const names = Array.isArray(existingNames) ? existingNames : [];
    const errors = {};
    const isNew = input.isNew === true;
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const target = isNew ? name : typeof input.target === "string" ? input.target : "";
    if (target === "") {
        errors.name = "tasks.error.invalidName";
    } else if (isNew && names.includes(name)) {
        errors.name = "tasks.error.duplicate";
    } else if (!isNew && !names.includes(target)) {
        errors.name = "tasks.error.invalidName";
    }
    const agent = typeof input.agent === "string" ? input.agent.trim() : "";
    const tier = typeof input.tier === "string" ? input.tier : "";
    if (tier !== "" && !state.isValidTier(tier)) {
        errors.tier = "tasks.error.invalidTier";
    }
    const rankText = typeof input.rank === "string" ? input.rank.trim() : "";
    let rank = null;
    if (rankText !== "") {
        if (!/^\d+$/.test(rankText)) {
            errors.rank = "tasks.error.rank";
        } else {
            const parsed = Number(rankText);
            if (!Number.isSafeInteger(parsed)) {
                errors.rank = "tasks.error.rank";
            } else {
                rank = parsed;
            }
        }
    }
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (model !== "" && !state.isValidSelection(model)) {
        errors.model = "apply.invalid";
    }
    const verify = typeof input.verify === "string" ? input.verify : "";
    if (verify !== "" && !state.isValidVerification(verify)) {
        errors.verify = "tasks.error.invalidVerify";
    }
    if (isNew && [agent, tier, rankText, model, verify].every((value) => value === "")) {
        errors.empty = "tasks.error.empty";
    }
    return {
        valid: Object.keys(errors).length === 0,
        errors,
        isNew,
        target,
        agent: agent === "" ? null : agent,
        tier: tier === "" ? null : tier,
        rank,
        model: model === "" ? null : model,
        verify: verify === "" ? null : verify,
    };
};

// Model picker catalog: compact labels from `Models.List()`.
state.modelOptions = function (entries) {
    if (!Array.isArray(entries)) {
        return [];
    }
    const seen = new Set();
    const out = [];
    for (const entry of entries) {
        if (!isObject(entry)) {
            continue;
        }
        if (
            typeof entry.providerId !== "string" ||
            typeof entry.modelId !== "string" ||
            entry.providerId.length === 0 ||
            entry.modelId.length === 0
        ) {
            continue;
        }
        const ref = `${entry.providerId}/${entry.modelId}`;
        if (seen.has(ref)) {
            continue;
        }
        seen.add(ref);
        out.push({
            ref,
            name: stringOrNull(entry.name) || entry.modelId,
            provider: stringOrNull(entry.providerName) || entry.providerId,
            providerId: entry.providerId,
            modelId: entry.modelId,
            free: entry.free === true,
            paid: entry.paid === true,
        });
    }
    out.sort(
        (left, right) =>
            left.provider.localeCompare(right.provider) ||
            left.name.localeCompare(right.name) ||
            left.ref.localeCompare(right.ref)
    );
    return out;
};

state.filterModelOptions = function (options, query) {
    if (!Array.isArray(options)) {
        return [];
    }
    const text = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (text === "") {
        return options;
    }
    const terms = text.split(/\s+/).filter((term) => term.length > 0);
    return options.filter((model) => {
        const haystack = `${model.name} ${model.provider} ${model.providerId} ${model.modelId} ${model.ref}`.toLowerCase();
        return terms.every((term) => haystack.includes(term));
    });
};

module.exports = state;
