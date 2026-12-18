import { pathToFileURL } from "url"

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Encodes one JSON-RPC message with a `Content-Length` header. */
export function frame(message: unknown): string {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

/** Splits a `Content-Length` framed buffer into complete messages and the partial remainder. */
export function parseFrames(buffer: string): { messages: unknown[]; rest: string } {
  const messages: unknown[] = []
  let rest = buffer
  for (;;) {
    const headerEnd = rest.indexOf("\r\n\r\n")
    if (headerEnd === -1) return { messages, rest }
    const header = rest.slice(0, headerEnd)
    const length = /Content-Length:\s*(\d+)/i.exec(header)
    if (length === null) {
      rest = rest.slice(headerEnd + 4)
      continue
    }
    const bytes = Buffer.from(rest.slice(headerEnd + 4))
    const size = Number(length[1])
    if (bytes.byteLength < size) return { messages, rest }
    messages.push(JSON.parse(bytes.subarray(0, size).toString()))
    rest = bytes.subarray(size).toString()
  }
}

export interface Options {
  command: readonly string[]
  root: string
  env?: Record<string, string>
  initialization?: Record<string, unknown>
  requestTimeoutMs?: number
}

export interface Notification {
  method: string
  params?: unknown
}

export interface Client {
  /** The capabilities the server announced in its `initialize` response. */
  readonly capabilities: Record<string, unknown>
  /** Whether the connection can still carry messages. */
  readonly alive: boolean
  /** Whether a request or a notification listener is currently waiting on the server. */
  readonly busy: boolean
  /** Sends a request and resolves with its result, or undefined on timeout, failure, or error response. */
  request(method: string, params?: unknown): Promise<unknown | undefined>
  notify(method: string, params?: unknown): Promise<void>
  /** Subscribes to server notifications; the returned function removes the subscription. */
  onNotification(listener: (notification: Notification) => void): () => void
  /** Shuts the server down, escalating to a kill when it does not exit promptly. */
  close(): Promise<void>
}

/**
 * Starts a language server over stdio and completes the `initialize` handshake. Resolves to the open client, or to
 * undefined when the command cannot be spawned or the handshake fails or times out.
 */
export async function open(options: Options): Promise<Client | undefined> {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  let child: Bun.Subprocess
  try {
    child = Bun.spawn([...options.command], {
      cwd: options.root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...environment, ...options.env },
    })
  } catch {
    return undefined
  }
  const stdin = child.stdin
  const stdout = child.stdout
  if (typeof stdin === "number" || stdin === undefined || typeof stdout === "number" || stdout === undefined) {
    child.kill()
    return undefined
  }

  let alive = true
  let capabilities: Record<string, unknown> = {}
  let nextId = 1
  const pending = new Map<number, { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }>()
  const listeners = new Set<(notification: Notification) => void>()

  const stop = () => {
    if (!alive) return
    alive = false
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve(undefined)
    }
    pending.clear()
    listeners.clear()
  }

  const settle = (id: number, value: unknown) => {
    const entry = pending.get(id)
    if (entry === undefined) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(value)
  }

  const send = (message: unknown) => {
    if (!alive) return
    try {
      stdin.write(frame(message))
      void stdin.flush()
    } catch {
      stop()
    }
  }

  const handle = (message: unknown) => {
    if (typeof message !== "object" || message === null) return
    const record = message as Record<string, unknown>
    if (typeof record.method === "string") {
      // A server-initiated request, such as `client/registerCapability`; acknowledge with a null result.
      if (record.id !== undefined && record.id !== null) {
        send({ jsonrpc: "2.0", id: record.id, result: null })
        return
      }
      const notification: Notification = { method: record.method, params: record.params }
      for (const listener of [...listeners]) listener(notification)
      return
    }
    if (typeof record.id !== "number") return
    settle(record.id, record.error === undefined ? record.result : undefined)
  }

  const read = async () => {
    const decoder = new TextDecoder()
    const reader = stdout.getReader()
    let buffer = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let parsed: { messages: unknown[]; rest: string }
        try {
          parsed = parseFrames(buffer)
        } catch {
          continue
        }
        buffer = parsed.rest
        for (const message of parsed.messages) handle(message)
      }
    } catch {
      // The stream closed under us; the client is unusable either way.
    } finally {
      stop()
    }
  }

  const request = (method: string, params?: unknown) =>
    new Promise<unknown | undefined>((resolve) => {
      if (!alive) {
        resolve(undefined)
        return
      }
      const id = nextId++
      const timer = setTimeout(() => settle(id, undefined), requestTimeoutMs)
      pending.set(id, { resolve, timer })
      send({ jsonrpc: "2.0", id, method, params })
    })

  const notify = async (method: string, params?: unknown) => {
    send({ jsonrpc: "2.0", method, params })
  }

  const close = async () => {
    if (!alive) return
    send({ jsonrpc: "2.0", id: nextId++, method: "shutdown" })
    send({ jsonrpc: "2.0", method: "exit" })
    stop()
    const timer = setTimeout(() => child.kill(), 1_000)
    timer.unref()
    await child.exited.catch(() => undefined)
    clearTimeout(timer)
  }

  const client: Client = {
    get capabilities() {
      return capabilities
    },
    get alive() {
      return alive
    },
    get busy() {
      return pending.size > 0 || listeners.size > 0
    },
    request,
    notify,
    onNotification(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close,
  }

  void read()

  const initialized = await request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(options.root).href,
    capabilities: {},
    ...options.initialization,
  })
  if (typeof initialized !== "object" || initialized === null) {
    await close()
    return undefined
  }
  const value = initialized as Record<string, unknown>
  capabilities =
    typeof value.capabilities === "object" && value.capabilities !== null
      ? (value.capabilities as Record<string, unknown>)
      : {}
  await notify("initialized", {})
  return client
}
