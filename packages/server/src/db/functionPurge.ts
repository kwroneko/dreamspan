// What deleting messages, swipes or branches for good takes of a chat's own stored functions
// (ARCHITECTURE.md "Stored JavaScript functions"). A purged message keeps its place and its state
// events, but none of them can apply again, so a revision only they name is erased with them.
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { endSql } from "./forkLabels.ts"

/**
 * Erases the chat's own revisions that nothing left can reach, and functions left without any.
 * A revision stays while some event naming it can still apply: its message and swipe weren't
 * purged (one in the bin can come back), and a branch that wasn't sees it. Library copies are
 * functions of their own, which only lose the link to where they came from.
 */
export const eraseUnreachableFunctions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, chatId: string) {
  const [any] = yield* sql`SELECT 1 FROM js_functions WHERE chat_id = ${chatId} LIMIT 1`
  if (!any) return
  // The branches that see an event are one range of labels (db/forkLabels.ts).
  yield* sql`DELETE FROM js_function_revisions
    WHERE function_id IN (SELECT id FROM js_functions WHERE chat_id = ${chatId})
      AND id NOT IN (
        SELECT e.value_json ->> '$.revision' FROM state_events e
        WHERE e.chat_id = ${chatId} AND e.key = 'function.bind'
          AND NOT EXISTS (SELECT 1 FROM slots s WHERE s.id = e.slot_id AND s.purged_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.id = e.version_id AND v.purged_at IS NOT NULL)
          AND (e.fork_id IS NULL OR e.fork_label IS NULL OR EXISTS (
            SELECT 1 FROM fork_labels l JOIN forks f ON f.id = l.fork_id
            WHERE l.chat_id = ${chatId} AND l.point >= e.fork_label
              AND l.point < ${sql.literal(endSql("e.fork_id"))} AND f.purged_at IS NULL)))`
  yield* sql`DELETE FROM js_functions WHERE chat_id = ${chatId}
    AND NOT EXISTS (SELECT 1 FROM js_function_revisions r WHERE r.function_id = js_functions.id)`
})
