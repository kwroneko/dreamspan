import { inFork, viewAt, writeOverride } from "./forkState.ts"
// The summary UI's writes of its own (ARCHITECTURE §16): asking for a failed summary, or a job
// that gave up, to be done again with the next reply; and the request a new swipe starts from,
// answered at once by the job its click enqueues. A request is a row the planner finds.
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ModelChoice } from "@dreamspan/shared/lcmSettings.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { ownedModel } from "./generationSettings.ts"
import { dropUnheldReruns } from "./lcmFork.ts"
import { NotFound, type WriteOps } from "./ops.ts"
import { transaction } from "./tx.ts"

export const makeLcmUiWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  /** Writes (or withdraws) the fork's request for a target, replacing an earlier one; its id. */
  const setRerun = (
    userId: UserId,
    chatId: string,
    target: { readonly _tag: "Summary"; readonly summaryId: string } | { readonly _tag: "Job"; readonly jobId: string },
    requested: boolean,
    model: typeof ModelChoice.Type | undefined
  ) =>
    Effect.gen(function* () {
      const [chat] =
        yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
      if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
      if (model && !(yield* ownedModel(sql, userId, model.connection, model.model)))
        return yield* new NotFound({ entity: "model", id: model.model })
      const summaryId = target._tag === "Summary" ? target.summaryId : null
      const jobId = target._tag === "Job" ? target.jobId : null
      const [row] = summaryId
        ? yield* sql<{
            first_slot_id: string
          }>`SELECT first_slot_id FROM summaries WHERE id=${summaryId} AND chat_id=${chatId} AND sealed=1`
        : yield* sql<{
            first_slot_id: string
          }>`SELECT first_slot_id FROM summarization_jobs WHERE id=${jobId} AND chat_id=${chatId}`
      if (!row) return yield* new NotFound({ entity: "summary target", id: summaryId ?? jobId! })
      const id = requested ? uuidv7() : null
      // The requests this one replaces or cancels, deleted below once no fork holds them.
      const earlier = yield* sql<{ id: string }>`SELECT id FROM summary_reruns
        WHERE chat_id=${chatId} AND coalesce(summary_id,job_id)=${summaryId ?? jobId}`
      if (requested)
        yield* sql`INSERT INTO summary_reruns(id,chat_id,summary_id,job_id,requested_at,model_json)
        VALUES (${id},${chatId},${summaryId},${jobId},${Date.now()},${model ? JSON.stringify(model) : null})`
      yield* writeOverride(
        sql,
        { id: (yield* viewAt(sql, chatId, null))!, chatId },
        {
          kind: "summary_rerun",
          targetId: summaryId ?? jobId!,
          slotId: row.first_slot_id,
          valueId: id,
          flag: requested ? 1 : 0
        }
      )
      yield* dropUnheldReruns(
        sql,
        chatId,
        earlier.map((r) => r.id)
      )
      return id
    })
  return {
    SetSummaryRerun: ({ userId, chatId, forkId, target, requested, model }) =>
      setRerun(userId, chatId, target, requested, model).pipe(
        Effect.asVoid,
        inFork(sql, chatId, forkId, null),
        transaction(sql, "SetSummaryRerun")
      ),
    AskSummarySwipe: ({ userId, chatId, forkId, summaryId }) =>
      Effect.gen(function* () {
        const [chat] =
          yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        // A new swipe already on its way in this fork (a live job from a row of the group over
        // its level, range and view, as `LcmSummary.newSwipe` reads it): a click adds none.
        const fork = yield* viewAt(sql, chatId, null)
        const [live] =
          yield* sql`WITH root AS (SELECT coalesce(swipe_of, id) AS id FROM summaries WHERE id=${summaryId}),
            members AS (SELECT id FROM root UNION SELECT m.id FROM summaries m JOIN root ON m.swipe_of = root.id)
          SELECT 1 FROM members mb JOIN summaries src ON src.id = mb.id
            JOIN summarization_jobs j ON j.source_summary_id = src.id
          WHERE j.chat_id = ${chatId} AND j.status IN ('pending', 'processing')
            AND (j.fork_id IS NULL OR j.fork_id = ${fork}) AND j.level = src.level
            AND j.first_slot_id = src.first_slot_id AND j.last_slot_id = src.last_slot_id
            AND j.audience_json IS src.audience_json
          LIMIT 1`
        if (live) return null
        return yield* setRerun(userId, chatId, { _tag: "Summary", summaryId }, true, undefined)
      }).pipe(inFork(sql, chatId, forkId, null), transaction(sql, "AskSummarySwipe"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
