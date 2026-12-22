// Whether the user has worked on a chat's own note since the assistant made it, for Undo of its
// creation. An edit is one branch's (`chatNoteEdit`): it leaves the note's saved text as it was
// made, unsaved text belongs to a branch, too, and a switch is the chat's.
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { entityDraftTarget } from "@dreamspan/shared/drafts.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { eventAppliesSql } from "./forkState.ts"
import { stateUses } from "./itemUses.ts"
import { makeLibraryQueries, type RefRow } from "./library.ts"
import { noteHere } from "./noteAt.ts"

/**
 * SQL: whether a change of the assistant's wrote the event `e`, or the Undo of one that switched the
 * same note on the same branch (the events carry the user's name either way).
 */
const assistantWrote = (note: string) => `EXISTS (SELECT 1 FROM rollout_effects x
  WHERE x.target_kind = 'chat' AND x.target_id = e.chat_id AND x.kind = 'chat.change'
    AND e.fork_id = coalesce(json_extract(x.undo_json, '$.input.forkId'), json_extract(x.undo_json, '$.prior.chat.current_fork_id'))
    AND e.fork_seq > json_extract(x.undo_json, '$.prior.chat.state_seq')
    AND (e.fork_seq <= json_extract(x.undo_json, '$.next.chat.state_seq')
      OR (x.undone_at IS NOT NULL AND instr(json_extract(x.undo_json, '$.input'), ${note}) > 0
        AND e.fork_seq <= json_extract(x.undo_result_json, '$.restoredSnapshot.chat.state_seq'))))`

/**
 * What the user did to a chat's own note, as Undo of its creation in `rolloutId` says it, or null.
 * On every branch, those in the bin included. The same reply's own later edits are part of what it
 * left; another's count while they stand, as for any item.
 */
export const chatNoteChange = (sql: SqlClient.SqlClient, userId: UserId, ref: RefRow, rolloutId: string) =>
  Effect.gen(function* () {
    if (ref.kind !== "note") return null
    const lib = makeLibraryQueries(sql)
    const { owner } = yield* lib.loadDoc(ref.head_revision_id)
    const chatId = (owner as { readonly chat?: ChatId } | undefined)?.chat
    if (chatId === undefined) return null
    const { entity_id: note } = ref
    const [typed] = yield* sql`SELECT 1 FROM drafts d JOIN forks f ON f.chat_id = ${chatId}
      WHERE d.user_id = ${userId} AND d.target_kind = 'entity_field' AND d.status = 'active'
        AND d.target_id = ${entityDraftTarget(ref.id, "-").slice(0, -1)} || f.id LIMIT 1`
    if (typed) return "Unsaved text on the new item changed since; open its editor first."

    // An edit of the assistant's that was undone leaves nothing, wherever it was made.
    const texts = yield* sql<{ id: string; hash: string; undone: number }>`SELECT h.id, h.doc_hash AS hash,
        h.origin = 'agent' AND EXISTS (SELECT 1 FROM rollout_effects x
          WHERE x.rollout_id = substr(h.origin_ref, 1, instr(h.origin_ref, ':') - 1)
            AND x.rollout_id || ':' || x.tool_call_id = h.origin_ref AND x.undone_at IS NOT NULL) AS undone
      FROM entity_revisions h WHERE h.entity_id = ${note}`
    const hashes = new Map(texts.map((row) => [row.id, row.hash]))
    const left = new Set([hashes.get(ref.head_revision_id)])
    const edits = yield* sql<{ before: string; after: string }>`
      WITH reply AS (SELECT coalesce(spawned_by_rollout_id, id) AS id FROM rollouts WHERE id = ${rolloutId})
      SELECT json_extract(x.undo_json, '$.prior.hash') AS before, json_extract(x.undo_json, '$.next.hash') AS after
      FROM rollout_effects x JOIN rollouts r ON r.id = x.rollout_id CROSS JOIN reply
      WHERE x.target_kind = 'chat' AND x.target_id = ${chatId} AND x.undone_at IS NULL
        AND (r.id = reply.id OR r.spawned_by_rollout_id = reply.id)
        AND json_extract(x.undo_json, '$.operation') = 'ReviseChatNote'
        AND json_extract(x.undo_json, '$.input.refId') = ${ref.id}
      ORDER BY x.created_at, x.seq`
    for (const { before, after } of edits) if (left.has(before)) left.add(after)
    const theirs = (revision: string) => left.has(hashes.get(revision))
    const standing = texts.filter((row) => row.undone !== 1).map((row) => row.id)
    // Most notes were never edited by hand: no branch has to be read.
    const edited =
      !standing.every(theirs) &&
      (yield* stateUses(
        sql,
        userId,
        sql`e.chat_id = ${chatId} AND e.key = 'note.binding' AND json_extract(e.value_json, '$.note') = ${note}
          AND json_extract(e.value_json, '$.revision') IN (SELECT value FROM json_each(${JSON.stringify(standing)}))`,
        {
          now: (_chat, forkId) =>
            Effect.gen(function* () {
              const [fork] = yield* sql<{
                tip: SlotId | null
              }>`SELECT tip_slot_id AS tip FROM forks WHERE id = ${forkId}`
              const at = { chatId, forkId: forkId as ForkId, slotId: fork!.tip }
              return !theirs((yield* noteHere(sql, lib, userId, ref, at)).ref.head_revision_id)
            }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(false))),
          off: ({ value_json }) => theirs((JSON.parse(value_json) as { revision: string }).revision)
        }
      )).length > 0
    if (edited) return "Its text changed since on a branch of its chat."

    const [switched] = yield* sql`SELECT 1 FROM state_events e JOIN forks f ON f.chat_id = e.chat_id
      WHERE e.chat_id = ${chatId} AND e.key IN ('note.activate', 'note.deactivate') AND e.origin = 'user'
        AND json_extract(e.value_json, '$.note') = ${note} AND f.purged_at IS NULL
        AND ${sql.literal(eventAppliesSql("f.id", "e"))}
        AND NOT ${sql.literal(assistantWrote("json_extract(e.value_json, '$.note')"))} LIMIT 1`
    return switched ? "It was switched on or off in its chat since." : null
  })
