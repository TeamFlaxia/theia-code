export * as Pool from "./pool.js"

import { open } from "./client.js"
import type { Client } from "./client.js"
import { record } from "../../metrics/lsp.js"

const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const FAILURE_TTL_MS = 30_000

export interface Server {
  command: readonly string[]
  env?: Record<string, string>
  initialization?: Record<string, unknown>
  idleTimeoutMs?: number
  requestTimeoutMs?: number
}

export type Result = { readonly client: Client } | { readonly failure: string }

interface Entry {
  client: Client
  lastUsed: number
  idleTimeoutMs: number
  timer?: ReturnType<typeof setTimeout>
}

const entries = new Map<string, Entry>()
const failures = new Map<string, number>()
const starting = new Map<string, Promise<Client | undefined>>()

const keyOf = (server: Server, root: string) => [root, ...server.command].join("\u0000")

const failure = (server: Server): Result => ({
  failure: `Unable to start language server: ${server.command.join(" ")}`,
})

export function size(): number {
  return entries.size
}

/**
 * The shared client for `(root, command)`, started on first use. Returns a failure description instead of a client
 * while the key is blacklisted after a recent failed start.
 */
export async function get(server: Server, root: string): Promise<Result> {
  const key = keyOf(server, root)
  const failedAt = failures.get(key)
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_TTL_MS) return failure(server)

  const existing = entries.get(key)
  if (existing !== undefined) {
    if (existing.client.alive) {
      existing.lastUsed = Date.now()
      schedule(key, existing)
      return { client: existing.client }
    }
    untrack(key, existing)
  }

  let started = starting.get(key)
  if (started === undefined) {
    started = open({
      command: server.command,
      root,
      env: server.env,
      initialization: server.initialization,
      requestTimeoutMs: server.requestTimeoutMs,
    })
    starting.set(key, started)
  }
  const beforeStart = performance.now()
  const client = await started
  record({ type: "start", ok: client !== undefined, ms: Math.round(performance.now() - beforeStart) })
  if (starting.get(key) === started) starting.delete(key)
  if (client === undefined) {
    failures.set(key, Date.now())
    return failure(server)
  }

  const entry: Entry = {
    client,
    lastUsed: Date.now(),
    idleTimeoutMs: Math.max(1, server.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS),
  }
  entries.set(key, entry)
  schedule(key, entry)
  return { client }
}

/** The already-started live client for `(root, command)`, or undefined without starting one. */
export function peek(server: Server, root: string): Client | undefined {
  const key = keyOf(server, root)
  const entry = entries.get(key)
  if (entry === undefined || !entry.client.alive) return undefined
  entry.lastUsed = Date.now()
  schedule(key, entry)
  return entry.client
}

/** Closes every pooled client and forgets idle and blacklist state. */
export async function disposeAll(): Promise<void> {
  const closing = [...entries.values()]
  entries.clear()
  failures.clear()
  starting.clear()
  await Promise.all(
    closing.map(async (entry) => {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      await entry.client.close()
    }),
  )
}

function untrack(key: string, entry: Entry) {
  if (entries.get(key) === entry) entries.delete(key)
  if (entry.timer !== undefined) clearTimeout(entry.timer)
}

function schedule(key: string, entry: Entry, delay = entry.idleTimeoutMs) {
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  const timer = setTimeout(() => {
    void expire(key, entry)
  }, delay)
  timer.unref()
  entry.timer = timer
}

async function expire(key: string, entry: Entry) {
  if (entries.get(key) !== entry) return
  // A request or a diagnostics listener still needs the server; check back once the call finishes.
  if (entry.client.busy) {
    schedule(key, entry)
    return
  }
  const remaining = entry.idleTimeoutMs - (Date.now() - entry.lastUsed)
  if (remaining > 0) {
    schedule(key, entry, remaining)
    return
  }
  untrack(key, entry)
  await entry.client.close()
}
