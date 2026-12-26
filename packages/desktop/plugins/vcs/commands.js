// TUI-equivalent version control command builders and commit workflow helpers.
// Commands mirror packages/tui/src/util/vcs.ts and util/commit.ts so the desktop
// plugin runs the same git/jj operations, hook handling, guidance, and warnings.

const commands = {};

commands.COMMIT_USAGE =
    "Usage: /commit [--all] [--amend] [--signoff] [--message <text>] [--push]";

commands.MUTATION_LABELS = Object.freeze({
    describe: "Describe change",
    new: "New change",
    squash: "Squash",
    abandon: "Abandon change",
    bookmark: "Set bookmark",
    fetch: "Fetch",
    push: "Push",
    push_tag: "Push tag",
    track: "Track bookmark",
    untrack: "Untrack bookmark",
    commit: "Commit",
    commit_all: "Commit all",
    pull: "Pull",
    stage: "Stage",
    unstage: "Unstage",
    split: "Split change",
    split_parallel: "Split parallel",
    edit: "Edit change",
});

function tokenize(input) {
    const tokens = [];
    let token = "";
    let quote;
    let escaped = false;
    let active = false;
    for (const character of input) {
        if (escaped) {
            token += character;
            active = true;
            escaped = false;
            continue;
        }
        if (character === "\\" && quote !== "'") {
            escaped = true;
            active = true;
            continue;
        }
        if (quote !== undefined) {
            if (character === quote) quote = undefined;
            else token += character;
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            active = true;
            continue;
        }
        if (/\s/u.test(character)) {
            if (active) {
                tokens.push(token);
                token = "";
                active = false;
            }
            continue;
        }
        token += character;
        active = true;
    }
    if (quote !== undefined) return { error: `Unclosed ${quote} quote.` };
    if (active) tokens.push(token);
    return { tokens };
}

// Parses /commit options exactly like the TUI: --all, --amend, --signoff,
// --message <text> or --message=<text>, and --push.
commands.parseCommitCommand = function (input) {
    const tokenized = tokenize(typeof input === "string" ? input : "");
    if ("error" in tokenized) {
        return { ok: false, message: `${tokenized.error} ${commands.COMMIT_USAGE}` };
    }
    const tokens = tokenized.tokens;
    let all = false;
    let amend = false;
    let signoff = false;
    let push = false;
    let message;
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token === "--all") {
            all = true;
            continue;
        }
        if (token === "--amend") {
            amend = true;
            continue;
        }
        if (token === "--signoff") {
            signoff = true;
            continue;
        }
        if (token === "--push") {
            push = true;
            continue;
        }
        if (token === "--message") {
            const parts = [];
            while (index + 1 < tokens.length && !tokens[index + 1].startsWith("--")) {
                parts.push(tokens[++index]);
            }
            const value = parts.join(" ").trim();
            if (!value) return { ok: false, message: `Option --message requires a value. ${commands.COMMIT_USAGE}` };
            message = value;
            continue;
        }
        if (token.startsWith("--message=")) {
            const value = token.slice("--message=".length).trim();
            if (!value) return { ok: false, message: `Option --message requires a value. ${commands.COMMIT_USAGE}` };
            message = value;
            continue;
        }
        if (token.startsWith("-")) {
            return { ok: false, message: `Unknown /commit option: ${token}. ${commands.COMMIT_USAGE}` };
        }
        return { ok: false, message: `Unexpected /commit argument: ${token}. ${commands.COMMIT_USAGE}` };
    }
    const options = { all, amend, signoff, push };
    if (message !== undefined) options.message = message;
    return { ok: true, options };
};

