// The map reads (ops.ts, BoardReadOps).
import type { BoardSet } from "@dreamspan/shared/board.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { makeBoardQueries } from "./boards.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { query } from "./tx.ts"

const NONE: BoardSet = { revision: "", active: null, boards: [] }

export const makeBoardReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { positionOf, boardsAt, boardSet } = makeBoardQueries(sql)

  return {
    GetBoards: ({ userId, ...at }) =>
      Effect.gen(function* () {
        const position = yield* positionOf(userId, at)
        if (!position.story) return NONE
        return yield* boardSet(at.chatId, yield* boardsAt(position), "GetBoards")
      }).pipe(query("GetBoards")),

    GetReplyBoards: ({ userId, slotId, versionId, ...at }) =>
      Effect.gen(function* () {
        const position = yield* positionOf(userId, { ...at, leafSlotId: slotId })
        const [own] = yield* sql`SELECT 1 FROM versions WHERE id = ${versionId} AND slot_id = ${slotId}`
        if (!own) return yield* new NotFound({ entity: "version", id: versionId })
        if (!position.story) return NONE
        return yield* boardSet(at.chatId, yield* boardsAt({ ...position, slotId }, versionId), "GetReplyBoards")
      }).pipe(query("GetReplyBoards"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
