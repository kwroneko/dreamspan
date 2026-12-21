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
        FROM turn_reminders t WHERE t.chat_id=s.chat_id AND t.version_id=v.id AND t.slot_id=v.slot_id AND t.stage_id=${stage}) AS reminders
    FROM json_each(${JSON.stringify(versions)}) j
      JOIN versions v ON v.id=j.value JOIN slots s ON s.id=v.slot_id
      LEFT JOIN stage_rollouts r ON r.version_id=v.id AND r.stage_id=${stage} ORDER BY j.key`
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
