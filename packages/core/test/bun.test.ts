import { expect, test } from "bun:test"
import { bunCommand } from "@opencode/core/bun"

test("runs directly when the process is already Bun", () => {
  expect(bunCommand(["run", "typecheck"], "/usr/local/bin/bun", () => null)).toEqual([
    "/usr/local/bin/bun",
    "run",
    "typecheck",
  ])
})

test("resolves bun from PATH from a compiled executable", () => {
  expect(
    bunCommand(["test", "--changed"], "/home/me/.opencode/bin/theiacode", (command) =>
      command === "bun" ? "/usr/local/bin/bun" : null,
    ),
  ).toEqual(["/usr/local/bin/bun", "test", "--changed"])
  expect(bunCommand(["run", "typecheck"], "/home/me/.opencode/bin/theiacode", () => null)).toBeUndefined()
})
