// What the map reads and writes share (spec/BOARDS.md; ARCHITECTURE.md "Story maps"): where on a
// branch they stand, which maps are there, from its `board.*` events, and their documents.
import type { Board, BoardSet } from "@dreamspan/shared/board.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { type FoldableEvent, foldState, type StoryBoards } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { boardRevision } from "./boardRevision.ts"
import { lastShown, onForkPath } from "./forks.ts"
import { NotFound, StorageError } from "./ops.ts"
import type { ForkRow } from "./rows.ts"
import { boardEventsThrough } from "./stateRead.ts"

export const makeBoardQueries = (sql: SqlClient.SqlClient) => {
  /**
   * The user's branch (null: the chat's current one), and the message on it that `leafSlotId` names.
   * `end` is the last one it shows, where the user's changes go. The branch's tip stands for its end,
   * as in every read of the chat as it stands: an inserted message can come after it.
   */
  const positionOf = Effect.fnUntraced(function* (
    userId: UserId,
    at: { readonly chatId: ChatId; readonly forkId: ForkId | null; readonly leafSlotId: SlotId | null }
  ) {
    const [fork] = yield* sql<ForkRow & { readonly chat_kind: string; readonly chat_status: string }>`
      SELECT f.*, c.kind AS chat_kind, c.status AS chat_status
      FROM forks f JOIN chats c ON c.id = f.chat_id
      WHERE f.id = coalesce(${at.forkId}, c.current_fork_id) AND c.id = ${at.chatId} AND c.owner_user_id = ${userId}
        AND c.deleted_at IS NULL AND f.deleted_at IS NULL`
    if (!fork) return yield* new NotFound({ entity: "fork", id: at.forkId ?? at.chatId })
    const end = (yield* lastShown(sql, at.chatId, fork)) as SlotId | null
    const slotId = at.leafSlotId === fork.tip_slot_id ? end : at.leafSlotId
    if (slotId !== null && slotId !== end && !(yield* onForkPath(sql, at.chatId, fork, slotId)))
      return yield* new NotFound({ entity: "message", id: slotId })
    return {
      chatId: at.chatId,
      forkId: fork.id as ForkId,
      slotId,
      end,
      /** Only a story has maps: a workshop reads none. */
      story: chatKinds.get(fork.chat_kind)?.allowsOutside === false,
      /** Still a new-chat page (db/pendingChats.ts), which a sweep can delete with all it has. */
      pending: fork.chat_status === "pending"
    }
  })

  /** The maps at a message. `versionId`: as the reply of that version has them, and no other swipe. */
  const boardsAt = (
    at: { readonly chatId: ChatId; readonly forkId: ForkId; readonly slotId: SlotId | null },
    versionId: VersionId | null = null
  ) =>
    Effect.map(
      boardEventsThrough(sql, at.chatId, at.slotId, at.forkId, versionId),
      (rows) =>
        foldState(
          rows.map((row) => ({
            scope: null,
            data: { key: row.key, value: JSON.parse(row.value_json) }
          })) as ReadonlyArray<FoldableEvent>
        ).boards
    )

  /** The maps with their documents. One that is gone is an error, never a set quietly without it. */
  const boardSet = (chatId: ChatId, boards: StoryBoards | undefined, operation: string) =>
    Effect.gen(function* () {
      if (boards === undefined) return { revision: "", active: null, boards: [] } satisfies BoardSet
      const wanted = JSON.stringify([...new Set(boards.list.map((one) => one.doc))])
      const rows = yield* sql<{ id: string; doc_json: string }>`SELECT b.id, b.doc_json
        FROM json_each(${wanted}) asked CROSS JOIN story_boards b ON b.chat_id = ${chatId} AND b.id = asked.value`
      const documents = new Map(rows.map((row) => [row.id, row.doc_json]))
      const list: Array<Board> = []
      for (const { doc } of boards.list) {
        const json = documents.get(doc)
        if (json === undefined)
          return yield* new StorageError({ reason: "corrupt", operation, message: "A map's document is missing." })
        list.push(JSON.parse(json) as Board)
      }
      return { revision: boardRevision(boards), active: boards.active, boards: list } satisfies BoardSet
    })

  /**
   * The length of that set as compact JSON in UTF-8, from the sizes kept with its documents and
   * without reading one: a document is stored as canonical JSON, exactly as long as compact JSON.
   */
  const boardSetBytes = (chatId: ChatId, boards: StoryBoards) =>
    Effect.map(
      sql<{ bytes: number }>`SELECT coalesce(sum(b.byte_size), 0) AS bytes
        FROM json_each(${JSON.stringify(boards.list.map((one) => one.doc))}) asked
        CROSS JOIN story_boards b ON b.chat_id = ${chatId} AND b.id = asked.value`,
      ([documents]) =>
        Buffer.byteLength(JSON.stringify({ revision: boardRevision(boards), active: boards.active, boards: [] })) +
        documents!.bytes +
        Math.max(boards.list.length - 1, 0)
    )

  return { positionOf, boardsAt, boardSet, boardSetBytes }
}
