// Who receives a note on a branch (spec/NOTE-AUDIENCES.md): the writer's checks for a change of
// audience, and for an agent's writes to notes.
import type { ChatId, EntityId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  isMoveCompanion,
  noteAgentsOf,
  type NoteAudience,
  receivesNote,
  sameAudience,
  WRITER_AGENT
} from "@dreamspan/shared/noteAudience.ts"
import { FoldableEvent, foldState } from "@dreamspan/shared/state.ts"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { displayEndOf } from "./displayPath.ts"
import { onForkPath } from "./forks.ts"
import type { makeGraphWrites } from "./graphWrites.ts"
import { NotFound, StorageError } from "./ops.ts"
import type { ForkRow } from "./rows.ts"
import { stateEventRowsThrough } from "./stateRead.ts"
import { resolveStoryWorkflow } from "./workflowReads.ts"

const decodeEvent = Schema.decodeUnknownSync(FoldableEvent)

interface NotePosition {
  readonly chatId: ChatId
  readonly forkId: ForkId | null
  readonly slotId: SlotId | null
}

/** The operation a refused change names; its message is for the user (api/chatSetup.ts). */
const NOTE_AUDIENCE = "NoteAudience"
const refused = (message: string) => new StorageError({ reason: "constraint", operation: NOTE_AUDIENCE, message })

/** The branch's state where a change made at `slotId` shows: an insertion after the tip included. */
const stateHere = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, userId: UserId, at: NotePosition) {
  const [fork] = yield* sql<ForkRow>`SELECT f.* FROM forks f JOIN chats c ON c.id = f.chat_id
    WHERE f.id = coalesce(${at.forkId}, c.current_fork_id) AND c.id = ${at.chatId} AND c.owner_user_id = ${userId}
      AND c.deleted_at IS NULL AND f.deleted_at IS NULL`
  if (!fork) return yield* new NotFound({ entity: "fork", id: at.forkId ?? at.chatId })
  if (at.slotId !== null) {
    const [live] = yield* sql`SELECT id FROM slots
      WHERE id = ${at.slotId} AND chat_id = ${at.chatId} AND deleted_at IS NULL`
    if (!live || !(yield* onForkPath(sql, at.chatId, fork, at.slotId)))
      return yield* new NotFound({ entity: "slot", id: at.slotId })
  }
  const slotId =
    fork.tip_slot_id === at.slotId ? ((yield* displayEndOf(sql, at.chatId, fork)) as SlotId | null) : at.slotId
  const rows = yield* stateEventRowsThrough(sql, at.chatId, slotId, fork.id)
  const state = foldState(
    rows.map((row) => decodeEvent({ scope: row.scope, data: { key: row.key, value: JSON.parse(row.value_json) } }))
  )
  return { slotId, forkId: fork.id as ForkId, state }
})

/**
 * The agents a user may name: the chat's current workflow's, and any this note already had in
 * the chat, so an undo or a partial reassignment keeps those of a workflow it no longer uses.
 */
const checkAgents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: ChatId,
  state: ReturnType<typeof foldState>,
  note: EntityId | null,
  agents: ReadonlyArray<string>
) {
  const binding = state.workflowBinding
  const known = new Set<string>([WRITER_AGENT, ...(note === null ? [] : (state.noteAudiences?.[note] ?? []))])
  if (agents.some((id) => !known.has(id))) {
    const workflow = yield* resolveStoryWorkflow(sql, {
      userId,
      ...(binding === undefined ? {} : { workflowBinding: binding as never })
    }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    if (workflow) for (const agent of noteAgentsOf(workflow.workflowRef, workflow.doc)) known.add(agent.id)
  }
  if (note !== null && agents.some((id) => !known.has(id))) {
    const earlier = yield* sql<{ id: string }>`SELECT DISTINCT a.value AS id FROM state_events e,
      json_each(e.value_json, '$.agents') a
      WHERE e.chat_id = ${chatId} AND e.key = 'note.audience' AND json_extract(e.value_json, '$.note') = ${note}`
    for (const { id } of earlier) known.add(id)
  }
  const unknown = agents.find((id) => !known.has(id))
  if (unknown !== undefined) return yield* new NotFound({ entity: "agent", id: unknown })
})

