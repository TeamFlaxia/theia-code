export * as ShellParse from "./parse.js"

import { Effect, Result, Schema } from "effect"
import fs from "fs"
import os from "os"
import path from "path"
import { ShellScan } from "./scan.js"
import { ShellSelect } from "./select.js"
import { Wildcard } from "../util/wildcard.js"

type Part = { type: string; text: string; raw: string; unquotedTilde?: boolean }
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const POWERSHELL_LITERAL_FLAG_RE =
  /^-(?:lp|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|psp(?:a(?:t(?:h)?)?)?):?$/i
const POWERSHELL_STACK_FLAG_RE = /^-(?:stack(?:name|nam|na|n)?|st):?$/i

export type Result = {
  commands: Array<{ resource: string; save: string; readOnly: boolean }>
  directories: string[]
}

// Programs that only read their inputs. Anything not listed is treated as able to change state.
const READ_ONLY = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "tree",
  "basename",
  "dirname",
  "realpath",
  "echo",
  "printf",
  "whoami",
  "uname",
  "which",
  "type",
  "grep",
  "rg",
])
// Wrappers and editors that can run or rewrite anything, listed so a later allowlist addition cannot make them safe.
const NEVER_READ_ONLY = new Set([
  "bash",
  "sh",
  "zsh",
  "env",
  "sudo",
  "eval",
  "exec",
  "watch",
  "xargs",
  "sed",
  "awk",
  "perl",
  "tee",
  "curl",
  "wget",
  "dd",
  "truncate",
  "install",
  "rm",
  "mv",
  "cp",
  "mkdir",
  "touch",
  "chmod",
  "chown",
])
const FIND_WRITES = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
])
const GIT_READS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "shortlog",
  "describe",
  "show-ref",
  "ls-tree",
  "cat-file",
  "merge-base",
  "rev-list",
  "for-each-ref",
])
// Options that write a file or run a configured external command even under a read subcommand.
const GIT_WRITES = ["--output", "--ext-diff", "--textconv", "--filters", "--open-files-in-pager"]
const GIT_CONFIG_READS = new Set(["--get", "--get-all", "--list", "-l"])
const GIT_CONFIG_WRITES = [
  "--add",
  "--replace-all",
  "--unset",
  "--unset-all",
  "--rename-section",
  "--remove-section",
  "--edit",
  "-e",
]

