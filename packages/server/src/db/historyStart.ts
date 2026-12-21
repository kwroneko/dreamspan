import { Effect } from "effect"
import type { SqlClient, SqlError } from "effect/sql"
import type { HistoryStart, WireContext } from "../assembler/types.ts"
import { type PathPiece, positionOf, slotPlace } from "./displayPath.ts"
import { sqlSentMeta, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"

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
  readonly persistent?: boolean
}

interface HistoryStartRow {
  readonly slot_id: string | null
  readonly depth: number
  readonly state_json: string | null
  readonly checkpoint_sent: string | null
  readonly rollout_slot_id: string
}

/** The rollouts `r` of the character's view in `scope`. */
const viewerFilterOf = (sql: SqlClient.SqlClient, scope: HistoryStartScope | undefined) =>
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
              WHERE v.rollout_id = r.id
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

/**
 * A stage's own previous history start (spec/PERSISTENT-AGENTS.md): from the runs of that stage of
 * that workflow, so what another stage summarized or left out never moves it. The nearest one on
 * the path, in the version shown or in an alternative, as `previousHistoryStart` reads replies'.
 */
const previousStageStart = (
  sql: SqlClient.SqlClient,
  userId: string,
  chatId: string,
  leaf: string | null,
  stage: HistoryStartStage,
  scope?: HistoryStartScope
) => {
  // A single-stage Writer kept its start on the rollout. A continued version's own plain
  // rollout has a different start, so follow the carried stage record to the original.
  const writer = stage.stageId === ""
  const depth = writer ? sql`coalesce(sr.history_depth, r.history_depth)` : sql`sr.history_depth`
  const viewer = sql`json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.viewer')`
  const identities = scope?.identities
  return sql<HistoryStartRow>`
  WITH RECURSIVE candidates AS MATERIALIZED (
    SELECT sr.rollout_id, sr.slot_id, ${depth} AS history_depth,
      CASE WHEN sr.history_depth IS NULL THEN r.history_start_slot_id ELSE sr.history_start_slot_id END AS history_start_slot_id,
      coalesce(sr.history_start_depth, r.history_start_depth) AS history_start_depth,
      sr.history_state_json, sr.history_depth IS NULL AS use_rollout, sr.created_at
    FROM stage_rollouts sr JOIN rollouts r ON r.id = sr.rollout_id
    WHERE sr.chat_id = ${chatId} AND sr.stage_id = ${stage.stageId} AND sr.workflow_key = ${stage.workflowKey}
      AND sr.continuity = ${stage.persistent ? "persistent" : "per_turn"}
      AND ${depth} IS NOT NULL
      AND ${depth} <= (SELECT depth FROM slots WHERE id = ${leaf} AND chat_id = ${chatId})
      AND EXISTS (SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM rollout_payloads p WHERE p.rollout_id = r.id
        AND ${identities?.length ? sql`${viewer} IN ${sql.in(identities)}` : sql`${viewer} IS NULL`})
  ), path(id, depth) AS MATERIALIZED (
    SELECT id, depth FROM slots WHERE id = ${leaf} AND chat_id = ${chatId} AND EXISTS (SELECT 1 FROM candidates)
    UNION ALL
    SELECT s.parent_slot_id, p.depth - 1 FROM path p JOIN slots s ON s.id = p.id
    WHERE p.depth > (SELECT min(min(history_depth, history_start_depth)) FROM candidates)
  )
  SELECT c.history_start_slot_id AS slot_id, c.history_start_depth AS depth, c.slot_id AS rollout_slot_id,
    CASE WHEN c.use_rollout THEN
      (SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.historyStart.state') FROM rollout_payloads p
        WHERE p.rollout_id = c.rollout_id)
      ELSE c.history_state_json END AS state_json,
    ${writer
      ? sql`(SELECT json_extract(${sql.literal(sqlSentMeta("p"))}, '$.historyCheckpointSent') FROM rollout_payloads p
          WHERE p.rollout_id = c.rollout_id)`
      : sql`(SELECT e.value ->> '$.historyCheckpointSent' FROM rollout_payloads p,
          json_each(${sql.literal(sqlSentMeta("p"))}, '$.stages') e
          WHERE p.rollout_id = c.rollout_id AND e.key = ${stage.stageId})`} AS checkpoint_sent
  FROM candidates c
  WHERE c.slot_id IN (SELECT id FROM path)
    AND (c.history_start_slot_id IS NULL OR c.history_start_slot_id IN (SELECT id FROM path))
  ORDER BY c.history_depth DESC, c.created_at DESC, c.rollout_id DESC LIMIT 1`
}

/**
 * The previous start for `stage`. The Writer's is its reply's rollout's; in a workflow of several
 * stages that rollout is the whole turn's, and the Writer's own start is on its stage record.
 */
const previousStartOf = (
  sql: SqlClient.SqlClient,
  userId: string,
  chatId: string,
  leaf: string | null,
  scope: HistoryStartScope | undefined,
  stage: HistoryStartStage | undefined
): Effect.Effect<HistoryStartRow | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    if (stage && (stage.stageId !== "" || stage.persistent))
      return stage.workflowKey === null
        ? undefined
        : (yield* previousStageStart(sql, userId, chatId, leaf, stage, scope))[0]
    const [row] = yield* previousHistoryStart(sql, userId, chatId, leaf, scope)
    if (!row) return undefined
    const [own] = yield* sql<Pick<HistoryStartRow, "slot_id" | "depth" | "state_json">>`
      SELECT history_start_slot_id AS slot_id, history_start_depth AS depth, history_state_json AS state_json
      FROM stage_rollouts WHERE rollout_id = ${row.rollout_id} AND stage_id = '' AND history_depth IS NOT NULL
      ORDER BY created_at DESC LIMIT 1`
    return own ? { ...row, ...own } : row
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
    const row = yield* previousStartOf(sql, userId, chatId, leaf, scope, stage)
    if (row === undefined || shown === null) return row
    const place = yield* slotPlace(sql, chatId, row.slot_id ?? row.rollout_slot_id)
    const position = place === null ? null : positionOf(shown.pieces, place)
    return position === null ? undefined : { ...row, depth: position }
  })
