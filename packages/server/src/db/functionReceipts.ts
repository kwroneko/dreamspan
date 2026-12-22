// What a call that changed a branch's functions answered, and so its receipt: the one place both the
// write (functionWrites.ts, a repeated call) and the read-only recovery (functionReads.ts) take a
// change back from it. Nothing here writes, and no definition is checked again.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { FunctionChanged } from "@dreamspan/shared/functions.ts"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { makeFunctionQueries, toFrozen } from "./functions.ts"
import { NotFound } from "./ops.ts"

/** What the model reads of a change: the signature is rebuilt from the immutable revision it names. */
const Answer = Schema.fromJsonString(
  Schema.Struct({
    action: FunctionChanged.fields.action,
    name: Schema.String,
    revision: FunctionChanged.fields.revisionId,
    previousRevision: FunctionChanged.fields.previousRevisionId,
    callable: Schema.Boolean
  })
)
const decodeAnswer = Schema.decodeUnknownOption(Answer)
export const answerText = (changed: FunctionChanged) =>
  JSON.stringify({
    action: changed.action,
    name: changed.name,
    revision: changed.revisionId,
    previousRevision: changed.previousRevisionId,
    callable: changed.binding !== null
  } satisfies typeof Answer.Type)

interface ReceiptKey {
  readonly userId: UserId
  readonly rolloutId: string
  readonly toolCallId: string
}

/** What the receipt says, before the revision it names is looked up. */
const receiptAnswer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { userId, rolloutId, toolCallId }: ReceiptKey
) {
  const [row] = yield* sql<{
    readonly chat_id: string
    readonly result_json: string | null
    readonly is_error: number | null
  }>`SELECT r.chat_id, receipt.result_json, receipt.is_error
    FROM rollouts r JOIN chats c ON c.id = r.chat_id
    LEFT JOIN rollout_receipts receipt ON receipt.rollout_id = r.id AND receipt.tool_call_id = ${toolCallId}
    WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
  if (!row) return yield* new NotFound({ entity: "rollout", id: rolloutId })
  if (row.result_json === null || row.is_error === 1) return null
  const text: unknown = JSON.parse(row.result_json)
  const answer = decodeAnswer(text)
  if (answer._tag === "None") return null
  const { action, name, revision, previousRevision, callable } = answer.value
  return {
    chatId: row.chat_id,
    text: text as string,
    callable,
    changed: { action, name, revisionId: revision, previousRevisionId: previousRevision }
  }
})
type ReceiptAnswer = NonNullable<Effect.Success<ReturnType<typeof receiptAnswer>>>

/** The binding a receipt names: `erased` without its revision, null for one that isn't this chat's. */
const bindingOf = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, { chatId, changed }: ReceiptAnswer) {
  const { name, revisionId } = changed
  if (revisionId === null) return null
  const found = (yield* makeFunctionQueries(sql).revisions([revisionId])).get(revisionId)
  if (found === undefined) return "erased" as const
  const [own] =
    found.name === name
      ? yield* sql`SELECT 1 FROM js_functions WHERE id = ${found.function_id} AND chat_id = ${chatId}`
      : []
  return own ? toFrozen(found, name, "local") : null
})

/**
 * The change an earlier call of the owner's rollout made, from its receipt. Null without one, for a
 * refused call's, and for one that isn't a function change of this chat's.
 */
export const receiptedChange = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, key: ReceiptKey) {
  const answer = yield* receiptAnswer(sql, key)
  if (answer === null) return null
  const { text, changed } = answer
  if (!answer.callable) return { text, changed: { ...changed, binding: null } satisfies FunctionChanged }
  const binding = yield* bindingOf(sql, answer)
  return binding === null || binding === "erased"
    ? null
    : { text, changed: { ...changed, binding } satisfies FunctionChanged }
})

/**
 * The same for a run that rebuilds its table, which goes on where the revision was erased since
 * (functionPurge.ts): the name can't be called, as on the branch. Erasing leaves the event that gave
 * the name that revision, so a revision no event of this chat's ever gave it is still no change.
 */
export const recoveredChange = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, key: ReceiptKey) {
  const answer = yield* receiptAnswer(sql, key)
  if (answer === null) return null
  const { chatId, changed } = answer
  if (!answer.callable) return { ...changed, binding: null } satisfies FunctionChanged
  const binding = yield* bindingOf(sql, answer)
  if (binding !== "erased") return binding && ({ ...changed, binding } satisfies FunctionChanged)
  const [given] = yield* sql`SELECT 1 FROM state_events WHERE chat_id = ${chatId} AND key = 'function.bind'
    AND value_json ->> '$.name' = ${changed.name} AND value_json ->> '$.revision' = ${changed.revisionId} LIMIT 1`
  return given ? ({ ...changed, binding: null } satisfies FunctionChanged) : null
})

/**
 * The rollout whose receipt answers this call: the run's own, or for a script's call that came with a
 * copied script, the nearest record it was copied from. An edited copy and a partial swipe keep the
 * record without its receipt (scriptJournal.ts `cloneScripts`), and a Resume of one has none to copy.
 */
export const receiptHolder = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  rolloutId: string,
  toolCallId: string
) {
  const [held] = yield* sql<{ readonly id: string }>`WITH RECURSIVE source(rollout_id, parent, depth) AS (
      SELECT s.rollout_id, s.source_script_id, 0 FROM script_runs s JOIN script_calls c ON c.script_id = s.id
        WHERE s.rollout_id = ${rolloutId} AND c.receipt_id = ${toolCallId}
      UNION ALL SELECT s.rollout_id, s.source_script_id, source.depth + 1
        FROM source JOIN script_runs s ON s.id = source.parent
    ) SELECT t.rollout_id AS id FROM source JOIN rollout_receipts t
      ON t.rollout_id = source.rollout_id AND t.tool_call_id = ${toolCallId}
    ORDER BY source.depth LIMIT 1`
  return held?.id ?? rolloutId
})
