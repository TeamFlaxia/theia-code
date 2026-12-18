import { expect, test } from "bun:test"
import { buildIssueURL } from "../../src/component/error-component"

test("crash report links to the Theia Code fork issue form", () => {
  const url = buildIssueURL("boom", "Error: boom", "1.2.3")
  expect(url.origin).toBe("https://github.com")
  expect(url.pathname).toBe("/TeamFlaxia/theia-code/issues/new")
  expect(url.searchParams.get("template")).toBe("bug-report.yml")
  expect(url.searchParams.get("title")).toBe("TUI crash: boom")
  expect(url.toString()).not.toContain("anomalyco/opencode")
})
