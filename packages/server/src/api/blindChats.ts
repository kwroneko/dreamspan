// RPC handlers for blind roleplay chats (@dreamspan/shared/blind.ts): reads unrevealed blind
// chats for the authenticated user and permanently reveals one on explicit confirmation.
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { BlindChatsApi } from "@dreamspan/shared/blind.ts"
import { Effect } from "effect"
import { Reader, Writer } from "../db/Database.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { internal } from "./internal.ts"

export const makeBlindChatHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const userId = Effect.map(CurrentUser, (user) => user.id)
  return {
    GetBlindChats: () =>
      Effect.flatMap(userId, (id) => reader.GetBlindChats({ userId: id })).pipe(internal("GetBlindChats")),
    RevealBlindChat: ({ chatId }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .RevealBlindChat({ userId: id, chatId })
          .pipe(
            Effect.tap((result) =>
              Effect.sync(() => (result.revealed ? hub.publish(chatId, { _tag: "State" }) : undefined))
            )
          )
      ).pipe(internal("RevealBlindChat"))
  } satisfies Parameters<typeof BlindChatsApi.of>[0]
})