/** A word that expands at run time can turn a read into anything, so a command containing one is never proven read-only. */
const EXPANSION = /[$`]|<\(|>\(/

/** The option name without leading dashes or an attached value; undefined for a non-option word. */
const optionValue = (token: string) => (token.startsWith("-") ? token.replace(/^--?/, "").split("=")[0] : undefined)

/** Whether `token` selects `write`, allowing `=value` and the long-option abbreviation git accepts. */
const namesWrite = (token: string, write: string) => {
  const option = optionValue(token)
  if (option === undefined) return false
  if (write.startsWith("--")) return write.slice(2).startsWith(option) && option.length >= 3
  return option === write.slice(1)
}

const shortOption = (token: string) => token.startsWith("-") && !token.startsWith("--")

/** A path operand that is absolute, home-relative, parent-relative, or drive-qualified leaves the location. */
const outside = (word: string) =>
  word.startsWith("/") || word.startsWith("~") || /^[A-Za-z]:[\\/]/.test(word) || word.split(/[\\/]/).includes("..")

// Some allowlisted programs write files or run commands through an option, so the option must be absent.
function writesThroughFlag(name: string, words: readonly string[]) {
  const options = words.slice(1)
  if (name === "rg") return options.some((word) => optionValue(word)?.startsWith("pre") === true)
  if (name === "tree") return options.some((word) => shortOption(word) && word.includes("o"))
  if (name === "file")
    return options.some((word) => optionValue(word) === "compile" || (shortOption(word) && word.includes("C")))
  return false
}

// Conservative: only forms proven to leave the working tree unchanged are read-only.
function isReadOnly(command: { readonly resource: string; readonly words: string[] }) {
  if (EXPANSION.test(command.resource)) return false
  // An output redirect can overwrite any file, including one hidden inside an argument.
  if (command.resource.includes(">")) return false
  const name = command.words[0]
  if (!name || name.includes("/") || NEVER_READ_ONLY.has(name)) return false
  // A path operand that leaves the location still asks, as the read tool does. This is a lexical check, deliberately
  // conservative: absolute, home-relative, parent-relative, and drive-qualified operands are never proven read-only.
  if (command.words.slice(1).some(outside)) return false
  if (READ_ONLY.has(name)) return !writesThroughFlag(name, command.words)
  if (name === "find") return !command.words.some((word) => FIND_WRITES.has(word))
  if (name !== "git") return false
  const subcommand = command.words[1]
  if (subcommand === undefined) return false
  const options = command.words.slice(2)
  if (GIT_READS.has(subcommand))
    return !options.some((option) => GIT_WRITES.some((write) => namesWrite(option, write)))
  return (
    subcommand === "config" &&
    !options.some((option) => GIT_CONFIG_WRITES.some((write) => namesWrite(option, write))) &&
    options.some((word) => GIT_CONFIG_READS.has(word))
  )
}

export class OpaqueError extends Schema.TaggedError<OpaqueError>()("ShellParse.OpaqueError", {
  reason: Schema.String,
}) {
  override get message() {
    return `Portable shell scanner cannot analyze command: ${this.reason}`
  }
}

// A permission prefix names what a command does, so `docker ps -a` approves `docker ps` rather than all of `docker`.
// These are the programs whose prefix is longer than the program itself; anything else keeps one word. Programs not
// listed here need no entry: one word is the default.
const TWO_WORD = new Set([
  "bazel",
  "brew",
  "bun",
  "cargo",
  "cdk",
  "cf",
  "cmake",
  "composer",
  "consul",
  "crictl",
  "deno",
  "docker",
  "eksctl",
  "firebase",
  "flyctl",
  "git",
  "go",
  "gradle",
  "helm",
  "heroku",
  "hugo",
  "ip",
  "kind",
  "kubectl",
  "kustomize",
  "make",
  "mc",
  "minikube",
  "mongosh",
  "mysql",
  "mvn",
  "ng",
  "npm",
  "npx",
  "nvm",
  "nx",
  "openssl",
  "pip",
  "pipenv",
  "pnpm",
  "poetry",
  "podman",
  "psql",
  "pulumi",
  "python",
  "pyenv",
  "rake",
  "rbenv",
  "redis-cli",
  "rustup",
  "serverless",
  "skaffold",
  "sls",
  "sst",
  "swift",
  "systemctl",
  "terraform",
  "tmux",
  "turbo",
  "ufw",
  "vault",
  "vercel",
  "volta",
  "wp",
  "yarn",
])
// Programs whose subcommand runs two words deep: `gcloud compute instances …`.
const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"])
// Programs whose subcommand stays with the program: `kubectl rollout restart …`.
const THREE_PAIR = new Set([
  "bun run",
  "bun x",
  "cargo add",
  "cargo run",
  "consul kv",
  "deno task",
  "docker builder",
  "docker compose",
  "docker container",
  "docker image",
  "docker network",
  "docker volume",
  "eksctl create",
  "git config",
  "git remote",
  "git stash",
  "ip addr",
  "ip link",
  "ip netns",
  "ip route",
  "kind create",
  "kubectl kustomize",
  "kubectl rollout",
  "mc admin",
  "npm exec",
  "npm init",
  "npm run",
  "npm view",
  "openssl req",
  "openssl x509",
  "pnpm dlx",
  "pnpm exec",
  "pnpm run",
  "podman container",
  "podman image",
  "pulumi stack",
  "terraform workspace",
  "vault auth",
  "vault kv",
  "yarn dlx",
  "yarn run",
])

// Repeated commands (tests, builds, git status) are common, and the scanner is pure for a given shell, cwd,
// home and path flavor. Keep a small LRU of successful results so permission analysis does not reparse each call.
const SCAN_CACHE_LIMIT = 256
const scanCache = new Map<string, Result>()

export function scan(
  command: string,
  shell: string,
  cwd: string,
  options: { readonly home?: string | null; readonly path?: path.PlatformPath } = {},
): Effect.Effect<Result, OpaqueError> {
  // A non-local environment's home is not this server's, so `~` there is left as written for locating to resolve there.
  const home = options.home === null ? undefined : (options.home ?? os.homedir())
  const rules = options.path ?? path
  const key = [shell, cwd, home ?? "", rules.sep, command].join("\0")
  const cached = scanCache.get(key)
  if (cached) {
    scanCache.delete(key)
    scanCache.set(key, cached)
    return Effect.succeed(cached)
  }
  return Effect.gen(function* () {
    const powershell = ShellSelect.ps(shell)
    const shellName = ShellSelect.name(shell)
    const scanned = powershell
      ? ShellScan.scanPowerShell(command)
      : ShellScan.scan(command, shellName === "bash" || shellName === "zsh" ? shellName : "posix")
    if (scanned.kind === "opaque") return yield* new OpaqueError({ reason: scanned.reason })

    const output: Result = { commands: [], directories: [] }
    for (const item of scanned.commands) {
      // Declarations are skipped as standalone permission resources, while nested substitutions remain.
      if (item.declaration) continue
      if (item.redirectPrefixEnd !== undefined) {
        const head = item.resource.slice(0, item.redirectPrefixEnd)
        const next = item.resource[item.redirectPrefixEnd]
        const separator = next === "\t" || next === "\n" ? next : " "
        output.commands.push({ resource: item.resource, save: `${head}${separator}*`, readOnly: false })
        continue
      }
      const words =
        item.redirectWordCount === undefined ? item.rawWords : item.rawWords.slice(0, item.redirectWordCount)
      // Bare statement-head foreach blocks act as PowerShell control flow rather than cmdlet invocations.
      if (
        powershell &&
        item.statementHead &&
        /^foreach(?:-|$)/i.test(words[0] ?? "") &&
        words.length > 1 &&
        words.slice(1).every((word) => word.startsWith("{"))
      )
        continue
      const parts = powershell
        ? words.flatMap((raw, index): Part[] => {
            const text =
              !raw.includes("`$") && /['"`]/.test(raw) ? (item.words[index] ?? raw) : raw.replaceAll("`$", "\0")
            if (!/^-[A-Za-z_?][\w?-]*(?::|$)/.test(raw)) return [{ type: "word", text, raw }]
            const colon = text.indexOf(":")
            if (colon >= 0) {
              const rawColon = raw.indexOf(":")
              return colon + 1 < text.length
                ? [
                    { type: "command_parameter", text: text.slice(0, colon), raw: raw.slice(0, rawColon) },
                    { type: "word", text: text.slice(colon + 1), raw: rawColon >= 0 ? raw.slice(rawColon + 1) : raw },
                  ]
                : [{ type: "command_parameter", text: text.slice(0, colon), raw }]
            }
            return [{ type: "command_parameter", text, raw }]
          })
        : item.rawWords.map((raw, index): Part => {
            const word = item.words[index] ?? raw
            return {
              type: "word",
              text: isStaticBashWord(raw) ? word.replaceAll("$", "\0") : "$",
              raw,
              unquotedTilde: raw.startsWith("~"),
            }
          })
      const directoryCommand = unwrapDirectoryCommand(powershell ? words : item.rawWords, parts, powershell)
      if (directoryCommand) {
        const resolved = directoryArgs(directoryCommand, powershell, cwd, shell, home, rules)
        output.directories.push(...resolved.directories)
        if (directoryCommand === parts && resolved.complete) continue
      }
      const selected = prefix(words)
      const conventional = `${selected.join(" ")} *`
      const end = item.wordEnds?.[selected.length - 1]
      // Keep existing grants stable unless normalized spacing loses the original source boundary.
      const save =
        !powershell || end === undefined || Wildcard.match(item.resource, conventional)
          ? conventional
          : item.resource[end] === "("
            ? `${item.resource.slice(0, end)}(*`
            : (() => {
                const boundary =
                  item.wordEnds?.find(
                    (value) => value >= end && (value >= item.resource.length || /\s/.test(item.resource[value])),
                  ) ?? end
                const separator = /^\s+(?:`(?:\r\n|\r|\n)\s*)?/.exec(item.resource.slice(boundary))?.[0]
                return `${item.resource.slice(0, boundary)}${separator ?? " "}*`
              })()
      output.commands.push({
        resource: item.resource,
        save,
        readOnly: !powershell && isReadOnly(item),
      })
    }
    return output
  }).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        scanCache.delete(key)
        scanCache.set(key, result)
        while (scanCache.size > SCAN_CACHE_LIMIT) {
          const oldest = scanCache.keys().next().value
          if (oldest === undefined) break
          scanCache.delete(oldest)
        }
      }),
    ),
  )
}

function unwrapDirectoryCommand(rawWords: string[], parts: Part[], powershell: boolean) {
  const head = powershell ? rawWords[0]?.toLowerCase() : rawWords[0]
  if (CWD.has(head ?? "")) return parts
  if (powershell) return
  let index = 0
  while (rawWords[index] === "builtin" || rawWords[index] === "command") {
    const wrapper = rawWords[index]
    index++
    while (rawWords[index]?.startsWith("-")) {
      const flag = rawWords[index]
      index++
      if (flag === "--") break
      if (wrapper === "command" && /^-[p]*[vV]/.test(flag)) return
    }
  }
  return index > 0 && CWD.has(rawWords[index] ?? "") ? parts.slice(index) : undefined
}

function isStaticBashWord(raw: string) {
  let quote: "'" | '"' | "$'" | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasAnsiEscape = false
  let hasUnquotedGlob = false
  const braces: boolean[] = []
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasAnsiEscape && hasUnquotedGlob) return false
    if (char === "/") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return true
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return !(segmentLeadingDot && segmentGlob)
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === "$'") {
      if (char === "\\") {
        hasAnsiEscape = true
        if (hasUnquotedGlob) return false
        index++
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === '"') {
      if (char === "\\" && '$`"\\\n'.includes(next)) {
        index++
        if (next !== "\n" && !recordChar(next)) return false
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (char === "`" || (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1))))
        return false
      if (!recordChar(char)) return false
      continue
    }
    if (char === "\\") {
      index++
      if (next !== "\n" && !recordChar(next)) return false
      continue
    }
    if (char === "'") {
      quote = "'"
      continue
    }
    if (char === '"') {
      quote = '"'
      continue
    }
    if (char === "$" && next === "'") {
      quote = "$'"
      index++
      continue
    }
    if (char === "$" && next === '"') {
      quote = '"'
      index++
      continue
    }
    if (
      char === "`" ||
      ((char === "<" || char === ">" || char === "=") && next === "(") ||
      (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1)))
    )
      return false
    if (char === "{") {
      braces.push(false)
      if (!recordChar(char)) return false
      continue
    }
    if (braces.length > 0 && (char === "," || (char === "." && next === "."))) {
      braces[braces.length - 1] = true
    }
    if (char === "}" && braces.length > 0) {
      if (braces.pop()) return false
      if (!recordChar(char)) return false
      continue
    }
    if (!recordChar(char, char === "*" || char === "?" || char === "[")) return false
  }
  return quote === undefined
}