// Mirrors mutationCommands(kind, action, input, paths, remote) from the TUI.
commands.mutationCommands = function (kind, action, input, paths, remote) {
    const value = typeof input === "string" ? input.trim() : "";
    const fileList = Array.isArray(paths) ? paths.filter((item) => typeof item === "string" && item !== "") : [];
    if (kind === "jj") {
        if (action === "describe") return value ? [{ command: "jj", args: ["describe", "-m", value] }] : [];
        if (action === "new") return [{ command: "jj", args: ["new"] }];
        if (action === "squash") return [{ command: "jj", args: ["squash", "--use-destination-message"] }];
        if (action === "abandon") return [{ command: "jj", args: ["abandon", "@"] }];
        if (action === "bookmark") return value ? [{ command: "jj", args: ["bookmark", "set", value, "-r", "@"] }] : [];
        if (action === "split") {
            return value && fileList.length ? [{ command: "jj", args: ["split", "-m", value, "--", ...fileList] }] : [];
        }
        if (action === "split_parallel") {
            return value && fileList.length
                ? [{ command: "jj", args: ["split", "-p", "-m", value, "--", ...fileList] }]
                : [];
        }
        if (action === "edit") return value ? [{ command: "jj", args: ["edit", value] }] : [];
        if (action === "fetch") {
            const args = ["git", "fetch", ...(remote ? ["--remote", remote] : [])];
            if (value === "tracked") args.push("--tracked");
            else if (value === "bookmarks") args.push("--branch", "*");
            else if (value === "tags") args.push("--tag", "*");
            return [{ command: "jj", args }];
        }
        if (action === "push") {
            return [
                {
                    command: "jj",
                    args: ["git", "push", ...(value ? ["--bookmark", value] : []), ...(remote ? ["--remote", remote] : [])],
                },
            ];
        }
        if (action === "push_tag") {
            return [
                {
                    command: "jj",
                    args: [
                        "git",
                        "push",
                        ...(value ? ["--tag", value] : ["--tag", "*"]),
                        ...(remote ? ["--remote", remote] : []),
                    ],
                },
            ];
        }
        if (action === "track") return value ? [{ command: "jj", args: ["bookmark", "track", value] }] : [];
        if (action === "untrack") return value ? [{ command: "jj", args: ["bookmark", "untrack", value] }] : [];
        return [];
    }
    if (kind === "git") {
        if (action === "commit") return value ? [{ command: "git", args: ["commit", "-m", value] }] : [];
        if (action === "commit_all") {
            return value
                ? [
                      { command: "git", args: ["add", "-A"] },
                      { command: "git", args: ["commit", "-m", value] },
                  ]
                : [];
        }
        if (action === "stage") return fileList.length ? [{ command: "git", args: ["add", "--", ...fileList] }] : [];
        if (action === "unstage") {
            return fileList.length ? [{ command: "git", args: ["restore", "--staged", "--", ...fileList] }] : [];
        }
        if (action === "fetch") {
            return [{ command: "git", args: remote ? ["fetch", "--prune", remote] : ["fetch", "--all", "--prune"] }];
        }
        if (action === "pull") return [{ command: "git", args: ["pull", "--ff-only"] }];
        if (action === "push") {
            return [
                {
                    command: "git",
                    args: [
                        "push",
                        ...(remote ? ["--set-upstream", remote] : []),
                        ...(value ? [value] : []),
                    ],
                },
            ];
        }
        if (action === "push_tag") {
            return [
                {
                    command: "git",
                    args: ["push", ...(remote ? [remote] : []), ...(value && value !== "*" ? [value] : ["--tags"])],
                },
            ];
        }
        return [];
    }
    return [];
};

// Branch/bookmark create, delete, and rename commands (the TUI's branchAction).
commands.branchCommands = function (kind, action, input) {
    const value = input && typeof input === "object" ? input : {};
    const name = typeof value.name === "string" ? value.name.trim() : "";
    const previous = typeof value.previous === "string" ? value.previous.trim() : "";
    const target = typeof value.target === "string" ? value.target.trim() : "";
    if (kind === "git") {
        if (action === "create" && name) {
            return [{ command: "git", args: target ? ["branch", name, target] : ["switch", "-c", name] }];
        }
        if (action === "delete" && previous) return [{ command: "git", args: ["branch", "-d", previous] }];
        if (action === "rename" && previous && name) return [{ command: "git", args: ["branch", "-m", previous, name] }];
        return [];
    }
    if (kind === "jj") {
        if (action === "create" && name) {
            return [{ command: "jj", args: ["bookmark", "set", name, "-r", target || "@"] }];
        }
        if (action === "delete" && previous) return [{ command: "jj", args: ["bookmark", "delete", previous] }];
        if (action === "rename" && previous && name) {
            return [{ command: "jj", args: ["bookmark", "rename", previous, name] }];
        }
        return [];
    }
    return [];
};

commands.moveBookmarkCommands = function (kind, name, target) {
    const bookmark = typeof name === "string" ? name.trim() : "";
    const destination = typeof target === "string" ? target.trim() : "";
    if (kind !== "jj" || !bookmark || !destination) return [];
    return [{ command: "jj", args: ["bookmark", "move", bookmark, "--to", destination] }];
};

// Mirrors commitCommands(kind, options, message) from the TUI. Hooks run
// normally: never add --no-verify.
commands.commitCommands = function (kind, options, message) {
    if (kind !== "git") return [];
    const value = (typeof message === "string" ? message : options && options.message);
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) return [];
    const args = ["commit"];
    if (options && options.amend) args.push("--amend");
    if (options && options.signoff) args.push("--signoff");
    args.push("-m", trimmed);
    const command = { command: "git", args };
    if (options && options.mode === "all") {
        return [{ command: "git", args: ["add", "-A"] }, command];
    }
    return [command];
};

