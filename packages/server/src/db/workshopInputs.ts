import type { ChatId, ForkId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { ApprovalRefused } from "@dreamspan/shared/workshopApi.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Bin } from "./bin.ts"
import { shownIn } from "./forkState.ts"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { query, transaction } from "./tx.ts"

const owned = (sql: SqlClient.SqlClient, userId: UserId, chatId: ChatId) =>
  Effect.gen(function* () {
    const [chat] = yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId}
      AND kind = 'workshop' AND deleted_at IS NULL`
    if (!chat) return yield* new NotFound({ entity: "workshop", id: chatId })
  })

// A bin purge keeps empty placeholders. Never expose their inputs, even on a retry.
const unpurged = (sql: SqlClient.SqlClient) => sql`v.purged_at IS NULL AND s.purged_at IS NULL AND f.purged_at IS NULL`

export const makeWorkshopInputWrites = (drafts: Bin["drafts"]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return {
      SubmitWorkshopInput: ({ userId, chatId, versionId, input, text }) =>
        Effect.gen(function* () {
          yield* owned(sql, userId, chatId)
          const id = input.kind === "answer" ? input.id : `steer:${input.draftId}:${input.session}`
          // A lost response can be retried after delivery or completion. Only an exact replay
          // is a receipt, and it must never commit a newer draft in the same composer.
          if (input.kind === "steer") {
            const [sent] = yield* sql`SELECT 1 FROM workshop_inputs i JOIN versions v ON v.id = i.version_id
              JOIN slots s ON s.id = v.slot_id JOIN forks f ON f.id = i.fork_id
              WHERE i.id = ${id} AND i.chat_id = ${chatId} AND i.fork_id = ${input.forkId}
                AND i.version_id = ${versionId} AND i.answer = 0 AND i.content = ${text} AND ${unpurged(sql)}`
            if (sent) return { draft: yield* drafts.ownDraft(userId, input.draftId), recovered: 0 }
          }
          const [target] = yield* sql<{ fork: ForkId; status: string; slot: string }>`
          SELECT coalesce(r.fork_id, v.authoring_fork_id) AS fork, v.status, s.id AS slot
          FROM versions v JOIN slots s ON s.id = v.slot_id LEFT JOIN rollouts r ON r.id = v.rollout_id
          JOIN forks f ON f.id = coalesce(r.fork_id, v.authoring_fork_id)
          WHERE ${unpurged(sql)} AND v.id = ${versionId} AND s.chat_id = ${chatId} AND v.writer = 'model' AND v.deleted_at IS NULL`
          if (!target) return yield* new NotFound({ entity: "workshop reply", id: versionId })
          if (
            target.status !== "generating" ||
            !target.fork ||
            (input.kind === "steer" && input.forkId !== target.fork)
          )
            return yield* new ApprovalRefused({ message: "This reply has ended or changed. Your text was kept." })
          const [selected] = yield* sql`SELECT 1 FROM slots s WHERE s.id = ${target.slot}
          AND ${shownIn(sql, target.fork, "s")} = ${versionId}`
          if (!selected) return yield* new ApprovalRefused({ message: "This reply is no longer selected." })
          const inserted =
            yield* sql`INSERT INTO workshop_inputs (id, chat_id, fork_id, version_id, answer, content, created_at)
          VALUES (${id}, ${chatId}, ${target.fork}, ${versionId}, ${input.kind === "answer" ? 1 : 0}, ${text}, ${Date.now()})
          ON CONFLICT(id) DO NOTHING RETURNING id`
          if (!inserted.length) return yield* new ApprovalRefused({ message: "This input was already sent." })
          if (input.kind === "answer") return { draft: null, recovered: 0 }
          const [current] = yield* sql`SELECT 1 FROM drafts WHERE id = ${input.draftId} AND user_id = ${userId}
          AND session = ${input.session} AND status = 'active'`
          if (!current) return yield* new ApprovalRefused({ message: "This draft was already sent or changed." })
          const committed = yield* drafts.commit(userId, input, {
            targetKind: "composer",
            targetId: chatId,
            matchesField: (_, field) => field === input.forkId,
            content: text
          })
          if (!committed.draft || committed.draft.session === input.session)
            return yield* new ApprovalRefused({ message: "The draft changed. Check your text and try again." })
          return committed
        }).pipe(transaction(sql, "SubmitWorkshopInput")),
      DismissWorkshopInput: ({ userId, chatId, id }) =>
        Effect.gen(function* () {
          yield* owned(sql, userId, chatId)
          yield* sql`UPDATE workshop_inputs SET dismissed_at = ${Date.now()} WHERE chat_id = ${chatId} AND id = ${id}
        AND delivered_at IS NULL AND version_id IN (SELECT id FROM versions WHERE id = workshop_inputs.version_id AND status <> 'generating')`
        }).pipe(transaction(sql, "DismissWorkshopInput"))
    } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  })

export const makeWorkshopInputReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    PendingWorkshopInputs: ({ userId, chatId, forkId, versionId, answerIds }) =>
      Effect.gen(function* () {
        yield* owned(sql, userId, chatId)
        // Only a retained question may recover an answer on Resume. Steers never migrate between replies.
        const scope = versionId
          ? sql`((i.version_id = ${versionId} AND i.answer = 0 AND i.delivered_at IS NULL AND i.dismissed_at IS NULL)
           OR (i.answer = 1 AND i.id IN (SELECT value FROM json_each(${JSON.stringify(answerIds ?? [])}))))`
          : sql`i.fork_id = ${forkId ?? null} AND i.delivered_at IS NULL AND i.dismissed_at IS NULL`
        const rows = yield* sql<{
          id: string
          versionId: VersionId
          text: string
          answer: number
          active: number
          createdAt: number
        }>`
        SELECT i.id, i.version_id AS versionId, i.content AS text, i.answer, v.status = 'generating' AS active,
          i.created_at AS createdAt FROM workshop_inputs i JOIN versions v ON v.id = i.version_id
          JOIN slots s ON s.id = v.slot_id JOIN forks f ON f.id = i.fork_id
        WHERE i.chat_id = ${chatId} AND ${unpurged(sql)} AND ${scope} ORDER BY i.rowid`
        return rows.map((row) => ({ ...row, answer: !!row.answer, active: !!row.active }))
      }).pipe(query("PendingWorkshopInputs"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
