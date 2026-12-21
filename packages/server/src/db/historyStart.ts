import { DEFAULT_WORKFLOW_REF } from "@dreamspan/shared/builtins/workflows.ts"
import { Effect } from "effect"
import type { SqlClient, Statement } from "effect/sql"
import type { HistoryStart, WireContext } from "../assembler/types.ts"
import {
  displayLength,
  displayPositionSql,
  displaySlots,
  type PathPiece,
  positionOf,
  slotPlace
} from "./displayPath.ts"
import { originalSql, shownIn, shownVersionDeletedIn, slotDeletedIn, viewAt } from "./forkState.ts"
import { hasVersionPayload } from "./libraryAttachments.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { pathSegments } from "./pathSegments.ts"
import { hydratePayloadValue, sqlSentMeta, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"

export interface HistoryStartScope {
  /** True when the active context view is non-shared (e.g. Separate contexts). */
  readonly separate: boolean
  /**
   * The speaking character's identities (`[viewer, ...aliases]`) when history is filtered to one
   * character's view; `null` when viewing the whole path (narrator / persona).
   */
  readonly identities: ReadonlyArray<string> | null
}

/** The stage whose own history start is asked for: `""` is the Writer. */
export interface HistoryStartStage {
  readonly stageId: string
  readonly workflowKey: string | null
  readonly persistent: boolean
}

interface HistoryStartRow {
  readonly slot_id: string | null
  readonly depth: number
  readonly state_json: string | null
  readonly checkpoint_sent: string | null
  readonly rollout_slot_id: string
}

/** The rollouts `r` of the character's view in `scope`; `version` is the message each wrote or served. */
const viewerFilterOf = (
  sql: SqlClient.SqlClient,
  scope: HistoryStartScope | undefined,
  version = sql`v.rollout_id = r.id`
) =>
  !scope?.separate
    ? sql`1 = 1`
    : scope.identities && scope.identities.length > 0
      ? sql`(
          EXISTS (
            SELECT 1 FROM rollout_payloads p
            WHERE p.rollout_id = r.id
              AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.viewer') IN ${sql.in(scope.identities)}
          )
          OR (
            NOT EXISTS (
              SELECT 1 FROM rollout_payloads p
              WHERE p.rollout_id = r.id
                AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.viewer') IS NOT NULL
            )
            AND EXISTS (
              SELECT 1 FROM versions v
              WHERE ${version}
                AND v.speaker_entity_id IN ${sql.in(scope.identities)}
            )
          )
        )`
      : sql`NOT EXISTS (
          SELECT 1 FROM rollout_payloads p
          WHERE p.rollout_id = r.id
            AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.viewer') IS NOT NULL
        )`

export const previousHistoryStart = (
  sql: SqlClient.SqlClient,
  userId: string,
  chatId: string,
  leaf: string | null,
  scope?: HistoryStartScope
) => {
  const viewerFilter = viewerFilterOf(sql, scope)
  return sql<HistoryStartRow & { readonly rollout_id: string }>`
  WITH RECURSIVE candidates AS MATERIALIZED (
    SELECT r.id, r.slot_id, r.history_start_slot_id, r.history_start_depth, r.history_depth
    FROM rollouts r INDEXED BY rollouts_history
    WHERE r.chat_id = ${chatId} AND r.history_depth IS NOT NULL
      AND r.history_depth <= (SELECT depth FROM slots WHERE id = ${leaf} AND chat_id = ${chatId})
      AND EXISTS (SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM stage_rollouts sr WHERE sr.rollout_id = r.id)
      AND ${viewerFilter}
  ), path(id, depth) AS MATERIALIZED (
    SELECT id, depth FROM slots WHERE id = ${leaf} AND chat_id = ${chatId} AND EXISTS (SELECT 1 FROM candidates)
    UNION ALL
    SELECT s.parent_slot_id, p.depth - 1 FROM path p JOIN slots s ON s.id = p.id
    WHERE p.depth > (SELECT min(min(history_depth, history_start_depth)) FROM candidates)
  )
  SELECT r.history_start_slot_id AS slot_id, r.history_start_depth AS depth, r.slot_id AS rollout_slot_id, r.id AS rollout_id,
    (SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.historyStart.state') FROM rollout_payloads p WHERE p.rollout_id = r.id) AS state_json,
    (SELECT json_extract(${sql.literal(sqlSentMeta("p"))}, '$.historyCheckpointSent') FROM rollout_payloads p WHERE p.rollout_id = r.id) AS checkpoint_sent
  FROM candidates r
  WHERE r.slot_id IN (SELECT id FROM path)
    AND (r.history_start_slot_id IS NULL OR r.history_start_slot_id IN (SELECT id FROM path))
  ORDER BY r.history_depth DESC, r.id DESC LIMIT 1`
}

/** The workflow a rollout's frozen snapshot names. Snapshots never change, so it's read once. */
const snapshotWorkflowKeys = new WeakMap<SqlClient.SqlClient, Map<string, string | null>>()
export const snapshotWorkflowKey = (sql: SqlClient.SqlClient, rolloutId: string) =>
  Effect.gen(function* () {
    let known = snapshotWorkflowKeys.get(sql)
    if (!known) snapshotWorkflowKeys.set(sql, (known = new Map()))
    const cached = known.get(rolloutId)
    if (cached !== undefined) return cached
    const [row] = yield* sql<{ json: string | null; blob: Uint8Array | null }>`
      SELECT context_snapshot_json AS json, context_snapshot_blob AS blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
    const snapshot = yield* hydratePayloadValue<{ readonly workflow?: { readonly key?: unknown } }>(
      sql,
      row?.json,
      row?.blob
    )
    const key = typeof snapshot?.workflow?.key === "string" ? snapshot.workflow.key : null
    if (known.size >= 4096) known.clear()
    known.set(rolloutId, key)
    return key
  })

/** Used by replay and checkpoints. Prefer the shown copy's own run over the original's.
 * SQLite's ORDER BY can't refer to the outer version directly. */
export const selectedStageRun = (
  sql: SqlClient.SqlClient,
  stageId: string,
  workflowKey: string | null,
  continuity: "persistent" | "per_turn",
  column: Statement.Fragment
) => sql`(SELECT run.value FROM (SELECT ${column} AS value, sr.version_id = v.id AS own
  FROM stage_rollouts sr JOIN rollouts r ON r.id = sr.rollout_id JOIN rollout_payloads p ON p.rollout_id = r.id
  WHERE sr.version_id IN (v.id, o.id) AND sr.stage_id = ${stageId} AND sr.continuity = ${continuity}
    AND (sr.workflow_key IS NULL OR sr.workflow_key = ${workflowKey})
    AND r.status NOT IN ('created', 'running')) run
  ORDER BY run.own DESC LIMIT 1)`

/** Only the Writer running alone keeps its checkpoint on the enclosing rollout. Resolve
 * both the attempt and its start on the fork's display path, including inserted slots. */
const previousStageStart = (
  sql: SqlClient.SqlClient,
  userId: string,
  chatId: string,
  leaf: string,
  shown: { readonly pieces: ReadonlyArray<PathPiece> } | null,
  stage: HistoryStartStage,
  scope?: HistoryStartScope
) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, leaf)
    const { stageId, workflowKey, persistent } = stage
    const selected = selectedStageRun(
      sql,
      stageId,
      workflowKey,
      persistent ? "persistent" : "per_turn",
      sql`sr.version_id`
    )
    // Locate candidates by chain, without materializing the whole path for each request.
    const path = shown
      ? displaySlots(sql, shown.pieces, 0, displayLength(shown.pieces) - 1)
      : pathSegments(sql, chatId, leaf, null)
    const position = (alias: string) =>
      sql.literal(
        shown
          ? displayPositionSql(alias)
          : `(SELECT ${alias}.depth FROM segments g
             WHERE g.chain_id = ${alias}.chain_id AND ${alias}.depth BETWEEN g.lo AND g.hi)`
      )
    const start = sql`CASE WHEN sr.history_depth IS NOT NULL THEN sr.history_start_slot_id ELSE r.history_start_slot_id END`
    const candidate = (offset: number) => sql<HistoryStartRow & { rollout_id: string; workflow_key: string | null }>`
      ${path}
      SELECT x.id AS slot_id, coalesce(${position("x")}, ${position("s")}) AS depth, s.id AS rollout_slot_id,
        sr.rollout_id, sr.workflow_key,
        CASE WHEN sr.history_depth IS NOT NULL THEN sr.history_state_json
          ELSE json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.historyStart.state') END AS state_json,
        coalesce((SELECT e.value ->> '$.historyCheckpointSent'
          FROM json_each(${sql.literal(sqlSentMeta("p"))}, '$.stages') e
          WHERE CASE WHEN ${stageId} = '' THEN e.value ->> '$.stageKind' = 'reply' ELSE e.key = ${stageId} END),
          CASE WHEN ${stageId} = '' THEN json_extract(${sql.literal(sqlSentMeta("p"))}, '$.historyCheckpointSent') END
        ) AS checkpoint_sent
      FROM stage_rollouts sr JOIN slots s ON s.id = sr.slot_id
        JOIN versions v ON v.id = ${shownIn(sql, fork, "s")}
        JOIN versions o ON o.id = ${sql.literal(originalSql("v"))}
        JOIN rollouts r ON r.id = sr.rollout_id JOIN rollout_payloads p ON p.rollout_id = r.id
        LEFT JOIN slots x ON x.id = ${start}
      WHERE sr.chat_id = ${chatId} AND sr.stage_id = ${stageId} AND sr.version_id = ${selected}
        AND (sr.history_depth IS NOT NULL OR (${stageId} = '' AND r.history_depth IS NOT NULL))
        AND ${position("s")} IS NOT NULL AND (${start} IS NULL OR ${position("x")} <= ${position("s")})
        AND EXISTS (SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL)
        AND NOT ${slotDeletedIn(sql, fork, "s")} AND NOT ${shownVersionDeletedIn(sql, fork, "v")}
        AND ${contextExcludedIn(sql, fork)} = 0
        AND ((v.status <> 'failed' AND ${hasVersionPayload(sql)}) OR p.transcript_json IS NOT NULL)
        AND ${viewerFilterOf(sql, scope, sql`v.id = sr.version_id`)}
      ORDER BY ${position("s")} DESC LIMIT 1 OFFSET ${offset}`
    // Only legacy records can require looking past the newest eligible attempt.
    for (let offset = 0; ; offset++) {
      const [row] = yield* candidate(offset)
      if (!row || (row.workflow_key ?? (yield* snapshotWorkflowKey(sql, row.rollout_id))) === workflowKey) return row
    }
  })

/** The latest payload can advance its own view's checkpoint once the marker has been sent. */
export const withHistoryCheckpoint = (
  state: NonNullable<HistoryStart["state"]>,
  checkpoint: WireContext["historyCheckpointSent"]
): NonNullable<HistoryStart["state"]> =>
  checkpoint === undefined
    ? state
    : checkpoint.viewer === null
      ? { ...state, cacheHistory: checkpoint.digest }
      : { ...state, cacheHistoryByView: { ...state.cacheHistoryByView, [checkpoint.viewer]: checkpoint.digest } }

/**
 * The previous history start on the path to `leaf` (`previousHistoryStart`). In a fork with
 * insertions, `shown` is its display path through the leaf (`displayThrough`), and the depth
 * returned is the start's position there (spec/MESSAGE-INSERT.md §3.2), which the assembler
 * compares with the positions it reads; a start at the target itself (no slot) is its
 * rollout's message. The recorded depths stay structural: the candidate walk needs them.
 * Undefined when there's none, or when the start isn't on the display path.
 */
export const previousStartIn = (
  sql: SqlClient.SqlClient,
  userId: string,
  chatId: string,
  leaf: string | null,
  shown: { readonly pieces: ReadonlyArray<PathPiece> } | null,
  scope?: HistoryStartScope,
  stage?: HistoryStartStage
) =>
  Effect.gen(function* () {
    if (leaf === null) return undefined
    if (stage?.workflowKey) {
      const own = yield* previousStageStart(sql, userId, chatId, leaf, shown, stage, scope)
      if (own || stage.workflowKey !== DEFAULT_WORKFLOW_REF) return own
    }
    // Only ordinary replies and Workshops can inherit an unscoped legacy checkpoint.
    if (stage && (stage.persistent || stage.stageId !== "")) return undefined
    const [row] = yield* previousHistoryStart(sql, userId, chatId, leaf, scope)
    if (row === undefined || shown === null) return row
    const place = yield* slotPlace(sql, chatId, row.slot_id ?? row.rollout_slot_id)
    const position = place === null ? null : positionOf(shown.pieces, place)
    return position === null ? undefined : { ...row, depth: position }
  })
