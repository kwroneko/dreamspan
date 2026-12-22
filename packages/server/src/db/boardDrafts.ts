// Maps an agent previewed but hasn't saved (ARCHITECTURE.md "Agent map tools"). A draft is private
// to the run that previewed it: kept beside the run's receipts under a key no tool call can have, it
// is never a call's result, an effect, part of a transcript or anything a client can ask for. A
// draft is found again from the same run however it was resumed, and by the run whose subagent made
// it. Its reference is its contents' hash, so the same preview made twice is one draft.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { BOARD_DRAFTS, NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { nextReceiptTime } from "./operationReceipts.ts"
import { query, transaction } from "./tx.ts"

/** Providers' call ids have no tabs, and a stage's own prefix comes before one. */
const draftKey = (ref: string) => `\tboard-draft\t${ref}`
const DRAFTS = "\tboard-draft\t*"

export const makeBoardDraftWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    SaveBoardDraft: ({ userId, rolloutId, ref, draft }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql`SELECT 1 FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const [kept] = yield* sql<{ n: number; same: number }>`
          SELECT count(*) AS n, coalesce(sum(tool_call_id = ${draftKey(ref)}), 0) AS same FROM rollout_receipts
          WHERE rollout_id = ${rolloutId} AND tool_call_id GLOB ${DRAFTS}`
        if (kept!.same > 0) {
          // Previewed again: it is the last one now.
          yield* sql`UPDATE rollout_receipts SET created_at = ${yield* nextReceiptTime(sql, rolloutId)}
            WHERE rollout_id = ${rolloutId} AND tool_call_id = ${draftKey(ref)}`
          return true
        }
        if (kept!.n >= BOARD_DRAFTS) return false
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: draftKey(ref),
          result_json: JSON.stringify(draft),
          created_at: yield* nextReceiptTime(sql, rolloutId)
        })}`
        return true
      }).pipe(transaction(sql, "SaveBoardDraft"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})

export const makeBoardDraftReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  /** `own`: the run and those it carries on (a Resume starts a new run). */
  const carriedOn = (userId: string, rolloutId: string) => sql`own(id) AS (
      SELECT r.id FROM rollouts r JOIN chats c ON c.id = r.chat_id
      WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL
      UNION SELECT p.id FROM own JOIN rollouts r ON r.id = own.id
        JOIN rollouts p ON p.id = r.parent_rollout_id AND p.chat_id = r.chat_id
    )`
  return {
    LastBoardDraft: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ key: string; draft: string }>`WITH RECURSIVE ${carriedOn(userId, rolloutId)}
          SELECT t.tool_call_id AS key, t.result_json AS draft FROM own JOIN rollout_receipts t
            ON t.rollout_id = own.id AND t.tool_call_id GLOB ${DRAFTS} ORDER BY t.created_at DESC LIMIT 1`
        if (!row) return null
        const { board } = JSON.parse(JSON.parse(row.draft) as string) as { readonly board: { readonly id: string } }
        return { ref: row.key.slice(draftKey("").length), board: board.id }
      }).pipe(query("LastBoardDraft")),
    GetBoardDraft: ({ userId, rolloutId, ref }) =>
      Effect.gen(function* () {
        // The run and those it carries on, then their subagents' runs.
        const [row] = yield* sql<{ draft: string }>`
          WITH RECURSIVE ${carriedOn(userId, rolloutId)}, runs(id) AS (
            SELECT id FROM own
            UNION SELECT s.id FROM own JOIN rollouts s ON s.spawned_by_rollout_id = own.id AND s.role = 'subagent'
          )
          SELECT t.result_json AS draft FROM runs JOIN rollout_receipts t
            ON t.rollout_id = runs.id AND t.tool_call_id = ${draftKey(ref)} LIMIT 1`
        return row ? (JSON.parse(row.draft) as string) : null
      }).pipe(query("GetBoardDraft"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
