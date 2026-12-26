import { expect, test } from "bun:test"
import { Efficiency } from "@opencode/core/prompt/efficiency"

test("shared efficiency rules cover tool preference, batching, workdir and narrow verification", () => {
  for (const phrase of [
    "Minimize steps and cost while keeping high efficiency and accuracy",
    "Prefer grep/glob/read tools over shell grep/cat/sed/find",
    "Batch parallel reads and searches",
    "Pass workdir instead of cd",
    "No repeated exports or whole-repo checks; run narrow checks once to verify",
    "Stop when the request is answered and return a concise report",
  ]) {
    expect(Efficiency.RULES).toContain(phrase)
  }
})

test("shared efficiency rules do not prefer optional or denied tools", () => {
  expect(Efficiency.RULES).not.toMatch(/\bast\b/)
})

test("withRules adds the shared block once and deduplicates existing copies", () => {
  const prompt = "You are an agent."
  expect(Efficiency.withRules(prompt)).toBe(`${prompt}\n\n${Efficiency.RULES}`)
  expect(Efficiency.withRules(Efficiency.withRules(prompt))).toBe(`${prompt}\n\n${Efficiency.RULES}`)
  expect(Efficiency.withRules(`${Efficiency.RULES}`)).toBe(Efficiency.RULES)
  expect(Efficiency.withRules("")).toBe(Efficiency.RULES)

  const duplicated = `before\n\n${Efficiency.RULES}\n\nbetween\n\n${Efficiency.RULES}\n\nafter`
  const normalized = Efficiency.withRules(duplicated)
  expect(normalized).toBe(`before\n\nbetween\n\nafter\n\n${Efficiency.RULES}`)
  expect(normalized.split("Efficiency rules:")).toHaveLength(2)
  expect(Efficiency.withRules(normalized)).toBe(normalized)
})