// Localized guidance for jj and unsupported hg commits. With no translator it
// returns the TUI's English copy.
commands.commitGuidance = function (kind, t) {
    const translate = typeof t === "function" ? t : null;
    if (kind === "jj") {
        return {
            kind: "jj",
            title: translate ? translate("guidance.jj.title") : "Use jj to save this change",
            message: translate
                ? translate("guidance.jj.message")
                : "jj records working-copy changes automatically, so there is no git staging area or commit step. Describe the change, start a new change, or set a bookmark instead.",
            commands: ['jj describe -m "<message>"', "jj new", "jj bookmark set <name> -r @"],
        };
    }
    if (kind === "hg") {
        return {
            kind: "hg",
            title: translate ? translate("guidance.hg.title") : "Mercurial commits are unsupported here",
            message: translate
                ? translate("guidance.hg.message")
                : "Mercurial (hg) commits are unsupported in this version control view. Run hg commit in a terminal or open an external tool.",
            commands: ['hg commit -m "<message>"'],
        };
    }
    return undefined;
};

commands.detectHookFailure = function (output) {
    const lines = String(output || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    const index = lines.findIndex(
        (line) =>
            /(?:^|[\/\\.\s_-])(?:pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-push)(?:[\/\\.\s:_-]|$)/i.test(
                line
            ) ||
            /\b(?:husky|hook)\b.*\b(?:fail(?:ed)?|exited|declined|error|aborted)\b/i.test(line) ||
            /\b(?:fail(?:ed)?|exited|declined|aborted)\b.*\b(?:hook|husky)\b/i.test(line)
    );
    if (index === -1) return undefined;
    return lines.slice(index).join("\n");
};

commands.commandFailureOutput = function (error) {
    if (error && typeof error === "object") {
        const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
        const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout.trim() : "";
        const output = [stdout, stderr].filter(Boolean).join("\n");
        if (output) return output;
        if (typeof error.message === "string" && error.message.trim()) return error.message.trim();
    }
    return String(error);
};

const clip = (value, max) => {
    const trimmed = value.trim();
    if (trimmed.length <= max) return trimmed;
    return `${trimmed.slice(0, max)}\n… (truncated)`;
};

commands.COMMIT_PROMPT_MAX_DIFF = 12_000;
commands.COMMIT_PROMPT_MAX_LOG = 2_000;
commands.COMMIT_PROMPT_MAX_AGENTS = 4_000;

commands.buildCommitMessagePrompt = function (input) {
    const data = input || {};
    const sections = [
        "Generate one git commit message for the changes in this repository.",
        [
            "Rules:",
            "- Use conventional commit format: `type(scope): summary`.",
            "- Valid types: feat, fix, docs, chore, refactor, test. The scope is optional; omit it when there is no clear scope.",
            "- The summary must be imperative and specific about the user-visible reason for the change.",
            "- Return only the commit message. Do not include code fences, quotes, or commentary.",
        ].join("\n"),
    ];
    if (typeof data.agents === "string" && data.agents.trim()) {
        sections.push(`Repository instructions (AGENTS.md):\n${clip(data.agents, commands.COMMIT_PROMPT_MAX_AGENTS)}`);
    }
    if (typeof data.log === "string" && data.log.trim()) {
        sections.push(`Recent commits:\n${clip(data.log, commands.COMMIT_PROMPT_MAX_LOG)}`);
    }
    if (typeof data.status === "string" && data.status.trim()) {
        sections.push(`Git status:\n${clip(data.status, commands.COMMIT_PROMPT_MAX_LOG)}`);
    }
    const diff = typeof data.diff === "string" ? data.diff : "";
    sections.push(diff.trim() ? `Diff:\n${clip(diff, commands.COMMIT_PROMPT_MAX_DIFF)}` : "No diff is available.");
    return sections.join("\n\n");
};

commands.cleanCommitMessage = function (text) {
    let value = String(text || "").trim();
    const fenced = value.match(/^```(?:[\w-]+)?\s*\n?([\s\S]*?)\n?\s*```$/);
    if (fenced) value = fenced[1].trim();
    value = value.replace(/^commit message:\s*/i, "").trim();
    if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) &&
        !value.slice(1, -1).includes(value[0])
    ) {
        value = value.slice(1, -1).trim();
    }
    return value
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .join("\n")
        .trim();
};