function hasPowerShellDotWildcard(raw: string) {
  let quote: "'" | '"' | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasQuoteEscape = false
  let hasUnquotedGlob = false
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasQuoteEscape && hasUnquotedGlob) return true
    if (char === "/" || char === "\\") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return false
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return segmentLeadingDot && segmentGlob
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'" && next === "'") {
        index++
        if (recordChar("'")) return true
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (quote === '"') {
      if (char === "`") {
        hasQuoteEscape = true
        if (hasUnquotedGlob) return true
        index++
        continue
      }
      if (char === '"' && next === '"') {
        index++
        if (recordChar('"')) return true
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (char === "`") {
      index++
      if (recordChar(next)) return true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (recordChar(char, char === "*" || char === "?" || char === "[")) return true
  }
  return false
}

function directoryArgs(
  command: Part[],
  powershell: boolean,
  cwd: string,
  shell: string,
  home: string | undefined,
  rules: path.PlatformPath,
) {
  const head = command[0]?.text.toLowerCase() ?? ""
  if (head === "popd" || head === "pop-location") return { directories: [], complete: false }

  if (!powershell) {
    let endOfOptions = false
    const operands = command.slice(1).filter((part) => {
      if (endOfOptions) return true
      if (part.text === "--") {
        endOfOptions = true
        return false
      }
      if (part.text === "-") return true
      return !part.text.startsWith("-")
    })
    if (operands.length === 0) return { directories: [], complete: false }
    const resolved = operands.map((part) =>
      part.text === "-"
        ? undefined
        : directoryArgument(part.text, false, cwd, shell, part.unquotedTilde ?? false, home, rules),
    )
    const directories = resolved.filter((item): item is string => item !== undefined)
    return { directories, complete: directories.length === operands.length }
  }

  const directories: string[] = []
  let pathFlag = false
  let literalFlag = false
  let endOfParameters = false
  let sawOperand = false
  let complete = true
  for (const part of command.slice(1)) {
    if (!endOfParameters && part.text === "--") {
      endOfParameters = true
      continue
    }
    if (pathFlag) {
      sawOperand = true
      const value =
        !literalFlag && (hasPowerShellDotWildcard(part.raw) || part.text === "-" || part.text === "+")
          ? undefined
          : directoryArgument(part.text, true, cwd, shell, false, home, rules)
      if (value) directories.push(value)
      if (!value) complete = false
      pathFlag = false
      literalFlag = false
      continue
    }
    if (!endOfParameters && part.type === "command_parameter") {
      if (POWERSHELL_STACK_FLAG_RE.test(part.text)) {
        complete = false
        return { directories, complete }
      }
      literalFlag = POWERSHELL_LITERAL_FLAG_RE.test(part.text)
      pathFlag = literalFlag || /^-p(?:ath|at|a)?:?$/i.test(part.text)
      continue
    }
    sawOperand = true
    const value =
      hasPowerShellDotWildcard(part.raw) || (!endOfParameters && (part.raw === "-" || part.raw === "+"))
        ? undefined
        : directoryArgument(part.text, true, cwd, shell, false, home, rules)
    if (value) directories.push(value)
    if (!value) complete = false
  }
  return { directories, complete: sawOperand && complete }
}

function directoryArgument(
  value: string,
  powershell: boolean,
  cwd: string,
  shell: string,
  unquotedTilde: boolean,
  home: string | undefined,
  rules: path.PlatformPath,
) {
  if (!powershell) return expandKnownDirectory(value, false, cwd, unquotedTilde, home, rules)
  const quote = value[0]
  const text = (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value

  // PowerShell exposes environment variables through $env:NAME and provides these
  // automatic directory variables. Expand only values we can determine without executing code: on a non-local
  // environment, whose variables this server does not know, only $PWD. What is left unexpanded keeps its `$` and stays unresolved.
  if (home === undefined)
    return expandKnownDirectory(
      text.replace(/\$(?:\{PWD\}|PWD(?=$|[\\/]))/gi, () => cwd),
      true,
      cwd,
      false,
      home,
      rules,
    )
  return expandKnownDirectory(
    text
      .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => environment(key) ?? "")
      .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => environment(key) ?? "")
      .replace(/\$(?:\{(HOME|PWD|PSHOME)\}|(HOME|PWD|PSHOME)(?=$|[\\/]))/gi, (_, braced?: string, bare?: string) => {
        const key = (braced ?? bare ?? "").toUpperCase()
        if (key === "HOME") return home
        if (key === "PWD") return cwd
        return rules.dirname(shell)
      }),
    true,
    cwd,
    false,
    home,
    rules,
  )
}