const headDoc = (sql: SqlClient.SqlClient, note: string) =>
  sql<{ doc_json: string }>`SELECT h.doc_json FROM entity_refs r JOIN entity_revisions h ON h.id = r.head_revision_id
    WHERE r.entity_id = ${note}`.pipe(
    Effect.map(([row]) => (row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : {}))
  )

type Graph = Pick<ReturnType<typeof makeGraphWrites>, "insertStateEvent">

/** The user's change of a note's audience; the note's text, switch and place stay as they are. */
export const setNoteAudience = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  graph: Graph,
  userId: UserId,
  at: NotePosition,
  note: EntityId,
  agents: NoteAudience,
  expected: NoteAudience | undefined
) {
  const here = yield* stateHere(sql, userId, at)
  const current = here.state.noteAudiences?.[note] ?? null
  if (expected !== undefined && !sameAudience(current, expected))
    return yield* refused("Who receives this note was changed somewhere else. Nothing was changed here.")
  if (agents !== null) {
    if (isMoveCompanion(yield* headDoc(sql, note)))
      return yield* refused("This note hides a moved passage in the card, so every agent receives it.")
    yield* checkAgents(sql, userId, at.chatId, here.state, note, agents)
  }
  if (sameAudience(current, agents)) return
  yield* graph.insertStateEvent(
    userId,
    at.chatId,
    here.slotId,
    null,
    null,
    { key: "note.audience", value: { note, agents } },
    here.forkId
  )
})

/** A note just made, turned on for its first audience in the same transaction, the audience first. */
export const useNewNote = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  graph: Graph,
  userId: UserId,
  at: NotePosition,
  note: EntityId,
  agents: NoteAudience
) {
  const here = yield* stateHere(sql, userId, at)
  if (agents !== null) {
    yield* checkAgents(sql, userId, at.chatId, here.state, null, agents)
    yield* graph.insertStateEvent(
      userId,
      at.chatId,
      here.slotId,
      null,
      null,
      { key: "note.audience", value: { note, agents } },
      here.forkId
    )
  }
  yield* graph.insertStateEvent(
    userId,
    at.chatId,
    here.slotId,
    null,
    null,
    { key: "note.activate", value: { note } },
    here.forkId
  )
})

/**
 * Refuses a reply's write to a note its agent doesn't receive, checked again in the write's own
 * transaction: as for a note that isn't there. A switch turns a moved passage's whole group, so
 * every note of the group must be one the agent receives.
 */
export const checkAgentWrites = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  at: { readonly chatId: string; readonly slotId: string; readonly forkId: string | null },
  agent: string | undefined,
  notes: ReadonlyArray<{ readonly note: string; readonly switched: boolean }>
) {
  if (notes.length === 0) return
  const rows = yield* stateEventRowsThrough(sql, at.chatId as ChatId, at.slotId as SlotId, at.forkId)
  const audiences = foldState(
    rows.map((row) => decodeEvent({ scope: row.scope, data: { key: row.key, value: JSON.parse(row.value_json) } }))
  ).noteAudiences
  if (audiences === undefined || Object.keys(audiences).length === 0) return
  for (const { note, switched } of notes) {
    const group = switched
      ? (yield* sql<{ id: string }>`SELECT e.id FROM entities e
          JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
          JOIN entity_refs o ON o.entity_id = ${note} JOIN entity_revisions oh ON oh.id = o.head_revision_id
          WHERE e.kind = 'note' AND e.deleted_at IS NULL AND e.id != ${note}
            AND json_extract(h.doc_json, '$.move_group') = json_extract(oh.doc_json, '$.move_group')
            AND json_extract(h.doc_json, '$.owner.card') = json_extract(oh.doc_json, '$.owner.card')`).map((r) => r.id)
      : []
    for (const entity of [note, ...group])
      if (audiences[entity] && !receivesNote(audiences, { entity, doc: yield* headDoc(sql, entity) }, agent))
        return yield* new NotFound({ entity: "note", id: note })
  }
})
