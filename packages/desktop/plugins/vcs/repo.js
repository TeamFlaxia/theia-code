// Local repository operations for the VCS plugin: runs git/jj/hg through the
// host `Process` capability, builds the Git commit preview, generates a commit
// message through the active session, and executes commit/push commands. The
// commands themselves come from commands.js so behavior matches the TUI.

const state = require("./state");
const commands = require("./commands");

const repo = {};

function parseLines(text) {
    return String(text || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

function joinPath(base, relative) {
    const root = String(base || "").replace(/[\\/]+$/, "");
    const raw = String(relative || "");
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) return raw;
    const child = raw.replace(/^[\\/]+/, "");
    if (!root) return child;
    if (!child) return root;
    const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
    return `${root}${separator}${child}`;
}

repo.joinPath = joinPath;

// `deps` supplies:
//   Process: host ProcessService (RunAsync)
//   exists(path): Promise<boolean> (optional; rebase detection)
//   readFile(path): Promise<string> (optional; AGENTS.md)
//   generate(sessionID, prompt): Promise<string> (optional; commit message model call)
repo.create = function (deps) {
    const Process = deps.Process;
    const exists = typeof deps.exists === "function" ? deps.exists : async () => false;
    const readFile = typeof deps.readFile === "function" ? deps.readFile : async () => "";
    const generate = typeof deps.generate === "function" ? deps.generate : null;

    async function run(command, args, cwd, input, timeout) {
        const spec = {
            program: command,
            args: Array.isArray(args) ? args.slice() : [],
            cwd: cwd || "",
            env: {
                NO_COLOR: "1",
                JJ_PAGER: "cat",
                GIT_TERMINAL_PROMPT: "0",
            },
            timeout: timeout || 60,
        };
        if (input !== undefined) spec.stdin = input;
        let result;
        try {
            result = await Process.RunAsync(spec);
        } catch (error) {
            const wrapped = new Error(commands.commandFailureOutput(error));
            throw wrapped;
        }
        if (!result || !result.ok) {
            const message =
                commands.commandFailureOutput({
                    stdout: result && result.stdout,
                    stderr: result && result.stderr,
                    message: result && result.error,
                }) || (result && result.timedOut ? "Command timed out" : "Command failed");
            const error = new Error(message);
            error.stdout = (result && result.stdout) || "";
            error.stderr = (result && result.stderr) || "";
            throw error;
        }
        return { stdout: (result && result.stdout) || "", stderr: (result && result.stderr) || "" };
    }

    async function runOptional(command, args, cwd, timeout) {
        try {
            return (await run(command, args, cwd, undefined, timeout)).stdout.trim();
        } catch (error) {
            return "";
        }
    }

    async function runOptionalRaw(command, args, cwd, timeout) {
        try {
            return (await run(command, args, cwd, undefined, timeout)).stdout;
        } catch (error) {
            return "";
        }
    }

    async function runAll(list, cwd, timeout) {
        const output = [];
        for (const command of list || []) {
            const result = await run(command.command, command.args, cwd, undefined, timeout);
            const captured = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
            if (captured) output.push(captured);
        }
        return output.join("\n");
    }

    // Detect the repository kind like TUI detectVcs: jj wins over a colocated
    // Git repository, hg comes from the server provider. `allowProcess` is false
    // for remote servers where local filesystem markers are not reachable.
    async function kindOf(info, root, allowProcess) {
        if (!info) return "none";
        if (info.provider === "hg") return "hg";
        if (info.provider === "jj") return "jj";
        if (allowProcess && root) {
            const jjRoot = await runOptional("jj", ["root"], root, 15);
            if (jjRoot) return "jj";
        }
        if (info.provider === "git") return "git";
        return "none";
    }

    async function listRemotes(kind, root) {
        if (!root || (kind !== "git" && kind !== "jj")) return [];
        if (kind === "git") {
            const text = await runOptional("git", ["remote"], root, 15);
            return text
                .split("\n")
                .map((line) => line.trim().split(/\s+/)[0])
                .filter(Boolean);
        }
        const text = await runOptional("jj", ["--no-pager", "--color=never", "git", "remote", "list"], root, 15);
        return text
            .split("\n")
            .map((line) => line.trim().split(/\s+/)[0])
            .filter(Boolean);
    }

    async function listTags(kind, root) {
        if (!root) return [];
        if (kind === "git") {
            const text = await runOptional("git", ["tag", "--list"], root, 15);
            return text
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean);
        }
        if (kind === "jj") {
            const text = await runOptional("jj", ["--no-pager", "--color=never", "tag", "list"], root, 15);
            return text
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean);
        }
        return [];
    }

    async function switchTo(kind, root, ref) {
        const value = typeof ref === "string" ? ref.trim() : "";
        if (!root || !value) return;
        if (kind === "jj") {
            await run("jj", ["edit", value], root);
            return;
        }
        if (kind !== "git") throw new Error("This repository cannot switch refs here.");
        const local = await runOptional("git", ["branch", "--list", value, "--format=%(refname:short)"], root);
        if (local === value) {
            await run("git", ["switch", value], root);
            return;
        }
        const remote = await runOptional("git", ["branch", "--remotes", "--list", value, "--format=%(refname:short)"], root);
        if (remote === value) {
            // TUI's gitSwitchTo prefers an existing local branch with the remote
            // branch's name and only creates a tracking branch when none exists.
            const remoteNames = parseLines(await runOptional("git", ["remote"], root, 15));
            const remotePrefix =
                remoteNames
                    .filter((name) => value.startsWith(`${name}/`))
                    .sort((left, right) => right.length - left.length)[0] || "";
            const localName = remotePrefix
                ? value.slice(remotePrefix.length + 1)
                : value.includes("/")
                  ? value.slice(value.indexOf("/") + 1)
                  : "";
            const existing =
                localName === ""
                    ? ""
                    : await runOptional("git", ["branch", "--list", localName, "--format=%(refname:short)"], root);
            if (existing === localName) await run("git", ["switch", localName], root);
            else await run("git", ["switch", "--track", value], root);
            return;
        }
        await run("git", ["switch", "--detach", value], root);
    }

    async function gitStatusFiles(root) {
        if (!root) return null;
        const output = await runOptionalRaw("git", ["status", "--porcelain=v1", "-z"], root, 15);
        return state.parseGitCommitStatus(output);
    }

    async function gitCommitPreview(root) {
        const optional = (args) => runOptional("git", args, root, 15);
        const [status, branch, head, stagedStat, unstagedStat, mergeHead, cherryPickHead, gitDir] = await Promise.all([
            runOptionalRaw("git", ["status", "--porcelain=v1", "-z"], root, 15),
            optional(["branch", "--show-current"]),
            optional(["rev-parse", "--short", "HEAD"]),
            optional(["diff", "--cached", "--stat"]),
            optional(["diff", "--stat"]),
            optional(["rev-parse", "-q", "--verify", "MERGE_HEAD"]),
            optional(["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]),
            optional(["rev-parse", "--git-dir"]),
        ]);
        const files = state.parseGitCommitStatus(status);
        const staged = files.filter((file) => file.staged);
        const unstaged = files.filter((file) => file.unstaged && !file.untracked);
        const untracked = files.filter((file) => file.untracked);
        const repository = gitDir ? joinPath(root, gitDir) : undefined;
        const rebase =
            repository !== undefined &&
            ((await exists(joinPath(repository, "rebase-merge"))) || (await exists(joinPath(repository, "rebase-apply"))));
        const detached = branch.length === 0;
        return {
            kind: "git",
            branch: detached ? "detached" : branch,
            ...(head ? { head } : {}),
            detached,
            merge: mergeHead.length > 0,
            rebase,
            cherryPick: cherryPickHead.length > 0,
            conflict: files.some((file) => file.conflict),
            staged,
            unstaged,
            untracked,
            stagedStat,
            unstagedStat,
        };
    }

    async function generateCommitMessage(root, sessionID, mode) {
        if (!generate) throw new Error("Commit message generation is unavailable.");
        if (!sessionID) throw new Error("Open a session to generate a commit message.");
        if (!root) throw new Error("Commit message generation requires a repository.");
        const optional = (args) => runOptional("git", args, root, 60);
        const [stagedDiff, stagedStat, log, unstagedDiff, unstagedStat, status] = await Promise.all([
            optional(["--no-pager", "diff", "--cached"]),
            optional(["--no-pager", "diff", "--cached", "--stat"]),
            optional(["--no-pager", "log", "-n", "10", "--pretty=format:%s"]),
            mode === "all" ? optional(["--no-pager", "diff"]) : Promise.resolve(""),
            mode === "all" ? optional(["--no-pager", "diff", "--stat"]) : Promise.resolve(""),
            mode === "all" ? optional(["status", "--short"]) : Promise.resolve(""),
        ]);
        let agents = "";
        try {
            agents = await readFile(joinPath(root, "AGENTS.md"));
        } catch (error) {
            agents = "";
        }
        const diff = [
            stagedDiff
                ? `Staged diff${stagedStat ? ` (${stagedStat.split("\n").at(-1) || stagedStat})` : ""}:\n${stagedDiff}`
                : "",
            mode === "all" && unstagedDiff
                ? `Unstaged diff${unstagedStat ? ` (${unstagedStat.split("\n").at(-1) || unstagedStat})` : ""}:\n${unstagedDiff}`
                : "",
        ]
            .filter(Boolean)
            .join("\n\n");
        const prompt = commands.buildCommitMessagePrompt({ diff, log, agents, status });
        const text = await generate(sessionID, prompt);
        const message = commands.cleanCommitMessage(text);
        if (!message) throw new Error("Commit message generation returned an empty message.");
        return message;
    }

    async function commit(root, options, message, branch, detached) {
        const opts = options || {};
        const list = commands.commitCommands("git", opts, message);
        if (list.length === 0) return { ok: false, kind: "error", message: "Nothing to commit." };
        const output = [];
        try {
            for (const command of list) {
                const result = await run(command.command, command.args, root, undefined, 120);
                const captured = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
                if (captured) output.push(captured);
            }
        } catch (error) {
            const failure = commands.commandFailureOutput(error);
            const hook = commands.detectHookFailure(failure);
            return hook
                ? { ok: false, kind: "hook", message: failure, hook }
                : { ok: false, kind: "error", message: failure };
        }
        const joined = output.join("\n");
        if (!opts.push) return { ok: true, output: joined };
        if (detached) {
            return {
                ok: true,
                output: joined,
                pushed: false,
                pushError: "Cannot push from a detached HEAD.",
            };
        }
        const pushCommands = commands.mutationCommands("git", "push", branch, [], opts.remote);
        const pushOutput = [];
        try {
            for (const command of pushCommands) {
                const result = await run(command.command, command.args, root, undefined, 120);
                const captured = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
                if (captured) pushOutput.push(captured);
            }
        } catch (error) {
            return { ok: true, output: joined, pushed: false, pushError: commands.commandFailureOutput(error) };
        }
        return { ok: true, output: joined, pushed: true, pushOutput: pushOutput.join("\n") };
    }

    return {
        run,
        runOptional,
        runOptionalRaw,
        runAll,
        kindOf,
        listRemotes,
        listTags,
        switchTo,
        gitStatusFiles,
        gitCommitPreview,
        generateCommitMessage,
        commit,
    };
};

module.exports = repo;
