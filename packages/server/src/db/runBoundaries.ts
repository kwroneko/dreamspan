import { characterIds, tokenStage } from "@dreamspan/shared/agentAudience.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { TurnCompaction } from "@dreamspan/shared/lcm.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { displayPositionSql, displaySlots, type PathPiece } from "./displayPath.ts"
import { originalSql, shownIn, shownVersionDeletedIn, slotDeletedIn } from "./forkState.ts"
import { isStretchView } from "./knowers.ts"
import { noteAccessAt } from "./lcmNotes.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { pathSegments } from "./pathSegments.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { recordedWorkflow } from "./stageInputs.ts"

/** Drive the read from sparse marker rows, never from every slot or transcript.
 * A local replacement's own attempt takes precedence even when it's ineligible. */
export const turnCompactions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chatId: string,
  leaf: string,
  fork: string | null,
  shown: { readonly pieces: readonly PathPiece[]; readonly end: number } | null,
  token: string,
  identities: readonly string[]
) {
  const stage = tokenStage(token)
  const chars = characterIds(identities)
  const viewer = sql`json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.viewer')`
  const visible = chars?.length
    ? sql`v.speaker_entity_id IN ${sql.in(chars)}
        AND ${isStretchView(chars) ? sql`${viewer} IS NULL` : sql`${viewer} IN ${sql.in(chars)}`}`
    : sql`${viewer} IS NULL`
  const path = shown ? displaySlots(sql, shown.pieces, 0, shown.end) : pathSegments(sql, chatId, leaf, null)
  const position = shown
    ? sql.literal(displayPositionSql("s"))
    : sql`(SELECT s.depth FROM segments g WHERE g.chain_id=s.chain_id AND s.depth BETWEEN g.lo AND g.hi)`
  const limit = 256
  const rows = yield* sql<{
    slot_id: SlotId
    version_id: VersionId
    rollout_id: string
    position: number
    event_id: string
    excerpt: string | null
    note_ids_json: string | null
  }>`${path}
    SELECT s.id AS slot_id, v.id AS version_id, b.rollout_id, ${position} AS position,
      b.event_id, b.excerpt, b.note_ids_json
    FROM run_boundaries b
    CROSS JOIN stage_rollouts sr INDEXED BY stage_rollouts_rollout
      ON sr.rollout_id=b.rollout_id AND sr.stage_id=${stage}
    CROSS JOIN slots s ON s.id=sr.slot_id
    CROSS JOIN versions v ON v.id=${shownIn(sql, fork, "s")}
    CROSS JOIN rollout_payloads p ON p.rollout_id=b.rollout_id
    WHERE b.chat_id=${chatId} AND (b.stage_id IS NULL OR b.stage_id=${stage})
      AND sr.chat_id=${chatId} AND sr.workflow_key=${recordedWorkflow(sql, token)} AND sr.continuity='persistent'
      AND sr.version_id=CASE WHEN v.fork_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stage_rollouts own WHERE own.version_id=v.id AND own.stage_id=${stage}
      ) THEN ${sql.literal(originalSql("v"))} ELSE v.id END
      AND ${position} IS NOT NULL AND NOT ${slotDeletedIn(sql, fork, "s")}
      AND NOT ${shownVersionDeletedIn(sql, fork, "v")} AND NOT ${contextExcludedIn(sql, fork)}
      AND ${visible}
    ORDER BY position DESC, b.ordinal DESC LIMIT ${limit + 1}`
  if (!rows.length) return []
  const allowed = yield* noteAccessAt(sql, chatId, leaf, identities)
  const turns: TurnCompaction[] = []
  // Never split the oldest turn or check note access against an incomplete group.
  const overflow = rows[limit]?.version_id
  for (const [version, group] of Map.groupBy(rows, (row) => row.version_id)) {
    if (version === overflow || !group.every((row) => allowed(row.note_ids_json))) continue
    const first = group[0]!
    turns.push({
      slotId: first.slot_id,
      versionId: first.version_id,
      rolloutId: first.rollout_id,
      number: first.position + 1,
      events: group.reverse().map(({ event_id, excerpt }) => ({
        id: `run:${event_id}`,
        preview: excerpt && excerpt.length > 240 ? excerpt.slice(0, 240) + "…" : (excerpt ?? "")
      }))
    })
  }
  return turns
})
