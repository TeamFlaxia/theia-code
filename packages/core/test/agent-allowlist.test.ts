import { describe, expect, test } from "bun:test"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { mcpDenyRules } from "@opencode/core/session/context"

const servers = ["srv", "other"]
const open = PermissionPolicy.fromRules([])

describe("agent mcp allowlist", () => {
  test("keeps only listed servers", () => {
    expect(mcpDenyRules(["srv"], servers)).toEqual([{ action: "other_*", resource: "*", effect: "deny" }])
  })

  test("excludes a server from an otherwise open list", () => {
    expect(mcpDenyRules(["!srv"], servers)).toEqual([{ action: "srv_*", resource: "*", effect: "deny" }])
  })

  test("denies every server for an empty list", () => {
    expect(mcpDenyRules([], servers)).toEqual([
      { action: "srv_*", resource: "*", effect: "deny" },
      { action: "other_*", resource: "*", effect: "deny" },
    ])
  })

  test("deny rules hide the tools of servers outside the allowlist", () => {
    const policy = PermissionPolicy.override(open, mcpDenyRules(["srv"], servers))
    expect(PermissionPolicy.evaluate(policy, "other_search", "*").effect).toBe("deny")
    expect(PermissionPolicy.evaluate(policy, "srv_search", "*").effect).toBe("ask")
  })

  test("excluded servers are denied while the rest stay reachable", () => {
    const policy = PermissionPolicy.override(open, mcpDenyRules(["!srv"], servers))
    expect(PermissionPolicy.evaluate(policy, "srv_search", "*").effect).toBe("deny")
    expect(PermissionPolicy.evaluate(policy, "other_search", "*").effect).toBe("ask")
  })
})
