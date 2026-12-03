export * as SessionSearch from "./session-search.js"

import { Schema } from "effect"
import { Session } from "./session.js"
import { SessionMessage } from "./session-message.js"
import { optional } from "./schema.js"

export interface SessionSummary extends Schema.Schema.Type<typeof SessionSummary> {}
export const SessionSummary = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.String,
  directory: Schema.String,
  created: Schema.String,
  updated: Schema.String,
  parentID: Session.ID.pipe(optional),
}).annotate({ identifier: "SessionSearch.SessionSummary" })

export interface Match extends Schema.Schema.Type<typeof Match> {}
export const Match = Schema.Struct({
  messageID: SessionMessage.ID.pipe(optional),
  type: Schema.String,
  time: Schema.String,
  snippet: Schema.String,
}).annotate({ identifier: "SessionSearch.Match" })

export interface SearchResult extends Schema.Schema.Type<typeof SearchResult> {}
export const SearchResult = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.String,
  directory: Schema.String,
  created: Schema.String,
  updated: Schema.String,
  parentID: Session.ID.pipe(optional),
  matches: Schema.Array(Match),
}).annotate({ identifier: "SessionSearch.SearchResult" })

export interface SearchOutput extends Schema.Schema.Type<typeof SearchOutput> {}
export const SearchOutput = Schema.Struct({
  next: Schema.NullOr(Schema.Number).pipe(optional),
  results: Schema.Array(SearchResult).pipe(optional),
  sessions: Schema.Array(SessionSummary).pipe(optional),
}).annotate({ identifier: "SessionSearch.SearchOutput" })
