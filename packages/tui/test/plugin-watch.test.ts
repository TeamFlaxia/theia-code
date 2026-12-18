import { afterEach, expect, jest, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createSourceWatcher } from "../src/plugin/watch"

afterEach(() => {
  jest.useRealTimers()
})

// Let real filesystem promises settle while timers stay fake.
async function flush() {
  for (let index = 0; index < 10; index++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function settle(predicate: () => boolean, turns = 2_000) {
  for (let turn = 0; turn < turns && !predicate(); turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return predicate()
}

test("does not schedule polling when nothing is missing and clears it on dispose", async () => {
  jest.useFakeTimers()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-watch-empty-"))
  const watcher = createSourceWatcher(() => {})
  try {
    expect(jest.getTimerCount()).toBe(0)
    await watcher.wait(path.join(root, "missing.ts"))
    expect(jest.getTimerCount()).toBe(1)
    watcher.dispose()
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    watcher.dispose()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("backs missing polling off to 5s and stops when the target appears", async () => {
  jest.useFakeTimers()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-watch-backoff-"))
  const target = path.join(root, "late.ts")
  let changes = 0
  const watcher = createSourceWatcher(() => {
    changes++
  })
  try {
    await watcher.wait(target)
    for (const delay of [250, 500, 1_000, 2_000, 4_000, 5_000]) {
      jest.advanceTimersByTime(delay - 1)
      await flush()
      expect(changes).toBe(0)
      jest.advanceTimersByTime(1)
      await flush()
      expect(changes).toBe(0)
    }
    // The delay is capped at 5s, not doubled to 10s.
    jest.advanceTimersByTime(4_999)
    await flush()
    expect(changes).toBe(0)
    await fs.writeFile(target, "export default 1")
    jest.advanceTimersByTime(1)
    expect(await settle(() => changes === 1)).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    watcher.dispose()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("a newly missing target resets the pending retry delay", async () => {
  jest.useFakeTimers()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-watch-reset-"))
  const first = path.join(root, "first.ts")
  const second = path.join(root, "second.ts")
  let changes = 0
  const watcher = createSourceWatcher(() => {
    changes++
  })
  try {
    await watcher.wait(first)
    jest.advanceTimersByTime(250)
    await flush()
    // The second poll is scheduled 500ms out; a new missing target should bring it back to 250ms.
    jest.advanceTimersByTime(300)
    await watcher.wait(second)
    await fs.writeFile(second, "export default 2")
    jest.advanceTimersByTime(249)
    await flush()
    expect(changes).toBe(0)
    jest.advanceTimersByTime(1)
    expect(await settle(() => changes === 1)).toBe(true)
  } finally {
    watcher.dispose()
    await fs.rm(root, { recursive: true, force: true })
  }
})
