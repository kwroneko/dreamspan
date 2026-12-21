// The live history browser (ARCHITECTURE.md, "Agent history"): what one workflow agent received and
// did along a branch, a page of story turns at a time. Read-only, in a group of its own:
// AppCoreApi is at TypeScript's instantiation depth (TS2589).
//
// A stage id selects an agent in the current workflow, or "" for Reply. Excerpts travel with a page; a long text, a
// call's arguments and its whole result are read when their row is opened. Signatures and encrypted
// payloads are never sent.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, EntityId, ForkId, SlotId, VersionId } from "./chat.ts"
import { NotFound, ServerError } from "./errors.ts"

/** "" for Reply, else a workflow stage's id. */
export const HistoryStageId = Schema.String.check(Schema.isPattern(/^(?:[a-z0-9][a-z0-9_-]{0,63})?$/))

export const HistoryRunStatus = Schema.Literals(["running", "finished", "stopped", "failed"])
export type HistoryRunStatus = typeof HistoryRunStatus.Type

const HistoryContinuity = Schema.Literals(["persistent", "per_turn"])

export const HistoryAgent = Schema.Struct({
  stageId: Schema.String,
  name: Schema.String,
  /** Where the current workflow places it; null for an agent it no longer has. */
  position: Schema.NullOr(Schema.Literals(["upstream", "reply", "downstream", "background"])),
  /** The setting its next run uses; null for an agent the workflow no longer has. */
  continuity: Schema.NullOr(HistoryContinuity),
  /** The first turn of this branch recorded as one persistent agent's; null: none. */
  persistentFrom: Schema.NullOr(Schema.Struct({ slotId: SlotId, position: Schema.Int })),
  /** Its latest visible turn in this workflow and audience, if known. */
  last: Schema.NullOr(Schema.Struct({ slotId: SlotId, position: Schema.Int }))
})
export type HistoryAgent = typeof HistoryAgent.Type

const HistoryEventKind = Schema.Literals([
  "story",
  "cue",
  "handoff_in",
  "handoff_out",
  "thinking",
  "text",
  "user_input",
  "tool",
  "refusal",
  "compaction"
])

export const HistoryEvent = Schema.Struct({
  /** Stable across reads and between the live and the saved copy of the same event. */
  id: Schema.String,
  kind: HistoryEventKind,
  title: Schema.String,
  /** The start of its text; `truncated`: opening it reads the rest. */
  text: Schema.String,
  truncated: Schema.Boolean,
  /** A tool call's arguments and result are read when it is opened. */
  status: Schema.optionalKey(Schema.Literals(["running", "waiting", "done", "error"])),
  /** A handoff's other end; absent when the record doesn't say. */
  stageId: Schema.optionalKey(Schema.String),
  /** An eligible compaction in the same run stands in for it. */
  compacted: Schema.optionalKey(Schema.Boolean),
  /** A compaction's kind; `opaque`: its text is unavailable in this view. */
  compaction: Schema.optionalKey(
    Schema.Struct({
      scope: Schema.Literals(["run", "provider"]),
      opaque: Schema.Boolean,
      model: Schema.NullOr(Schema.String)
    })
  )
})
export type HistoryEvent = typeof HistoryEvent.Type

export const HistoryRun = Schema.Struct({
  rolloutId: Schema.String,
  versionId: VersionId,
  status: HistoryRunStatus,
  model: Schema.NullOr(Schema.String),
  /** Null: the run didn't record it. */
  continuity: Schema.NullOr(HistoryContinuity),
  /** Its recorded workflow or audience does not establish membership in the current history. */
  historicalOnly: Schema.optionalKey(Schema.Boolean),
  /** The inspector's stage for its saved request; null: a reply with one request of its own. */
  requestStageId: Schema.NullOr(Schema.String),
  background: Schema.Boolean,
  hasRequest: Schema.Boolean
})
export type HistoryRun = typeof HistoryRun.Type

/** One recorded run of the agent for a message: a swipe's, or one of a background agent's reruns. */
export const HistoryAttempt = Schema.Struct({
  rolloutId: Schema.String,
  versionId: VersionId,
  /** The swipe's place among the message's swipes, from 1. */
  swipe: Schema.Int,
  status: HistoryRunStatus,
  startedAt: Schema.NullOr(Schema.Number),
  /** The one the story uses now. */
  selected: Schema.Boolean
})
export type HistoryAttempt = typeof HistoryAttempt.Type

export const HistoryTurn = Schema.Struct({
  slotId: SlotId,
  versionId: VersionId,
  /** Zero-based place on the branch. */
  position: Schema.Int,
  writer: Schema.Literals(["human", "model"]),
  speakerEntityId: Schema.NullOr(EntityId),
  /** The message is kept out of requests. */
  excluded: Schema.Boolean,
  generating: Schema.Boolean,
  /** Fork-local visibility also governs live events that arrive after this read. */
  reasoningHidden: Schema.Boolean,
  /** Active provider coverage can end outside this page. */
  providerCovered: Schema.Boolean,
  /** Null: this agent has no recorded run for the shown swipe. */
  run: Schema.NullOr(HistoryRun),
  attempts: Schema.Array(HistoryAttempt),
  events: Schema.Array(HistoryEvent)
})
export type HistoryTurn = typeof HistoryTurn.Type

export const HistoryRange = Schema.Union([
  Schema.TaggedStruct("Bottom", {}),
  Schema.TaggedStruct("Older", { before: SlotId }),
  Schema.TaggedStruct("Newer", { after: SlotId }),
  Schema.TaggedStruct("Around", { slot: SlotId }),
  /** What a reader has loaded, read again; `last` null: through the branch's tip. */
  Schema.TaggedStruct("Span", { first: SlotId, last: Schema.NullOr(SlotId) })
])
export type HistoryRange = typeof HistoryRange.Type

export const HistoryPage = Schema.Struct({
  turns: Schema.Array(HistoryTurn),
  older: Schema.NullOr(SlotId),
  newer: Schema.NullOr(SlotId)
})
export type HistoryPage = typeof HistoryPage.Type

/** An event in full. */
export const HistoryEventDetail = Schema.Struct({
  text: Schema.String,
  /** A tool call's arguments as JSON. */
  args: Schema.NullOr(Schema.String)
})
export type HistoryEventDetail = typeof HistoryEventDetail.Type

const branch = {
  chatId: ChatId,
  forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
  /** As in GetLcmState, the character whose private history is being reviewed. */
  viewer: Schema.optionalKey(EntityId)
}
export const historyAttemptFields = {
  stageId: HistoryStageId,
  slotId: SlotId,
  versionId: VersionId,
  /** One of the attempts; absent: the version's latest. */
  rolloutId: Schema.optionalKey(Schema.String)
}

export class AgentHistoryApi extends RpcGroup.make(
  /** The branch's agents: the current workflow's, then those that only ran earlier. */
  Rpc.make("ListHistoryAgents", {
    payload: branch,
    success: Schema.Array(HistoryAgent),
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("ReadAgentHistory", {
    payload: { ...branch, stageId: HistoryStageId, range: HistoryRange },
    success: HistoryPage,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** One turn as a chosen attempt ran it. */
  Rpc.make("ReadAgentHistoryTurn", {
    payload: { ...branch, ...historyAttemptFields },
    success: HistoryTurn,
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("ReadAgentHistoryEvent", {
    payload: { ...branch, ...historyAttemptFields, eventId: Schema.String },
    success: HistoryEventDetail,
    error: Schema.Union([NotFound, ServerError])
  })
) {}
