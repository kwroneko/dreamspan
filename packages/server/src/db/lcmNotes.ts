import { agentToken } from "@dreamspan/shared/agentAudience.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"
import { noteAgentId, receivesNote } from "@dreamspan/shared/noteAudience.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { viewAt } from "./forkState.ts"
import { stateOfKeys } from "./stateRead.ts"

/** Common coverage is usable only with public inputs. A persistent reader can also use
 * inherited coverage when it still receives every note that influenced the request. */
export const excludedNotes = (audiences: ChatState["noteAudiences"], agent?: string) =>
  Object.keys(audiences ?? {}).filter((entity) => !receivesNote(audiences, { entity, doc: {} }, agent))

export const noteAccess = (excluded: readonly string[]) => {
  const hidden = new Set(excluded)
  // NULL predates provenance. It cannot prove the absence of a newly private input.
  return (json: string | null) =>
    !hidden.size || (json !== null && !(JSON.parse(json) as string[]).some((id) => hidden.has(id)))
}

/** Assembly already folded the effective routing, which can include edits after its history cut.
 * Other consumers resolve routing at a position on the fork in view. */
export type NoteSource = NonNullable<ChatState["noteAudiences"]> | string | null

export const noteAudiencesAt = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chatId: string,
  leaf: string | null
) {
  const state = yield* stateOfKeys(sql, chatId as ChatId, leaf as SlotId | null, yield* viewAt(sql, chatId, leaf), [
    "note.audience"
  ])
  return state.noteAudiences ?? {}
})

export const noteAccessAt = (
  sql: SqlClient.SqlClient,
  chatId: string,
  source: NoteSource,
  identities?: readonly string[],
  inlineAgent?: string
) =>
  Effect.gen(function* () {
    const token = agentToken(identities)
    const [ref, id] = token ? (JSON.parse(token.slice(7)) as [string, string]) : []
    // Per-turn inline compactions have a bare stage id. Only the executing assembly
    // can supply its qualified identity. A common planning job still has no agent.
    const agent = ref ? noteAgentId(ref, { id: id ?? "", kind: id ? "stage" : "reply" }) : inlineAgent
    const audiences =
      typeof source === "object" && source !== null ? source : yield* noteAudiencesAt(sql, chatId, source)
    return noteAccess(excludedNotes(audiences, agent))
  })

/** Screen by-id reads (queued parts, coverage ranges) without loading stored requests. */
export const blockedSummaries = (
  sql: SqlClient.SqlClient,
  summaries: readonly { readonly id: string }[],
  allowed: (json: string | null) => boolean
) =>
  Effect.gen(function* () {
    if (!summaries.length || allowed(null)) return new Set<string>()
    const rows = yield* sql<{ id: string; note_ids_json: string | null }>`
      SELECT s.id, s.note_ids_json FROM json_each(${JSON.stringify(summaries.map((s) => s.id))}) j
      JOIN summaries s ON s.id=j.value WHERE s.status <> 'failed'`
    return new Set(rows.filter((s) => !allowed(s.note_ids_json)).map((s) => s.id))
  })

/** Flatten immutable inputs once, including continuity before the chunk. A future selection
 * checks one small set per candidate, independent of the depth of the condensation tree. */
export const combinedNotes = (
  sql: SqlClient.SqlClient,
  direct: readonly string[] | null,
  summaries: readonly string[],
  compaction?: string | null
) =>
  Effect.gen(function* () {
    if (direct === null) return null
    const notes = new Set(direct)
    if (summaries.length || compaction) {
      const rows = yield* sql<{ ids: string | null }>`
        SELECT s.note_ids_json AS ids FROM json_each(${JSON.stringify(summaries)}) j
          LEFT JOIN summaries s ON s.id=j.value
        UNION ALL SELECT note_ids_json FROM provider_compactions WHERE id=${compaction ?? null}`
      if (rows.length !== summaries.length + Number(!!compaction)) return null
      for (const { ids } of rows) {
        if (ids === null) return null
        for (const id of JSON.parse(ids) as string[]) notes.add(id)
      }
    }
    return [...notes].sort()
  })