function expandKnownDirectory(
  value: string,
  powershell: boolean,
  cwd: string,
  unquotedTilde: boolean,
  home: string | undefined,
  rules: path.PlatformPath,
) {
  // Unknown shell expressions cannot be resolved safely during permission analysis.
  if (value.includes("$") || value.includes("`") || (powershell && value.startsWith("("))) return
  const resolved = value.replaceAll("\0", "$")
  const windows = rules === path.win32
  if (resolved.startsWith("~")) {
    // A non-local environment's home is not this server's: leave `~` as written so locating resolves it there. A quoted
    // or escaped `~` is a directory of that name to `sh`, and `./` keeps locating from reading it as a home.
    // PowerShell words carry no such flag and stay as written.
    if (home === undefined) return unquotedTilde || powershell ? resolved : `./${resolved}`
    if (resolved === "~") return home
    if (resolved.startsWith("~/") || (windows && resolved.startsWith("~\\"))) return rules.join(home, resolved.slice(2))
  }
  if (unquotedTilde && !windows) {
    if (resolved === "~+") return cwd
    if (resolved.startsWith("~+/")) return rules.join(cwd, resolved.slice(3))
    if (/^~(?:[-+](?:\d+)?|\d+)(?=$|\/)/.test(resolved)) return
    const userMatch = /^~([A-Za-z_][A-Za-z0-9._-]*)(?=$|\/)/.exec(resolved)
    if (userMatch) {
      const user = userMatch[1]
      const userHome = resolveUserHome(user)
      if (!userHome) return
      return rules.join(userHome, resolved.slice(user.length + 1))
    }
  }
  return resolved
}

