// Client RPC handlers for a story's maps (@dreamspan/shared/boardsApi.ts).
import { CurrentUser } from "@dreamspan/shared/api.ts"
import { boardChangeProblem } from "@dreamspan/shared/boardEngine.ts"
import { BoardRefused, type BoardsApi } from "@dreamspan/shared/boardsApi.ts"
import { Effect } from "effect"
import { ChatHub } from "../chat/ChatHub.ts"
import { Reader, Writer } from "../db/Database.ts"
import { internal } from "./internal.ts"

export const makeBoardHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub

  return {
    GetBoards: (input) =>
      Effect.flatMap(CurrentUser, (user) => reader.GetBoards({ ...input, userId: user.id })).pipe(
        internal("GetBoards")
      ),
    ChangeBoard: (input) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const problem = boardChangeProblem(input.change)
        if (problem !== null) return yield* new BoardRefused({ reason: "invalid", message: problem })
        const { set, changed } = yield* writer.ChangeBoard({ ...input, userId: user.id })
        if (changed) hub.publish(input.chatId, { _tag: "State" })
        return set
      }).pipe(internal("ChangeBoard"))
  } satisfies Parameters<typeof BoardsApi.of>[0]
})
