export * as ReadDedup from "./read-dedup.js"

// Keeps bounded recent read fingerprints so repeated identical reads in one model step can be compacted.
// The tracker is per read-tool registration, so it never outlives the Location that owns it.
const MAX_SESSIONS = 64
const MAX_ENTRIES_PER_SESSION = 32
const TTL_MS = 5 * 60_000

export interface TrackInput {
  readonly sessionID: string
  readonly messageID: string
  readonly identity: string
  readonly hash: string
}

type Entry = {
  readonly messageID: string
  readonly hash: string
  expiresAt: number
}

export interface TrackerOptions {
  readonly maxSessions?: number
  readonly maxEntriesPerSession?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

export const createTracker = (options: TrackerOptions = {}) => {
  const maxSessions = options.maxSessions ?? MAX_SESSIONS
  const maxEntriesPerSession = options.maxEntriesPerSession ?? MAX_ENTRIES_PER_SESSION
  const ttlMs = options.ttlMs ?? TTL_MS
  const now = options.now ?? Date.now
  const sessions = new Map<string, Map<string, Entry>>()

  const prune = (current: number) => {
    for (const [sessionID, entries] of sessions) {
      for (const [identity, entry] of entries) {
        if (entry.expiresAt <= current) entries.delete(identity)
      }
      if (entries.size === 0) sessions.delete(sessionID)
    }
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
  }

  return {
    /**
     * Records a read fingerprint and returns true only when the same session already returned this exact
     * read in the same message. A new message always returns false, so later steps fall back to full content
     * where prompt trimming or compaction may have removed the earlier result.
     */
    seen(input: TrackInput) {
      const current = now()
      prune(current)
      const entries = sessions.get(input.sessionID) ?? new Map<string, Entry>()
      const previous = entries.get(input.identity)
      const unchanged =
        previous !== undefined &&
        previous.messageID === input.messageID &&
        previous.hash === input.hash &&
        previous.expiresAt > current
      // Refresh recency and expiry without growing the per-session map.
      entries.delete(input.identity)
      entries.set(input.identity, { messageID: input.messageID, hash: input.hash, expiresAt: current + ttlMs })
      while (entries.size > maxEntriesPerSession) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      sessions.delete(input.sessionID)
      sessions.set(input.sessionID, entries)
      return unchanged
    },
  }
}

export type Tracker = ReturnType<typeof createTracker>
