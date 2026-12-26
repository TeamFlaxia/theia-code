// Desktop orchestration UI for the fork's orchestration hub: the `/orchestration` palette and
// slash command (with hidden slash aliases matching the TUI hub) and the Settings › Orchestration
// page. State comes from `GET /api/experimental/orchestration`; setup previews use
// `POST /api/experimental/orchestration/plan`; every edit applies a merge-safe `Config.Patch`
// through `PATCH /api/experimental/config`.

const plugin = require("@opencode/plugin");
const state = require("./state");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

const NEW_PRESET = "__new__";
const NEW_TASK = "__new__";
const SECTIONS = ["overview", "setup", "tiers", "agents", "presets", "council", "tasks", "flags"];
const MULTI_PICKER_TARGETS = ["agentModels", "councilModels", "fallbackRefs"];
const SCHEDULER_EDITOR_KEYS = [
    "schedMaxConcurrent",
    "schedMaxPerProvider",
    "schedTimeout",
    "schedMaxAttempts",
    "schedMaxParallelVerifications",
    "schedWorkspaceRoot",
    "schedWorkspaceTtl",
    "schedWorkspaceSetup",
    "schedMaxCost",
    "schedMaxTokens",
];

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Models = ctx.GetService("Models");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");

    const changed = ctx.CreateSignal();
    // Editors are fixed at setup so their indexes stay stable across hot reloads and the window
    // owns their text, caret, focus and undo state. Selectors choose which item each form edits.
    const editors = {
        small: ctx.CreateEditor(""),
        medium: ctx.CreateEditor(""),
        strong: ctx.CreateEditor(""),
        agentModels: ctx.CreateEditor(""),
        presetName: ctx.CreateEditor(""),
        choiceAgent: ctx.CreateEditor(""),
        choiceModel: ctx.CreateEditor(""),
        councilModels: ctx.CreateEditor(""),
        councilSynthesizer: ctx.CreateEditor(""),
        fallbackRefs: ctx.CreateEditor(""),
        taskName: ctx.CreateEditor(""),
        taskAgent: ctx.CreateEditor(""),
        taskRank: ctx.CreateEditor(""),
        taskModel: ctx.CreateEditor(""),
        schedMaxConcurrent: ctx.CreateEditor(""),
        schedMaxPerProvider: ctx.CreateEditor(""),
        schedTimeout: ctx.CreateEditor(""),
        schedMaxAttempts: ctx.CreateEditor(""),
        schedMaxParallelVerifications: ctx.CreateEditor(""),
        schedWorkspaceRoot: ctx.CreateEditor(""),
        schedWorkspaceTtl: ctx.CreateEditor(""),
        schedWorkspaceSetup: ctx.CreateEditor(""),
        schedMaxCost: ctx.CreateEditor(""),
        schedMaxTokens: ctx.CreateEditor(""),
        setupSmall: ctx.CreateEditor(""),
        setupMedium: ctx.CreateEditor(""),
        setupStrong: ctx.CreateEditor(""),
        modelSearch: ctx.CreateEditor(""),
    };

    let snapshot = null;
    let loading = false;
    let error = null; // "offline" | "request" | "invalid" | null
    let loadedDirectory = null;
    let loadGeneration = 0;
    let loadScheduled = false;

    let seededOnce = false;
    let seededDirectory = null;
    let seeding = false;
    const seeded = {
        small: null,
        medium: null,
        strong: null,
        agentModels: null,
        agentSelection: null,
        presetName: null,
        choiceAgent: null,
        choiceModel: null,
        choiceTier: null,
        councilModels: null,
        councilSynthesizer: null,
        fallbackRefs: null,
        taskName: null,
        taskAgent: null,
        taskRank: null,
        taskModel: null,
        taskTier: null,
        taskVerify: null,
        schedMaxConcurrent: null,
        schedMaxPerProvider: null,
        schedTimeout: null,
        schedMaxAttempts: null,
        schedMaxParallelVerifications: null,
        schedWorkspaceRoot: null,
        schedWorkspaceTtl: null,
        schedWorkspaceSetup: null,
        schedMaxCost: null,
        schedMaxTokens: null,
        schedulerVerification: null,
        schedulerIsolation: null,
        schedulerAllowParallelWithoutPaths: null,
        schedulerKeepFailedWorkspaces: null,
        setupSmall: null,
        setupMedium: null,
        setupStrong: null,
    };
    let selectedAgentId = "";
    const drafts = {
        agentSelection: "",
        presetTarget: "",
        choiceTier: "",
        taskTarget: "",
        taskTier: "",
        taskVerify: "",
        schedulerVerification: "",
        schedulerIsolation: "",
        schedulerAllowParallelWithoutPaths: false,
        schedulerKeepFailedWorkspaces: false,
    };

    let applying = false;
    let applyingTarget = null;
    let status = null; // { target, state, key }

    let section = "overview";
    let picker = null; // { target, multi } | null

    // Setup wizard phases: idle | loading(purpose) | ready(plan, previewKey) | error(purpose, error)
    let setup = { phase: "idle" };
    let setupLoaded = false;
    let setupGeneration = 0;
    let setupScheduled = false;

    ctx.Disposing.Connect(() => {
        loadGeneration += 1;
        setupGeneration += 1;
    });

    for (const editor of Object.values(editors)) {
        editor.Changed.Connect(() => {
            if (!seeding) {
                changed.Fire();
            }
        });
    }
    Models.Changed.Connect(() => {
        changed.Fire();
    });
    I18n.Changed.Connect(() => {
        changed.Fire();
    });

    function currentDirectory() {
        const directory = Composer.Directory();
        return typeof directory === "string" ? directory : "";
    }

    function orchestrationPath(directory) {
        return `/api/experimental/orchestration?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function orchestrationPlanPath(directory) {
        return `/api/experimental/orchestration/plan?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function configPath(directory) {
        return `/api/experimental/config?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    }

    function sortedAgents(snap) {
        if (!snap || !Array.isArray(snap.agents)) {
            return [];
        }
        return snap.agents.slice().sort((left, right) => left.id.localeCompare(right.id));
    }

    function setupEditorKey(tier) {
        if (tier === "small") return "setupSmall";
        if (tier === "medium") return "setupMedium";
        return "setupStrong";
    }

    function targetEditor(target) {
        if (typeof target !== "string") return null;
        if (target === "agentModels") return editors.agentModels;
        if (target === "choiceModel") return editors.choiceModel;
        if (target === "councilModels") return editors.councilModels;
        if (target === "councilSynthesizer") return editors.councilSynthesizer;
        if (target === "fallbackRefs") return editors.fallbackRefs;
        if (target === "taskModel") return editors.taskModel;
        if (target.startsWith("tier:")) {
            const tier = target.slice("tier:".length);
            return state.isValidTier(tier) ? editors[tier] : null;
        }
        if (target.startsWith("setup:")) {
            const tier = target.slice("setup:".length);
            return state.isValidTier(tier) ? editors[setupEditorKey(tier)] : null;
        }
        return null;
    }

    function isMultiTarget(target) {
        return MULTI_PICKER_TARGETS.includes(target);
    }

    function seedEditor(editor, key, next, reset) {
        const previous = seeded[key];
        const untouched = reset || previous === null || editor.Text() === previous;
        if (untouched) {
            editor.SetText(next);
        }
        // Keep the latest server-derived value as the dirty/revert baseline even when a dirty
        // editor is preserved, so refreshing never reverts to a stale value.
        seeded[key] = next;
    }

    function seedDraft(key, next, reset) {
        const previous = seeded[key];
        const untouched = reset || previous === null || drafts[key] === previous;
        if (untouched) {
            drafts[key] = next;
        }
        seeded[key] = next;
    }

    function clearEditor(editor, key, reset) {
        if (!reset) {
            return;
        }
        editor.SetText("");
        seeded[key] = "";
    }

    function clearDraft(key, reset) {
        if (!reset) {
            return;
        }
        drafts[key] = "";
        seeded[key] = "";
    }

    function loadTaskFields(snap, name, reset) {
        const task = snap.tasks.find((entry) => entry.name === name) || null;
        if (!task) {
            clearEditor(editors.taskName, "taskName", true);
            clearEditor(editors.taskAgent, "taskAgent", true);
            clearEditor(editors.taskRank, "taskRank", true);
            clearEditor(editors.taskModel, "taskModel", true);
            clearDraft("taskTier", true);
            clearDraft("taskVerify", true);
            return;
        }
        const agentText = task.agent || "";
        const rankText = task.rank !== null && task.rank !== undefined ? String(task.rank) : "";
        const modelText = task.model || "";
        const tierDraft = state.isValidTier(task.tier) ? task.tier : "";
        const verifyDraft = state.isValidVerification(task.verify) ? task.verify : "";
        clearEditor(editors.taskName, "taskName", reset);
        seedEditor(editors.taskAgent, "taskAgent", agentText, reset);
        seedEditor(editors.taskRank, "taskRank", rankText, reset);
        seedEditor(editors.taskModel, "taskModel", modelText, reset);
        seedDraft("taskTier", tierDraft, reset);
        seedDraft("taskVerify", verifyDraft, reset);
    }

    function clearTaskFields() {
        editors.taskName.SetText("");
        seeded.taskName = "";
        editors.taskAgent.SetText("");
        seeded.taskAgent = "";
        editors.taskRank.SetText("");
        seeded.taskRank = "";
        editors.taskModel.SetText("");
        seeded.taskModel = "";
        drafts.taskTier = "";
        seeded.taskTier = "";
        drafts.taskVerify = "";
        seeded.taskVerify = "";
    }

    function clearChoiceFields() {
        editors.presetName.SetText("");
        seeded.presetName = "";
        editors.choiceAgent.SetText("");
        seeded.choiceAgent = "";
        editors.choiceModel.SetText("");
        seeded.choiceModel = "";
        drafts.choiceTier = "";
        seeded.choiceTier = "";
    }

    function resetSetupDrafts() {
        setupGeneration += 1;
        seeding = true;
        for (const tier of state.TIERS) {
            const key = setupEditorKey(tier);
            editors[key].SetText("");
            seeded[key] = "";
        }
        seeding = false;
        setup = { phase: "idle" };
        setupLoaded = false;
    }

    function seedEditors(nextSnapshot, directory, forceSeed) {
        const directoryChanged = seededDirectory !== null && seededDirectory !== directory;
        if (directoryChanged) {
            resetSetupDrafts();
        }
        seeding = true;
        const initial = forceSeed === true || !seededOnce || directoryChanged;
        const sectionReset = (value) => initial || forceSeed === value;

        const tierReset = sectionReset("tiers");
        for (const tier of state.TIERS) {
            const next = state.initialTierValue(nextSnapshot, tier);
            seedEditor(editors[tier], tier, next, tierReset);
        }

        const agents = sortedAgents(nextSnapshot);
        const agentReset = sectionReset("agents");
        const previousAgent = selectedAgentId;
        if (selectedAgentId === "" || !agents.some((agent) => agent.id === selectedAgentId)) {
            selectedAgentId = agents.length > 0 ? agents[0].id : "";
        }
        const agentTargetChanged = selectedAgentId !== previousAgent;
        const agent = agents.find((entry) => entry.id === selectedAgentId) || null;
        const agentModelsText = agent ? agent.models.join(", ") : "";
        const agentSelection = agent && state.isValidSelectionMode(agent.selection) ? agent.selection : "";
        const agentFieldsReset = agentReset || agentTargetChanged;
        seedEditor(editors.agentModels, "agentModels", agentModelsText, agentFieldsReset);
        seedDraft("agentSelection", agentSelection, agentFieldsReset);

        const presets = nextSnapshot.presets;
        const presetNames = presets.map((preset) => preset.name);
        const presetReset = sectionReset("presets");
        let presetTargetChanged = false;
        if (
            drafts.presetTarget === "" ||
            (drafts.presetTarget !== NEW_PRESET && !presetNames.includes(drafts.presetTarget))
        ) {
            const nextTarget = presetNames.length > 0 ? presetNames[0] : NEW_PRESET;
            if (drafts.presetTarget !== nextTarget) {
                drafts.presetTarget = nextTarget;
                presetTargetChanged = true;
            }
        }
        const choiceReset = presetReset || presetTargetChanged;
        clearEditor(editors.presetName, "presetName", choiceReset);
        clearEditor(editors.choiceAgent, "choiceAgent", choiceReset);
        clearEditor(editors.choiceModel, "choiceModel", choiceReset);
        clearDraft("choiceTier", choiceReset);

        const council = nextSnapshot.council;
        const councilModelsText = council ? council.models.join(", ") : "";
        const councilSynthesizer = council ? council.synthesizer || "" : "";
        const councilReset = sectionReset("council");
        seedEditor(editors.councilModels, "councilModels", councilModelsText, councilReset);
        seedEditor(editors.councilSynthesizer, "councilSynthesizer", councilSynthesizer, councilReset);

        const fallbackReset = sectionReset("fallback");
        seedEditor(editors.fallbackRefs, "fallbackRefs", nextSnapshot.fallback.join(", "), fallbackReset);

        const tasks = nextSnapshot.tasks;
        const taskNames = tasks.map((task) => task.name);
        const taskReset = sectionReset("tasks");
        let taskTargetChanged = false;
        if (
            drafts.taskTarget === "" ||
            (drafts.taskTarget !== NEW_TASK && !taskNames.includes(drafts.taskTarget))
        ) {
            const nextTarget = taskNames.length > 0 ? taskNames[0] : NEW_TASK;
            if (drafts.taskTarget !== nextTarget) {
                drafts.taskTarget = nextTarget;
                taskTargetChanged = true;
            }
        }
        const taskFieldsReset = taskReset || taskTargetChanged;
        if (drafts.taskTarget === NEW_TASK) {
            clearEditor(editors.taskName, "taskName", taskFieldsReset);
            clearEditor(editors.taskAgent, "taskAgent", taskFieldsReset);
            clearEditor(editors.taskRank, "taskRank", taskFieldsReset);
            clearEditor(editors.taskModel, "taskModel", taskFieldsReset);
            clearDraft("taskTier", taskFieldsReset);
            clearDraft("taskVerify", taskFieldsReset);
        } else {
            loadTaskFields(nextSnapshot, drafts.taskTarget, taskFieldsReset);
        }

        const scheduler = nextSnapshot.scheduler;
        const schedulerReset = sectionReset("scheduler");
        const schedulerNumberText = (value) =>
            typeof value === "number" && Number.isFinite(value) ? String(value) : "";
        seedEditor(
            editors.schedMaxConcurrent,
            "schedMaxConcurrent",
            schedulerNumberText(scheduler.max_concurrent),
            schedulerReset
        );
        seedEditor(
            editors.schedMaxPerProvider,
            "schedMaxPerProvider",
            schedulerNumberText(scheduler.max_per_provider),
            schedulerReset
        );
        seedEditor(
            editors.schedTimeout,
            "schedTimeout",
            schedulerNumberText(scheduler.task_timeout_minutes),
            schedulerReset
        );
        seedEditor(
            editors.schedMaxAttempts,
            "schedMaxAttempts",
            schedulerNumberText(scheduler.max_attempts),
            schedulerReset
        );
        seedEditor(
            editors.schedMaxParallelVerifications,
            "schedMaxParallelVerifications",
            schedulerNumberText(scheduler.max_parallel_verifications),
            schedulerReset
        );
        seedEditor(
            editors.schedWorkspaceRoot,
            "schedWorkspaceRoot",
            scheduler.workspace_root || "",
            schedulerReset
        );
        seedEditor(
            editors.schedWorkspaceTtl,
            "schedWorkspaceTtl",
            schedulerNumberText(scheduler.workspace_ttl_minutes),
            schedulerReset
        );
        seedEditor(
            editors.schedWorkspaceSetup,
            "schedWorkspaceSetup",
            scheduler.workspace_setup.join("\n"),
            schedulerReset
        );
        seedEditor(
            editors.schedMaxCost,
            "schedMaxCost",
            schedulerNumberText(scheduler.max_cost_per_task),
            schedulerReset
        );
        seedEditor(
            editors.schedMaxTokens,
            "schedMaxTokens",
            schedulerNumberText(scheduler.max_tokens_per_task),
            schedulerReset
        );
        const schedulerVerification = state.isValidVerification(scheduler.verification)
            ? scheduler.verification
            : "";
        seedDraft("schedulerVerification", schedulerVerification, schedulerReset);
        const schedulerIsolation = state.isValidIsolation(scheduler.isolation) ? scheduler.isolation : "";
        seedDraft("schedulerIsolation", schedulerIsolation, schedulerReset);
        seedDraft(
            "schedulerAllowParallelWithoutPaths",
            scheduler.allow_parallel_without_paths === true,
            schedulerReset
        );
        seedDraft(
            "schedulerKeepFailedWorkspaces",
            scheduler.keep_failed_workspaces === true,
            schedulerReset
        );

        seededDirectory = directory;
        seededOnce = true;
        seeding = false;
    }

    function loadState(forceSeed) {
        if (!Server.IsLive()) {
            loadGeneration += 1;
            loading = false;
            error = "offline";
            snapshot = null;
            loadedDirectory = null;
            picker = null;
            changed.Fire();
            return;
        }
        const directory = currentDirectory();
        const generation = ++loadGeneration;
        loading = true;
        error = null;
        changed.Fire();
        task.spawn(async () => {
            let res = null;
            try {
                res = await Server.RequestAsync("GET", orchestrationPath(directory), null, { timeout: 15 });
            } catch (err) {
                res = null;
            }
            if (generation !== loadGeneration) {
                return;
            }
            loading = false;
            if (!res || !res.ok) {
                error = res && res.status === 0 ? "offline" : "request";
                if (snapshot === null || loadedDirectory !== directory) {
                    picker = null;
                }
                changed.Fire();
                return;
            }
            const next = state.parseResponse(res);
            if (next === null) {
                error = "invalid";
                changed.Fire();
                return;
            }
            snapshot = next;
            loadedDirectory = directory;
            error = null;
            setupGeneration += 1;
            setup = { phase: "idle" };
            setupLoaded = false;
            seedEditors(next, directory, forceSeed === true ? true : forceSeed || false);
            changed.Fire();
        });
    }

    function ensureLoaded() {
        if (loading || loadScheduled) {
            return;
        }
        const directory = currentDirectory();
        const needsInitial = snapshot === null && error === null;
        const needsDirectory = snapshot !== null && loadedDirectory !== directory;
        if (!needsInitial && !needsDirectory) {
            return;
        }
        loadScheduled = true;
        task.delay(0, () => {
            loadScheduled = false;
            if (snapshot === null && error === null && !loading) {
                loadState(false);
            } else if (snapshot !== null && loadedDirectory !== currentDirectory() && !loading) {
                loadState(false);
            }
        });
    }

    function setupKey() {
        return state.TIERS.map((tier) => editors[setupEditorKey(tier)].Text().trim()).join("\u0001");
    }

    function currentSetupValues() {
        const values = {};
        for (const tier of state.TIERS) {
            values[tier] = editors[setupEditorKey(tier)].Text();
        }
        return values;
    }

    function currentTierValues() {
        const values = {};
        for (const tier of state.TIERS) {
            values[tier] = editors[tier].Text();
        }
        return values;
    }

    function choiceInput() {
        return {
            isNew: drafts.presetTarget === NEW_PRESET,
            target: drafts.presetTarget,
            name: editors.presetName.Text(),
            agent: editors.choiceAgent.Text(),
            model: editors.choiceModel.Text(),
            tier: drafts.choiceTier,
        };
    }

    function taskInput() {
        return {
            isNew: drafts.taskTarget === NEW_TASK,
            target: drafts.taskTarget,
            name: editors.taskName.Text(),
            agent: editors.taskAgent.Text(),
            rank: editors.taskRank.Text(),
            model: editors.taskModel.Text(),
            tier: drafts.taskTier,
            verify: drafts.taskVerify,
        };
    }

    function schedulerInput() {
        return {
            maxConcurrent: editors.schedMaxConcurrent.Text(),
            maxPerProvider: editors.schedMaxPerProvider.Text(),
            timeout: editors.schedTimeout.Text(),
            maxAttempts: editors.schedMaxAttempts.Text(),
            verification: drafts.schedulerVerification,
            maxParallelVerifications: editors.schedMaxParallelVerifications.Text(),
            allowParallelWithoutPaths: drafts.schedulerAllowParallelWithoutPaths,
            isolation: drafts.schedulerIsolation,
            workspaceRoot: editors.schedWorkspaceRoot.Text(),
            workspaceTtl: editors.schedWorkspaceTtl.Text(),
            workspaceSetup: editors.schedWorkspaceSetup.Text(),
            keepFailedWorkspaces: drafts.schedulerKeepFailedWorkspaces,
            maxCost: editors.schedMaxCost.Text(),
            maxTokens: editors.schedMaxTokens.Text(),
        };
    }

    function firstError(errors, fallback) {
        for (const key of Object.keys(errors)) {
            if (errors[key]) {
                return errors[key];
            }
        }
        return fallback || "apply.failed";
    }

    function validations() {
        const snap = snapshot;
        const presetNames = snap ? snap.presets.map((preset) => preset.name) : [];
        const taskNames = snap ? snap.tasks.map((task) => task.name) : [];
        return {
            tiers: state.validateTiers(currentTierValues()),
            agent: state.validateAgent(editors.agentModels.Text(), drafts.agentSelection),
            presets: state.validateChoice(choiceInput(), presetNames),
            council: state.validateCouncil(editors.councilModels.Text(), editors.councilSynthesizer.Text()),
            fallback: state.validateFallback(editors.fallbackRefs.Text()),
            task: state.validateTask(taskInput(), taskNames),
            scheduler: state.validateScheduler(schedulerInput()),
            setup: state.validateTiers(currentSetupValues()),
        };
    }

    function formDirty() {
        const tiers = state.TIERS.some((tier) => editors[tier].Text() !== (seeded[tier] || ""));
        const agent =
            editors.agentModels.Text() !== (seeded.agentModels || "") ||
            drafts.agentSelection !== (seeded.agentSelection || "");
        const presetNew = drafts.presetTarget === NEW_PRESET;
        const choice =
            (presetNew && editors.presetName.Text() !== (seeded.presetName || "")) ||
            editors.choiceAgent.Text() !== (seeded.choiceAgent || "") ||
            editors.choiceModel.Text() !== (seeded.choiceModel || "") ||
            drafts.choiceTier !== (seeded.choiceTier || "");
        const council =
            editors.councilModels.Text() !== (seeded.councilModels || "") ||
            editors.councilSynthesizer.Text() !== (seeded.councilSynthesizer || "");
        const fallback = editors.fallbackRefs.Text() !== (seeded.fallbackRefs || "");
        const taskNew = drafts.taskTarget === NEW_TASK;
        const task =
            (taskNew && editors.taskName.Text() !== (seeded.taskName || "")) ||
            editors.taskAgent.Text() !== (seeded.taskAgent || "") ||
            editors.taskRank.Text() !== (seeded.taskRank || "") ||
            editors.taskModel.Text() !== (seeded.taskModel || "") ||
            drafts.taskTier !== (seeded.taskTier || "") ||
            drafts.taskVerify !== (seeded.taskVerify || "");
        const setupDirty = state.TIERS.some(
            (tier) => editors[setupEditorKey(tier)].Text() !== (seeded[setupEditorKey(tier)] || "")
        );
        const scheduler =
            editors.schedMaxConcurrent.Text() !== (seeded.schedMaxConcurrent || "") ||
            editors.schedMaxPerProvider.Text() !== (seeded.schedMaxPerProvider || "") ||
            editors.schedTimeout.Text() !== (seeded.schedTimeout || "") ||
            editors.schedMaxAttempts.Text() !== (seeded.schedMaxAttempts || "") ||
            editors.schedMaxParallelVerifications.Text() !== (seeded.schedMaxParallelVerifications || "") ||
            editors.schedWorkspaceRoot.Text() !== (seeded.schedWorkspaceRoot || "") ||
            editors.schedWorkspaceTtl.Text() !== (seeded.schedWorkspaceTtl || "") ||
            editors.schedWorkspaceSetup.Text() !== (seeded.schedWorkspaceSetup || "") ||
            editors.schedMaxCost.Text() !== (seeded.schedMaxCost || "") ||
            editors.schedMaxTokens.Text() !== (seeded.schedMaxTokens || "") ||
            drafts.schedulerVerification !== (seeded.schedulerVerification || "") ||
            drafts.schedulerIsolation !== (seeded.schedulerIsolation || "") ||
            drafts.schedulerAllowParallelWithoutPaths !== (seeded.schedulerAllowParallelWithoutPaths === true) ||
            drafts.schedulerKeepFailedWorkspaces !== (seeded.schedulerKeepFailedWorkspaces === true);
        return { tiers, agent, choice, council, fallback, task, scheduler, setup: setupDirty };
    }

    function isStale() {
        return snapshot !== null && (error !== null || loadedDirectory !== currentDirectory());
    }

    function canEdit() {
        return (
            Server.IsLive() &&
            Server.CanWrite() &&
            !applying &&
            !loading &&
            snapshot !== null &&
            error === null &&
            loadedDirectory === currentDirectory()
        );
    }

    function submitPatch(target, build, options) {
        if (applying) {
            return;
        }
        const opts = options || {};
        status = null;
        if (!Server.IsLive() || !Server.CanWrite()) {
            status = { target, state: "offline", key: "apply.offline" };
            changed.Fire();
            return;
        }
        if (snapshot === null || error !== null || loadedDirectory !== currentDirectory() || loading) {
            status = { target, state: "stale", key: "apply.stale" };
            changed.Fire();
            return;
        }
        const result = build();
        if (!result || result.ok !== true) {
            status = {
                target,
                state: "invalid",
                key: result && typeof result.key === "string" ? result.key : "apply.failed",
            };
            changed.Fire();
            return;
        }
        const directory = currentDirectory();
        applying = true;
        applyingTarget = target;
        changed.Fire();
        task.spawn(async () => {
            let res = null;
            try {
                res = await Server.RequestAsync("PATCH", configPath(directory), result.patch, { timeout: 15 });
            } catch (err) {
                res = null;
            }
            applying = false;
            applyingTarget = null;
            if (res && res.ok) {
                if (opts.onSuccess) {
                    opts.onSuccess();
                }
                status = { target, state: "success", key: result.successKey || "apply.success" };
                Toast.Success(I18n.T("title"), I18n.T(status.key));
                changed.Fire();
                loadState(opts.reload === undefined ? target : opts.reload);
                return;
            }
            status = { target, state: "failed", key: "apply.failed" };
            changed.Fire();
        });
    }

    function applyTiers() {
        submitPatch("tiers", () => {
            const validation = state.validateTiers(currentTierValues());
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            const tiers = {};
            for (const tier of state.TIERS) {
                const value = editors[tier].Text().trim();
                tiers[tier] = value === "" ? null : value;
            }
            return { ok: true, patch: { orchestration: { tiers } }, successKey: "apply.success" };
        });
    }

    function applyAgent() {
        submitPatch("agents", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const agent = sortedAgents(snap).find((entry) => entry.id === selectedAgentId);
            if (!agent) {
                return { ok: false, key: "agents.error.select" };
            }
            const validation = state.validateAgent(editors.agentModels.Text(), drafts.agentSelection);
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            const models = validation.refs.length > 0 ? validation.refs : null;
            const selection = validation.selection === "" ? null : validation.selection;
            return {
                ok: true,
                patch: { agents: { [agent.id]: { models, selection } } },
                successKey: "apply.success",
            };
        });
    }

    function applyChoice() {
        submitPatch("presets", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const validation = state.validateChoice(
                choiceInput(),
                snap.presets.map((preset) => preset.name)
            );
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            const model = validation.model === "" ? null : validation.model;
            const tier = validation.tier === "" ? null : validation.tier;
            return {
                ok: true,
                patch: {
                    presets: {
                        [validation.target]: {
                            [validation.agent]: { model, tier },
                        },
                    },
                },
                successKey: "apply.success",
            };
        });
    }

    function submitRemoveChoice(presetName, agentId) {
        submitPatch("presets", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const preset = snap.presets.find((entry) => entry.name === presetName);
            if (!preset) {
                return { ok: false, key: "presets.error.invalidName" };
            }
            if (!preset.choices.some((choice) => choice.agent === agentId)) {
                return { ok: false, key: "presets.error.invalidAgent" };
            }
            return {
                ok: true,
                patch: { presets: { [presetName]: { [agentId]: null } } },
                successKey: "apply.success",
            };
        });
    }

    function removeChoice(presetName, agentId) {
        if (!canEdit()) {
            return;
        }
        task.spawn(async () => {
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("confirm.removeChoice.title", { preset: presetName, agent: agentId }),
                body: I18n.T("confirm.removeChoice.body"),
                confirmLabel: I18n.T("confirm.removeChoice.confirm"),
                cancelLabel: I18n.T("common.cancel"),
                destructive: true,
            });
            if (confirmed) {
                submitRemoveChoice(presetName, agentId);
            }
        });
    }

    function submitRemovePreset(presetName) {
        submitPatch("presets", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            if (!snap.presets.some((preset) => preset.name === presetName)) {
                return { ok: false, key: "presets.error.invalidName" };
            }
            const patch = { presets: { [presetName]: null } };
            if (snap.activePreset === presetName) {
                patch.preset = null;
            }
            return { ok: true, patch, successKey: "apply.success" };
        });
    }

    function removePreset(presetName) {
        if (!canEdit()) {
            return;
        }
        task.spawn(async () => {
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("confirm.removePreset.title", { name: presetName }),
                body: I18n.T("confirm.removePreset.body"),
                confirmLabel: I18n.T("confirm.removePreset.confirm"),
                cancelLabel: I18n.T("common.cancel"),
                destructive: true,
            });
            if (confirmed) {
                submitRemovePreset(presetName);
            }
        });
    }

    function activatePreset(presetName) {
        submitPatch("presets", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            if (!snap.presets.some((preset) => preset.name === presetName)) {
                return { ok: false, key: "presets.error.invalidName" };
            }
            return { ok: true, patch: { preset: presetName }, successKey: "apply.success" };
        });
    }

    function clearActivePreset() {
        submitPatch("presets", () => ({ ok: true, patch: { preset: null }, successKey: "apply.success" }));
    }

    function applyCouncil() {
        submitPatch("council", () => {
            const validation = state.validateCouncil(
                editors.councilModels.Text(),
                editors.councilSynthesizer.Text()
            );
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            if (validation.refs.length === 0 && validation.synthesizer === null) {
                return { ok: true, patch: { council: null }, successKey: "apply.success" };
            }
            // `Config.Patch` merges council field by field: a null field deletes it from the
            // document, a value replaces it. An empty model list would be written literally
            // (`"models": []`), so an empty field deletes `models` instead, matching how an
            // empty synthesizer and the fallback chain already clear their fields.
            const models = validation.refs.length > 0 ? validation.refs : null;
            return {
                ok: true,
                patch: { council: { models, synthesizer: validation.synthesizer } },
                successKey: "apply.success",
            };
        });
    }

    function submitClearCouncil() {
        submitPatch("council", () => ({ ok: true, patch: { council: null }, successKey: "apply.success" }));
    }

    function clearCouncil() {
        if (!canEdit()) {
            return;
        }
        task.spawn(async () => {
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("confirm.clearCouncil.title"),
                body: I18n.T("confirm.clearCouncil.body"),
                confirmLabel: I18n.T("confirm.clearCouncil.confirm"),
                cancelLabel: I18n.T("common.cancel"),
                destructive: true,
            });
            if (confirmed) {
                submitClearCouncil();
            }
        });
    }

    function applyFallback() {
        submitPatch("fallback", () => {
            const validation = state.validateFallback(editors.fallbackRefs.Text());
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            if (validation.refs.length === 0) {
                return { ok: true, patch: { fallback: null }, successKey: "apply.success" };
            }
            return { ok: true, patch: { fallback: validation.refs }, successKey: "apply.success" };
        });
    }

    function applyTask() {
        submitPatch("tasks", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const validation = state.validateTask(
                taskInput(),
                snap.tasks.map((task) => task.name)
            );
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            const hasFields = [validation.agent, validation.tier, validation.rank, validation.model, validation.verify].some(
                (value) => value !== null
            );
            if (!hasFields) {
                return {
                    ok: true,
                    patch: { orchestration: { tasks: { [validation.target]: null } } },
                    successKey: "apply.success",
                };
            }
            return {
                ok: true,
                patch: {
                    orchestration: {
                        tasks: {
                            [validation.target]: {
                                agent: validation.agent,
                                tier: validation.tier,
                                rank: validation.rank,
                                model: validation.model,
                                verify: validation.verify,
                            },
                        },
                    },
                },
                successKey: "apply.success",
            };
        });
    }

    function applyScheduler() {
        submitPatch("scheduler", () => {
            const validation = state.validateScheduler(schedulerInput());
            if (!validation.valid) {
                return { ok: false, key: firstError(validation.errors) };
            }
            const values = validation.values;
            const patch = {};
            const textFields = [
                ["max_concurrent", "schedMaxConcurrent"],
                ["max_per_provider", "schedMaxPerProvider"],
                ["task_timeout_minutes", "schedTimeout"],
                ["max_attempts", "schedMaxAttempts"],
                ["max_parallel_verifications", "schedMaxParallelVerifications"],
                ["workspace_root", "schedWorkspaceRoot"],
                ["workspace_ttl_minutes", "schedWorkspaceTtl"],
                ["workspace_setup", "schedWorkspaceSetup"],
                ["max_cost_per_task", "schedMaxCost"],
                ["max_tokens_per_task", "schedMaxTokens"],
            ];
            for (const [configKey, editorKey] of textFields) {
                if (editors[editorKey].Text() !== (seeded[editorKey] || "")) {
                    patch[configKey] = values[configKey];
                }
            }
            if (drafts.schedulerVerification !== (seeded.schedulerVerification || "")) {
                patch.verification = values.verification;
            }
            if (drafts.schedulerIsolation !== (seeded.schedulerIsolation || "")) {
                patch.isolation = values.isolation;
            }
            if (
                drafts.schedulerAllowParallelWithoutPaths !==
                (seeded.schedulerAllowParallelWithoutPaths === true)
            ) {
                patch.allow_parallel_without_paths = values.allow_parallel_without_paths;
            }
            if (drafts.schedulerKeepFailedWorkspaces !== (seeded.schedulerKeepFailedWorkspaces === true)) {
                patch.keep_failed_workspaces = values.keep_failed_workspaces;
            }
            if (Object.keys(patch).length === 0) {
                return { ok: false, key: "apply.failed" };
            }
            return {
                ok: true,
                patch: { orchestration: { scheduler: patch } },
                successKey: "apply.success",
            };
        });
    }

    function submitRemoveTask() {
        submitPatch("tasks", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const target = drafts.taskTarget;
            if (target === "" || target === NEW_TASK || !snap.tasks.some((task) => task.name === target)) {
                return { ok: false, key: "tasks.error.invalidName" };
            }
            return {
                ok: true,
                patch: { orchestration: { tasks: { [target]: null } } },
                successKey: "apply.success",
            };
        });
    }

    function removeTask() {
        if (!canEdit()) {
            return;
        }
        const target = drafts.taskTarget;
        if (target === "" || target === NEW_TASK) {
            return;
        }
        task.spawn(async () => {
            const confirmed = await Dialog.ConfirmAsync({
                title: I18n.T("confirm.removeTask.title", { name: target }),
                body: I18n.T("confirm.removeTask.body"),
                confirmLabel: I18n.T("confirm.removeTask.confirm"),
                cancelLabel: I18n.T("common.cancel"),
                destructive: true,
            });
            if (confirmed) {
                submitRemoveTask();
            }
        });
    }

    function selectAgent(id) {
        const snap = snapshot;
        if (!snap || typeof id !== "string" || applying) {
            return;
        }
        const agent = sortedAgents(snap).find((entry) => entry.id === id);
        if (!agent) {
            return;
        }
        selectedAgentId = agent.id;
        const modelsText = agent.models.join(", ");
        editors.agentModels.SetText(modelsText);
        seeded.agentModels = modelsText;
        const selection = state.isValidSelectionMode(agent.selection) ? agent.selection : "";
        drafts.agentSelection = selection;
        seeded.agentSelection = selection;
        changed.Fire();
    }

    function selectAgentSelection(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidSelectionMode(value)) {
            return;
        }
        drafts.agentSelection = value;
        changed.Fire();
    }

    function selectPresetTarget(value) {
        const snap = snapshot;
        if (!snap || typeof value !== "string" || applying) {
            return;
        }
        if (value !== NEW_PRESET && !snap.presets.some((preset) => preset.name === value)) {
            return;
        }
        drafts.presetTarget = value;
        clearChoiceFields();
        changed.Fire();
    }

    function selectChoiceTier(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidTier(value)) {
            return;
        }
        drafts.choiceTier = value;
        changed.Fire();
    }

    function editChoice(presetName, agentId) {
        const snap = snapshot;
        if (!snap || applying) {
            return;
        }
        const preset = snap.presets.find((entry) => entry.name === presetName);
        const choice = preset ? preset.choices.find((entry) => entry.agent === agentId) : null;
        if (!preset || !choice) {
            return;
        }
        drafts.presetTarget = preset.name;
        editors.presetName.SetText("");
        seeded.presetName = "";
        editors.choiceAgent.SetText(choice.agent);
        seeded.choiceAgent = choice.agent;
        const model = choice.model || "";
        editors.choiceModel.SetText(model);
        seeded.choiceModel = model;
        const tier = state.isValidTier(choice.tier) ? choice.tier : "";
        drafts.choiceTier = tier;
        seeded.choiceTier = tier;
        changed.Fire();
    }

    function selectTaskTarget(value) {
        const snap = snapshot;
        if (!snap || typeof value !== "string" || applying) {
            return;
        }
        if (value !== NEW_TASK && !snap.tasks.some((task) => task.name === value)) {
            return;
        }
        drafts.taskTarget = value;
        if (value === NEW_TASK) {
            clearTaskFields();
        } else {
            loadTaskFields(snap, value, true);
        }
        changed.Fire();
    }

    function selectTaskTier(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidTier(value)) {
            return;
        }
        drafts.taskTier = value;
        changed.Fire();
    }

    function selectTaskVerify(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidVerification(value)) {
            return;
        }
        drafts.taskVerify = value;
        changed.Fire();
    }

    function selectSchedulerVerification(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidVerification(value)) {
            return;
        }
        drafts.schedulerVerification = value;
        changed.Fire();
    }

    function selectSchedulerIsolation(value) {
        if (typeof value !== "string" || applying) {
            return;
        }
        if (value !== "" && !state.isValidIsolation(value)) {
            return;
        }
        drafts.schedulerIsolation = value;
        changed.Fire();
    }

    function setSchedulerBoolean(key, value) {
        if (applying || typeof value !== "boolean") {
            return;
        }
        drafts[key] = value;
        changed.Fire();
    }

    function selectSection(value) {
        if (typeof value !== "string" || !SECTIONS.includes(value)) {
            return;
        }
        section = value;
        picker = null;
        changed.Fire();
        if (section === "setup") {
            ensureSetupLoaded();
        }
    }

    function openPicker(target) {
        if (!canEdit() || !targetEditor(target)) {
            return;
        }
        picker = { target, multi: isMultiTarget(target) };
        editors.modelSearch.SetText("");
        changed.Fire();
        editors.modelSearch.Focus();
    }

    function closePicker() {
        picker = null;
        changed.Fire();
    }

    function pickModel(ref) {
        if (!picker || typeof ref !== "string" || ref.length === 0 || !canEdit()) {
            return;
        }
        const editor = targetEditor(picker.target);
        if (!editor) {
            return;
        }
        if (picker.multi) {
            const refs = state.parseRefList(editor.Text());
            const index = refs.indexOf(ref);
            if (index >= 0) {
                refs.splice(index, 1);
            } else {
                refs.push(ref);
            }
            editor.SetText(refs.join(", "));
            changed.Fire();
            return;
        }
        editor.SetText(ref);
        picker = null;
        changed.Fire();
    }

    function clearModel() {
        if (!picker || picker.multi || !canEdit()) {
            return;
        }
        const editor = targetEditor(picker.target);
        if (!editor) {
            return;
        }
        editor.SetText("");
        picker = null;
        changed.Fire();
    }

    function revertTiers() {
        if (!canEdit()) return;
        seeding = true;
        for (const tier of state.TIERS) {
            editors[tier].SetText(seeded[tier] || "");
        }
        seeding = false;
        changed.Fire();
    }

    function revertAgent() {
        if (!canEdit()) return;
        seeding = true;
        editors.agentModels.SetText(seeded.agentModels || "");
        drafts.agentSelection = seeded.agentSelection || "";
        seeding = false;
        changed.Fire();
    }

    function revertChoice() {
        if (!canEdit()) return;
        seeding = true;
        editors.presetName.SetText(seeded.presetName || "");
        editors.choiceAgent.SetText(seeded.choiceAgent || "");
        editors.choiceModel.SetText(seeded.choiceModel || "");
        drafts.choiceTier = seeded.choiceTier || "";
        seeding = false;
        changed.Fire();
    }

    function revertCouncil() {
        if (!canEdit()) return;
        seeding = true;
        editors.councilModels.SetText(seeded.councilModels || "");
        editors.councilSynthesizer.SetText(seeded.councilSynthesizer || "");
        seeding = false;
        changed.Fire();
    }

    function revertFallback() {
        if (!canEdit()) return;
        seeding = true;
        editors.fallbackRefs.SetText(seeded.fallbackRefs || "");
        seeding = false;
        changed.Fire();
    }

    function revertTask() {
        if (!canEdit()) return;
        seeding = true;
        editors.taskName.SetText(seeded.taskName || "");
        editors.taskAgent.SetText(seeded.taskAgent || "");
        editors.taskRank.SetText(seeded.taskRank || "");
        editors.taskModel.SetText(seeded.taskModel || "");
        drafts.taskTier = seeded.taskTier || "";
        drafts.taskVerify = seeded.taskVerify || "";
        seeding = false;
        changed.Fire();
    }

    function revertScheduler() {
        if (!canEdit()) return;
        seeding = true;
        for (const key of SCHEDULER_EDITOR_KEYS) {
            editors[key].SetText(seeded[key] || "");
        }
        drafts.schedulerVerification = seeded.schedulerVerification || "";
        drafts.schedulerIsolation = seeded.schedulerIsolation || "";
        drafts.schedulerAllowParallelWithoutPaths = seeded.schedulerAllowParallelWithoutPaths === true;
        drafts.schedulerKeepFailedWorkspaces = seeded.schedulerKeepFailedWorkspaces === true;
        seeding = false;
        changed.Fire();
    }

    function revertSetup() {
        if (!canEdit()) return;
        seeding = true;
        for (const tier of state.TIERS) {
            const key = setupEditorKey(tier);
            editors[key].SetText(seeded[key] || "");
        }
        seeding = false;
        changed.Fire();
    }

    function requestSetupPlan(purpose) {
        if (!Server.IsLive()) {
            setup = { phase: "error", purpose, error: "offline" };
            changed.Fire();
            return;
        }
        if (snapshot === null || error !== null || loadedDirectory !== currentDirectory()) {
            setup = { phase: "error", purpose, error: "stale" };
            changed.Fire();
            return;
        }
        const directory = currentDirectory();
        const generation = ++setupGeneration;
        const key = setupKey();
        const body = {};
        for (const tier of state.TIERS) {
            const value = editors[setupEditorKey(tier)].Text().trim();
            if (value !== "") {
                body[tier] = value;
            }
        }
        setup = { phase: "loading", purpose };
        changed.Fire();
        task.spawn(async () => {
            let res = null;
            try {
                res = await Server.RequestAsync("POST", orchestrationPlanPath(directory), body, { timeout: 15 });
            } catch (err) {
                res = null;
            }
            if (generation !== setupGeneration) {
                return;
            }
            if (!res || !res.ok) {
                setup = { phase: "error", purpose, error: res && res.status === 0 ? "offline" : "request" };
                changed.Fire();
                return;
            }
            const plan = state.parsePlanResponse(res);
            if (!plan) {
                setup = { phase: "error", purpose, error: "invalid" };
                changed.Fire();
                return;
            }
            if (purpose === "initial") {
                seeding = true;
                for (const tier of state.TIERS) {
                    const entry = plan.tiers.find((item) => item.tier === tier);
                    const next = entry && entry.selection ? entry.selection : "";
                    const editorKey = setupEditorKey(tier);
                    seedEditor(editors[editorKey], editorKey, next, false);
                }
                seeding = false;
                setupLoaded = true;
                setup = { phase: "idle" };
                changed.Fire();
                return;
            }
            setup = { phase: "ready", plan, previewKey: key };
            changed.Fire();
        });
    }

    function ensureSetupLoaded() {
        if (setupScheduled || setupLoaded || setup.phase !== "idle") {
            return;
        }
        if (
            !Server.IsLive() ||
            snapshot === null ||
            loading ||
            error !== null ||
            loadedDirectory !== currentDirectory()
        ) {
            return;
        }
        setupScheduled = true;
        task.delay(0, () => {
            setupScheduled = false;
            if (
                setup.phase === "idle" &&
                snapshot !== null &&
                !loading &&
                error === null &&
                loadedDirectory === currentDirectory()
            ) {
                requestSetupPlan("initial");
            }
        });
    }

    function previewSetup() {
        if (applying || setup.phase === "loading") {
            return;
        }
        const validation = state.validateTiers(currentSetupValues());
        if (!validation.valid) {
            status = { target: "setup", state: "invalid", key: firstError(validation.errors) };
            changed.Fire();
            return;
        }
        if (
            !Server.IsLive() ||
            snapshot === null ||
            error !== null ||
            loadedDirectory !== currentDirectory() ||
            loading
        ) {
            setup = { phase: "error", purpose: "preview", error: Server.IsLive() ? "stale" : "offline" };
            changed.Fire();
            return;
        }
        requestSetupPlan("preview");
    }

    function retrySetup() {
        if (applying) return;
        if (setup.phase === "error" && setup.purpose === "initial") {
            requestSetupPlan("initial");
            return;
        }
        previewSetup();
    }

    function applySetup() {
        if (applying) {
            return;
        }
        const validation = state.validateTiers(currentSetupValues());
        if (!validation.valid) {
            status = { target: "setup", state: "invalid", key: firstError(validation.errors) };
            changed.Fire();
            return;
        }
        if (setup.phase !== "ready") {
            status = { target: "setup", state: "invalid", key: "setup.error.preview" };
            changed.Fire();
            return;
        }
        if (setup.previewKey !== setupKey()) {
            status = { target: "setup", state: "invalid", key: "setup.preview.stale" };
            changed.Fire();
            return;
        }
        if (setup.plan.diagnostics.length > 0) {
            status = { target: "setup", state: "invalid", key: "setup.preview.blocked" };
            changed.Fire();
            return;
        }
        const plan = setup.plan;
        submitPatch(
            "setup",
            () => ({ ok: true, patch: plan.patch, successKey: "setup.applied" }),
            {
                onSuccess: () => {
                    seeding = true;
                    for (const tier of state.TIERS) {
                        const key = setupEditorKey(tier);
                        seeded[key] = editors[key].Text();
                    }
                    seeding = false;
                    setup = { phase: "idle" };
                    setupLoaded = false;
                },
                reload: false,
            }
        );
    }

    function openDialog() {
        Dialog.Open("main");
        loadState(false);
    }

    function dataForView() {
        const validation = validations();
        const dirty = formDirty();
        const setupView = {
            phase: setup.phase,
            purpose: setup.phase === "loading" || setup.phase === "error" ? setup.purpose : null,
            error: setup.phase === "error" ? setup.error : null,
            plan: setup.phase === "ready" ? setup.plan : null,
            previewStale: setup.phase === "ready" ? setup.previewKey !== setupKey() : false,
            blocked: setup.phase === "ready" ? setup.plan.diagnostics.length > 0 : false,
        };
        const pickerEditor = picker ? targetEditor(picker.target) : null;
        const models = picker ? state.modelOptions(Models.List()) : [];
        return {
            snapshot,
            loading,
            error,
            stale: isStale(),
            applying,
            applyingTarget,
            status,
            editors,
            selectedAgent: selectedAgentId,
            agentSelection: drafts.agentSelection,
            presetTarget: drafts.presetTarget,
            choiceTier: drafts.choiceTier,
            taskTarget: drafts.taskTarget,
            taskTier: drafts.taskTier,
            taskVerify: drafts.taskVerify,
            schedulerVerification: drafts.schedulerVerification,
            schedulerIsolation: drafts.schedulerIsolation,
            schedulerAllowParallelWithoutPaths: drafts.schedulerAllowParallelWithoutPaths,
            schedulerKeepFailedWorkspaces: drafts.schedulerKeepFailedWorkspaces,
            canWrite: Server.IsLive() && Server.CanWrite(),
            section,
            picker: picker
                ? {
                      target: picker.target,
                      multi: picker.multi,
                      value: pickerEditor ? pickerEditor.Text() : "",
                  }
                : null,
            models,
            validation,
            dirty,
            setup: setupView,
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}|${Server.CanWrite()}|${Composer.Directory()}|${section}|${
            picker ? picker.target : ""
        }`;
    }

    const actions = {
        onRefresh: () => loadState(false),
        onRetry: () => loadState(false),
        onSelectSection: selectSection,
        onOpenPicker: openPicker,
        onClosePicker: closePicker,
        onPickModel: pickModel,
        onClearModel: clearModel,
        onApply: applyTiers,
        onRevertTiers: revertTiers,
        onSelectAgent: selectAgent,
        onSelectAgentSelection: selectAgentSelection,
        onApplyAgent: applyAgent,
        onRevertAgent: revertAgent,
        onSelectPresetTarget: selectPresetTarget,
        onSelectChoiceTier: selectChoiceTier,
        onEditChoice: editChoice,
        onApplyChoice: applyChoice,
        onRevertChoice: revertChoice,
        onRemoveChoice: removeChoice,
        onRemovePreset: removePreset,
        onActivatePreset: activatePreset,
        onClearActivePreset: clearActivePreset,
        onApplyCouncil: applyCouncil,
        onRevertCouncil: revertCouncil,
        onClearCouncil: clearCouncil,
        onApplyFallback: applyFallback,
        onRevertFallback: revertFallback,
        onSelectTaskTarget: selectTaskTarget,
        onSelectTaskTier: selectTaskTier,
        onSelectTaskVerify: selectTaskVerify,
        onApplyTask: applyTask,
        onRevertTask: revertTask,
        onRemoveTask: removeTask,
        onSelectSchedulerVerification: selectSchedulerVerification,
        onSelectSchedulerIsolation: selectSchedulerIsolation,
        onToggleSchedulerAllowParallelWithoutPaths: (checked) =>
            setSchedulerBoolean("schedulerAllowParallelWithoutPaths", checked),
        onToggleSchedulerKeepFailedWorkspaces: (checked) =>
            setSchedulerBoolean("schedulerKeepFailedWorkspaces", checked),
        onApplyScheduler: applyScheduler,
        onRevertScheduler: revertScheduler,
        onSetupPreview: previewSetup,
        onSetupRetry: retrySetup,
        onSetupApply: applySetup,
        onRevertSetup: revertSetup,
    };

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) => {
            ensureLoaded();
            if (section === "setup") {
                ensureSetupLoaded();
            }
            return v.Memo("orchestration-dialog", version(), () => getView().dialog(I18n, dataForView(), actions));
        },
    });

    ctx.AddSettingsPage({
        id: "orchestration",
        icon: "orchestration",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "orchestration",
                title: I18n.T("title"),
                description: I18n.T("description"),
                keywords: I18n.T("command.keywords"),
            },
        ],
        render: (v) => {
            ensureLoaded();
            if (section === "setup") {
                ensureSetupLoaded();
            }
            return v.Memo("orchestration-page", version(), () => getView().page(I18n, dataForView(), actions));
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: I18n.T("command.keywords"),
        group: I18n.T("command.category.model"),
        section: "model",
        slash: { name: "orchestration" },
        run: () => {
            openDialog();
        },
    });

    // The desktop slash contract has one name per command; hidden commands provide the TUI hub
    // aliases without adding more rows to the palette.
    for (const alias of ["roster", "router", "model-router"]) {
        ctx.AddCommand({
            id: alias,
            title: I18n.T("command.title"),
            description: I18n.T("command.description"),
            hidden: true,
            slash: { name: alias },
            run: () => {
                openDialog();
            },
        });
    }

    Server.Connected.Connect((connected) => {
        if (snapshot === null && error === null) {
            return;
        }
        if (connected) {
            loadState(false);
            return;
        }
        loadGeneration += 1;
        loading = false;
        error = "offline";
        changed.Fire();
    });
});
