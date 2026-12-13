#!/usr/bin/env bun

import { $ } from "bun"

/**
 * Tags the current `experimental` commit as an experimental release and pushes the tag.
 *
 * The tag looks like `v2.4.3-experimental.4`: the base version comes from `packages/cli/package.json`, and the
 * suffix counts the experimental tags already published for that base. `release-tag.yml` accepts these tags from
 * the `experimental` branch, publishes them under the `experimental` npm dist-tag, and marks the GitHub release
 * as a prerelease.
 *
 * Usage:
 *   bun run release:experimental            # tag and push
 *   bun run release:experimental --dry-run  # print the tag only
 */

const dryRun = Bun.argv.includes("--dry-run")
const root = new URL("..", import.meta.url).pathname
process.chdir(root)

const branch = (await $`git rev-parse --abbrev-ref HEAD`.text()).trim()
if (branch !== "experimental") {
  console.error(`Refusing to release from '${branch}'. Switch to the experimental branch first.`)
  process.exit(1)
}

const dirty = (await $`git status --porcelain`.text()).trim()
if (!dryRun && dirty !== "") {
  console.error("The worktree has uncommitted changes. Commit them before tagging."
    + "\n" + dirty)
  process.exit(1)
}

const version: string = (await Bun.file("packages/cli/package.json").json()).version
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
  console.error(`Unexpected base version in packages/cli/package.json: ${String(version)}`)
  process.exit(1)
}

const tags = (await $`git tag --list ${`v${version}-experimental.*`}`.text())
  .split("\n")
  .map((tag) => tag.trim())
  .filter(Boolean)
const next =
  tags.reduce((highest, tag) => {
    const match = /^v.*-experimental\.(\d+)$/u.exec(tag)
    return match ? Math.max(highest, Number(match[1])) : highest
  }, 0) + 1

const tag = `v${version}-experimental.${next}`
if (dryRun) {
  console.log(tag)
  process.exit(0)
}

const sha = (await $`git rev-parse --short HEAD`.text()).trim()
await $`git tag -a ${tag} -m ${`Experimental ${version} (${sha})`}`
await $`git push origin ${tag}`
console.log(`Released ${tag}. The release workflow publishes it under the 'experimental' npm dist-tag.`)
