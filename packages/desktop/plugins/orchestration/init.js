// Desktop orchestration UI for the fork's orchestration hub: the `/orchestration` palette and
// slash command (with hidden slash aliases matching the TUI hub) and the Settings › Orchestration
// page. State comes from `GET /api/experimental/orchestration`; every edit applies a merge-safe
// `Config.Patch` through `PATCH /api/experimental/config`.

const plugin = require("@opencode/plugin");
const state = require("./state");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

const NEW_PRESET = "__new__";
const NEW_TASK = "__new__";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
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
    };

    let snapshot = null;
    let loading = false;
    let error = null; // "offline" | "request" | "invalid" | null
    let loadedDirectory = null;
    let loadGeneration = 0;
    let loadScheduled = false;

    let seededOnce = false;
    let seededDirectory = null;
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
    };
    let selectedAgentId = "";
    const drafts = {
        agentSelection: "",
        presetTarget: "",
        choiceTier: "",
        taskTarget: "",
        taskTier: "",
        taskVerify: "",
    };

    let applying = false;
    let applyingTarget = null;
    let status = null; // { target, state, key }

    ctx.Disposing.Connect(() => {
        loadGeneration += 1;
    });

    function currentDirectory() {
        const directory = Composer.Directory();
        return typeof directory === "string" ? directory : "";
    }

    function orchestrationPath(directory) {
        return `/api/experimental/orchestration?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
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

    function seedEditor(editor, key, next, reset) {
        const previous = seeded[key];
        const untouched = reset || previous === null || editor.Text() === previous;
        if (untouched) {
            editor.SetText(next);
            seeded[key] = next;
        }
    }

    function seedDraft(key, next, reset) {
        const previous = seeded[key];
        const untouched = reset || previous === null || drafts[key] === previous;
        if (untouched) {
            drafts[key] = next;
            seeded[key] = next;
        }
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
        editors.choiceAgent.SetText("");
        seeded.choiceAgent = "";
        editors.choiceModel.SetText("");
        seeded.choiceModel = "";
        drafts.choiceTier = "";
        seeded.choiceTier = "";
    }

    function seedEditors(nextSnapshot, directory, forceSeed) {
        const initial = forceSeed === true || !seededOnce || seededDirectory !== directory;
        const sectionReset = (section) => initial || forceSeed === section;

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

        seededDirectory = directory;
        seededOnce = true;
    }

    function loadState(forceSeed) {
        if (!Server.IsLive()) {
            loadGeneration += 1;
            loading = false;
            error = "offline";
            snapshot = null;
            loadedDirectory = null;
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

    function submitPatch(target, build) {
        if (applying) {
            return;
        }
        status = null;
        if (!Server.IsLive() || !Server.CanWrite()) {
            status = { target, state: "offline", key: "apply.offline" };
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
                status = { target, state: "success", key: result.successKey || "apply.success" };
                Toast.Success(I18n.T("title"), I18n.T(status.key));
                changed.Fire();
                loadState(target);
                return;
            }
            status = { target, state: "failed", key: "apply.failed" };
            changed.Fire();
        });
    }

    function applyTiers() {
        submitPatch("tiers", () => {
            const tiers = {};
            for (const tier of state.TIERS) {
                const value = editors[tier].Text().trim();
                if (value === "") {
                    tiers[tier] = null;
                    continue;
                }
                if (!state.isValidSelection(value)) {
                    return { ok: false, key: "apply.invalid" };
                }
                tiers[tier] = value;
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
            const refs = state.parseRefList(editors.agentModels.Text());
            if (refs.length > state.MAX_CANDIDATE_MODELS) {
                return { ok: false, key: "agents.error.tooMany" };
            }
            for (const ref of refs) {
                if (!state.isValidSelection(ref) || ref.length > state.MAX_MODEL_REF_LENGTH) {
                    return { ok: false, key: "apply.invalid" };
                }
            }
            const selectionValue = drafts.agentSelection;
            if (selectionValue !== "" && !state.isValidSelectionMode(selectionValue)) {
                return { ok: false, key: "agents.error.invalidSelection" };
            }
            const models = refs.length > 0 ? refs : null;
            const selection = selectionValue === "" ? null : selectionValue;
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
            const target =
                drafts.presetTarget === NEW_PRESET ? editors.presetName.Text().trim() : drafts.presetTarget;
            if (target === "") {
                return { ok: false, key: "presets.error.invalidName" };
            }
            if (drafts.presetTarget !== NEW_PRESET && !snap.presets.some((preset) => preset.name === target)) {
                return { ok: false, key: "presets.error.invalidName" };
            }
            const agent = editors.choiceAgent.Text().trim();
            if (agent === "") {
                return { ok: false, key: "presets.error.invalidAgent" };
            }
            const modelValue = editors.choiceModel.Text().trim();
            if (modelValue !== "" && !state.isValidSelection(modelValue)) {
                return { ok: false, key: "apply.invalid" };
            }
            const tierValue = drafts.choiceTier;
            if (tierValue !== "" && !state.isValidTier(tierValue)) {
                return { ok: false, key: "presets.error.invalidTier" };
            }
            const model = modelValue === "" ? null : modelValue;
            const tier = tierValue === "" ? null : tierValue;
            if (model === null && tier === null) {
                return { ok: false, key: "presets.error.emptyChoice" };
            }
            return {
                ok: true,
                patch: { presets: { [target]: { [agent]: { model, tier } } } },
                successKey: "apply.success",
            };
        });
    }

    function removeChoice(presetName, agentId) {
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

    function removePreset(presetName) {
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
            const refs = state.parseRefList(editors.councilModels.Text());
            for (const ref of refs) {
                if (!state.isValidSelection(ref)) {
                    return { ok: false, key: "apply.invalid" };
                }
            }
            const synthesizerText = editors.councilSynthesizer.Text().trim();
            if (synthesizerText !== "" && !state.isValidSelection(synthesizerText)) {
                return { ok: false, key: "apply.invalid" };
            }
            const synthesizer = synthesizerText === "" ? null : synthesizerText;
            if (refs.length === 0 && synthesizer === null) {
                return { ok: true, patch: { council: null }, successKey: "apply.success" };
            }
            // `Config.Patch` merges council field by field: a null field deletes it from the
            // document, a value replaces it. An empty model list would be written literally
            // (`"models": []`), so an empty field deletes `models` instead, matching how an
            // empty synthesizer and the fallback chain already clear their fields.
            const models = refs.length > 0 ? refs : null;
            return {
                ok: true,
                patch: { council: { models, synthesizer } },
                successKey: "apply.success",
            };
        });
    }

    function clearCouncil() {
        submitPatch("council", () => ({ ok: true, patch: { council: null }, successKey: "apply.success" }));
    }

    function applyFallback() {
        submitPatch("fallback", () => {
            const refs = state.parseRefList(editors.fallbackRefs.Text());
            for (const ref of refs) {
                if (!state.isValidSelection(ref)) {
                    return { ok: false, key: "apply.invalid" };
                }
            }
            if (refs.length === 0) {
                return { ok: true, patch: { fallback: null }, successKey: "apply.success" };
            }
            return { ok: true, patch: { fallback: refs }, successKey: "apply.success" };
        });
    }

    function applyTask() {
        submitPatch("tasks", () => {
            const snap = snapshot;
            if (!snap) {
                return { ok: false, key: "apply.failed" };
            }
            const target = drafts.taskTarget === NEW_TASK ? editors.taskName.Text().trim() : drafts.taskTarget;
            if (target === "") {
                return { ok: false, key: "tasks.error.invalidName" };
            }
            if (drafts.taskTarget !== NEW_TASK && !snap.tasks.some((task) => task.name === target)) {
                return { ok: false, key: "tasks.error.invalidName" };
            }
            const agentText = editors.taskAgent.Text().trim();
            const agent = agentText === "" ? null : agentText;
            const tierValue = drafts.taskTier;
            if (tierValue !== "" && !state.isValidTier(tierValue)) {
                return { ok: false, key: "tasks.error.invalidTier" };
            }
            const tier = tierValue === "" ? null : tierValue;
            const rankText = editors.taskRank.Text().trim();
            let rank = null;
            if (rankText !== "") {
                if (!/^\d+$/.test(rankText)) {
                    return { ok: false, key: "tasks.error.rank" };
                }
                const parsed = Number(rankText);
                if (!Number.isSafeInteger(parsed)) {
                    return { ok: false, key: "tasks.error.rank" };
                }
                rank = parsed;
            }
            const modelText = editors.taskModel.Text().trim();
            if (modelText !== "" && !state.isValidSelection(modelText)) {
                return { ok: false, key: "apply.invalid" };
            }
            const model = modelText === "" ? null : modelText;
            const verifyValue = drafts.taskVerify;
            if (verifyValue !== "" && !state.isValidVerification(verifyValue)) {
                return { ok: false, key: "tasks.error.invalidVerify" };
            }
            const verify = verifyValue === "" ? null : verifyValue;
            const hasFields = [agent, tier, rank, model, verify].some((value) => value !== null);
            if (!hasFields) {
                if (drafts.taskTarget === NEW_TASK) {
                    return { ok: false, key: "tasks.error.empty" };
                }
                return {
                    ok: true,
                    patch: { orchestration: { tasks: { [target]: null } } },
                    successKey: "apply.success",
                };
            }
            return {
                ok: true,
                patch: {
                    orchestration: {
                        tasks: {
                            [target]: { agent, tier, rank, model, verify },
                        },
                    },
                },
                successKey: "apply.success",
            };
        });
    }

    function removeTask() {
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

    function selectAgent(id) {
        const snap = snapshot;
        if (!snap || typeof id !== "string") {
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
        if (typeof value !== "string") {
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
        if (!snap || typeof value !== "string") {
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
        if (typeof value !== "string") {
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
        if (!snap) {
            return;
        }
        const preset = snap.presets.find((entry) => entry.name === presetName);
        const choice = preset ? preset.choices.find((entry) => entry.agent === agentId) : null;
        if (!preset || !choice) {
            return;
        }
        drafts.presetTarget = preset.name;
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
        if (!snap || typeof value !== "string") {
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
        if (typeof value !== "string") {
            return;
        }
        if (value !== "" && !state.isValidTier(value)) {
            return;
        }
        drafts.taskTier = value;
        changed.Fire();
    }

    function selectTaskVerify(value) {
        if (typeof value !== "string") {
            return;
        }
        if (value !== "" && !state.isValidVerification(value)) {
            return;
        }
        drafts.taskVerify = value;
        changed.Fire();
    }

    function openDialog() {
        Dialog.Open("main");
        loadState(false);
    }

    function dataForView() {
        return {
            snapshot,
            loading,
            error,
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
            canWrite: Server.IsLive() && Server.CanWrite(),
        };
    }

    function version() {
        return `${changed.Version()}|${I18n.Locale().id}|${Server.IsLive()}|${Server.CanWrite()}`;
    }

    const actions = {
        onRefresh: () => loadState(false),
        onRetry: () => loadState(false),
        onApply: applyTiers,
        onSelectAgent: selectAgent,
        onSelectAgentSelection: selectAgentSelection,
        onApplyAgent: applyAgent,
        onSelectPresetTarget: selectPresetTarget,
        onSelectChoiceTier: selectChoiceTier,
        onEditChoice: editChoice,
        onApplyChoice: applyChoice,
        onRemoveChoice: removeChoice,
        onRemovePreset: removePreset,
        onActivatePreset: activatePreset,
        onClearActivePreset: clearActivePreset,
        onApplyCouncil: applyCouncil,
        onClearCouncil: clearCouncil,
        onApplyFallback: applyFallback,
        onSelectTaskTarget: selectTaskTarget,
        onSelectTaskTier: selectTaskTier,
        onSelectTaskVerify: selectTaskVerify,
        onApplyTask: applyTask,
        onRemoveTask: removeTask,
    };

    ctx.AddDialog({
        id: "main",
        title: I18n.T("title"),
        size: "large",
        layer: "standard",
        radius: 12,
        render: (v) =>
            v.Memo("orchestration-dialog", version(), () => getView().dialog(I18n, dataForView(), actions)),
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
