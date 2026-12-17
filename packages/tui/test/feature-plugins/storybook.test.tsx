/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { stories } from "../../src/feature-plugins/system/storybook"

test("storybook registers unique fixture stories including help, prompt, and permission", () => {
  const ids = stories.map((story) => story.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toContain("help-browser")
  expect(ids).toContain("prompt-status")
  expect(ids).toContain("permission-queue")
  for (const story of stories) {
    expect(story.title.length).toBeGreaterThan(0)
    expect(typeof story.render).toBe("function")
  }
})
