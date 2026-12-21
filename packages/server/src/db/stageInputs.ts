import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { tokenStage } from "@dreamspan/shared/agentAudience.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"

/** A manual rerun may replace the selected attempt without touching the prose or version ID.
 * Keep only a digest in the snapshot metadata. No extra copy of private transcript content. */
export const stageInputStamp = (sql: SqlClient.SqlClient, token: string, versions: readonly string[]) =>
  Effect.gen(function* () {
    const stage = tokenStage(token)
    const rows = yield* sql`SELECT v.id, r.rollout_id, v.rollout_id AS combined,
      (SELECT json_group_array(json_array(t.id,t.kind,t.content) ORDER BY t.created_at,t.id)
        FROM turn_reminders t WHERE t.version_id=v.id AND t.slot_id=v.slot_id AND t.stage_id=${stage}) AS reminders
    FROM json_each(${JSON.stringify(versions)}) j
      JOIN versions v ON v.id=j.value
      LEFT JOIN stage_rollouts r ON r.version_id=v.id AND r.stage_id=${stage} ORDER BY j.key`
    return createHash("sha256")
      .update(JSON.stringify([token, rows]))
      .digest("hex")
  })

export const stageInputsMatch = (
  sql: SqlClient.SqlClient,
  token: string,
  summaryId: string,
  versions: readonly string[]
) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      stamp: string | null
    }>`SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))},'$.summaryJob.stageInputs') AS stamp
      FROM summaries s JOIN rollout_payloads p ON p.rollout_id=s.rollout_id WHERE s.id=${summaryId}`
    // Adopted, converted and manually authored summaries have no generation snapshot.
    return !row?.stamp || row.stamp === (yield* stageInputStamp(sql, token, versions))
  })
