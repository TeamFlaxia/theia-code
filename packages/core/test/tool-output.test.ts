import { describe, expect } from "bun:test"
import path from "path"
import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ToolOutput } from "@opencode/core/tool-output"
import type { Tool } from "@opencode/core/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { withTempDir } from "./fixture/tmpdir"
import { drain, trackSleeps } from "./lib/clock"
import { it } from "./lib/effect"

const withStore = <A, E, R>(
  body: (output: ToolOutput.Interface, fs: FSUtil.Interface, root: string) => Effect.Effect<A, E, R>,
  limits?: { maxLines?: number; maxBytes?: number },
) =>
  withTempDir((tmp) => {
    const layer = AppNodeBuilder.build(LayerNode.group([ToolOutput.node, FSUtil.node]), [
      Global.node.replace(Global.layerWith({ data: tmp.path })),
    ])
    return Effect.gen(function* () {
      const output = yield* ToolOutput.Service
      const fs = yield* FSUtil.Service
      if (limits) yield* output.transform((editor) => editor.configure(limits))
      return yield* body(output, fs, tmp.path)
    }).pipe(Effect.provide(layer))
  })

describe("ToolOutput", () => {
  it.live("writes oversized text and returns a bounded preview", () =>
    withStore(
      (service, fs) =>
        Effect.gen(function* () {
          const output = { items: [1, 2, 3] }
          const result = yield* service.truncate({ output, content: [{ type: "text", text: "one\ntwo\nthree" }] })
          expect(result.output).toBe(output)
          expect(result.metadata).toMatchObject({ truncated: true })
          const outputPath = result.metadata?.outputPath
          expect(typeof outputPath).toBe("string")
          if (typeof outputPath !== "string") return
          expect(yield* fs.readFileString(outputPath)).toBe("one\ntwo\nthree")
          expect(result.content).toEqual([
            { type: "text", text: "one" },
            { type: "text", text: `[showing lines 1-1 and 3-3 of 3 (middle omitted); full output saved to ${outputPath}]` },
            { type: "text", text: "three" },
          ])
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("keeps the preview when the full output cannot be saved", () =>
    withStore(
      (service, fs, root) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(path.join(root, ToolOutput.DIRECTORY), "not a directory")
          const result = yield* service.truncate({ content: [{ type: "text", text: "one\ntwo\nthree" }] })
          expect(result.metadata).toEqual({ truncated: true })
          expect(result.content).toEqual([
            { type: "text", text: "one" },
            {
              type: "text",
              text: expect.stringMatching(
                /^\[showing lines 1-1 and 3-3 of 3 \(middle omitted\); full output could not be saved: E[A-Z]+: [^\n]+\]$/,
              ),
            },
            { type: "text", text: "three" },
          ])
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("cuts at the byte limit, inside a line when it falls there", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({ content: [{ type: "text", text: "one\ntwo" }] })
          expect(result.content).toEqual([
            { type: "text", text: "on" },
            {
              type: "text",
              text: expect.stringMatching(
                /^\[showing lines 1-1 and 2-2 of 2 \(middle omitted\); full output saved to .+\]$/,
              ),
            },
            { type: "text", text: "two" },
          ])
        }),
      { maxLines: 100, maxBytes: 5 },
    ),
  )

  it.live("shows the start of a single line longer than the byte limit", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const text = JSON.stringify({ items: Array.from({ length: 50 }, (_, index) => index) })
          const result = yield* output.truncate({ content: [{ type: "text", text }] })
          expect(result.content).toEqual([
            { type: "text", text: text.slice(0, 10) },
            {
              type: "text",
              text: expect.stringMatching(
                /^\[showing start and end of line 1 of 1 \(middle omitted\); full output saved to .+\]$/,
              ),
            },
            { type: "text", text: text.slice(-10) },
          ])
        }),
      { maxLines: 100, maxBytes: 20 },
    ),
  )

  it.live("never splits a character or an emoji at the cut", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const family = "👨‍👩‍👧‍👦"
          const cases = [
            { text: "ab✓✓✓", shown: "ab" },
            { text: `ab${family}cd`, shown: "ab" },
            { text: "ab👍🏽cd", shown: "ab" },
            { text: "ab🇯🇵cd", shown: "ab" },
            { text: "ab𝒳𝒳", shown: "ab" },
          ]
          for (const item of cases) {
            const result = yield* output.truncate({ content: [{ type: "text", text: item.text }] })
            const first = result.content[0]
            expect(first).toEqual({ type: "text", text: item.shown })
            expect(first?.type === "text" && first.text.isWellFormed()).toBe(true)
          }
        }),
      { maxLines: 100, maxBytes: 7 },
    ),
  )

  it.live("keeps flags and long clusters whole however long the text before them", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const flags = yield* output.truncate({ content: [{ type: "text", text: "a" + "🇯🇵".repeat(40) }] })
          expect(flags.content[0]).toEqual({ type: "text", text: "a" + "🇯🇵".repeat(10) })
          expect(flags.content.at(-1)).toEqual({ type: "text", text: "🇯🇵".repeat(10) })
          const cluster = "👍" + "🏽\u0301".repeat(60)
          const long = yield* output.truncate({ content: [{ type: "text", text: `ab${cluster}z` }] })
          expect(long.content[0]).toEqual({ type: "text", text: "ab" })
        }),
      { maxLines: 100, maxBytes: 165 },
    ),
  )

  it.live("cuts inside a later text part and leaves out the parts after it", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const inside = yield* output.truncate({
            content: [
              { type: "text", text: "" },
              { type: "text", text: "abc" },
              { type: "text", text: "defgh" },
              { type: "text", text: "" },
            ],
          })
          expect(inside.content).toEqual([
            { type: "text", text: "abc" },
            { type: "text", text: expect.stringMatching(/^\[showing lines 1-1 and 2-2 of 2 \(middle omitted\);/) },
            { type: "text", text: "gh" },
            { type: "text", text: "\n" },
          ])
          const between = yield* output.truncate({
            content: [
              { type: "text", text: "abcde" },
              { type: "text", text: "fgh" },
            ],
          })
          expect(between.content).toEqual([
            { type: "text", text: "abc" },
            { type: "text", text: expect.stringMatching(/^\[showing lines 1-1 and 2-2 of 2 \(middle omitted\);/) },
            { type: "text", text: "fgh" },
          ])
        }),
      { maxLines: 100, maxBytes: 6 },
    ),
  )

  it.live("ends a line cut before its line break", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const crlf = yield* output.truncate({ content: [{ type: "text", text: "one\r\ntwo\r\nthree" }] })
          expect(crlf.content).toEqual([
            { type: "text", text: "one" },
            { type: "text", text: expect.stringMatching(/^\[showing lines 1-1 of 3;/) },
          ])
          const blank = yield* output.truncate({ content: [{ type: "text", text: "\nfoo\nbar" }] })
          expect(blank.content).toEqual([{ type: "text", text: expect.stringMatching(/^\[showing lines 1-1 of 3;/) }])
        }),
      { maxLines: 1, maxBytes: 1_000 },
    ),
  )

  it.live("counts a blank last line of the preview", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({ content: [{ type: "text", text: "a\n\n\nb" }] })
          expect(result.content).toEqual([
            { type: "text", text: "a" },
            {
              type: "text",
              text: expect.stringMatching(/^\[showing lines 1-1 and 4-4 of 4 \(middle omitted\);/),
            },
            { type: "text", text: "b" },
          ])
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("shows nothing under a zero line limit", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({ content: [{ type: "text", text: "secret" }] })
          expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/^\[showing 0 lines of 1;/) }])
        }),
      { maxLines: 0, maxBytes: 1_000 },
    ),
  )

  it.live("joins text parts with a line break only where one is missing", () =>
    withStore(
      (output, fs) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({
            content: [
              { type: "text", text: "one\n" },
              { type: "text", text: "two" },
              { type: "text", text: "three" },
            ],
          })
          const outputPath = result.metadata?.outputPath
          expect(typeof outputPath).toBe("string")
          if (typeof outputPath !== "string") return
          expect(yield* fs.readFileString(outputPath)).toBe("one\ntwo\nthree")
          expect(result.content).toEqual([
            { type: "text", text: "one" },
            { type: "text", text: expect.stringMatching(/^\[showing lines 1-1 and 3-3 of 3 \(middle omitted\);/) },
            { type: "text", text: "three" },
          ])
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("preserves mixed content ordering", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const file = { type: "file" as const, uri: "file:///image.png", mime: "image/png" }
          const result = yield* output.truncate({
            content: [{ type: "text", text: "before" }, file, { type: "text", text: "after\nomitted" }],
          })
          expect(result.content).toEqual([
            { type: "text", text: "before" },
            file,
            {
              type: "text",
              text: expect.stringMatching(/^\[showing lines 1-1 and 3-3 of 3 \(middle omitted\); full output saved to /),
            },
            { type: "text", text: "omitted" },
          ])
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("skips results that report a truncation state", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const content: Tool.NormalizedResult["content"] = [{ type: "text", text: "one\ntwo" }]
        const truncated = { content, metadata: { truncated: true, source: "tool" } }
        const retained = { content, metadata: { truncated: false, source: "tool" } }
        expect(yield* output.truncate(truncated)).toBe(truncated)
        expect(yield* output.truncate(retained)).toBe(retained)
        // A stored result is not re-truncated under a smaller model budget.
        expect(yield* output.truncate(truncated, { contextLimit: 1_000 })).toBe(truncated)
        expect(yield* output.truncate(retained, { contextLimit: 1_000 })).toBe(retained)
      }),
    ),
  )

  it.live("scales the byte budget with the model context window", () =>
    withStore((output, fs) =>
      Effect.gen(function* () {
        const text = "x".repeat(200_000)
        const small = yield* output.truncate({ content: [{ type: "text", text }] }, { contextLimit: 8_000 })
        expect(small.metadata?.truncated).toBe(true)
        const outputPath = small.metadata?.outputPath
        expect(typeof outputPath).toBe("string")
        if (typeof outputPath !== "string") return
        expect(small.content).toEqual([
          { type: "text", text: text.slice(0, 1_024) },
          {
            type: "text",
            text: `[showing start and end of line 1 of 1 (middle omitted); full output saved to ${outputPath}]`,
          },
          { type: "text", text: text.slice(-1_024) },
        ])
        expect(yield* fs.readFileString(outputPath)).toBe(text)
        // A 200k-token model uses the default 50 KiB budget.
        const standard = yield* output.truncate(
          { content: [{ type: "text", text }] },
          { contextLimit: 200_000 },
        )
        expect(standard.content[0]).toEqual({ type: "text", text: text.slice(0, 25_600) })
        expect(standard.content.at(-1)).toEqual({ type: "text", text: text.slice(-25_600) })
        // A large context window keeps the output without truncating it.
        const large = yield* output.truncate({ content: [{ type: "text", text }] }, { contextLimit: 1_000_000 })
        expect(large).toEqual({ content: [{ type: "text", text }], metadata: { truncated: false } })
      }),
    ),
  )

  it.live("scales the line budget with the model context window", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`)
        const text = lines.join("\n")
        const small = yield* output.truncate({ content: [{ type: "text", text }] }, { contextLimit: 8_000 })
        expect(small.metadata?.truncated).toBe(true)
        expect(small.content).toEqual([
          { type: "text", text: lines.slice(0, 40).join("\n") },
          {
            type: "text",
            text: expect.stringMatching(/^\[showing lines 1-40 and 61-100 of 100 \(middle omitted\); full output saved to /),
          },
          { type: "text", text: lines.slice(60).join("\n") },
        ])
        const large = yield* output.truncate({ content: [{ type: "text", text }] }, { contextLimit: 1_000_000 })
        expect(large).toEqual({ content: [{ type: "text", text }], metadata: { truncated: false } })
      }),
    ),
  )

  it.live("falls back to the default budget for unknown or invalid context limits", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const text = "x".repeat(ToolOutput.MAX_BYTES + 10)
        for (const options of [
          undefined,
          {},
          { contextLimit: undefined },
          { contextLimit: 0 },
          { contextLimit: -1 },
          { contextLimit: Number.NaN },
          { contextLimit: Number.POSITIVE_INFINITY },
        ]) {
          const result = yield* output.truncate({ content: [{ type: "text", text }] }, options)
          expect(result.metadata?.truncated).toBe(true)
          expect(result.content[0]).toEqual({ type: "text", text: text.slice(0, 25_600) })
          expect(result.content[1]).toEqual({
            type: "text",
            text: expect.stringMatching(/^\[showing start and end of line 1 of 1 \(middle omitted\); full output saved to /),
          })
          expect(result.content[2]).toEqual({ type: "text", text: text.slice(-25_600) })
        }
      }),
    ),
  )

  it.live("keeps explicit configured limits over the model budget", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const text = "x".repeat(100)
          const result = yield* output.truncate({ content: [{ type: "text", text }] }, { contextLimit: 1_000_000 })
          expect(result.metadata?.truncated).toBe(true)
          expect(result.content[0]).toEqual({ type: "text", text: text.slice(0, 10) })
        }),
      { maxLines: 100, maxBytes: 20 },
    ),
  )

  it.live("marks results that fit without changing their content", () =>
    withStore((output) =>
      Effect.gen(function* () {
        const content = [{ type: "text" as const, text: "small" }]
        expect(yield* output.truncate({ content })).toEqual({ content, metadata: { truncated: false } })
      }),
    ),
  )

  it.live("does not count a trailing newline as another line", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          expect(yield* output.truncate({ content: [{ type: "text", text: "one\ntwo\n" }] })).toEqual({
            content: [{ type: "text", text: "one\ntwo\n" }],
            metadata: { truncated: false },
          })
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("reports a trailing newline omitted by the byte limit", () =>
    withStore(
      (output) =>
        Effect.gen(function* () {
          const result = yield* output.truncate({ content: [{ type: "text", text: "one\n" }] })
          expect(result.content).toEqual([
            { type: "text", text: "o" },
            {
              type: "text",
              text: expect.stringMatching(/^\[showing start and end of line 1 of 1 \(middle omitted\); full output saved to /),
            },
            { type: "text", text: "e\n" },
          ])
        }),
      { maxLines: 2, maxBytes: 3 },
    ),
  )

  it.live("keeps the head and tail of large output so final failure lines survive", () =>
    withStore(
      (output, fs) =>
        Effect.gen(function* () {
          const lines = Array.from({ length: 5_000 }, (_, index) =>
            index === 4_999 ? "FAIL test" : `line ${index + 1} ${"x".repeat(50)}`,
          )
          const text = lines.join("\n")
          expect(Buffer.byteLength(text)).toBeGreaterThan(256 * 1024)
          const result = yield* output.truncate({ content: [{ type: "text", text }] })
          expect(result.metadata?.truncated).toBe(true)
          const outputPath = result.metadata?.outputPath
          expect(typeof outputPath).toBe("string")
          if (typeof outputPath !== "string") return
          expect(yield* fs.readFileString(outputPath)).toBe(text)
          const first = result.content[0]
          const last = result.content.at(-1)
          expect(first?.type === "text" ? first.text : "").toContain("line 1 ")
          expect(last?.type === "text" ? last.text : "").toContain("FAIL test")
          expect(
            result.content.some((item) => item.type === "text" && item.text.includes("middle omitted")),
          ).toBe(true)
          expect(result.content.some((item) => item.type === "text" && item.text.includes(outputPath))).toBe(true)
        }),
    ),
  )

  it.live("uses file modification time when IDs wrap", () =>
    withStore((output, fs, root) =>
      Effect.gen(function* () {
        const directory = path.join(root, ToolOutput.DIRECTORY)
        const old = path.join(directory, ToolOutput.fileName(2 ** 36 - 1))
        const recent = path.join(directory, ToolOutput.fileName(2 ** 36 + 1))
        yield* fs.ensureDir(directory)
        yield* fs.writeFileString(old, "old")
        yield* fs.writeFileString(recent, "recent")
        yield* fs.utimes(old, new Date(), new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000))
        yield* output.cleanup()
        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
      }),
    ),
  )

  it.effect("only keeps the hourly cleanup timer armed while retained files exist", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const sleeps = yield* trackSleeps
        const layer = AppNodeBuilder.build(LayerNode.group([ToolOutput.node, FSUtil.node]), [
          Global.node.replace(Global.layerWith({ data: tmp.path })),
        ])
        yield* Effect.gen(function* () {
          const output = yield* ToolOutput.Service
          const fs = yield* FSUtil.Service
          const waitUntil = Effect.fnUntraced(function* <E>(predicate: Effect.Effect<boolean, E>) {
            const deadline = Date.now() + 10_000
            while (Date.now() < deadline) {
              if (yield* predicate) return
              yield* TestClock.withLive(Effect.sleep("1 millis"))
              yield* Effect.yieldNow
            }
            if (!(yield* predicate)) return yield* Effect.die(new Error("timed out waiting for tool-output sweeper"))
          })

          // Drain the initial empty-directory startup sweep and verify no timer was armed.
          yield* drain
          expect(sleeps.pending()).toBe(0)
          expect(sleeps.total()).toBe(0)

          // Saving a file wakes the hourly cleanup timer.
          const file = yield* output.save(new TextEncoder().encode("hello"), ".txt")
          yield* waitUntil(Effect.sync(() => sleeps.pending() === 1))
          expect(sleeps.pending()).toBe(1)

          // Backdate past the 7-day retention and advance 1 hour so the sweeper deletes it and parks again.
          yield* fs.utimes(file, new Date(), new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000))
          yield* TestClock.adjust("1 hour")
          yield* waitUntil(fs.exists(file).pipe(Effect.map((exists) => !exists && sleeps.pending() === 0)))
          expect(yield* fs.exists(file)).toBe(false)
          expect(sleeps.pending()).toBe(0)

          const before = sleeps.total()
          yield* TestClock.adjust("3 hours")
          yield* drain
          expect(sleeps.pending()).toBe(0)
          expect(sleeps.total()).toBe(before)
        }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, sleeps.clock))
      }),
    ),
  )
})
