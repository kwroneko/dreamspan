// A version's stage runs and reminders carried to the version that goes on from it: a split swipe
// that keeps some stages, an edit, Continue or a resumed reply (spec/PERSISTENT-AGENTS.md).
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { ContextSnapshot } from "../assembler/types.ts"
import { hydratePayloadValue } from "./rolloutPayloadCodec.ts"
import { originalSql } from "./forkState.ts"

interface Carried {
  readonly sourceVersionId: string
  readonly targetVersionId: string
  /** Continue cannot rely on its own rollout to find a pre-provenance Writer. */
  readonly continuing?: { readonly chatId: string; readonly rolloutId: string }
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
    if (input.continuing && !runs.some((run) => run.stage_id === "")) {
      const { chatId, rolloutId } = input.continuing
      const proof = yield* snapshotStageIdentity(sql, chatId, rolloutId)
      if (proof.persistentWriter && proof.key)
        yield* sql`INSERT INTO stage_rollouts (
            chat_id, slot_id, version_id, stage_id, rollout_id, workflow_key, continuity, created_at
          )
          SELECT chat_id, slot_id, ${targetVersionId}, '', id, ${proof.key}, 'persistent', ${now}
          FROM rollouts WHERE id = ${rolloutId} AND chat_id = ${chatId} AND slot_id IS NOT NULL`
    }
    const reminders = yield* sql<{
      id: string
      stage_id: string
      kind: string
      dedupe_key: string | null
    }>`
      SELECT id, stage_id, kind, dedupe_key FROM turn_reminders t
      WHERE version_id IN ${sourceIds(sql, sourceVersionId)}
        AND (version_id = ${sourceVersionId} OR NOT EXISTS (
          SELECT 1 FROM stage_rollouts own WHERE own.version_id = ${sourceVersionId} AND own.stage_id = t.stage_id
        ))
      ORDER BY created_at ASC, id ASC`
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

interface SnapshotIdentity {
  readonly key: string | null
  readonly persistentWriter: boolean
}

type LegacySnapshot = Pick<ContextSnapshot, "agentAssembly" | "sources"> & {
  readonly workflow?: {
    readonly key?: string
    readonly stages?: ReadonlyArray<{ readonly kind: string; readonly continuity?: string }>
  }
  readonly agent?: { readonly workflowKey?: string }
}

// Single-stage Writers used to have no stage row or workflow key. Their frozen assembly
// records continuity and pins the exact sequence of binding events. A ref's entity is fixed
// even as its head moves. Missing pins or an unbind cannot prove a workflow.
const pinnedWorkflow = (sql: SqlClient.SqlClient, chatId: string, snapshot: LegacySnapshot) =>
  Effect.gen(function* () {
    const ids = snapshot.sources?.events?.map((e) => e.id)
    if (!ids?.length) return null
    const [binding] = yield* sql<{ ref: string | null; entity: string | null }>`
      SELECT e.value_json ->> '$.ref' AS ref, r.entity_id AS entity
      FROM json_each(${JSON.stringify(ids)}) pin
      LEFT JOIN state_events e ON e.id = pin.value AND e.chat_id = ${chatId}
      LEFT JOIN entity_refs r ON r.id = (e.value_json ->> '$.ref')
      WHERE e.id IS NULL OR e.key IN ('workflow.binding', 'workflow.unbind')
      ORDER BY pin.key DESC LIMIT 1`
    return binding?.ref?.startsWith("builtin:") ? binding.ref : (binding?.entity ?? null)
  })

/** Frozen evidence for runs from before stage provenance was stored. Never inspect today's workflow. */
const identities = new WeakMap<SqlClient.SqlClient, Map<string, SnapshotIdentity>>()
export const snapshotStageIdentity = (sql: SqlClient.SqlClient, chatId: string, rolloutId: string) =>
  Effect.gen(function* () {
    let known = identities.get(sql)
    if (!known) identities.set(sql, (known = new Map()))
    const cached = known.get(rolloutId)
    if (cached) return cached
    const [row] = yield* sql<{ json: string | null; blob: Uint8Array | null }>`
      SELECT context_snapshot_json AS json, context_snapshot_blob AS blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
    const snapshot = yield* hydratePayloadValue<LegacySnapshot>(sql, row?.json, row?.blob)
    const assembly = snapshot?.agentAssembly
    const persistentWriter =
      (assembly?.stageKind === "reply" && assembly.stageContinuity === "persistent") ||
      snapshot?.workflow?.stages?.some((s) => s.kind === "reply" && s.continuity === "persistent") === true
    const key =
      snapshot?.workflow?.key ??
      snapshot?.agent?.workflowKey ??
      (snapshot && persistentWriter ? yield* pinnedWorkflow(sql, chatId, snapshot) : null)
    const identity = { key, persistentWriter }
    if (known.size >= 4096) known.clear()
    known.set(rolloutId, identity)
    return identity
  })
