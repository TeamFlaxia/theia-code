import { expect, test } from "bun:test"
import { slashOptionTrigger } from "../../src/prompt/option-completion"
import { COMMIT_SLASH_COMMAND } from "../../src/util/commit"

const commands = [
  {
    name: "divide",
    arguments: {
      usage: "[--reviewer] [--security] [--] <instruction>",
      options: [
        { value: "--reviewer", description: "Run a reviewer audit before the goal completes" },
        { value: "--security", description: "Run a security audit before the goal completes" },
        { value: "--", description: "End option parsing and treat the rest as the instruction" },
      ],
    },
  },
]

test("shows leading options after the command and filters by prefix", () => {
  expect(slashOptionTrigger("/divide ", commands)).toMatchObject({
    query: "",
    used: [],
    options: [{ value: "--reviewer" }, { value: "--security" }, { value: "--" }],
  })
  expect(slashOptionTrigger("/divide --rev", commands)).toMatchObject({
    query: "--rev",
    options: [{ value: "--reviewer" }],
  })
})

test("excludes options already used and keeps suggestions after a space", () => {
  expect(slashOptionTrigger("/divide --reviewer --sec", commands)?.options).toEqual([
    { value: "--security", description: "Run a security audit before the goal completes" },
  ])
  expect(slashOptionTrigger("/divide --reviewer ", commands)?.options).toEqual([
    { value: "--security", description: "Run a security audit before the goal completes" },
    { value: "--", description: "End option parsing and treat the rest as the instruction" },
  ])
})

test("stops suggesting options once instruction text or -- starts", () => {
  expect(slashOptionTrigger("/divide Add --reviewer", commands)).toBeUndefined()
  expect(slashOptionTrigger("/divide --reviewer Add --security", commands)).toBeUndefined()
  expect(slashOptionTrigger("/divide -- --reviewer", commands)).toBeUndefined()
  expect(slashOptionTrigger("/divide -- ", commands)).toBeUndefined()
})

test("completes /commit options and ignores bare /review and /security targets", () => {
  const all = [...commands, COMMIT_SLASH_COMMAND]
  expect(slashOptionTrigger("/commit --", all)?.options.map((option) => option.value)).toEqual([
    "--all",
    "--amend",
    "--signoff",
    "--message",
    "--push",
  ])
  expect(slashOptionTrigger("/commit --am", all)?.options).toEqual([
    { value: "--amend", description: "Amend the previous commit" },
  ])
  expect(slashOptionTrigger("/commit --all --p", all)?.options.map((option) => option.value)).toEqual(["--push"])
  // /review and /security are server commands with only a positional target: no option completion.
  expect(slashOptionTrigger("/review --", all)).toBeUndefined()
  expect(slashOptionTrigger("/security HEAD~1", all)).toBeUndefined()
})

test("ignores commands without option metadata", () => {
  expect(slashOptionTrigger("/goal --reviewer", commands)).toBeUndefined()
  expect(slashOptionTrigger("/divide", commands)).toBeUndefined()
})