let cachedPasswdHomes: ReadonlyMap<string, string> | undefined

function passwdHomes() {
  if (cachedPasswdHomes) return cachedPasswdHomes
  const content = Result.try(() => fs.readFileSync("/etc/passwd", "utf8"))
  const entries = Result.isSuccess(content)
    ? content.success.split("\n").flatMap((line): Array<[string, string]> => {
        if (!line || line.startsWith("#")) return []
        const fields = line.split(":")
        const name = fields[0]
        const home = fields[5]
        return name && home ? [[name, home]] : []
      })
    : []
  cachedPasswdHomes = new Map(entries)
  return cachedPasswdHomes
}

function resolveUserHome(user: string) {
  const current = Result.try(() => os.userInfo())
  if (Result.isSuccess(current) && current.success.username === user && current.success.homedir) {
    return current.success.homedir
  }
  const fromPasswd = passwdHomes().get(user)
  if (fromPasswd) return fromPasswd
  if (process.platform === "darwin") {
    const candidate = path.join("/Users", user)
    const exists = Result.try(() => fs.statSync(candidate).isDirectory())
    if (Result.isSuccess(exists) && exists.success) return candidate
  }
}

function environment(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function prefix(tokens: string[]) {
  const head = tokens[0] ?? ""
  if (tokens.length > 1 && THREE_PAIR.has(`${head} ${tokens[1]}`)) return tokens.slice(0, 3)
  if (THREE_WORD.has(head)) return tokens.slice(0, 3)
  return TWO_WORD.has(head) ? tokens.slice(0, 2) : tokens.slice(0, 1)
}
