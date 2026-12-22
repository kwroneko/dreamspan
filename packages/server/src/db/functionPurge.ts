// What deleting messages, swipes or branches for good takes of a chat's own stored functions and maps
// (ARCHITECTURE.md "Stored JavaScript functions", "Story maps"). A purged message keeps its place and
// its state events, but none of them can apply again, so what only they name is erased with them.
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { endSql } from "./forkLabels.ts"

/**
 * What the events of `key` that can still apply name at `path` of their value: the event's message
 * and swipe weren't purged (one in the bin can come back), and a branch that wasn't sees it. The
 * branches that see an event are one range of labels (db/forkLabels.ts).
 */
const reachableNames = (sql: SqlClient.SqlClient, chatId: string, key: string, path: string) => sql`
  SELECT e.value_json ->> ${path} FROM state_events e
  WHERE e.chat_id = ${chatId} AND e.key = ${key}
    AND NOT EXISTS (SELECT 1 FROM slots s WHERE s.id = e.slot_id AND s.purged_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.id = e.version_id AND v.purged_at IS NOT NULL)
    AND (e.fork_id IS NULL OR e.fork_label IS NULL OR EXISTS (
      SELECT 1 FROM fork_labels l JOIN forks f ON f.id = l.fork_id
      WHERE l.chat_id = ${chatId} AND l.point >= e.fork_label
        AND l.point < ${sql.literal(endSql("e.fork_id"))} AND f.purged_at IS NULL))`

/**
 * Erases the chat's own revisions that nothing left can reach, and functions left without any.
 * A revision stays while some event naming it can still apply. Library copies are functions of
 * their own, which only lose the link to where they came from.
 */
const eraseUnreachableFunctions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, chatId: string) {
  const [any] = yield* sql`SELECT 1 FROM js_functions WHERE chat_id = ${chatId} LIMIT 1`
  if (!any) return
  yield* sql`DELETE FROM js_function_revisions
    WHERE function_id IN (SELECT id FROM js_functions WHERE chat_id = ${chatId})
      AND id NOT IN (${reachableNames(sql, chatId, "function.bind", "$.revision")})`
  yield* sql`DELETE FROM js_functions WHERE chat_id = ${chatId}
    AND NOT EXISTS (SELECT 1 FROM js_function_revisions r WHERE r.function_id = js_functions.id)`
})

/** The same for the chat's map documents (ARCHITECTURE.md "Story maps"). */
const eraseUnreachableBoards = (sql: SqlClient.SqlClient, chatId: string) =>
  sql`DELETE FROM story_boards WHERE chat_id = ${chatId}
    AND id NOT IN (${reachableNames(sql, chatId, "board.put", "$.doc")})`

/** What a chat's deleted messages, swipes and branches alone still named, once they are purged. */
export const eraseUnreachable = (sql: SqlClient.SqlClient, chatId: string) =>
  Effect.andThen(eraseUnreachableFunctions(sql, chatId), eraseUnreachableBoards(sql, chatId))