commands.completionAuditStatus = function (completion) {
    if (!completion) return undefined;
    const runs = Array.isArray(completion.runs) ? completion.runs : [];
    if (runs.some((run) => run.status === "running")) return "running";
    if (runs.some((run) => run.status === "blocked")) return "blocked";
    if (runs.some((run) => run.status === "failed")) return "failed";
    if (runs.length > 0 && runs.every((run) => run.status === "passed")) return "passed";
    return "pending";
};

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Mirrors summarizeCommitOrchestration from packages/tui/src/util/commit.ts so
// desktop /commit shows the same Goal / TaskRun / Scheduler warnings and
// completion suggestion.
commands.summarizeCommitOrchestration = function (input) {
    const source = isObject(input) ? input : {};
    const lines = [];
    const warnings = [];
    const goal = isObject(source.goal) ? source.goal : undefined;
    const run = isObject(source.run) ? source.run : undefined;
    const scheduler = isObject(source.scheduler) ? source.scheduler : undefined;

    if (goal) {
        const reason = goal.reason ? ` · ${goal.reason}` : "";
        lines.push(`Goal: ${goal.status}${reason}`);
        const audit = commands.completionAuditStatus(goal.completion);
        if (goal.completion) {
            const runs = (Array.isArray(goal.completion.runs) ? goal.completion.runs : [])
                .map((item) => `${item.agent}:${item.status}`)
                .join(", ");
            const details = [`round ${goal.completion.rounds}/${goal.completion.maxRounds}`, runs]
                .filter(Boolean)
                .join(" · ");
            lines.push(`Completion audit: ${audit || "pending"}${details ? ` · ${details}` : ""}`);
            if (audit === "running" || audit === "blocked" || audit === "failed") {
                warnings.push(`Completion audit is ${audit}.`);
            }
        } else {
            lines.push("Completion audit: not requested");
        }
        if (goal.status !== "complete") warnings.push(`Goal is ${goal.status}.`);
    }

    if (run) {
        const reason = run.reason ? ` · ${run.reason}` : "";
        lines.push(`TaskRun: ${run.status}${reason}`);
        if (run.status !== "complete") warnings.push(`TaskRun is ${run.status}.`);
    }

    if (scheduler) {
        const tasks = Array.isArray(scheduler.tasks) ? scheduler.tasks : [];
        const done = tasks.filter((task) => task.status === "done").length;
        const active = tasks.filter((task) => task.status === "active").length;
        const pending = tasks.filter((task) => task.status === "pending").length;
        const blocked = tasks.filter((task) => task.status === "blocked").length;
        const schedulerParts = [`${done}/${tasks.length} done`];
        if (active > 0) schedulerParts.push(`${active} active`);
        if (pending > 0) schedulerParts.push(`${pending} pending`);
        if (blocked > 0) schedulerParts.push(`${blocked} blocked`);
        lines.push(`Scheduler: ${schedulerParts.join(" · ")}`);

        const verificationStatuses = tasks.flatMap((task) => (task.verification ? [task.verification.status] : []));
        const verified = (status) => verificationStatuses.filter((value) => value === status).length;
        const verifyParts = [
            `passed ${verified("passed")}`,
            `failed ${verified("failed")}`,
            `pending ${verified("pending")}`,
        ];
        if (verified("skipped") > 0) verifyParts.push(`skipped ${verified("skipped")}`);
        const integration = isObject(scheduler.integration) ? scheduler.integration : undefined;
        const integrationPart = integration ? ` · integration ${integration.status}` : "";
        lines.push(`Verify: ${verifyParts.join(" · ")}${integrationPart}`);

        const integrationSettled = integration && (integration.status === "passed" || integration.status === "skipped");
        const unverified = tasks.filter((task) => {
            if (task.status !== "done") return false;
            if (task.verification && task.verification.status === "passed") return false;
            if (integrationSettled) return false;
            if (integration === undefined && task.verification && task.verification.status === "skipped") return false;
            return true;
        });
        if (unverified.length > 0) {
            warnings.push(
                `${unverified.length} completed task${unverified.length === 1 ? " remains" : "s remain"} unverified.`
            );
        }
        const failed = verified("failed") + (integration && integration.status === "failed" ? 1 : 0);
        if (failed > 0) warnings.push(`Verification failed for ${failed} item${failed === 1 ? "" : "s"}.`);
        if (integration && integration.status === "pending") warnings.push("Integration verification is pending.");
    }

    const goalComplete = goal && goal.status === "complete";
    const runComplete = run && run.status === "complete";
    const completed = Boolean(goalComplete || runComplete);
    const suggestion =
        completed && source.hasChanges
            ? `${goalComplete ? "Goal" : "TaskRun"} complete — Commit changes`
            : undefined;

    const result = {
        lines,
        warnings,
        completed,
        needsConfirmation: warnings.length > 0,
    };
    if (suggestion !== undefined) result.suggestion = suggestion;
    return result;
};

module.exports = commands;
