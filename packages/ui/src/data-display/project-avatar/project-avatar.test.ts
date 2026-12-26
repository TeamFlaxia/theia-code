import { createHash } from "crypto"
import { describe, expect, test } from "bun:test"
import { getProjectAvatarSource } from "./project-avatar"

describe("getProjectAvatarSource", () => {
  test("prefers a chosen image, then a chosen color, then the automatic icon", () => {
    expect(getProjectAvatarSource("abc", { override: "data:image/png;base64,AA==", url: "data:auto" })).toBe(
      "data:image/png;base64,AA==",
    )
    expect(getProjectAvatarSource("abc", { color: "blue", url: "data:auto" })).toBeUndefined()
    expect(getProjectAvatarSource("abc", { url: "data:auto" })).toBe("data:auto")
  })

  test("recognizes the Theia Code repository by its remote-derived project ID", () => {
    const id = createHash("sha1").update("git-remote:github.com/anomalyco/opencode").digest("hex")

    expect(getProjectAvatarSource(id)).toBe(
      "data:image/svg+xml;utf8,<svg width=\"512\" height=\"512\" viewBox=\"0 0 512 512\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"512\" height=\"512\" fill=\"#171310\"/><path d=\"M80 256Q256 24 432 256Q256 488 80 256Z\" stroke=\"#F2EDE3\" stroke-width=\"42\" stroke-linejoin=\"round\"/><path d=\"M80 256Q256 488 432 256\" stroke=\"#E8A33D\" stroke-width=\"42\"/><rect x=\"170\" y=\"196\" width=\"172\" height=\"40\" rx=\"8\" fill=\"#F2EDE3\"/><rect x=\"236\" y=\"196\" width=\"40\" height=\"124\" rx=\"8\" fill=\"#F2EDE3\"/></svg>",
    )
    expect(getProjectAvatarSource(id, { override: "data:custom" })).toBe("data:custom")
    expect(getProjectAvatarSource(id, { color: "blue" })).toBeUndefined()
  })
})
