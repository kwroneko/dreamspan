// A version's stage runs and reminders carried to the version that goes on from it: a split swipe
// that keeps some stages, or a resumed reply (spec/PERSISTENT-AGENTS.md).
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { originalSql } from "./forkState.ts"

interface Carried {
  readonly sourceVersionId: string
  readonly targetVersionId: string
  /** The rollout a kept run now belongs to; undefined: it wasn't kept, so neither is its record. */
  readonly rolloutOf: (rolloutId: string) => string | undefined
  /** Whether a stage (raw id; `""` for the Writer) keeps its run. */
  readonly keeps: (stageId: string) => boolean
  readonly now: number
}

/** A branch's own copy of a message reads the records made under the message it copies. */
const sourceIds = (sql: SqlClient.SqlClient, versionId: string) =>
  sql`(SELECT ${versionId} UNION SELECT ${sql.literal(originalSql("v"))} FROM version_records v WHERE v.id = ${versionId})`

export const carryStageRecords = (sql: SqlClient.SqlClient, input: Carried) =>
  Effect.gen(function* () {
    const { sourceVersionId, targetVersionId, now } = input
    const runs = yield* sql<{ version_id: string; stage_id: string; rollout_id: string }>`
      SELECT version_id, stage_id, rollout_id FROM stage_rollouts
      WHERE version_id IN ${sourceIds(sql, sourceVersionId)} ORDER BY version_id = ${sourceVersionId} DESC`
    for (const run of runs) {
      const rolloutId = input.keeps(run.stage_id) ? input.rolloutOf(run.rollout_id) : undefined
      if (rolloutId === undefined) continue
      yield* sql`INSERT OR IGNORE INTO stage_rollouts (
          chat_id, slot_id, version_id, stage_id, rollout_id, parent_stage_rollout_id, workflow_key, continuity,
          history_start_slot_id, history_start_depth, history_depth, history_state_json, created_at
        )
        SELECT chat_id, slot_id, ${targetVersionId}, stage_id, ${rolloutId}, parent_stage_rollout_id, workflow_key,
          continuity, history_start_slot_id, history_start_depth, history_depth, history_state_json, ${now}
        FROM stage_rollouts WHERE version_id = ${run.version_id} AND stage_id = ${run.stage_id}`
    }
    const reminders = yield* sql<{
      id: string
      stage_id: string
      kind: string
      dedupe_key: string | null
    }>`
      SELECT id, stage_id, kind, dedupe_key FROM turn_reminders
      WHERE version_id IN ${sourceIds(sql, sourceVersionId)} ORDER BY created_at ASC, id ASC`
    for (const reminder of reminders) {
      if (!input.keeps(reminder.stage_id)) continue
      // A brief goes with the stage that wrote it.
      if (reminder.kind === "stage_handoff" && reminder.dedupe_key?.startsWith("handoff:")) {
        const arrow = reminder.dedupe_key.indexOf("->")
        const from = arrow > "handoff:".length ? reminder.dedupe_key.slice("handoff:".length, arrow) : ""
        if (from && !input.keeps(from)) continue
      }
      yield* sql`INSERT INTO turn_reminders (
          id, chat_id, slot_id, version_id, stage_id, kind, dedupe_key, title, content, meta_json, created_at
        )
        SELECT ${uuidv7()}, chat_id, slot_id, ${targetVersionId}, stage_id, kind, dedupe_key, title, content, meta_json, ${now}
        FROM turn_reminders WHERE id = ${reminder.id}`
    }
  })
