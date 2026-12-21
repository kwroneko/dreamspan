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
import { copyToAgent, existingCopy, requireOwnJob, summaryTarget } from "./lcmStage.ts"
import { readSummary } from "./lcmReads.ts"
import { NotFound, type WriteOps } from "./ops.ts"
import { transaction } from "./tx.ts"

export const makeLcmUiWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  type Target =
    { readonly _tag: "Summary"; readonly summaryId: string } | { readonly _tag: "Job"; readonly jobId: string }
  const ownedChat = (userId: UserId, chatId: string) =>
    Effect.gen(function* () {
      const [chat] =
        yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
      if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
    })
  /**
   * The target in the history of `stageId`: a summary an agent has from the chat stands for the
   * agent's copy of it (db/lcmStage.ts); `inherited` when it has none yet, for the caller to make.
   */
  const targetOf = (userId: UserId, chatId: string, target: Target, stageId: string | undefined) =>
    Effect.gen(function* () {
      yield* ownedChat(userId, chatId)
      if (target._tag === "Job") {
        yield* requireOwnJob(sql, userId, chatId, target.jobId, stageId)
        return { target, inherited: undefined }
      }
      const [row] = yield* sql`SELECT 1 FROM summaries WHERE id=${target.summaryId} AND chat_id=${chatId} AND sealed=1`
      if (!row) return yield* new NotFound({ entity: "summary target", id: target.summaryId })
      const { token, inherited } = yield* summaryTarget(sql, userId, target.summaryId, stageId)
      if (!inherited) return { target, inherited: undefined }
      const copy = yield* existingCopy(sql, userId, target.summaryId, token!)
      if (copy !== undefined) return { target: { _tag: "Summary", summaryId: copy } as Target, inherited: undefined }
      const { status } = yield* readSummary(sql, userId, target.summaryId)
      if (status === "failed" || status === "superseded")
        return yield* new NotFound({ entity: "summary target", id: target.summaryId })
      return { target, inherited: token }
    })
  /** Makes the agent's copy a request needs; the target as it is where it needs none. */
  const copied = (userId: UserId, target: Target, inherited: string | undefined) =>
    inherited === undefined || target._tag === "Job"
      ? Effect.succeed(target)
      : Effect.map(copyToAgent(sql, userId, target.summaryId, inherited), ({ id }): Target => ({
          _tag: "Summary",
          summaryId: id
        }))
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
    SetSummaryRerun: ({ userId, chatId, forkId, stageId, target: named, requested, model }) =>
      Effect.gen(function* () {
        const { target, inherited } = yield* targetOf(userId, chatId, named, stageId)
        // Nothing of the agent's was asked for: the chat's own request stays.
        if (inherited !== undefined && !requested) return
        yield* setRerun(userId, chatId, yield* copied(userId, target, inherited), requested, model)
      }).pipe(inFork(sql, chatId, forkId, null), transaction(sql, "SetSummaryRerun")),
    AskSummaryNow: ({ userId, chatId, forkId, stageId, target: named, model }) =>
      Effect.gen(function* () {
        const { target, inherited } = yield* targetOf(userId, chatId, named, stageId)
        // A new copy has no work of its own yet; the chat's work over its range is the chat's.
        if (inherited !== undefined)
          return yield* setRerun(userId, chatId, yield* copied(userId, target, inherited), true, model)
        // Work over the target's level, range and view already queued or running in this fork
        // (as `LcmSummary.writing` and `LcmJob.writing` read it): a click adds none.
        const fork = yield* viewAt(sql, chatId, null)
        const [live] = yield* sql`WITH target AS (${
          target._tag === "Summary"
            ? sql`SELECT level, first_slot_id, last_slot_id, audience_json FROM summaries WHERE id=${target.summaryId} AND chat_id=${chatId}`
            : sql`SELECT level, first_slot_id, last_slot_id, audience_json FROM summarization_jobs WHERE id=${target.jobId} AND chat_id=${chatId}`
        })
          SELECT 1 FROM target t JOIN summarization_jobs j ON j.chat_id = ${chatId} AND j.level = t.level
            AND j.first_slot_id = t.first_slot_id AND j.last_slot_id = t.last_slot_id AND j.audience_json IS t.audience_json
          WHERE j.status IN ('pending', 'processing') AND (j.fork_id IS NULL OR j.fork_id = ${fork})
          LIMIT 1`
        if (live) return null
        return yield* setRerun(userId, chatId, target, true, model)
      }).pipe(inFork(sql, chatId, forkId, null), transaction(sql, "AskSummaryNow"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
