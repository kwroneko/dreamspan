import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { tokenStage } from "@dreamspan/shared/agentAudience.ts"
import { originalSql } from "./forkState.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"

/** Summary selectors use the workflow ref. Recorded runs use its stable library entity.
 * Revisions of the same ref keep their history. Built-in refs are already their own keys. */
export const recordedWorkflow = (sql: SqlClient.SqlClient, token: string) => {
  const [ref] = JSON.parse(token.slice("@agent:".length)) as [string, string]
  return sql`coalesce((SELECT entity_id FROM entity_refs WHERE id=${ref}),${ref})`
}

/** A manual rerun may replace the selected attempt without touching the prose or version ID.
 * Keep only a digest in the snapshot metadata. No extra copy of private transcript content. */
export const stageInputStamp = (sql: SqlClient.SqlClient, token: string, versions: readonly string[]) =>
  Effect.gen(function* () {
    const stage = tokenStage(token)
    const workflow = recordedWorkflow(sql, token)
    const rows = yield* sql`SELECT v.id, r.rollout_id,r.workflow_key, r.continuity, r.history_start_slot_id,
      (SELECT json_group_array(json_array(t.id,t.kind,t.content,t.meta_json) ORDER BY t.created_at,t.id)
        FROM turn_reminders t WHERE t.chat_id=s.chat_id AND t.version_id=v.id AND t.slot_id=v.slot_id AND t.stage_id=${stage}
          AND (r.rollout_id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM stage_rollouts other WHERE other.version_id=v.id AND other.stage_id=${stage}))) AS reminders
    FROM json_each(${JSON.stringify(versions)}) j
      JOIN versions v ON v.id=j.value JOIN slots s ON s.id=v.slot_id
      LEFT JOIN stage_rollouts r ON r.version_id IN (v.id,${sql.literal(originalSql("v"))}) AND r.stage_id=${stage}
        AND r.continuity='persistent' AND (r.workflow_key IS NULL OR r.workflow_key=${workflow})
      ORDER BY j.key,r.version_id`
    return createHash("sha256")
      .update(JSON.stringify([token, rows]))
      .digest("hex")
  })

export const stageDependencies = (sql: SqlClient.SqlClient, summaryId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      meta: string | null
    }>`SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))},'$.summaryJob') AS meta
      FROM summaries s JOIN rollout_payloads p ON p.rollout_id=s.rollout_id WHERE s.id=${summaryId}`
    return row?.meta
      ? (JSON.parse(row.meta) as Pick<
          NonNullable<import("../assembler/types.ts").ContextSnapshot["summaryJob"]>,
          "stageInputs" | "stagePrior"
        >)
      : undefined
  })
