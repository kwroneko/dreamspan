import { lineageCte } from "./forkLabels.ts"
import { withFork } from "./forkState.ts"
// Summary material is shared; choices and requests use the same frozen lineage as messages.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { effectiveOverride, inFork, viewAt, writeOverride } from "./forkState.ts"
import { NotFound } from "./ops.ts"

export const inSummaryFork =
  (sql: SqlClient.SqlClient, userId: UserId, summaryId: string, forkId?: string | null) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ chat_id: string; last_slot_id: string }>`SELECT s.chat_id,s.last_slot_id
      FROM summaries s JOIN chats c ON c.id=s.chat_id WHERE s.id=${summaryId}
      AND c.owner_user_id=${userId} AND c.deleted_at IS NULL`
      if (!row) return yield* new NotFound({ entity: "summary", id: summaryId })
      return yield* effect.pipe(inFork(sql, row.chat_id, forkId, null))
    })

export const inJobFork =
  (sql: SqlClient.SqlClient, jobId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const [job] = yield* sql<{
        chat_id: string
        fork_id: string | null
        last_slot_id: string
      }>`SELECT chat_id,fork_id,last_slot_id FROM summarization_jobs WHERE id=${jobId}`
      if (!job) return yield* new NotFound({ entity: "summary job", id: jobId })
      return yield* effect.pipe(inFork(sql, job.chat_id, job.fork_id, null))
    })

/**
 * The legacy redirects (`summary_choice`, `lcm_summary_choices`) still in force: none for a
 * swipe group the fork picked a row of (`summary_swipe`, spec/LCM-SWIPES.md §3.2), whose pick
 * alone decides.
 */
export const summaryChoices = (sql: SqlClient.SqlClient, chatId: string) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, null)
    return yield* sql<{
      summary_id: string
      chosen_id: string
    }>`WITH RECURSIVE ${withFork(sql, fork, (f) => lineageCte("lineage", f))},
      candidates(id) AS (
        SELECT b.summary_id FROM lcm_summary_choices b JOIN summaries s ON s.id=b.summary_id WHERE s.chat_id=${chatId}
        UNION SELECT o.target_id FROM lineage l CROSS JOIN fork_overrides o INDEXED BY fork_overrides_point
          ON o.fork_id=l.fork_id AND o.kind='summary_choice' AND o.seq<=l.bound
      ) SELECT s.id AS summary_id,
    coalesce(o.value_id,b.chosen_id,s.id) AS chosen_id FROM candidates requested CROSS JOIN summaries s ON s.id=requested.id
    LEFT JOIN fork_overrides o ON o.id=${effectiveOverride(sql, "summary_choice", fork, "s.id")}
    LEFT JOIN lcm_summary_choices b ON b.summary_id=s.id WHERE s.chat_id=${chatId} AND (o.id IS NOT NULL OR b.summary_id IS NOT NULL)
      AND ${effectiveOverride(sql, "summary_swipe", fork, "coalesce(s.swipe_of,s.id)")} IS NULL`
  })

export const rerunRequests = (sql: SqlClient.SqlClient, chatId: string) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, null)
    return yield* sql<{ id: string; summary_id: string | null; job_id: string | null; model_json: string | null }>`
    SELECT r.id,r.summary_id,r.job_id,r.model_json FROM summary_reruns r
    JOIN fork_overrides o ON o.value_id=r.id AND o.kind='summary_rerun'
      AND o.id=${effectiveOverride(sql, "summary_rerun", fork, "coalesce(r.summary_id,r.job_id)")}
    WHERE r.chat_id=${chatId} AND o.flag=1`
  })

export const withdrawReruns = (sql: SqlClient.SqlClient, chatId: string, ids: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    if (!ids?.length) return
    const fork = yield* viewAt(sql, chatId, null)
    for (const request of yield* rerunRequests(sql, chatId)) {
      if (!ids.includes(request.id)) continue
      yield* writeOverride(
        sql,
        { id: fork!, chatId },
        { kind: "summary_rerun", targetId: request.summary_id ?? request.job_id!, slotId: null, valueId: null, flag: 0 }
      )
    }
    yield* dropUnheldReruns(sql, chatId, ids)
  })

/**
 * Deletes the requests among `ids` that no fork holds any more (consumed or cancelled wherever
 * they stood). A fork made while one stood still holds it, through its own override row.
 */
export const dropUnheldReruns = (sql: SqlClient.SqlClient, chatId: string, ids: ReadonlyArray<string>) =>
  ids.length
    ? sql`DELETE FROM summary_reruns WHERE chat_id=${chatId} AND id IN ${sql.in(ids)}
        AND NOT EXISTS (SELECT 1 FROM fork_overrides o WHERE o.target_id=coalesce(summary_reruns.summary_id,summary_reruns.job_id)
          AND o.kind='summary_rerun' AND o.value_id=summary_reruns.id)`
    : Effect.void

/** A summary's swipe group (spec/LCM-SWIPES.md §3.1): its root (itself, or the row it was written again from) and where overrides on it sit. */
export const swipeGroupOf = (sql: SqlClient.SqlClient, summaryId: string) =>
  Effect.map(
    sql<{ root: string; first_slot_id: string }>`SELECT coalesce(s.swipe_of, s.id) AS root, s.first_slot_id
      FROM summaries s WHERE s.id=${summaryId}`,
    ([row]) => row
  )

/**
 * The fork in view picks a swipe on `rowId`, a row of `group`: the row (`summary_swipe`,
 * exclusive) and the text it shows (`summary_revision`). Called inside a fork scope (`inFork`).
 */
export const pickSwipe = (
  sql: SqlClient.SqlClient,
  chatId: string,
  group: { readonly root: string; readonly first_slot_id: string },
  rowId: string,
  shownRevisionId: string
) =>
  Effect.gen(function* () {
    const fork = { id: (yield* viewAt(sql, chatId, null))!, chatId }
    yield* writeOverride(sql, fork, {
      kind: "summary_swipe",
      targetId: group.root,
      slotId: group.first_slot_id,
      valueId: rowId,
      flag: null
    })
    yield* writeOverride(sql, fork, {
      kind: "summary_revision",
      targetId: rowId,
      slotId: group.first_slot_id,
      valueId: shownRevisionId,
      flag: null
    })
  })

/**
 * The swipe a revision belongs to (itself, or the swipe it amends) and the text the fork in
 * view shows for that swipe wherever it is picked: its amendment there, else the swipe.
 */
export const swipeTextIn = (sql: SqlClient.SqlClient, chatId: string, revisionId: string) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, null)
    const [row] = yield* sql<{ summary_id: string; swipe: string; shown: string }>`SELECT w.summary_id, w.id AS swipe,
        coalesce(o.value_id, w.id) AS shown
      FROM summary_revisions r JOIN summary_revisions w ON w.id=coalesce(r.amends_revision_id, r.id)
      LEFT JOIN fork_overrides o ON o.id=${effectiveOverride(sql, "summary_replace", fork, "w.id")}
      WHERE r.id=${revisionId}`
    return row
  })
