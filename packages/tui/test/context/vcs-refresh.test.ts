import type { LocationRef } from "@opencode/client"
import { expect, test } from "bun:test"
import { createVcsRefresh } from "../../src/context/vcs"
import type { VcsSummary } from "../../src/util/vcs"

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function summary(label: string): VcsSummary {
  return { kind: "hg", label, detail: "clean", dirty: 0, conflict: false, files: [] }
}

function setup() {
  let target = "A"
  let current: VcsSummary | undefined
  const applied: Array<string | undefined> = []
  const calls: Deferred<VcsSummary>[] = []
  const waiters: Array<() => void> = []
  let controller!: ReturnType<typeof createVcsRefresh>

  controller = createVcsRefresh({
    enabled: () => true,
    canonical: () => target,
    locate: () => ({ location: { directory: `/repo/${target}` } as LocationRef, canonical: target }),
    detect: () => ({ kind: "hg", git: false }),
    collect: () => {
      const deferred = Promise.withResolvers<VcsSummary>()
      calls.push(deferred)
      for (const wake of waiters.splice(0)) wake()
      return deferred.promise
    },
    setSummary: (next) => {
      current = next
      applied.push(next?.label)
    },
  })

  async function nextCall(count: number) {
    while (calls.length < count) await new Promise<void>((resolve) => waiters.push(resolve))
    return calls[count - 1]!
  }

  async function flush() {
    for (let index = 0; index < 8; index++) await Promise.resolve()
  }

  return {
    controller,
    applied,
    current: () => current,
    nextCall,
    flush,
    switchTo(next: string) {
      target = next
      controller.invalidate()
      void controller.refresh()
    },
  }
}

test("discards a switch's in-flight result and does not carry it into a failed refresh", async () => {
  const state = setup()
  const first = state.controller.refresh()
  const a = await state.nextCall(1)

  state.switchTo("B")
  a.resolve(summary("A"))
  await first
  const b = await state.nextCall(2)
  await state.flush()

  expect(state.applied).not.toContain("A")
  expect(state.current()).toBeUndefined()

  b.reject(new Error("B failed"))
  await state.flush()
  expect(state.current()).toBeUndefined()
  expect(state.applied).not.toContain("A")
})

test("A → B → C ends on C without applying the discarded results", async () => {
  const state = setup()
  void state.controller.refresh()
  const a = await state.nextCall(1)

  state.switchTo("B")
  a.resolve(summary("A"))
  const b = await state.nextCall(2)
  await state.flush()
  expect(state.current()).toBeUndefined()

  state.switchTo("C")
  b.resolve(summary("B"))
  const c = await state.nextCall(3)
  await state.flush()
  expect(state.current()).toBeUndefined()

  c.resolve(summary("C"))
  await state.flush()
  expect(state.current()?.label).toBe("C")
  expect(state.applied).toEqual([undefined, undefined, "C"])
})

test("queueing another refresh invalidates the in-flight same-target result", async () => {
  const state = setup()
  void state.controller.refresh()
  const stale = await state.nextCall(1)

  void state.controller.refresh()
  stale.resolve(summary("stale"))
  const fresh = await state.nextCall(2)
  await state.flush()
  expect(state.applied).not.toContain("stale")

  fresh.resolve(summary("fresh"))
  await state.flush()
  expect(state.current()?.label).toBe("fresh")
})

test("keeps the previous summary when a same-target refresh fails", async () => {
  const state = setup()
  void state.controller.refresh()
  const first = await state.nextCall(1)
  first.resolve(summary("kept"))
  await state.flush()
  expect(state.current()?.label).toBe("kept")

  void state.controller.refresh()
  const second = await state.nextCall(2)
  second.reject(new Error("failed"))
  await state.flush()
  expect(state.current()?.label).toBe("kept")
})
